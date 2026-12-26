use serde::Deserialize;

use crate::{
    Stream, StreamError, latin1_list, latin1_opt, parse_config, release_capacity, saturating_usize,
};

const FLAG_MORE: u8 = 0x01;
const FLAG_DONE: u8 = 0x02;
const TAG_BATCH: u8 = 0x01;
const TAG_WARNING: u8 = 0x02;
const TAG_FAILURE: u8 = 0x03;

const NUL_IN_INPUT: &str = "xargs: WARNING: a NUL character occurred in the input.  It cannot be \
    passed through in the argument list.  Did you mean to use the --null option?\n";
const LINE_TOO_LONG: &str = "xargs: argument line too long\n";
const LIST_TOO_LONG: &str = "xargs: argument list too long\n";
const NO_ROOM_REFUSAL: &[u8] = b"xargs: cannot fit single argument within argument list size limit";
const NO_ROOM: &str = "xargs: cannot fit single argument within argument list size limit\n";
const TEMPLATE_TOO_LONG: &str = "xargs: command too long\n";
const UNMATCHED_SINGLE: &str = "xargs: unmatched single quote; by default quotes are special to \
    xargs unless you use the -0 option\n";
const UNMATCHED_DOUBLE: &str = "xargs: unmatched double quote; by default quotes are special to \
    xargs unless you use the -0 option\n";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    #[serde(deserialize_with = "latin1_list")]
    base: Vec<Vec<u8>>,
    #[serde(deserialize_with = "saturating_usize")]
    width: usize,
    #[serde(default, deserialize_with = "saturating_usize")]
    group: usize,
    #[serde(default, deserialize_with = "saturating_usize")]
    lines: usize,
    #[serde(default)]
    strict: bool,
    #[serde(default)]
    no_run_if_empty: bool,
    #[serde(default, deserialize_with = "saturating_usize")]
    most_words: usize,
    #[serde(default, deserialize_with = "latin1_opt")]
    template: Option<Vec<u8>>,
    #[serde(default)]
    separator: Option<u8>,
    #[serde(default, deserialize_with = "latin1_opt")]
    end_word: Option<Vec<u8>>,
}

/// Truncate an argument at its first NUL byte, as C strings do; every byte
/// read still counted against `-s`.
fn before_nul(word: &[u8]) -> &[u8] {
    memchr::memchr(0, word).map_or(word, |cut| &word[..cut])
}

fn unclosed_message(mark: u8) -> &'static str {
    if mark == b'\'' {
        UNMATCHED_SINGLE
    } else {
        UNMATCHED_DOUBLE
    }
}

fn write_record(out: &mut Vec<u8>, tag: u8, status: Option<u8>, text: &str) {
    out.push(tag);
    if let Some(code) = status {
        out.push(code);
    }
    out.extend_from_slice(&(text.len() as u32).to_le_bytes());
    out.extend_from_slice(text.as_bytes());
}

fn write_batch(out: &mut Vec<u8>, data: &[u8], lens: &[u32], trim_nul: bool) {
    out.push(TAG_BATCH);
    out.extend_from_slice(&(lens.len() as u32).to_le_bytes());
    let mut offset = 0usize;
    for &len in lens {
        let end = offset + len as usize;
        let item = if trim_nul {
            before_nul(&data[offset..end])
        } else {
            &data[offset..end]
        };
        out.extend_from_slice(&(item.len() as u32).to_le_bytes());
        out.extend_from_slice(item);
        offset = end;
    }
}

/// Pre-compute the byte length of one `-I` filled argument before allocating.
/// Returns `None` if `size + 2 > width`, matching GNU xargs `command too long`.
fn filled_length(
    part_len: usize,
    template_len: usize,
    found: usize,
    word_len: usize,
    width: usize,
) -> Option<usize> {
    let removed = (found as u64).saturating_mul(template_len as u64);
    let added = (found as u64).saturating_mul(word_len as u64);
    let size = (part_len as u64)
        .saturating_sub(removed)
        .saturating_add(added);
    (size.saturating_add(2) <= width as u64)
        .then(|| usize::try_from(size).ok())
        .flatten()
}

fn fill_into(part: &[u8], finder: &memchr::memmem::Finder<'_>, word: &[u8], dst: &mut Vec<u8>) {
    let needle_len = finder.needle().len();
    let mut from = 0;
    for at in finder.find_iter(part) {
        dst.extend_from_slice(&part[from..at]);
        dst.extend_from_slice(word);
        from = at + needle_len;
    }
    dst.extend_from_slice(&part[from..]);
}

struct Packer {
    base_argc: usize,
    fixed: usize,
    width: usize,
    group: usize,
    lines: usize,
    most_words: usize,
    strict: bool,
    whole: bool,
    run_empty: bool,
    held_data: Vec<u8>,
    held_lens: Vec<u32>,
    held_bytes: usize,
    lines_held: usize,
    shipped: bool,
}

impl Packer {
    fn flush(&mut self, out: &mut Vec<u8>) {
        write_batch(out, &self.held_data, &self.held_lens, true);
        self.held_data.clear();
        self.held_lens.clear();
        self.held_bytes = 0;
        self.lines_held = 0;
        self.shipped = true;
    }

    fn has_pending_close(&self) -> bool {
        !self.held_lens.is_empty() || (self.run_empty && !self.shipped)
    }
}

struct Filler {
    base: Vec<Vec<u8>>,
    width: usize,
    finder: Option<memchr::memmem::Finder<'static>>,
    later: bool,
    scratch_data: Vec<u8>,
    scratch_lens: Vec<u32>,
    part_buf: Vec<u8>,
}

impl Filler {
    fn build(&mut self, word: &[u8]) -> Result<(), &'static str> {
        let name_len = self.base[0].len();
        if name_len + 1 > self.width {
            return Err(NO_ROOM);
        }
        let mut used = (name_len as u64) + 1;
        self.scratch_data.clear();
        self.scratch_lens.clear();
        for part in &self.base[1..] {
            let Some(finder) = &self.finder else {
                return Err(TEMPLATE_TOO_LONG);
            };
            let found = finder.find_iter(part).count();
            let size = filled_length(
                part.len(),
                finder.needle().len(),
                found,
                word.len(),
                self.width,
            )
            .ok_or(TEMPLATE_TOO_LONG)?;
            used = used.saturating_add((size as u64) + 1);
            if used > self.width as u64 {
                return Err(LIST_TOO_LONG);
            }
            let trimmed = if found == 0 {
                before_nul(part)
            } else {
                self.part_buf.clear();
                self.part_buf.reserve(size);
                fill_into(part, finder, word, &mut self.part_buf);
                before_nul(&self.part_buf)
            };
            self.scratch_data.extend_from_slice(trimmed);
            self.scratch_lens.push(trimmed.len() as u32);
        }
        Ok(())
    }
}

enum SinkMode {
    Packer(Packer),
    Filler(Filler),
}

struct Sink {
    mode: SinkMode,
    ended: bool,
    holding: bool,
}

impl Sink {
    fn stop(&mut self, text: &str, out: &mut Vec<u8>) {
        if !self.ended {
            write_record(out, TAG_FAILURE, Some(1), text);
            self.ended = true;
        }
    }

    fn word_room(&self) -> i64 {
        match &self.mode {
            SinkMode::Packer(p) => (p.width as i64) - (p.fixed as i64) - 1,
            SinkMode::Filler(f) => {
                let taken = if f.later { f.base[0].len() + 1 } else { 0 };
                (f.width as i64) - (taken as i64) - 1
            }
        }
    }

    fn word(&mut self, word: &[u8], out: &mut Vec<u8>) {
        let room = self.word_room();
        match &mut self.mode {
            SinkMode::Packer(p) => {
                let size = word.len() + 1;
                if (word.len() as i64) > room {
                    self.fail(
                        if word.is_empty() {
                            NO_ROOM
                        } else {
                            LINE_TOO_LONG
                        },
                        out,
                    );
                    return;
                }
                if !p.held_lens.is_empty()
                    && (p.fixed + p.held_bytes + size > p.width
                        || p.base_argc + p.held_lens.len() >= p.most_words)
                {
                    if p.lines > 0 || (p.strict && p.group > 0) {
                        self.stop(LIST_TOO_LONG, out);
                        return;
                    }
                    p.flush(out);
                    self.holding = true;
                }
                p.held_data.extend_from_slice(word);
                p.held_lens.push(word.len() as u32);
                p.held_bytes += size;
                if p.group > 0 && p.held_lens.len() == p.group {
                    p.flush(out);
                    self.holding = true;
                }
            }
            SinkMode::Filler(f) => {
                if !word.is_empty() && (word.len() as i64) > room {
                    self.stop(LINE_TOO_LONG, out);
                    return;
                }
                f.later = true;
                match f.build(word) {
                    Ok(()) => {
                        write_batch(out, &f.scratch_data, &f.scratch_lens, false);
                        f.scratch_data.clear();
                        f.scratch_lens.clear();
                        self.holding = true;
                    }
                    Err(msg) => {
                        f.scratch_data.clear();
                        f.scratch_lens.clear();
                        self.stop(msg, out);
                    }
                }
            }
        }
    }

    fn line_done(&mut self, out: &mut Vec<u8>) {
        if let SinkMode::Packer(p) = &mut self.mode
            && p.lines > 0
            && !p.held_lens.is_empty()
        {
            p.lines_held += 1;
            if p.lines_held == p.lines {
                p.flush(out);
                self.holding = true;
            }
        }
    }

    fn fail(&mut self, text: &str, out: &mut Vec<u8>) {
        if let SinkMode::Packer(p) = &mut self.mode
            && !p.held_lens.is_empty()
            && !p.whole
        {
            p.flush(out);
            self.holding = true;
        }
        self.stop(text, out);
    }

    fn has_pending_close(&self) -> bool {
        !self.ended
            && match &self.mode {
                SinkMode::Packer(p) => p.has_pending_close(),
                SinkMode::Filler(_) => false,
            }
    }

    fn close(&mut self, out: &mut Vec<u8>) {
        if let SinkMode::Packer(p) = &mut self.mode
            && p.has_pending_close()
        {
            p.flush(out);
            self.holding = true;
        }
        self.ended = true;
    }
}

struct QuotedReader {
    end_word: Option<Vec<u8>>,
    whole_lines: bool,
    word: Vec<u8>,
    begun: bool,
    quote: Option<u8>,
    escaped: bool,
    previous: i16,
    line_open: bool,
    word_on_line: bool,
    warned: bool,
}

impl QuotedReader {
    fn keep(&mut self, byte: u8, sink: &mut Sink, out: &mut Vec<u8>) {
        if byte == 0 && !self.warned {
            self.warned = true;
            write_record(out, TAG_WARNING, None, NUL_IN_INPUT);
        }
        self.word.push(byte);
        self.begun = true;
        if (self.word.len() as i64) > sink.word_room() {
            sink.fail(LINE_TOO_LONG, out);
        }
    }

    fn copy_run(
        &mut self,
        data: &[u8],
        at: usize,
        sink: &mut Sink,
        out: &mut Vec<u8>,
        stop: impl Fn(u8) -> bool,
    ) -> usize {
        let most = (sink.word_room() - (self.word.len() as i64) + 1).max(1) as usize;
        let last = data.len().min(at.saturating_add(most));
        let mut end = at;
        while end < last && !stop(data[end]) {
            end += 1;
        }
        if end == at {
            return at;
        }
        self.word.extend_from_slice(&data[at..end]);
        self.previous = i16::from(data[end - 1]);
        if (self.word.len() as i64) > sink.word_room() {
            sink.fail(LINE_TOO_LONG, out);
        }
        end
    }

    /// GNU findutils 4.10 does not trigger `-E` when EOF cuts off a trailing
    /// word after an earlier word was already read on the same line.
    fn finish_word(&mut self, cut_off: bool, sink: &mut Sink, out: &mut Vec<u8>) {
        let word = std::mem::take(&mut self.word);
        self.begun = false;
        if let Some(end_word) = &self.end_word
            && !(cut_off && self.line_open)
            && before_nul(&word) == end_word.as_slice()
        {
            sink.close(out);
        } else {
            self.line_open = true;
            self.word_on_line = true;
            sink.word(&word, out);
        }
        self.word = word;
        self.word.clear();
    }

    fn feed(&mut self, data: &[u8], mut at: usize, sink: &mut Sink, out: &mut Vec<u8>) -> usize {
        while at < data.len() && !sink.ended && !sink.holding {
            let next = data[at];
            if self.escaped {
                self.escaped = false;
                self.previous = i16::from(next);
                self.keep(next, sink, out);
                at += 1;
                continue;
            }
            if let Some(quote) = self.quote {
                let after =
                    self.copy_run(data, at, sink, out, |b| b == quote || b == b'\n' || b == 0);
                if after > at {
                    at = after;
                    continue;
                }
                at += 1;
                self.previous = i16::from(next);
                if next == quote {
                    self.quote = None;
                } else if next == b'\n' {
                    sink.fail(unclosed_message(quote), out);
                } else {
                    self.keep(next, sink, out);
                }
                continue;
            }
            if !self.begun && matches!(next, 0x0b..=0x0d) {
                at += 1;
                continue;
            }
            let whole = self.whole_lines && self.begun;
            let after = self.copy_run(data, at, sink, out, |b| {
                matches!(b, b'\n' | b'\'' | b'"' | b'\\' | 0)
                    || (!whole && matches!(b, b' ' | b'\t'))
            });
            if after > at {
                self.begun = true;
                at = after;
                continue;
            }
            at += 1;
            match next {
                b'\\' => self.escaped = true,
                b'\'' | b'"' => {
                    self.quote = Some(next);
                    self.begun = true;
                }
                b'\n' => {
                    // GNU findutils 4.10 treats a trailing space or tab before
                    // newline as continuing the logical line under `-L`; a
                    // blank line carries no words and does not end it.
                    let carried = !self.whole_lines && matches!(self.previous, 0x20 | 0x09);
                    if self.begun {
                        self.finish_word(false, sink, out);
                    }
                    let ends = !carried && self.word_on_line;
                    self.word_on_line = false;
                    if ends && !sink.ended {
                        self.line_open = false;
                        sink.line_done(out);
                    }
                }
                b' ' | b'\t' if self.begun && !self.whole_lines => {
                    self.finish_word(false, sink, out);
                }
                b' ' | b'\t' => {}
                _ => self.keep(next, sink, out),
            }
            self.previous = i16::from(next);
        }
        at
    }

    /// GNU findutils 4.10 exits 0 on a lone unclosed quote at EOF when no word
    /// bytes were gathered inside or before it.
    fn end(&mut self, sink: &mut Sink, out: &mut Vec<u8>) -> bool {
        if sink.ended {
            return true;
        }
        if !self.word.is_empty() {
            if let Some(quote) = self.quote {
                sink.fail(unclosed_message(quote), out);
                return true;
            }
            self.finish_word(true, sink, out);
            if sink.holding && sink.has_pending_close() {
                return false;
            }
        }
        if !sink.ended {
            sink.close(out);
        }
        true
    }
}

struct SplitReader {
    separator: u8,
    piece: Vec<u8>,
}

impl SplitReader {
    fn hand_over(&mut self, sink: &mut Sink, out: &mut Vec<u8>) {
        let word = std::mem::take(&mut self.piece);
        sink.word(&word, out);
        self.piece = word;
        self.piece.clear();
        if !sink.ended {
            sink.line_done(out);
        }
    }

    fn feed(&mut self, data: &[u8], mut at: usize, sink: &mut Sink, out: &mut Vec<u8>) -> usize {
        while at < data.len() && !sink.ended && !sink.holding {
            let cut = memchr::memchr(self.separator, &data[at..]);
            let stop = cut.map_or(data.len(), |rel| at + rel);
            let room = sink.word_room();
            let most = (room - (self.piece.len() as i64) + 1).max(1) as usize;
            self.piece
                .extend_from_slice(&data[at..stop.min(at.saturating_add(most))]);
            if !self.piece.is_empty() && (self.piece.len() as i64) > room {
                sink.fail(LINE_TOO_LONG, out);
                return data.len();
            }
            let Some(rel) = cut else {
                return data.len();
            };
            at += rel + 1;
            self.hand_over(sink, out);
        }
        at
    }

    /// GNU findutils 4.10 exits 0 on a lone unclosed quote at EOF when no word
    /// bytes were gathered inside or before it.
    fn end(&mut self, sink: &mut Sink, out: &mut Vec<u8>) -> bool {
        if !self.piece.is_empty() && !sink.ended {
            self.hand_over(sink, out);
            if sink.holding && sink.has_pending_close() {
                return false;
            }
        }
        if !sink.ended {
            sink.close(out);
        }
        true
    }
}

enum Reader {
    Quoted(QuotedReader),
    Split(SplitReader),
}

struct XargsStream {
    sink: Sink,
    reader: Reader,
    pending: Vec<u8>,
    cursor: usize,
    eof_started: bool,
    eof_pending: bool,
}

impl Stream for XargsStream {
    fn feed(&mut self, input: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.sink.holding = false;
        if self.sink.ended {
            out.push(FLAG_DONE);
            return Ok(());
        }
        if self.eof_started {
            return Err(StreamError::new("xargs cannot accept input after finish"));
        }
        let start = out.len();
        out.push(0);
        if input.is_empty() {
            if self.cursor < self.pending.len() {
                let pending = std::mem::take(&mut self.pending);
                self.cursor = match &mut self.reader {
                    Reader::Quoted(r) => r.feed(&pending, self.cursor, &mut self.sink, out),
                    Reader::Split(r) => r.feed(&pending, self.cursor, &mut self.sink, out),
                };
                self.pending = pending;
                if self.cursor >= self.pending.len() || self.sink.ended {
                    self.pending.clear();
                    self.cursor = 0;
                    release_capacity(&mut self.pending);
                }
            }
        } else {
            if self.cursor < self.pending.len() {
                out.truncate(start);
                return Err(StreamError::new("xargs has pending input"));
            }
            let at = match &mut self.reader {
                Reader::Quoted(r) => r.feed(input, 0, &mut self.sink, out),
                Reader::Split(r) => r.feed(input, 0, &mut self.sink, out),
            };
            if at < input.len() && !self.sink.ended {
                self.pending.clear();
                self.pending.extend_from_slice(&input[at..]);
                self.cursor = 0;
            }
        }
        let more = !self.sink.ended && self.cursor < self.pending.len();
        let flags =
            (if more { FLAG_MORE } else { 0 }) | (if self.sink.ended { FLAG_DONE } else { 0 });
        if flags == 0 && out.len() == start + 1 {
            out.truncate(start);
        } else {
            out[start] = flags;
        }
        Ok(())
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.sink.holding = false;
        if self.cursor < self.pending.len() {
            return Err(StreamError::new("xargs has pending input"));
        }
        if self.sink.ended {
            out.push(FLAG_DONE);
            return Ok(());
        }
        self.eof_started = true;
        let start = out.len();
        out.push(0);
        if self.eof_pending {
            self.eof_pending = false;
            self.sink.close(out);
        } else {
            let finished = match &mut self.reader {
                Reader::Quoted(r) => r.end(&mut self.sink, out),
                Reader::Split(r) => r.end(&mut self.sink, out),
            };
            self.eof_pending = !finished;
        }
        let more = self.eof_pending && !self.sink.ended;
        out[start] =
            (if more { FLAG_MORE } else { 0 }) | (if self.sink.ended { FLAG_DONE } else { 0 });
        Ok(())
    }
}

pub(crate) fn open(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    let config: Config = parse_config(config)?;
    if config.base.is_empty() {
        return Err(StreamError::new("xargs requires a command"));
    }
    if config.width == 0 {
        return Err(StreamError::new("xargs width must be positive"));
    }
    let whole_lines = config.template.is_some();
    let mode = match config.template {
        Some(template) => SinkMode::Filler(Filler {
            base: config.base,
            width: config.width,
            finder: (!template.is_empty())
                .then(|| memchr::memmem::Finder::new(&template).into_owned()),
            later: false,
            scratch_data: Vec::new(),
            scratch_lens: Vec::new(),
            part_buf: Vec::new(),
        }),
        None => {
            let fixed = config
                .base
                .iter()
                .try_fold(0usize, |acc, w| acc.checked_add(w.len())?.checked_add(1))
                .unwrap_or(usize::MAX);
            if fixed > config.width {
                return Err(StreamError::refusal(NO_ROOM_REFUSAL, 1));
            }
            SinkMode::Packer(Packer {
                base_argc: config.base.len(),
                fixed,
                width: config.width,
                group: config.group,
                lines: config.lines,
                most_words: config.most_words,
                strict: config.strict,
                whole: config.strict || config.lines > 0,
                run_empty: !config.no_run_if_empty,
                held_data: Vec::new(),
                held_lens: Vec::new(),
                held_bytes: 0,
                lines_held: 0,
                shipped: false,
            })
        }
    };
    let reader = match config.separator {
        Some(separator) => Reader::Split(SplitReader {
            separator,
            piece: Vec::new(),
        }),
        None => Reader::Quoted(QuotedReader {
            end_word: config.end_word,
            whole_lines,
            word: Vec::new(),
            begun: false,
            quote: None,
            escaped: false,
            previous: -1,
            line_open: false,
            word_on_line: false,
            warned: false,
        }),
    };
    Ok(Box::new(XargsStream {
        sink: Sink {
            mode,
            ended: false,
            holding: false,
        },
        reader,
        pending: Vec::new(),
        cursor: 0,
        eof_started: false,
        eof_pending: false,
    }))
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{
        FLAG_DONE, FLAG_MORE, LINE_TOO_LONG, LIST_TOO_LONG, NO_ROOM, NO_ROOM_REFUSAL, NUL_IN_INPUT,
        TAG_BATCH, TAG_FAILURE, TAG_WARNING, TEMPLATE_TOO_LONG, UNMATCHED_DOUBLE, UNMATCHED_SINGLE,
        filled_length, open,
    };
    use crate::byte_text;

    #[derive(Debug, PartialEq, Eq)]
    enum Event {
        Batch(Vec<Vec<u8>>),
        Warning(String),
        Failure(String, u8),
    }

    fn decode(raw: &[u8]) -> (u8, Vec<Event>) {
        if raw.is_empty() {
            return (0, Vec::new());
        }
        let flags = raw[0];
        let mut at = 1usize;
        let mut events = Vec::new();
        let mut batches = 0usize;
        while at < raw.len() {
            let tag = raw[at];
            at += 1;
            match tag {
                TAG_BATCH => {
                    batches += 1;
                    let argc = u32::from_le_bytes(raw[at..at + 4].try_into().unwrap()) as usize;
                    at += 4;
                    let mut words = Vec::with_capacity(argc);
                    for _ in 0..argc {
                        let len = u32::from_le_bytes(raw[at..at + 4].try_into().unwrap()) as usize;
                        at += 4;
                        words.push(raw[at..at + len].to_vec());
                        at += len;
                    }
                    events.push(Event::Batch(words));
                }
                TAG_WARNING => {
                    let len = u32::from_le_bytes(raw[at..at + 4].try_into().unwrap()) as usize;
                    at += 4;
                    let text = std::str::from_utf8(&raw[at..at + len]).unwrap().to_owned();
                    at += len;
                    events.push(Event::Warning(text));
                }
                TAG_FAILURE => {
                    let status = raw[at];
                    at += 1;
                    let len = u32::from_le_bytes(raw[at..at + 4].try_into().unwrap()) as usize;
                    at += 4;
                    let text = std::str::from_utf8(&raw[at..at + len]).unwrap().to_owned();
                    at += len;
                    events.push(Event::Failure(text, status));
                }
                other => panic!("unexpected tag {other}"),
            }
        }
        assert!(
            batches <= 1,
            "expected at most one batch per frame, got {batches}"
        );
        (flags, events)
    }

    fn base_config(overrides: Value) -> Value {
        let mut cfg = json!({
            "base": ["echo"],
            "width": 131072,
            "group": 0,
            "lines": 0,
            "strict": false,
            "no_run_if_empty": false,
            "most_words": 261885,
            "template": null,
            "separator": null,
            "end_word": null,
        });
        for (k, v) in overrides.as_object().unwrap() {
            cfg[k] = v.clone();
        }
        cfg
    }

    fn run_chunks(overrides: Value, chunks: &[&[u8]]) -> Vec<Event> {
        let cfg = base_config(overrides).to_string();
        let mut stream = open(cfg.as_bytes()).expect("open");
        let mut all = Vec::new();
        let mut done = false;
        let mut out = Vec::new();
        for &chunk in chunks {
            if done {
                break;
            }
            if chunk.is_empty() {
                continue;
            }
            out.clear();
            stream.feed(chunk, &mut out).expect("feed");
            loop {
                let (flags, events) = decode(&out);
                all.extend(events);
                if flags & FLAG_DONE != 0 {
                    done = true;
                    break;
                }
                if flags & FLAG_MORE == 0 {
                    break;
                }
                out.clear();
                stream.feed(&[], &mut out).expect("resume");
            }
        }
        while !done {
            out.clear();
            stream.finish(&mut out).expect("finish");
            let (flags, events) = decode(&out);
            all.extend(events);
            if flags & FLAG_DONE != 0 {
                done = true;
            }
        }
        all
    }

    fn batch(words: &[&[u8]]) -> Event {
        Event::Batch(words.iter().map(|w| w.to_vec()).collect())
    }

    #[test]
    fn n2_quoted_groups_match_across_single_one_byte_and_every_split() {
        let input = b"'a b' c d";
        let expected = vec![batch(&[b"a b", b"c"]), batch(&[b"d"])];
        assert_eq!(run_chunks(json!({"group": 2}), &[input]), expected);
        let ones: Vec<&[u8]> = input.chunks(1).collect();
        assert_eq!(run_chunks(json!({"group": 2}), &ones), expected);
        for split in 1..input.len() {
            assert_eq!(
                run_chunks(json!({"group": 2}), &[&input[..split], &input[split..]]),
                expected,
                "split {split}"
            );
        }
    }

    #[test]
    fn splits_inside_escapes_multibyte_invalid_bytes_empty_quotes_and_unterminated() {
        let input = b"\"a\\b\" '' \"\" e\\ f \xc3\xa9 \xf0\x9f\x98\x80 \xff\x85\xa0";
        let expected = vec![
            batch(&[b"a\\b", b""]),
            batch(&[b"", b"e f"]),
            batch(&["é".as_bytes(), "😀".as_bytes()]),
            batch(&[b"\xff\x85\xa0"]),
        ];
        assert_eq!(run_chunks(json!({"group": 2}), &[input]), expected);
        let ones: Vec<&[u8]> = input.chunks(1).collect();
        assert_eq!(run_chunks(json!({"group": 2}), &ones), expected);

        let broken = b"'a b' c 'unterminated\n";
        let expected_broken = vec![
            batch(&[b"a b", b"c"]),
            Event::Failure(UNMATCHED_SINGLE.to_owned(), 1),
        ];
        assert_eq!(run_chunks(json!({"group": 2}), &[broken]), expected_broken);
        let broken_ones: Vec<&[u8]> = broken.chunks(1).collect();
        assert_eq!(
            run_chunks(json!({"group": 2}), &broken_ones),
            expected_broken
        );

        let dquote = b"a \"bc\n";
        assert_eq!(
            run_chunks(json!({}), &[dquote]),
            vec![
                batch(&[b"a"]),
                Event::Failure(UNMATCHED_DOUBLE.to_owned(), 1),
            ]
        );
    }

    #[test]
    fn mid_chunk_pause_preserves_line_open_for_eof_end_word() {
        assert_eq!(
            run_chunks(json!({"group": 1, "end_word": "STOP"}), &[b"a\nSTOP"]),
            vec![batch(&[b"a"])]
        );
        assert_eq!(
            run_chunks(
                json!({"base": ["echo", "{}"], "template": "{}", "end_word": "STOP"}),
                &[b"a\nSTOP"]
            ),
            vec![batch(&[b"a"])]
        );
        assert_eq!(
            run_chunks(json!({"group": 1, "end_word": "STOP"}), &[b"a STOP"]),
            vec![batch(&[b"a"]), batch(&[b"STOP"])]
        );
    }

    #[test]
    fn filler_check_order_empty_template_and_short_lines() {
        assert_eq!(
            run_chunks(json!({"base": ["echo"], "template": ""}), &[b"a\n"]),
            vec![batch(&[])]
        );
        assert_eq!(
            run_chunks(json!({"base": ["echo", "x"], "template": ""}), &[b"a\n"]),
            vec![Event::Failure(TEMPLATE_TOO_LONG.to_owned(), 1)]
        );
        assert_eq!(
            run_chunks(
                json!({"base": ["echo", "x{}y"], "template": "{}"}),
                &[b"a\n"]
            ),
            vec![batch(&[b"xay"])]
        );
        assert_eq!(
            run_chunks(
                json!({"base": ["e", "aaaa", "bbbb", "{}{}{}"], "template": "{}", "width": 10}),
                &[b"ccc\n"]
            ),
            vec![Event::Failure(LIST_TOO_LONG.to_owned(), 1)]
        );
    }

    #[test]
    fn filled_length_refuses_giant_expansion_before_allocating() {
        assert_eq!(filled_length(1000, 2, 500, 100_000, 131_072), None);
        assert_eq!(filled_length(4, 2, 1, 1, 10), Some(3));
        assert_eq!(filled_length(2, 2, usize::MAX, 100, 131_072), None);
        let tpl = "{}".repeat(500);
        let mut line = vec![b'a'; 100_000];
        line.push(b'\n');
        assert_eq!(
            run_chunks(json!({"base": ["echo", tpl], "template": "{}"}), &[&line]),
            vec![Event::Failure(TEMPLATE_TOO_LONG.to_owned(), 1)]
        );
    }

    #[test]
    fn open_refuses_no_room_without_trailing_newline() {
        let cfg = base_config(json!({"width": 3})).to_string();
        let err = open(cfg.as_bytes()).err().expect("refused");
        assert_eq!(err.status, 1);
        assert_eq!(err.stderr(), NO_ROOM_REFUSAL);
    }

    #[test]
    fn eof_multi_batch_and_exact_limits() {
        let cfg = base_config(json!({"width": 10})).to_string();
        let mut stream = open(cfg.as_bytes()).unwrap();
        let mut out = Vec::new();
        stream.feed(b"aaaa bbbb", &mut out).unwrap();
        assert!(out.is_empty());
        stream.finish(&mut out).unwrap();
        assert_eq!(decode(&out), (FLAG_MORE, vec![batch(&[b"aaaa"])]));
        out.clear();
        stream.finish(&mut out).unwrap();
        assert_eq!(decode(&out), (FLAG_DONE, vec![batch(&[b"bbbb"])]));

        assert_eq!(
            run_chunks(json!({"width": 5}), &[b"''\n"]),
            vec![Event::Failure(NO_ROOM.to_owned(), 1)]
        );
        assert_eq!(
            run_chunks(json!({"width": 5}), &[b"abc"]),
            vec![Event::Failure(LINE_TOO_LONG.to_owned(), 1)]
        );
        assert_eq!(
            run_chunks(json!({"width": 5, "separator": 0}), &[b"\0"]),
            vec![Event::Failure(NO_ROOM.to_owned(), 1)]
        );
        assert_eq!(
            run_chunks(json!({"width": 5, "separator": 0}), &[b""]),
            vec![batch(&[])]
        );
        assert_eq!(
            run_chunks(json!({"width": 5, "template": "{}"}), &[b"a\n''\n"]),
            vec![batch(&[]), batch(&[])]
        );
        assert_eq!(
            run_chunks(json!({"width": 5, "template": "{}"}), &[b"a\nb\n"]),
            vec![batch(&[]), Event::Failure(LINE_TOO_LONG.to_owned(), 1)]
        );
    }

    #[test]
    fn nul_warning_ordering_and_raw_size_accounting() {
        assert_eq!(
            run_chunks(json!({"width": 20}), &[b"a\0bbbbbbbbbbbb c\n"]),
            vec![
                Event::Warning(NUL_IN_INPUT.to_owned()),
                batch(&[b"a"]),
                batch(&[b"c"]),
            ]
        );
        assert_eq!(
            run_chunks(
                json!({"base": [byte_text(b"echo"), byte_text(b"\xff{}")], "template": "{}"}),
                &[b"x\n"]
            ),
            vec![batch(&[b"\xffx"])]
        );
    }

    #[test]
    fn split_reader_lines_and_protocol_guards() {
        assert_eq!(
            run_chunks(json!({"separator": 0, "lines": 1}), &[b"a b\0\0c"]),
            vec![batch(&[b"a b"]), batch(&[b""]), batch(&[b"c"])]
        );
        assert_eq!(
            run_chunks(json!({"group": 9007199254740991u64}), &[b"a b\n"]),
            vec![batch(&[b"a", b"b"])]
        );
        let cfg = base_config(json!({"group": 1})).to_string();
        let mut stream = open(cfg.as_bytes()).unwrap();
        let mut out = Vec::new();
        stream.feed(b"a b ", &mut out).unwrap();
        assert_eq!(decode(&out).0, FLAG_MORE);
        assert!(stream.feed(b"c", &mut out).is_err());
        assert!(stream.finish(&mut out).is_err());
    }

    #[test]
    fn filler_linear_search_and_non_overlapping_matches() {
        assert_eq!(
            run_chunks(
                json!({"base": ["echo", "aaaaa"], "template": "aa"}),
                &[b"X\n"]
            ),
            vec![batch(&[b"XXa"])]
        );
        let mut needle = vec![b'a'; 200_000];
        needle.push(b'b');
        let haystack = "a".repeat(400_000);
        let events = run_chunks(
            json!({
                "base": ["echo", haystack],
                "template": String::from_utf8(needle).unwrap(),
                "width": 500_000,
            }),
            &[b"x\n"],
        );
        assert_eq!(events.len(), 1);
    }
}
