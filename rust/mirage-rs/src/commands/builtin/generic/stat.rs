use std::io::Write;

use serde::Deserialize;

use crate::commands::builtin::utils::records;
use crate::commands::builtin::utils::strftime::Strftime;
use crate::constants::MAX_HELD;
use crate::utils::quote::shell_c_always;
use crate::{Stream, StreamError, byte_text, parse_config, release_capacity};

const EXHAUSTED: &str = "memory exhausted";
const FIELD_MAX: u32 = i32::MAX as u32;
const FIELD_ROOM: usize = (1 << 29) - 24;
const BLOCK_UNIT: &[u8] = b"512";
const BLKSIZE: &[u8] = b"4096";
const FS_BLOCK_TEXT: &[u8] = b"1024";
const FS_BLOCK: i128 = 1024;
const UNKNOWN_SPEC: [u8; 2] = [0, 0];

#[cfg(test)]
std::thread_local! {
    static TEST_FIELD_ROOM: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
    static TEST_CAP_GROWS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn field_room() -> usize {
    #[cfg(test)]
    if let Some(limit) = TEST_FIELD_ROOM.get() {
        return limit;
    }
    FIELD_ROOM
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    #[serde(default, deserialize_with = "crate::latin1_opt")]
    format: Option<Vec<u8>>,
    #[serde(default)]
    printf: bool,
    #[serde(default)]
    file_system: bool,
    #[serde(default, deserialize_with = "crate::saturating_usize_opt")]
    memory_room: Option<usize>,
}

#[derive(Clone, Copy, Default)]
struct Needs {
    warnings: bool,
    times: bool,
    mode: bool,
    identity: bool,
    device: bool,
    link: bool,
}

#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum FileKind {
    #[default]
    File,
    Directory,
    Symlink,
    CharDevice,
    Fifo,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FileRecord {
    #[serde(deserialize_with = "crate::latin1")]
    name: Vec<u8>,
    #[serde(default, deserialize_with = "crate::latin1_opt")]
    link_target: Option<Vec<u8>>,
    #[serde(default)]
    kind: FileKind,
    #[serde(default)]
    size: Option<u64>,
    #[serde(default)]
    blocks: Option<u64>,
    #[serde(default)]
    nlink: u64,
    #[serde(default)]
    posix_mode: u32,
    #[serde(default)]
    mode_str: Option<String>,
    #[serde(default, deserialize_with = "crate::latin1_opt")]
    uid: Option<Vec<u8>>,
    #[serde(default, deserialize_with = "crate::latin1_opt")]
    owner: Option<Vec<u8>>,
    #[serde(default, deserialize_with = "crate::latin1_opt")]
    gid: Option<Vec<u8>>,
    #[serde(default, deserialize_with = "crate::latin1_opt")]
    group: Option<Vec<u8>>,
    #[serde(default)]
    atime: Option<(i64, u32)>,
    #[serde(default)]
    mtime: Option<(i64, u32)>,
    #[serde(default)]
    ctime: Option<(i64, u32)>,
    #[serde(default)]
    birthtime: Option<(i64, u32)>,
    #[serde(default)]
    dev: Option<u64>,
    #[serde(default)]
    rdev: Option<(u64, u64)>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FsRecord {
    #[serde(deserialize_with = "crate::latin1")]
    name: Vec<u8>,
    #[serde(deserialize_with = "crate::latin1")]
    kind: Vec<u8>,
    quota: bool,
    #[serde(default)]
    total: Option<String>,
    #[serde(default)]
    used: Option<String>,
    #[serde(default)]
    available: Option<String>,
    #[serde(default)]
    inodes: Option<String>,
    #[serde(default)]
    inodes_used: Option<String>,
}

#[derive(Clone, Copy)]
struct Flags {
    minus: bool,
    zero: bool,
    hash: bool,
    has_any: bool,
}

#[derive(Clone, Copy)]
enum FieldSpec {
    Value(u32),
    Overflow,
}

#[derive(Clone, Copy)]
struct Directive {
    flags: Flags,
    width: Option<FieldSpec>,
    precision: Option<FieldSpec>,
    spec: [u8; 2],
}

enum Op {
    Literal(Vec<u8>),
    Warning(Vec<u8>),
    Directive(Directive),
}

enum Plan {
    DefaultFile,
    Format(Vec<Op>),
}

pub(crate) fn open(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    let Config {
        format,
        printf,
        file_system,
        memory_room,
    } = parse_config(config)?;
    let (plan, needs) = match format {
        None => {
            if file_system {
                return Err(StreamError::new(
                    "bad stream config: file_system requires a format",
                ));
            }
            (
                Plan::DefaultFile,
                Needs {
                    warnings: false,
                    times: true,
                    mode: true,
                    identity: true,
                    device: true,
                    link: true,
                },
            )
        }
        Some(fmt) => {
            let (ops, needs) = compile_format(&fmt, printf, file_system);
            (Plan::Format(ops), needs)
        }
    };
    Ok(Box::new(StatFormatter {
        plan,
        needs,
        printf,
        file_system,
        memory_room,
        buf: Vec::new(),
        searched: 0,
        last_warnings: Vec::new(),
    }))
}

struct StatFormatter {
    plan: Plan,
    needs: Needs,
    printf: bool,
    file_system: bool,
    memory_room: Option<usize>,
    buf: Vec<u8>,
    searched: usize,
    last_warnings: Vec<(usize, String)>,
}

impl StatFormatter {
    fn limits(&self) -> (usize, Option<usize>) {
        let field = field_room();
        match self.memory_room {
            Some(room) => (room.min(field), Some(room)),
            None => (field, None),
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn render_line(
    plan: &Plan,
    printf: bool,
    file_system: bool,
    limit: usize,
    batch_limit: Option<usize>,
    line: &[u8],
    feed_start: usize,
    out: &mut Vec<u8>,
    warnings: &mut Vec<(usize, String)>,
) -> Result<(), StreamError> {
    let mut dst = Output {
        start: out.len(),
        feed_start,
        limit,
        batch_limit,
        out,
    };
    if file_system {
        let record: FsRecord = parse_config(line)?;
        let Plan::Format(ops) = plan else {
            unreachable!();
        };
        for op in ops {
            match op {
                Op::Literal(bytes) => dst.push_bytes(bytes)?,
                Op::Warning(msg) => warnings.push((dst.out.len() - feed_start, byte_text(msg))),
                Op::Directive(d) => render_fs_directive(*d, &record, &mut dst)?,
            }
        }
    } else {
        let record: FileRecord = parse_config(line)?;
        match plan {
            Plan::DefaultFile => render_default(&record, &mut dst)?,
            Plan::Format(ops) => {
                for op in ops {
                    match op {
                        Op::Literal(bytes) => dst.push_bytes(bytes)?,
                        Op::Warning(msg) => {
                            warnings.push((dst.out.len() - feed_start, byte_text(msg)));
                        }
                        Op::Directive(d) => render_file_directive(*d, &record, &mut dst)?,
                    }
                }
            }
        }
    }
    if !printf {
        dst.push_bytes(b"\n")?;
    }
    Ok(())
}

impl Stream for StatFormatter {
    fn feed(&mut self, input: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        if input.is_empty() {
            return Ok(());
        }
        if self.buf.len().saturating_add(input.len()) > MAX_HELD {
            return Err(StreamError::new(EXHAUSTED));
        }
        records::append(&mut self.buf, input).map_err(|_| StreamError::new(EXHAUSTED))?;
        if memchr::memchr(b'\n', &self.buf[self.searched..]).is_none() {
            self.searched = self.buf.len();
            return Ok(());
        }
        self.last_warnings.clear();
        let feed_start = out.len();
        let (limit, batch_limit) = self.limits();
        let mut consumed = 0;
        while let Some(rel) = memchr::memchr(b'\n', &self.buf[self.searched..]) {
            let end = self.searched + rel;
            render_line(
                &self.plan,
                self.printf,
                self.file_system,
                limit,
                batch_limit,
                &self.buf[consumed..end],
                feed_start,
                out,
                &mut self.last_warnings,
            )?;
            consumed = end + 1;
            self.searched = consumed;
        }
        if let Some(room) = self.memory_room {
            self.memory_room = Some(room.saturating_sub(out.len() - feed_start));
        }
        self.buf.drain(..consumed);
        self.searched = self.buf.len();
        release_capacity(&mut self.buf);
        Ok(())
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if !self.buf.is_empty() {
            self.last_warnings.clear();
            let feed_start = out.len();
            let (limit, batch_limit) = self.limits();
            let line = std::mem::take(&mut self.buf);
            self.searched = 0;
            render_line(
                &self.plan,
                self.printf,
                self.file_system,
                limit,
                batch_limit,
                &line,
                feed_start,
                out,
                &mut self.last_warnings,
            )?;
            if let Some(room) = self.memory_room {
                self.memory_room = Some(room.saturating_sub(out.len() - feed_start));
            }
            release_capacity(&mut self.buf);
        }
        Ok(())
    }

    fn metadata(&self, out: &mut Vec<u8>) {
        let n = self.needs;
        let _ = write!(
            out,
            "{{\"needs\":{{\"warnings\":{},\"times\":{},\"mode\":{},\"identity\":{},\"device\":{},\"link\":{}}},\"warnings\":[",
            n.warnings, n.times, n.mode, n.identity, n.device, n.link
        );
        for (i, (at, msg)) in self.last_warnings.iter().enumerate() {
            if i > 0 {
                out.push(b',');
            }
            let _ = write!(out, "[{at},");
            serde_json::to_writer(&mut *out, msg).expect("serialize stat warning");
            out.push(b']');
        }
        out.extend_from_slice(b"]}");
    }
}

struct Output<'a> {
    out: &'a mut Vec<u8>,
    start: usize,
    feed_start: usize,
    limit: usize,
    batch_limit: Option<usize>,
}

impl Output<'_> {
    fn reserve(&mut self, extra: usize) -> Result<(), StreamError> {
        if (self.out.len() - self.start).saturating_add(extra) > self.limit {
            return Err(StreamError::new(EXHAUSTED));
        }
        if let Some(batch_limit) = self.batch_limit
            && (self.out.len() - self.feed_start).saturating_add(extra) > batch_limit
        {
            return Err(StreamError::new(EXHAUSTED));
        }
        #[cfg(test)]
        let before = self.out.capacity();
        if self.out.try_reserve(extra).is_err() && self.out.try_reserve_exact(extra).is_err() {
            return Err(StreamError::new(EXHAUSTED));
        }
        #[cfg(test)]
        if self.out.capacity() != before {
            TEST_CAP_GROWS.set(TEST_CAP_GROWS.get() + 1);
        }
        Ok(())
    }

    fn push_bytes(&mut self, bytes: &[u8]) -> Result<(), StreamError> {
        if bytes.is_empty() {
            return Ok(());
        }
        self.reserve(bytes.len())?;
        self.out.extend_from_slice(bytes);
        Ok(())
    }

    fn push_repeat(&mut self, byte: u8, count: usize) -> Result<(), StreamError> {
        if count == 0 {
            return Ok(());
        }
        self.reserve(count)?;
        self.out.resize(self.out.len() + count, byte);
        Ok(())
    }
}

fn fmt_u64(mut n: u64, radix: u8, buf: &mut [u8; 32]) -> &[u8] {
    let mut i = buf.len();
    loop {
        i -= 1;
        let d = (n % u64::from(radix)) as u8;
        buf[i] = if d < 10 { b'0' + d } else { b'a' + (d - 10) };
        n /= u64::from(radix);
        if n == 0 {
            return &buf[i..];
        }
    }
}

fn fmt_i128(n: i128, buf: &mut [u8; 48]) -> &[u8] {
    let neg = n < 0;
    let mut mag = n.unsigned_abs();
    let mut i = buf.len();
    loop {
        i -= 1;
        buf[i] = b'0' + (mag % 10) as u8;
        mag /= 10;
        if mag == 0 {
            break;
        }
    }
    if neg {
        i -= 1;
        buf[i] = b'-';
    }
    &buf[i..]
}

fn next_char_len(bytes: &[u8]) -> usize {
    if bytes.is_empty() {
        return 0;
    }
    match std::str::from_utf8(&bytes[..bytes.len().min(4)]) {
        Ok(s) => s.chars().next().map_or(1, char::len_utf8),
        Err(err) if err.valid_up_to() > 0 => std::str::from_utf8(&bytes[..err.valid_up_to()])
            .unwrap()
            .chars()
            .next()
            .map_or(1, char::len_utf8),
        Err(_) => 1,
    }
}

fn push_lit(ops: &mut Vec<Op>, bytes: &[u8]) {
    if bytes.is_empty() {
        return;
    }
    if let Some(Op::Literal(last)) = ops.last_mut() {
        last.extend_from_slice(bytes);
    } else {
        ops.push(Op::Literal(bytes.to_vec()));
    }
}

fn parse_field_spec(digits: &[u8]) -> FieldSpec {
    let Some(pos) = digits.iter().position(|&b| b != b'0') else {
        return FieldSpec::Value(0);
    };
    let trimmed = &digits[pos..];
    if trimmed.len() > 10 {
        return FieldSpec::Overflow;
    }
    let mut value: u64 = 0;
    for &b in trimmed {
        value = value * 10 + u64::from(b - b'0');
    }
    if value > u64::from(FIELD_MAX) {
        FieldSpec::Overflow
    } else {
        FieldSpec::Value(value as u32)
    }
}

fn hex_digit(b: u8) -> u8 {
    match b {
        b'0'..=b'9' => b - b'0',
        b'a'..=b'f' => b - b'a' + 10,
        _ => b - b'A' + 10,
    }
}

fn parse_escape(fmt: &[u8], start: usize, ops: &mut Vec<Op>, needs: &mut Needs) -> usize {
    let cursor = start + 1;
    if cursor == fmt.len() {
        needs.warnings = true;
        ops.push(Op::Warning(
            b"stat: warning: backslash at end of format\n".to_vec(),
        ));
        push_lit(ops, b"\\");
        return cursor;
    }
    let b = fmt[cursor];
    if (b'0'..=b'7').contains(&b) {
        let mut end = cursor;
        let mut val: u32 = 0;
        while end < fmt.len() && end - cursor < 3 && (b'0'..=b'7').contains(&fmt[end]) {
            val = val * 8 + u32::from(fmt[end] - b'0');
            end += 1;
        }
        push_lit(ops, &[(val & 0xff) as u8]);
        return end;
    }
    if b == b'x' && cursor + 1 < fmt.len() && fmt[cursor + 1].is_ascii_hexdigit() {
        let mut end = cursor + 1;
        let mut val: u8 = 0;
        while end < fmt.len() && end - cursor < 3 && fmt[end].is_ascii_hexdigit() {
            val = val * 16 + hex_digit(fmt[end]);
            end += 1;
        }
        push_lit(ops, &[val]);
        return end;
    }
    let named = match b {
        b'a' => Some(7u8),
        b'b' => Some(8),
        b'e' => Some(27),
        b'f' => Some(12),
        b'n' => Some(10),
        b'r' => Some(13),
        b't' => Some(9),
        b'v' => Some(11),
        b'"' => Some(34),
        b'\\' => Some(92),
        _ => None,
    };
    if let Some(byte) = named {
        push_lit(ops, &[byte]);
        return cursor + 1;
    }
    let len = next_char_len(&fmt[cursor..]);
    let ch = &fmt[cursor..cursor + len];
    needs.warnings = true;
    let mut msg = Vec::with_capacity(39 + ch.len());
    msg.extend_from_slice(b"stat: warning: unrecognized escape '\\");
    msg.extend_from_slice(ch);
    msg.extend_from_slice(b"'\n");
    ops.push(Op::Warning(msg));
    push_lit(ops, ch);
    cursor + len
}

fn mark_file_needs(spec: [u8; 2], needs: &mut Needs) {
    match spec {
        [b'N', 0] => needs.link = true,
        [b'a' | b'A' | b'f', 0] => needs.mode = true,
        [b'u' | b'U' | b'g' | b'G', 0] => needs.identity = true,
        [b'x' | b'X' | b'y' | b'Y' | b'z' | b'Z' | b'w' | b'W', 0] => needs.times = true,
        [b'd' | b'D' | b't' | b'T' | b'r' | b'R', 0] | [b'H' | b'L', b'd' | b'r'] => {
            needs.device = true;
        }
        _ => {}
    }
}

fn parse_directive(
    fmt: &[u8],
    start: usize,
    file_system: bool,
    needs: &mut Needs,
) -> Option<(Directive, usize)> {
    let mut cursor = start + 1;
    let mut flags = Flags {
        minus: false,
        zero: false,
        hash: false,
        has_any: false,
    };
    while cursor < fmt.len() {
        match fmt[cursor] {
            b'-' => {
                flags.minus = true;
                flags.has_any = true;
            }
            b'0' => {
                flags.zero = true;
                flags.has_any = true;
            }
            b'#' => {
                flags.hash = true;
                flags.has_any = true;
            }
            b'\'' | b'+' | b' ' | b'I' => flags.has_any = true,
            _ => break,
        }
        cursor += 1;
    }

    let width_start = cursor;
    while cursor < fmt.len() && fmt[cursor].is_ascii_digit() {
        cursor += 1;
    }
    let width = (cursor > width_start).then(|| parse_field_spec(&fmt[width_start..cursor]));

    let precision = if cursor < fmt.len() && fmt[cursor] == b'.' {
        cursor += 1;
        let prec_start = cursor;
        while cursor < fmt.len() && fmt[cursor].is_ascii_digit() {
            cursor += 1;
        }
        Some(parse_field_spec(&fmt[prec_start..cursor]))
    } else {
        None
    };

    if cursor >= fmt.len() {
        return None;
    }
    let char_len = next_char_len(&fmt[cursor..]);
    let first = &fmt[cursor..cursor + char_len];
    cursor += char_len;
    let spec = if first.len() != 1 {
        UNKNOWN_SPEC
    } else if !file_system
        && matches!(first[0], b'H' | b'L')
        && let Some(&next @ (b'd' | b'r')) = fmt.get(cursor)
    {
        cursor += 1;
        let s = [first[0], next];
        mark_file_needs(s, needs);
        s
    } else {
        let s = [first[0], 0];
        if !file_system {
            mark_file_needs(s, needs);
        }
        s
    };
    Some((
        Directive {
            flags,
            width,
            precision,
            spec,
        },
        cursor,
    ))
}

fn compile_format(fmt: &[u8], printf: bool, file_system: bool) -> (Vec<Op>, Needs) {
    let mut ops = Vec::new();
    let mut needs = Needs::default();
    let mut cursor = 0;
    let mut pct = memchr::memchr(b'%', fmt);
    let mut slash = printf.then(|| memchr::memchr(b'\\', fmt)).flatten();
    while cursor < fmt.len() {
        if let Some(p) = pct
            && p < cursor
        {
            pct = memchr::memchr(b'%', &fmt[cursor..]).map(|i| cursor + i);
        }
        if let Some(s) = slash
            && s < cursor
        {
            slash = memchr::memchr(b'\\', &fmt[cursor..]).map(|i| cursor + i);
        }
        if let Some(at) = slash
            && pct.is_none_or(|p| at < p)
        {
            push_lit(&mut ops, &fmt[cursor..at]);
            cursor = parse_escape(fmt, at, &mut ops, &mut needs);
            continue;
        }
        let Some(at) = pct else {
            push_lit(&mut ops, &fmt[cursor..]);
            break;
        };
        push_lit(&mut ops, &fmt[cursor..at]);
        if let Some((directive, end)) = parse_directive(fmt, at, file_system, &mut needs) {
            ops.push(Op::Directive(directive));
            cursor = end;
        } else {
            push_lit(&mut ops, b"%");
            cursor = at + 1;
        }
    }
    (ops, needs)
}

fn type_label(record: &FileRecord) -> &'static [u8] {
    match record.kind {
        FileKind::Directory => b"directory",
        FileKind::Symlink => b"symbolic link",
        FileKind::CharDevice => b"character special file",
        FileKind::Fifo => b"fifo",
        FileKind::File => {
            if record.size == Some(0) {
                b"regular empty file"
            } else {
                b"regular file"
            }
        }
    }
}

fn device_halves(dev: u64) -> (u64, u64) {
    (
        ((dev >> 8) & 0xfff) | ((dev >> 32) & 0xffff_f000),
        (dev & 0xff) | ((dev >> 12) & 0xffff_ff00),
    )
}

fn format_utc_time(stamp: Option<(i64, u32)>, out: &mut Vec<u8>) -> Result<(), StreamError> {
    let Some((epoch, nanos)) = stamp else {
        out.push(b'-');
        return Ok(());
    };
    Strftime::utc(epoch, nanos)?.render(b"%Y-%m-%d %H:%M:%S", out)?;
    let _ = write!(out, ".{nanos:09} +0000");
    Ok(())
}

fn unwrap_bounds(d: Directive) -> Option<(Option<u32>, Option<u32>)> {
    let w = match d.width {
        Some(FieldSpec::Overflow) => return None,
        Some(FieldSpec::Value(n)) => Some(n),
        None => None,
    };
    let p = match d.precision {
        Some(FieldSpec::Overflow) => return None,
        Some(FieldSpec::Value(n)) => Some(n),
        None => None,
    };
    Some((w, p))
}

fn apply_flags(
    raw: &[u8],
    flags: Flags,
    width: Option<u32>,
    precision: Option<u32>,
    text: bool,
    dst: &mut Output<'_>,
) -> Result<(), StreamError> {
    let is_placeholder = raw == b"-" || raw == b"?";
    let slice = match (precision, text) {
        (Some(prec), true) => &raw[..(prec as usize).min(raw.len())],
        _ => raw,
    };
    let pad = (width.unwrap_or(0) as usize).saturating_sub(slice.len());
    if pad == 0 {
        return dst.push_bytes(slice);
    }
    if slice.len().saturating_add(pad) > dst.limit {
        return Err(StreamError::new(EXHAUSTED));
    }
    if flags.minus {
        dst.push_bytes(slice)?;
        dst.push_repeat(b' ', pad)
    } else if flags.zero && !is_placeholder {
        dst.push_repeat(b'0', pad)?;
        dst.push_bytes(slice)
    } else {
        dst.push_repeat(b' ', pad)?;
        dst.push_bytes(slice)
    }
}

fn apply_id_precision(
    raw: &[u8],
    mut flags: Flags,
    width: Option<u32>,
    precision: Option<u32>,
    dst: &mut Output<'_>,
) -> Result<(), StreamError> {
    if let Some(prec) = precision
        && !raw.is_empty()
        && raw.iter().all(u8::is_ascii_digit)
    {
        let digits = prec as usize;
        if digits > dst.limit {
            return Err(StreamError::new(EXHAUSTED));
        }
        flags.zero = false;
        if raw == b"0" && digits == 0 {
            return apply_flags(b"", flags, width, None, false, dst);
        }
        if digits > raw.len() {
            let mut padded = Vec::new();
            padded
                .try_reserve_exact(digits)
                .map_err(|_| StreamError::new(EXHAUSTED))?;
            padded.resize(digits - raw.len(), b'0');
            padded.extend_from_slice(raw);
            return apply_flags(&padded, flags, width, None, false, dst);
        }
    }
    apply_flags(raw, flags, width, precision, false, dst)
}

fn render_file_directive(
    d: Directive,
    r: &FileRecord,
    dst: &mut Output<'_>,
) -> Result<(), StreamError> {
    let known = match d.spec {
        [b, 0] => b"%nNsFaAfuUgGxXyYzZwWBbohdDtTrRimC".contains(&b),
        [b'H' | b'L', b'd' | b'r'] => true,
        _ => false,
    };
    if !known {
        return dst.push_bytes(b"?");
    }
    let Some((width, precision)) = unwrap_bounds(d) else {
        return Ok(());
    };
    if d.spec == [b'N', 0] {
        let bare = !d.flags.has_any && width.is_none() && precision.is_none();
        let target = (r.kind == FileKind::Symlink)
            .then(|| r.link_target.as_deref().filter(|t| !t.is_empty()))
            .flatten();
        if bare {
            dst.push_bytes(&shell_c_always(&r.name))?;
            if let Some(t) = target {
                dst.push_bytes(b" -> ")?;
                dst.push_bytes(&shell_c_always(t))?;
            }
        } else {
            apply_flags(&r.name, d.flags, width, precision, true, dst)?;
            if let Some(t) = target {
                dst.push_bytes(b" -> ")?;
                apply_flags(t, d.flags, width, precision, true, dst)?;
            }
        }
        return Ok(());
    }

    let mut ubuf = [0u8; 32];
    let mut ibuf = [0u8; 48];
    let mut tbuf = Vec::new();
    let raw: &[u8] = match d.spec {
        [b'%', 0] => b"%",
        [b'n', 0] => &r.name,
        [b's', 0] => r.size.map_or(&b"-"[..], |n| fmt_u64(n, 10, &mut ubuf)),
        [b'F', 0] => type_label(r),
        [b'a', 0] => {
            let s = fmt_u64(u64::from(r.posix_mode & 0o7777), 8, &mut ubuf);
            if d.flags.hash && !s.starts_with(b"0") {
                let start = 32 - s.len() - 1;
                ubuf[start] = b'0';
                &ubuf[start..]
            } else {
                s
            }
        }
        [b'A', 0] => r.mode_str.as_deref().unwrap_or("----------").as_bytes(),
        [b'f', 0] => fmt_u64(u64::from(r.posix_mode), 16, &mut ubuf),
        [b'u', 0] => {
            let raw = r.uid.as_deref().unwrap_or(b"?");
            return apply_id_precision(raw, d.flags, width, precision, dst);
        }
        [b'U', 0] => r.owner.as_deref().unwrap_or(b"UNKNOWN"),
        [b'g', 0] => {
            let raw = r.gid.as_deref().unwrap_or(b"?");
            return apply_id_precision(raw, d.flags, width, precision, dst);
        }
        [b'G', 0] => r.group.as_deref().unwrap_or(b"UNKNOWN"),
        [b'x' | b'y' | b'z' | b'w', 0] => {
            let stamp = match d.spec[0] {
                b'x' => r.atime,
                b'y' => r.mtime,
                b'z' => r.ctime,
                _ => r.birthtime,
            };
            format_utc_time(stamp, &mut tbuf)?;
            &tbuf
        }
        [b'X' | b'Y' | b'Z' | b'W', 0] => {
            let stamp = match d.spec[0] {
                b'X' => r.atime,
                b'Y' => r.mtime,
                b'Z' => r.ctime,
                _ => r.birthtime,
            };
            fmt_i128(i128::from(stamp.map_or(0, |(e, _)| e)), &mut ibuf)
        }
        [b'B', 0] => BLOCK_UNIT,
        [b'b', 0] => r.blocks.map_or(&b"?"[..], |b| fmt_u64(b, 10, &mut ubuf)),
        [b'o', 0] => BLKSIZE,
        [b'h', 0] => fmt_u64(r.nlink, 10, &mut ubuf),
        [b'd', 0] => r.dev.map_or(&b"?"[..], |v| fmt_u64(v, 10, &mut ubuf)),
        [b'D', 0] => r.dev.map_or(&b"?"[..], |v| fmt_u64(v, 16, &mut ubuf)),
        [b'H', b'd'] => r
            .dev
            .map_or(&b"?"[..], |v| fmt_u64(device_halves(v).0, 10, &mut ubuf)),
        [b'L', b'd'] => r
            .dev
            .map_or(&b"?"[..], |v| fmt_u64(device_halves(v).1, 10, &mut ubuf)),
        [b't', 0] => fmt_u64(r.rdev.map_or(0, |(maj, _)| maj), 16, &mut ubuf),
        [b'T', 0] => fmt_u64(r.rdev.map_or(0, |(_, min)| min), 16, &mut ubuf),
        [b'r', 0] => fmt_u64(
            r.rdev.map_or(0, |(maj, min)| (maj << 8) | min),
            10,
            &mut ubuf,
        ),
        [b'R', 0] => fmt_u64(
            r.rdev.map_or(0, |(maj, min)| (maj << 8) | min),
            16,
            &mut ubuf,
        ),
        [b'H', b'r'] => fmt_u64(r.rdev.map_or(0, |(maj, _)| maj), 10, &mut ubuf),
        [b'L', b'r'] => fmt_u64(r.rdev.map_or(0, |(_, min)| min), 10, &mut ubuf),
        [b'i' | b'm' | b'C', 0] => b"?",
        _ => unreachable!(),
    };
    let is_str = matches!(d.spec, [b'n' | b'F' | b'U' | b'G', 0]);
    apply_flags(raw, d.flags, width, precision, is_str, dst)
}

fn parse_i128_opt(text: Option<&str>) -> Result<Option<i128>, StreamError> {
    text.map(|s| {
        let bytes = s.as_bytes();
        let (neg, digits) = match bytes.first() {
            Some(b'-') => (true, &bytes[1..]),
            Some(b'+') => (false, &bytes[1..]),
            _ => (false, bytes),
        };
        if digits.is_empty() {
            return Err(StreamError::new(
                "bad stream config: invalid filesystem count",
            ));
        }
        let mut acc: i128 = 0;
        for &b in digits {
            if !b.is_ascii_digit() {
                return Err(StreamError::new(
                    "bad stream config: invalid filesystem count",
                ));
            }
            let d = i128::from(b - b'0');
            acc = acc
                .checked_mul(10)
                .and_then(|v| {
                    if neg {
                        v.checked_sub(d)
                    } else {
                        v.checked_add(d)
                    }
                })
                .ok_or_else(|| StreamError::new("bad stream config: invalid filesystem count"))?;
        }
        Ok(acc)
    })
    .transpose()
}

fn fs_blocks(nbytes: Option<i128>, buf: &mut [u8; 48]) -> Result<&[u8], StreamError> {
    let Some(n) = nbytes else {
        return Ok(b"-");
    };
    let shifted = n
        .checked_add(FS_BLOCK - 1)
        .ok_or_else(|| StreamError::new("stat: filesystem count overflow"))?;
    Ok(fmt_i128(shifted >> 10, buf))
}

fn render_fs_directive(
    d: Directive,
    r: &FsRecord,
    dst: &mut Output<'_>,
) -> Result<(), StreamError> {
    if d.spec[1] != 0 || !b"%nTSbfacdilts".contains(&d.spec[0]) {
        return dst.push_bytes(b"?");
    }
    let Some((width, precision)) = unwrap_bounds(d) else {
        return Ok(());
    };
    let mut ibuf = [0u8; 48];
    let raw: &[u8] = match d.spec[0] {
        b'%' => b"%",
        b'n' => &r.name,
        b'T' => &r.kind,
        b'S' => FS_BLOCK_TEXT,
        b'i' | b'l' | b's' | b't' => b"?",
        _ if !r.quota => b"-",
        b'b' => fs_blocks(parse_i128_opt(r.total.as_deref())?, &mut ibuf)?,
        b'a' => fs_blocks(parse_i128_opt(r.available.as_deref())?, &mut ibuf)?,
        b'f' => match (
            parse_i128_opt(r.total.as_deref())?,
            parse_i128_opt(r.used.as_deref())?,
        ) {
            (Some(t), Some(u)) => {
                let free = t
                    .checked_sub(u)
                    .ok_or_else(|| StreamError::new("stat: filesystem count overflow"))?;
                fs_blocks(Some(free), &mut ibuf)?
            }
            _ => b"-",
        },
        b'c' => match parse_i128_opt(r.inodes.as_deref())? {
            Some(n) => fmt_i128(n, &mut ibuf),
            None => b"-",
        },
        b'd' => match (
            parse_i128_opt(r.inodes.as_deref())?,
            parse_i128_opt(r.inodes_used.as_deref())?,
        ) {
            (Some(t), Some(u)) => {
                let free = t
                    .checked_sub(u)
                    .ok_or_else(|| StreamError::new("stat: filesystem count overflow"))?;
                fmt_i128(free, &mut ibuf)
            }
            _ => b"-",
        },
        _ => unreachable!(),
    };
    let is_str = matches!(d.spec[0], b'n' | b'T');
    apply_flags(raw, d.flags, width, precision, is_str, dst)
}

fn render_default(r: &FileRecord, dst: &mut Output<'_>) -> Result<(), StreamError> {
    let left = Flags {
        minus: true,
        zero: false,
        hash: false,
        has_any: true,
    };
    let right = Flags {
        minus: false,
        zero: false,
        hash: false,
        has_any: false,
    };
    let zero_pad = Flags {
        minus: false,
        zero: true,
        hash: false,
        has_any: true,
    };
    let mut ubuf = [0u8; 32];

    dst.push_bytes(b"  File: ")?;
    dst.push_bytes(&r.name)?;
    if r.kind == FileKind::Symlink
        && let Some(target) = r.link_target.as_deref().filter(|t| !t.is_empty())
    {
        dst.push_bytes(b" -> ")?;
        dst.push_bytes(target)?;
    }

    dst.push_bytes(b"\n  Size: ")?;
    let size = r.size.map_or(&b"-"[..], |n| fmt_u64(n, 10, &mut ubuf));
    apply_flags(size, left, Some(10), None, false, dst)?;
    dst.push_bytes(b"\tBlocks: ")?;
    let blocks = r.blocks.map_or(&b"?"[..], |b| fmt_u64(b, 10, &mut ubuf));
    apply_flags(blocks, left, Some(10), None, false, dst)?;
    dst.push_bytes(b" IO Block: ")?;
    apply_flags(BLKSIZE, left, Some(6), None, false, dst)?;
    dst.push_bytes(b" ")?;
    dst.push_bytes(type_label(r))?;

    dst.push_bytes(b"\nDevice: ")?;
    match r.dev {
        Some(dev) => {
            let (maj, min) = device_halves(dev);
            dst.push_bytes(fmt_u64(maj, 10, &mut ubuf))?;
            dst.push_bytes(b",")?;
            dst.push_bytes(fmt_u64(min, 10, &mut ubuf))?;
        }
        None => dst.push_bytes(b"?")?,
    }
    dst.push_bytes(b"\tInode: ?           Links: ")?;
    let links = fmt_u64(r.nlink, 10, &mut ubuf);
    if r.kind == FileKind::CharDevice {
        apply_flags(links, left, Some(5), None, false, dst)?;
        let (maj, min) = r.rdev.unwrap_or((0, 0));
        dst.push_bytes(b" Device type: ")?;
        dst.push_bytes(fmt_u64(maj, 10, &mut ubuf))?;
        dst.push_bytes(b",")?;
        dst.push_bytes(fmt_u64(min, 10, &mut ubuf))?;
    } else {
        dst.push_bytes(links)?;
    }

    dst.push_bytes(b"\nAccess: (")?;
    let mode_oct = fmt_u64(u64::from(r.posix_mode & 0o7777), 8, &mut ubuf);
    apply_flags(mode_oct, zero_pad, Some(4), None, false, dst)?;
    dst.push_bytes(b"/")?;
    dst.push_bytes(r.mode_str.as_deref().unwrap_or("----------").as_bytes())?;
    dst.push_bytes(b")  Uid: (")?;
    apply_flags(
        r.uid.as_deref().unwrap_or(b"?"),
        right,
        Some(5),
        None,
        false,
        dst,
    )?;
    dst.push_bytes(b"/")?;
    apply_flags(
        r.owner.as_deref().unwrap_or(b"UNKNOWN"),
        right,
        Some(8),
        None,
        true,
        dst,
    )?;
    dst.push_bytes(b")   Gid: (")?;
    apply_flags(
        r.gid.as_deref().unwrap_or(b"?"),
        right,
        Some(5),
        None,
        false,
        dst,
    )?;
    dst.push_bytes(b"/")?;
    apply_flags(
        r.group.as_deref().unwrap_or(b"UNKNOWN"),
        right,
        Some(8),
        None,
        true,
        dst,
    )?;

    let mut tbuf = Vec::with_capacity(35);
    for (label, stamp) in [
        (&b")\nAccess: "[..], r.atime),
        (&b"\nModify: "[..], r.mtime),
        (&b"\nChange: "[..], r.ctime),
        (&b"\n Birth: "[..], r.birthtime),
    ] {
        dst.push_bytes(label)?;
        tbuf.clear();
        format_utc_time(stamp, &mut tbuf)?;
        dst.push_bytes(&tbuf)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn open_stat(config: Value) -> Box<dyn Stream> {
        open(&serde_json::to_vec(&config).unwrap()).unwrap()
    }

    fn feed_json(stream: &mut Box<dyn Stream>, record: Value) -> Vec<u8> {
        let mut line = serde_json::to_vec(&record).unwrap();
        line.push(b'\n');
        let mut out = Vec::new();
        stream.feed(&line, &mut out).unwrap();
        out
    }

    fn read_meta(stream: &dyn Stream) -> Value {
        let mut out = Vec::new();
        stream.metadata(&mut out);
        serde_json::from_slice(&out).unwrap()
    }

    #[test]
    fn printf_escapes_and_multibyte_warning_offsets() {
        let mut stream = open_stat(json!({
            "format": byte_text("é%n\\q\\101\\x42\\0\\n\\".as_bytes()),
            "printf": true,
            "file_system": false,
        }));
        let meta = read_meta(&*stream);
        assert_eq!(meta["needs"]["warnings"], true);
        assert_eq!(meta["needs"]["times"], false);

        let rendered = feed_json(&mut stream, json!({"name": "a", "size": 42}));
        assert_eq!(
            rendered,
            "éa"
                .as_bytes()
                .iter()
                .copied()
                .chain(*b"qAB\0\n\\")
                .collect::<Vec<u8>>()
        );

        let meta = read_meta(&*stream);
        let warnings = meta["warnings"].as_array().unwrap();
        assert_eq!(warnings.len(), 2);
        assert_eq!(warnings[0][0], 3);
        assert_eq!(warnings[0][1], "stat: warning: unrecognized escape '\\q'\n");
        assert_eq!(warnings[1][0], 8);
        assert_eq!(
            warnings[1][1],
            "stat: warning: backslash at end of format\n"
        );
    }

    #[test]
    fn batched_records_report_exact_warning_offsets() {
        let mut stream = open_stat(json!({
            "format": byte_text("é%n\\q\n".as_bytes()),
            "printf": true,
            "file_system": false,
        }));
        let mut batch = serde_json::to_vec(&json!({"name": "a"})).unwrap();
        batch.push(b'\n');
        batch.extend_from_slice(&serde_json::to_vec(&json!({"name": "bbb"})).unwrap());
        batch.push(b'\n');
        let mut out = Vec::new();
        stream.feed(&batch, &mut out).unwrap();
        assert_eq!(out, "éaq\nébbbq\n".as_bytes());
        let meta = read_meta(&*stream);
        let warnings = meta["warnings"].as_array().unwrap();
        assert_eq!(warnings.len(), 2);
        assert_eq!(warnings[0][0], 3);
        assert_eq!(warnings[1][0], 10);
    }

    #[test]
    fn partial_chunk_feed_preserves_warnings_until_newline() {
        let mut stream = open_stat(json!({
            "format": "%n\\q",
            "printf": true,
            "file_system": false,
        }));
        assert_eq!(feed_json(&mut stream, json!({"name": "seed"})), b"seedq");
        let seed_warnings = read_meta(&*stream)["warnings"].as_array().unwrap().clone();
        assert_eq!(seed_warnings.len(), 1);
        assert_eq!(seed_warnings[0][0], 4);

        let mut line = serde_json::to_vec(&json!({"name": "hello"})).unwrap();
        line.push(b'\n');
        let split = line.len() / 2;
        let mut out1 = Vec::new();
        stream.feed(&line[..split], &mut out1).unwrap();
        assert!(out1.is_empty());
        let preserved = read_meta(&*stream)["warnings"].as_array().unwrap().clone();
        assert_eq!(preserved.len(), 1);
        assert_eq!(preserved[0][0], 4);

        let mut out2 = Vec::new();
        stream.feed(&line[split..], &mut out2).unwrap();
        assert_eq!(out2, b"helloq");
        let warnings = read_meta(&*stream)["warnings"].as_array().unwrap().clone();
        assert_eq!(warnings.len(), 1);
        assert_eq!(warnings[0][0], 5);
    }

    #[test]
    fn default_layout_exact_inode_spacing_and_char_device() {
        let mut stream = open_stat(json!({
            "format": null,
            "printf": false,
            "file_system": false,
        }));
        let rendered = feed_json(
            &mut stream,
            json!({
                "name": "null",
                "kind": "char_device",
                "size": 0,
                "blocks": 0,
                "nlink": 1,
                "posix_mode": 0o020666,
                "mode_str": "crw-rw-rw-",
                "uid": "0",
                "owner": "root",
                "gid": "0",
                "group": "root",
                "atime": [0, 0],
                "mtime": [0, 0],
                "ctime": [0, 0],
                "birthtime": null,
                "dev": 5,
                "rdev": [1, 3],
            }),
        );
        let expected = concat!(
            "  File: null\n",
            "  Size: 0         \tBlocks: 0          IO Block: 4096   character special file\n",
            "Device: 0,5\tInode: ?           Links: 1     Device type: 1,3\n",
            "Access: (0666/crw-rw-rw-)  Uid: (    0/    root)   Gid: (    0/    root)\n",
            "Access: 1970-01-01 00:00:00.000000000 +0000\n",
            "Modify: 1970-01-01 00:00:00.000000000 +0000\n",
            "Change: 1970-01-01 00:00:00.000000000 +0000\n",
            " Birth: -\n",
        );
        assert_eq!(std::str::from_utf8(&rendered).unwrap(), expected);
    }

    #[test]
    fn large_i128_fs_counts_and_overflow() {
        let mut stream = open_stat(json!({
            "format": "%b %f %a %c %d [%.2147483648b] [%#a]",
            "printf": false,
            "file_system": true,
        }));
        let rendered = feed_json(
            &mut stream,
            json!({
                "name": "/m",
                "kind": "ram",
                "quota": true,
                "total": "75557863725914323419136",
                "used": "1024",
                "available": "18446744073709551616",
                "inodes": "18446744073709551616",
                "inodes_used": "1",
            }),
        );
        assert_eq!(
            std::str::from_utf8(&rendered).unwrap(),
            "73786976294838206464 73786976294838206463 18014398509481984 18446744073709551616 18446744073709551615 [] [18014398509481984]\n"
        );

        let mut overflow_line = serde_json::to_vec(&json!({
            "name": "/m",
            "kind": "ram",
            "quota": true,
            "total": i128::MAX.to_string(),
        }))
        .unwrap();
        overflow_line.push(b'\n');
        let mut out = Vec::new();
        let err = stream.feed(&overflow_line, &mut out).unwrap_err();
        assert_eq!(err.message, "stat: filesystem count overflow");
    }

    #[test]
    fn non_bmp_directives_and_escapes() {
        let mut stream = open_stat(json!({
            "format": byte_text("%😀|\\😀".as_bytes()),
            "printf": true,
            "file_system": false,
        }));
        let rendered = feed_json(&mut stream, json!({"name": "a"}));
        assert_eq!(std::str::from_utf8(&rendered).unwrap(), "?|😀");
        let meta = read_meta(&*stream);
        assert_eq!(
            meta["warnings"][0][1],
            byte_text("stat: warning: unrecognized escape '\\😀'\n".as_bytes())
        );
    }

    #[test]
    fn many_directives_grow_output_logarithmically() {
        let fmt = "%s%n".repeat(20_000);
        let mut stream = open_stat(json!({
            "format": fmt,
            "printf": false,
            "file_system": false,
        }));
        let mut line = serde_json::to_vec(&json!({"name": "a", "size": 42})).unwrap();
        line.push(b'\n');
        let mut out = Vec::new();
        TEST_CAP_GROWS.set(0);
        stream.feed(&line, &mut out).unwrap();
        let grows = TEST_CAP_GROWS.get();
        assert_eq!(out.len(), 20_000 * 3 + 1);
        assert!(
            grows <= 32,
            "expected O(log N) capacity growths, got {grows}"
        );
    }

    #[test]
    fn multi_field_refusal_at_field_room_and_memory_room() {
        TEST_FIELD_ROOM.set(Some(4096));
        let result = std::panic::catch_unwind(|| {
            let mut stream = open_stat(json!({
                "format": "%3000n%3000n",
                "printf": false,
                "file_system": false,
            }));
            let mut line = serde_json::to_vec(&json!({"name": "a"})).unwrap();
            line.push(b'\n');
            let mut out = Vec::new();
            let err = stream.feed(&line, &mut out).unwrap_err();
            assert_eq!(err.message, EXHAUSTED);
        });
        TEST_FIELD_ROOM.set(None);
        result.unwrap();

        let mut stream = open_stat(json!({
            "format": "%3000n%3000n",
            "printf": false,
            "file_system": false,
            "memory_room": 4096,
        }));
        let mut line = serde_json::to_vec(&json!({"name": "a"})).unwrap();
        line.push(b'\n');
        let mut out = Vec::new();
        let err = stream.feed(&line, &mut out).unwrap_err();
        assert_eq!(err.message, EXHAUSTED);
    }

    #[test]
    fn batch_output_bounds_uncapped_vs_capped_workspace() {
        // Without a workspace memory budget, two individually valid records
        // in one batch must not fail merely because their combined output
        // exceeds the single-record FIELD_ROOM ceiling.
        TEST_FIELD_ROOM.set(Some(4096));
        let uncapped = std::panic::catch_unwind(|| {
            let mut stream = open_stat(json!({
                "format": "%3000n",
                "printf": true,
                "file_system": false,
            }));
            let mut batch = serde_json::to_vec(&json!({"name": "a"})).unwrap();
            batch.push(b'\n');
            batch.extend_from_slice(&serde_json::to_vec(&json!({"name": "b"})).unwrap());
            batch.push(b'\n');
            let mut out = Vec::new();
            stream.feed(&batch, &mut out).unwrap();
            assert_eq!(out.len(), 6000);
        });
        TEST_FIELD_ROOM.set(None);
        uncapped.unwrap();

        // With a workspace memory budget, accumulated output across records in
        // a single batch and across consecutive batches must stay within room.
        let mut stream = open_stat(json!({
            "format": "%3000n",
            "printf": true,
            "file_system": false,
            "memory_room": 4096,
        }));
        let mut batch = serde_json::to_vec(&json!({"name": "a"})).unwrap();
        batch.push(b'\n');
        batch.extend_from_slice(&serde_json::to_vec(&json!({"name": "b"})).unwrap());
        batch.push(b'\n');
        let mut out = Vec::new();
        let err = stream.feed(&batch, &mut out).unwrap_err();
        assert_eq!(err.message, EXHAUSTED);

        let mut stream2 = open_stat(json!({
            "format": "%3000n",
            "printf": true,
            "file_system": false,
            "memory_room": 4096,
        }));
        let single = feed_json(&mut stream2, json!({"name": "a"}));
        assert_eq!(single.len(), 3000);
        let mut line = serde_json::to_vec(&json!({"name": "b"})).unwrap();
        line.push(b'\n');
        let mut out2 = Vec::new();
        let err2 = stream2.feed(&line, &mut out2).unwrap_err();
        assert_eq!(err2.message, EXHAUSTED);

        // When workspace memory_room exceeds FIELD_ROOM, the batch bound is
        // memory_room rather than FIELD_ROOM while each record still stays
        // within FIELD_ROOM.
        TEST_FIELD_ROOM.set(Some(4096));
        let large_room = std::panic::catch_unwind(|| {
            let mut stream = open_stat(json!({
                "format": "%3000n",
                "printf": true,
                "file_system": false,
                "memory_room": 8192,
            }));
            let mut batch = serde_json::to_vec(&json!({"name": "a"})).unwrap();
            batch.push(b'\n');
            batch.extend_from_slice(&serde_json::to_vec(&json!({"name": "b"})).unwrap());
            batch.push(b'\n');
            let mut out = Vec::new();
            stream.feed(&batch, &mut out).unwrap();
            assert_eq!(out.len(), 6000);
            let mut third = serde_json::to_vec(&json!({"name": "c"})).unwrap();
            third.push(b'\n');
            let mut out3 = Vec::new();
            let err3 = stream.feed(&third, &mut out3).unwrap_err();
            assert_eq!(err3.message, EXHAUSTED);
        });
        TEST_FIELD_ROOM.set(None);
        large_room.unwrap();
    }

    #[test]
    fn zero_memory_room_refuses_plain_and_default_output() {
        for fmt in [Value::Null, json!("%n")] {
            let mut stream = open_stat(json!({
                "format": fmt,
                "printf": false,
                "file_system": false,
                "memory_room": 0,
            }));
            let mut line = serde_json::to_vec(&json!({"name": "a"})).unwrap();
            line.push(b'\n');
            let mut out = Vec::new();
            let err = stream.feed(&line, &mut out).unwrap_err();
            assert_eq!(err.message, EXHAUSTED);
        }
    }

    #[test]
    fn input_buffer_respects_max_held() {
        let mut stream = open_stat(json!({
            "format": "%n",
            "printf": false,
            "file_system": false,
        }));
        let chunk = vec![b'a'; 1024 * 1024];
        let mut out = Vec::new();
        let mut failed = false;
        for _ in 0..((MAX_HELD / chunk.len()) + 2) {
            if let Err(err) = stream.feed(&chunk, &mut out) {
                assert_eq!(err.message, EXHAUSTED);
                failed = true;
                break;
            }
        }
        assert!(failed);
    }
}
