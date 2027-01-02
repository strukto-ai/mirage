use std::borrow::Cow;
use std::collections::VecDeque;

use encoding_rs::{CoderResult, Decoder, Encoding, UTF_8};
use memchr::{memchr, memrchr_iter};
use serde::Deserialize;

use crate::StreamError;
use crate::commands::builtin::utils::records;

pub(crate) const BLOCK: usize = 64 * 1024;
/// What Rust's standard input buffers, and so hands over first.
const STDIN_BLOCK: usize = 8 * 1024;
/// How many bytes ripgrep reads ahead to look for a byte-order mark.
const BOM: usize = 3;

/// What a NUL makes of an input: nothing, a file to leave, as one a walk
/// found is, or one whose lines are not printed, as one the line named is.
#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Binary {
    #[default]
    Text,
    Quit,
    Convert,
}

pub(crate) fn encoding(label: &str) -> Option<&'static Encoding> {
    Encoding::for_label_no_replacement(label.as_bytes())
}

/// How ripgrep gets an input's bytes: from a file it maps or reads, or from
/// standard input, which is a file a redirect opened or a pipe.
#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Origin {
    Mapped,
    #[default]
    File,
    Stdin,
    Pipe,
}

struct Decode {
    named: Option<&'static Encoding>,
    decoder: Option<Decoder>,
    buffer: Vec<u8>,
    sniff: bool,
    /// The input starts with a byte-order mark.
    marked: bool,
}

impl Decode {
    fn new(label: &str) -> Result<Self, StreamError> {
        let named = match label {
            "auto" | "none" => None,
            _ => Some(
                encoding(label)
                    .ok_or_else(|| StreamError::new(format!("unknown encoding: {label}")))?,
            ),
        };
        Ok(Self {
            named,
            decoder: None,
            buffer: Vec::new(),
            sniff: label != "none",
            marked: false,
        })
    }

    fn feed(&mut self, data: &[u8], last: bool) -> Vec<u8> {
        let mut data = data;
        if self.decoder.is_none() {
            self.buffer.extend_from_slice(data);
        }
        if self.sniff {
            if self.buffer.len() < 3 && !last {
                return Vec::new();
            }
            if let Some((bom, size)) = Encoding::for_bom(&self.buffer) {
                self.marked = true;
                self.buffer.drain(..size);
                if bom != UTF_8 {
                    self.named = Some(bom);
                }
            }
            data = &self.buffer;
            self.decoder = self.named.map(Encoding::new_decoder_with_bom_removal);
            self.sniff = false;
        }
        let Some(decoder) = &mut self.decoder else {
            return std::mem::take(&mut self.buffer);
        };
        let mut out = vec![
            0;
            decoder
                .max_utf8_buffer_length(data.len())
                .expect("bounded rg input")
        ];
        let (result, read, written, _) = decoder.decode_to_utf8(data, &mut out, last);
        debug_assert_eq!(result, CoderResult::InputEmpty);
        debug_assert_eq!(read, data.len());
        out.truncate(written);
        self.buffer = Vec::new();
        out
    }
}

/// An input as ripgrep 14.1.1 takes it, its offsets in the decoded text.
///
/// One it maps, or searches across lines, is a slice: a NUL stays in it and
/// is looked for in the first 64 KiB, then in each line as it is printed.
/// Any other comes through a buffer of 64 KiB, and each read that fills it
/// is looked through before a line of it is searched, its NULs made line
/// ends. A pipe's read is what the pipe holds.
pub(crate) struct Haystack {
    decode: Decode,
    binary: Binary,
    origin: Origin,
    multiline: bool,
    /// What ends a line.
    terminator: u8,
    /// The pattern may look at the byte before a line, which the line a
    /// buffer starts with does not have.
    looks_back: bool,
    /// Where the last lines taken end, `wanted` of them at most: the first
    /// is where the lines start that the buffer keeps as it is filled again,
    /// none or one more than the context has.
    ends: VecDeque<u64>,
    wanted: usize,
    /// What was fed and the search has not taken, `held` bytes in all, the
    /// first of them `position` bytes into the first chunk.
    chunks: VecDeque<Vec<u8>>,
    position: usize,
    held: usize,
    /// How many of them belong to the read being taken.
    open: usize,
    /// How many the search has taken, and where the buffer started as the
    /// last read filled it.
    taken: u64,
    pub(crate) start: u64,
    /// The first line's end, until the first read is taken.
    newline: Option<usize>,
    /// The first NUL fed, and the same once a read has brought it.
    seen: Option<u64>,
    pub(crate) nul: Option<u64>,
    last: bool,
    /// A read brought the NUL that ends a walked file's search.
    pub(crate) stopped: bool,
}

impl Haystack {
    pub(crate) fn new(
        binary: Binary,
        label: &str,
        origin: Origin,
        multiline: bool,
        context: usize,
        terminator: u8,
        looks_back: bool,
    ) -> Result<Self, StreamError> {
        Ok(Self {
            decode: Decode::new(label)?,
            binary,
            origin,
            multiline,
            terminator,
            looks_back,
            ends: VecDeque::new(),
            wanted: if context == 0 {
                1
            } else {
                context.min(BLOCK) + 2
            },
            chunks: VecDeque::new(),
            position: 0,
            held: 0,
            open: 0,
            taken: 0,
            start: 0,
            newline: None,
            seen: None,
            nul: None,
            last: false,
            stopped: false,
        })
    }

    /// Whether the input is searched as a slice, as a file that has to be
    /// decoded is not.
    pub(crate) fn slice(&self) -> bool {
        self.multiline
            || self.origin == Origin::Mapped && !self.decode.marked && self.decode.named.is_none()
    }

    /// Where the buffer starts once it has let go of the lines it no longer
    /// needs: those printed, which end at `printed`, and all but the last.
    fn base(&self, printed: u64) -> u64 {
        let known = self.ends.len() == self.wanted;
        self.ends
            .front()
            .filter(|_| known)
            .map_or(printed, |&at| at.max(printed))
    }

    /// How many bytes the next read brings. A read goes on until a line
    /// ends in it: the first in the three bytes ripgrep takes to look for a
    /// byte-order mark, in what standard input buffers, or in a later block.
    /// Where a line does not fit, ripgrep's buffer grows threefold and the
    /// read with it; here it ends with the block the line ends in.
    fn room(&self, printed: u64) -> usize {
        let stdin = matches!(self.origin, Origin::Stdin | Origin::Pipe);
        if self.slice() {
            return BLOCK;
        }
        if self.taken == 0 {
            return match self.newline {
                None => usize::MAX,
                Some(end) if end < BOM && !self.decode.marked => BOM,
                Some(end) if end < STDIN_BLOCK && stdin => STDIN_BLOCK,
                Some(end) => (end / BLOCK + 1) * BLOCK,
            };
        }
        if stdin && self.taken == BOM as u64 {
            let rest = self
                .chunks
                .front()
                .map_or(&[][..], |chunk| &chunk[self.position..]);
            let buffered = STDIN_BLOCK - BOM;
            if memchr(self.terminator, &rest[..rest.len().min(buffered)]).is_some() {
                return buffered;
            }
        }
        BLOCK - (self.taken - self.base(printed)) as usize % BLOCK
    }

    pub(crate) fn untouched(&self) -> bool {
        self.taken == 0
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.held == 0
    }

    pub(crate) fn feed(&mut self, data: &[u8], last: bool) -> Result<(), StreamError> {
        if self.stopped {
            return Ok(());
        }
        self.last = last;
        let mut decoded = self.decode.feed(data, last);
        if decoded.is_empty() {
            return Ok(());
        }
        let first = self.taken == 0 && (self.binary != Binary::Text || self.looks_back);
        if self.binary != Binary::Text {
            let at = self.taken + self.held as u64;
            let slice = self.slice();
            if self.seen.is_none() && (!slice || at < BLOCK as u64) {
                self.seen = memchr(0, &decoded)
                    .map(|nul| at + nul as u64)
                    .filter(|&nul| !slice || nul < BLOCK as u64);
            }
            if self.binary == Binary::Convert && self.seen.is_some() && !slice {
                for byte in &mut decoded {
                    if *byte == 0 {
                        *byte = b'\n';
                    }
                }
            }
        }
        if first && self.newline.is_none() {
            self.newline = memchr(self.terminator, &decoded).map(|end| self.held + end);
        }
        self.held += decoded.len();
        match self.chunks.back_mut() {
            // One piece, which the search takes as it is, so a long first
            // line is not held twice.
            Some(back) if first => records::append(back, &decoded)
                .map_err(|_| StreamError::refusal(b"rg: memory exhausted", 2))?,
            _ => self.chunks.push_back(decoded),
        }
        Ok(())
    }

    /// How many of the held bytes the search may take, having printed the
    /// lines that end at `printed`: a read at a time, and none of one before
    /// it has all come and is known to bring no NUL.
    pub(crate) fn opens(&self, printed: u64) -> usize {
        if self.open > 0 {
            return self.open;
        }
        let slice = self.slice();
        if self.binary == Binary::Text && (slice || !self.looks_back)
            || slice && (self.taken > 0 || self.held >= BLOCK)
        {
            return self.held;
        }
        let room = self.room(printed);
        let end = self.taken.saturating_add(room as u64);
        let whole = self.held >= room || self.last || self.origin == Origin::Pipe;
        let quits = self.binary == Binary::Quit && self.seen.is_some_and(|nul| nul < end);
        if whole || quits {
            self.held.min(room)
        } else {
            0
        }
    }

    /// Open the next read, once the last one is taken, and say whether the
    /// search has bytes to take.
    pub(crate) fn open(&mut self, printed: u64) -> bool {
        if self.open == 0 {
            self.open = self.opens(printed);
            self.start = self.base(printed);
            let end = self.taken + self.open as u64;
            if self.nul.is_none() && self.seen.is_some_and(|nul| nul < end) {
                self.nul = self.seen;
                if self.binary == Binary::Quit {
                    self.stopped = true;
                    self.chunks.clear();
                    self.held = 0;
                    self.open = 0;
                }
            }
        }
        self.open > 0
    }

    /// Hand the open read's next piece, of `limit` bytes at most, to
    /// `take`: a chunk that holds nothing else, to keep, or bytes of one.
    pub(crate) fn hand(&mut self, limit: usize, take: impl FnOnce(Cow<'_, [u8]>)) {
        let wanted = if self.slice() { 0 } else { self.wanted };
        let chunk = self.chunks.front_mut().expect("an open read has bytes");
        let size = (chunk.len() - self.position).min(self.open).min(limit);
        let piece = &chunk[self.position..self.position + size];
        let known = self.ends.len();
        self.ends.extend(
            memrchr_iter(self.terminator, piece)
                .take(wanted)
                .map(|end| self.taken + end as u64 + 1),
        );
        self.ends.make_contiguous()[known..].reverse();
        self.ends.drain(..self.ends.len().saturating_sub(wanted));
        self.position += size;
        self.open -= size;
        self.held -= size;
        self.taken += size as u64;
        if size == chunk.len() && limit == usize::MAX {
            take(Cow::Owned(std::mem::take(chunk)));
        } else {
            take(Cow::Borrowed(piece));
        }
        if self.position >= chunk.len() {
            // The next chunk fed is copied into the buffer of this one.
            let mut spent = self.chunks.pop_front().unwrap_or_default();
            if spent.capacity() <= BLOCK && self.decode.decoder.is_none() {
                spent.clear();
                self.decode.buffer = spent;
            }
            self.position = 0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{BLOCK, Binary, Decode, Haystack, Origin, STDIN_BLOCK, encoding};

    #[test]
    fn encoding_labels_use_the_whatwg_registry_without_replacement() {
        for (label, name) in [
            ("latin1", "windows-1252"),
            (" UTF-8 ", "UTF-8"),
            ("\tutf-16\n", "UTF-16LE"),
            ("SJIS", "Shift_JIS"),
            ("x-user-defined", "x-user-defined"),
        ] {
            assert_eq!(encoding(label).unwrap().name(), name);
        }
        for label in [
            "utf16le",
            "replacement",
            "iso-2022-kr",
            "",
            "Koi8-r",
            "constructor",
        ] {
            assert!(encoding(label).is_none());
        }
    }

    #[test]
    fn decoding_and_bom_precedence_survive_every_split() {
        let cases: &[(&str, &[u8], &[u8])] = &[
            ("auto", b"\xef\xbb\xbfcaf\xe9", b"caf\xe9"),
            ("auto", b"\xff\xfeh\x00i\x00", b"hi"),
            ("windows-1252", b"\xef\xbb\xbfcaf\xe9", "café".as_bytes()),
            ("UTF-16LE", b"\xfe\xff\x00h", b"h"),
            ("UTF-8", b"\xef\xbb\xbf\xef\xbb\xbfhi", b"hi"),
            ("auto", b"\xef\xbb\xbf\xef\xbb\xbfhi", b"\xef\xbb\xbfhi"),
            ("UTF-8", b"caf\xe9", "caf�".as_bytes()),
            ("windows-1252", b"\x80\x81\xe9", "€\u{81}é".as_bytes()),
            ("ISO-8859-16", b"\xa1", "Ą".as_bytes()),
            (
                "x-user-defined",
                b"a\x80\xff",
                "a\u{f780}\u{f7ff}".as_bytes(),
            ),
            ("Shift_JIS", b"\x93\xfa", "日".as_bytes()),
            ("UTF-16LE", b"h\x00i\x00z", "hi�".as_bytes()),
            ("none", b"\xef\xbb\xbfhi", b"\xef\xbb\xbfhi"),
        ];
        for &(label, data, want) in cases {
            for split in 0..=data.len() {
                let mut decoder = Decode::new(label).unwrap();
                let mut out = decoder.feed(&data[..split], false);
                out.extend(decoder.feed(&data[split..], false));
                out.extend(decoder.feed(b"", true));
                assert_eq!(out, want, "{label}, split {split}");
            }
        }
    }

    fn haystack(binary: Binary, origin: Origin, context: usize) -> Haystack {
        Haystack::new(binary, "auto", origin, false, context, b'\n', false).unwrap()
    }

    fn take(input: &mut Haystack, limit: usize) -> Vec<u8> {
        let mut piece = Vec::new();
        input.hand(limit, |read| piece = read.into_owned());
        piece
    }

    /// Every read of `data`, fed `width` bytes at a time to a search that
    /// prints nothing, and where the NUL was known.
    fn reads(data: &[u8], width: usize, origin: Origin, context: usize) -> (Vec<usize>, usize) {
        let mut input = haystack(Binary::Convert, origin, context);
        let mut found = Vec::new();
        let mut known = None;
        for (chunk, last) in data
            .chunks(width)
            .map(|chunk| (chunk, false))
            .chain([(&[][..], true)])
        {
            input.feed(chunk, last).unwrap();
            while input.open(0) {
                known = known.or(input.nul.map(|_| found.len()));
                let mut size = 0;
                while input.open > 0 {
                    size += take(&mut input, BLOCK).len();
                }
                found.push(size);
            }
        }
        assert_eq!(found.iter().sum::<usize>(), data.len());
        (found, known.expect("a NUL was fed"))
    }

    #[test]
    fn walked_file_stops_at_nul_while_growing_its_first_read() {
        let mut input = haystack(Binary::Quit, Origin::File, 0);
        input.feed(&vec![b'x'; 10000], false).unwrap();
        assert!(!input.open(0));
        input.feed(b"\0", false).unwrap();
        assert!(!input.open(0));
        assert!(input.stopped && input.untouched() && input.chunks.is_empty());
        assert_eq!(input.nul, Some(10000));
    }

    #[test]
    fn walked_file_grows_to_the_first_newline_but_pipe_does_not_wait() {
        let mut input = haystack(Binary::Quit, Origin::File, 0);
        for _ in 0..20 {
            input.feed(&vec![b'y'; 8192], false).unwrap();
            assert!(!input.open(0));
        }
        input.feed(b"\nz\n", true).unwrap();
        assert!(input.open(0));
        assert_eq!(take(&mut input, usize::MAX).len(), 163843);
        let mut pipe = haystack(Binary::Quit, Origin::Pipe, 0);
        pipe.feed(b"needle\n", false).unwrap();
        assert!(pipe.open(0));
        assert_eq!(take(&mut pipe, usize::MAX), b"needle\n");
    }

    #[test]
    fn reads_end_where_ripgreps_do_however_the_input_is_fed() {
        // 80-byte lines, so a full read keeps 16 bytes of its last one.
        let line = [vec![b'b'; 79], b"\n".to_vec()].concat();
        let mut data = line.repeat(2560);
        *data.last_mut().unwrap() = 0;
        let next = BLOCK - 16;
        for (origin, context, sizes) in [
            (Origin::File, 0, vec![BLOCK, next, next, 8224]),
            (
                Origin::Stdin,
                0,
                vec![STDIN_BLOCK, BLOCK - 32, next, next, 64],
            ),
            // Under -C2 the buffer keeps three lines more.
            (Origin::File, 2, vec![BLOCK, next - 240, next - 240, 8704]),
        ] {
            for width in [1000, STDIN_BLOCK, BLOCK] {
                let last = sizes.len() - 1;
                assert_eq!(
                    reads(&data, width, origin, context),
                    (sizes.clone(), last),
                    "{width}"
                );
            }
        }
    }

    #[test]
    fn a_line_that_ends_in_the_first_three_bytes_ends_the_first_read() {
        for (data, size) in [
            (&b"1\nx\0\n"[..], 3),
            (b"12\nx\0\n", 3),
            (b"123\nx\0\n", 7),
            (b"\xef\xbb\xbf1\nx\0\n", 5),
        ] {
            for origin in [Origin::File, Origin::Stdin, Origin::Pipe] {
                let mut input = haystack(Binary::Convert, origin, 0);
                input.feed(data, true).unwrap();
                assert!(input.open(0));
                assert_eq!(input.open, size, "{data:?}");
                assert_eq!(input.nul.is_some(), size > 3, "{data:?}");
            }
        }
    }

    #[test]
    fn a_slice_keeps_its_nul_and_knows_one_of_the_first_block_only() {
        for (at, known) in [(10, true), (BLOCK - 1, true), (BLOCK, false)] {
            let mut data = vec![b'x'; BLOCK + 10];
            data[at] = 0;
            for binary in [Binary::Convert, Binary::Quit] {
                let mut input = haystack(binary, Origin::Mapped, 0);
                input.feed(&data, true).unwrap();
                assert_eq!(input.open(0), !known || binary == Binary::Convert);
                assert_eq!(input.nul.is_some(), known);
                assert_eq!(input.stopped, known && binary == Binary::Quit);
                if !input.stopped {
                    assert_eq!(take(&mut input, usize::MAX), data);
                }
            }
        }
        // A file that has to be decoded is read.
        let mut input = haystack(Binary::Convert, Origin::Mapped, 0);
        input.feed(b"\xef\xbb\xbfa\0b\n", true).unwrap();
        assert!(!input.slice() && input.open(0));
        assert_eq!(take(&mut input, usize::MAX), b"a\nb\n");
    }
}
