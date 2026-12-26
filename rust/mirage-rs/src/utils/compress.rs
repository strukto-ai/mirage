use flate2::{Compress, Compression, Crc, Decompress, FlushCompress, FlushDecompress, Status};
use serde::{Deserialize, Serialize};

use crate::{Stream, StreamError, constants::OUTPUT, latin1_bytes, parse_config};

pub(crate) mod bz2;
mod codec;
mod lzma;
mod xz;

use codec::{Failure, Notes, Pack, Report, Step, Unpack};

const INPUT: usize = 16 * 1024;
const EOF: &str = "\ngzip: {}: unexpected end of file";
const CORRUPT: &str = "\ngzip: {}: invalid compressed data--format violated";

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Format {
    Gzip,
    Bzip2,
    Xz,
    Lzma,
    Lzip,
    Raw,
    Auto,
}

/// xz's presets and filter options in the order typed, `[name, value]`
/// each: `preset` with its digit, `extreme`, and a filter with what
/// follows its `=`, one character per byte.
type Typed = Vec<(String, String)>;

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
enum Config {
    Encode {
        format: Format,
        #[serde(default = "default_level")]
        level: i32,
        #[serde(default, deserialize_with = "crate::latin1")]
        name: Vec<u8>,
        #[serde(default)]
        mtime: u32,
        #[serde(default)]
        typed: Option<Typed>,
        #[serde(default = "default_check")]
        check: xz::Check,
        #[serde(default = "default_threaded")]
        threaded: bool,
        #[serde(default)]
        verbosity: i32,
    },
    Describe {
        format: Format,
        #[serde(default = "default_level")]
        level: i32,
        #[serde(default)]
        typed: Option<Typed>,
        threads: u32,
        #[serde(default = "default_threaded")]
        threaded: bool,
        #[serde(default)]
        decode: bool,
    },
    Settle {
        format: Format,
        typed: Typed,
        #[serde(default = "default_threaded")]
        threaded: bool,
        used: bool,
    },
    List {
        #[serde(flatten)]
        mode: xz::Mode,
    },
    Decode {
        format: Format,
        #[serde(default)]
        test: bool,
        #[serde(default)]
        passthrough: bool,
        #[serde(default)]
        list: bool,
        #[serde(default = "default_level")]
        level: i32,
        #[serde(default)]
        typed: Option<Typed>,
        #[serde(default)]
        single_stream: bool,
        #[serde(default)]
        ignore_check: bool,
        #[serde(default)]
        verbosity: i32,
    },
}

fn default_level() -> i32 {
    -1
}

fn default_check() -> xz::Check {
    xz::Check::Crc64
}

fn default_threaded() -> bool {
    true
}

/// How xz lays `format` out, None for a format that is not xz's to
/// write.
fn container(format: Format, check: xz::Check, threaded: bool) -> Option<xz::Container> {
    match format {
        Format::Xz | Format::Auto => Some(xz::Container::Xz { check, threaded }),
        Format::Lzma => Some(xz::Container::Lzma),
        Format::Raw => Some(xz::Container::Raw),
        Format::Gzip | Format::Bzip2 | Format::Lzip => None,
    }
}

/// The rules a chain in `format` is held to; a format xz only reads has
/// those of the .xz it would otherwise write.
fn layout(format: Format, threaded: bool) -> xz::Layout {
    match format {
        Format::Lzma => xz::Layout::Lzma,
        Format::Raw => xz::Layout::Raw,
        _ => xz::Layout::Xz { threaded },
    }
}

/// The options tape a host sent, each value back as the bytes typed.
fn tape(typed: Typed) -> Result<Vec<(String, Vec<u8>)>, StreamError> {
    typed
        .into_iter()
        .map(|(name, value)| {
            latin1_bytes(&value)
                .map(|bytes| (name, bytes))
                .ok_or_else(|| StreamError::new("an xz option holds a character past U+00FF"))
        })
        .collect()
}

/// What xz's options settle for chains that code data in `layout`: the
/// tape's when the host sent one, else `level`'s preset. The host has
/// had xz's refusal by now, so one here is the host's mistake.
fn settled(
    layout: xz::Layout,
    level: i32,
    typed: Option<Typed>,
) -> Result<xz::Settled, StreamError> {
    if !(-1..=9).contains(&level) {
        return Err(StreamError::new("invalid compression level"));
    }
    let Some(typed) = typed else {
        let preset = if level < 0 { 6 } else { level as u32 };
        return Ok(xz::Settled::preset(preset, false, layout));
    };
    xz::settle(&tape(typed)?, layout, true).map_err(|lines| StreamError::new(lines.join("\n")))
}

pub fn open(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    match parse_config(config)? {
        Config::Encode {
            format,
            level,
            name,
            mtime,
            typed,
            check,
            threaded,
            verbosity,
        } => {
            if !(-1..=9).contains(&level) {
                return Err(StreamError::new("invalid compression level"));
            }
            Ok(match format {
                Format::Bzip2 => Box::new(Packer::new(bz2::Encoder::new(level, verbosity))),
                Format::Lzip => return Err(StreamError::new("lzip is decoded only")),
                Format::Gzip => Box::new(Encoder::new(level, name, mtime)),
                Format::Xz | Format::Auto | Format::Lzma | Format::Raw => {
                    let chain = settled(layout(format, threaded), level, typed)?;
                    let container = container(format, check, threaded)
                        .ok_or_else(|| StreamError::new("xz writes .xz, .lzma and raw"))?;
                    Box::new(Packer::new(xz::Encoder::new(&chain, container)?))
                }
            })
        }
        Config::Describe {
            format,
            level,
            typed,
            threads,
            threaded,
            decode,
        } => {
            let container = container(format, default_check(), threaded)
                .ok_or_else(|| StreamError::new("only xz describes its chain"))?;
            let chain = settled(layout(format, threaded), level, typed)?;
            let mut text = xz::describe(&chain, container, threads, decode).join("\n");
            text.push('\n');
            Ok(Box::new(Said {
                text: text.into_bytes(),
                said: false,
            }))
        }
        Config::Settle {
            format,
            typed,
            threaded,
            used,
        } => {
            let layout = layout(format, threaded);
            let told = match xz::read(&tape(typed)?, layout, used) {
                Err(lines) => serde_json::json!({ "refusal": lines }),
                Ok(chain) if chain.help => serde_json::json!({ "help": xz::listing() }),
                Ok(chain) => serde_json::json!({
                    "custom": chain.custom,
                    "warnings": chain.warnings(),
                    "unfit": used.then(|| chain.check(layout).err()).flatten(),
                }),
            };
            Ok(Box::new(Settling {
                told: told.to_string().into_bytes(),
            }))
        }
        Config::List { mode } => Ok(Box::new(XzListing {
            lister: xz::Lister::new(mode),
            totaled: false,
        })),
        Config::Decode {
            format,
            test,
            passthrough,
            list,
            level,
            typed,
            single_stream,
            ignore_check,
            verbosity,
        } => {
            if !(-1..=9).contains(&level) {
                return Err(StreamError::new("invalid compression level"));
            }
            let flags = xz::Flags {
                concatenated: !single_stream,
                ignore_check,
            };
            let xz = |accept| -> Box<dyn Stream> {
                Box::new(Unpacker::new(xz::Decoder::new(accept, passthrough, flags)))
            };
            Ok(match format {
                Format::Bzip2 => Box::new(Unpacker::new(bz2::Decoder::new(verbosity))),
                Format::Auto => xz(xz::Accept::Auto),
                Format::Xz => xz(xz::Accept::Xz),
                Format::Lzma => xz(xz::Accept::Lzma),
                Format::Lzip => xz(xz::Accept::Lzip),
                Format::Raw => xz(xz::Accept::raw(&settled(xz::Layout::Raw, level, typed)?)),
                Format::Gzip if list => Box::new(Decoder::listing()),
                Format::Gzip => Box::new(Decoder::new(test, passthrough)),
            })
        }
    }
}

/// A stream that reads no input and writes `text` once its input ends.
struct Said {
    text: Vec<u8>,
    said: bool,
}

impl Stream for Said {
    fn feed(&mut self, input: &[u8], _out: &mut Vec<u8>) -> Result<(), StreamError> {
        if input.is_empty() {
            Ok(())
        } else {
            Err(StreamError::new("a description reads no input"))
        }
    }
    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if !self.said {
            out.append(&mut self.text);
            self.said = true;
        }
        Ok(())
    }
    fn done(&self) -> bool {
        self.said
    }
}

/// What xz's options settle, told as metadata before any input: the
/// lines it refuses a value with where the value was typed (`refusal`);
/// what `--filters-help` lists (`help`); or whether the default chain was
/// typed (`custom`), what xz warns of (`warnings`) and the lines it
/// refuses the chains with once every option is read (`unfit`).
struct Settling {
    told: Vec<u8>,
}

impl Stream for Settling {
    fn feed(&mut self, input: &[u8], _out: &mut Vec<u8>) -> Result<(), StreamError> {
        if input.is_empty() {
            Ok(())
        } else {
            Err(StreamError::new("settling options reads no input"))
        }
    }
    fn finish(&mut self, _out: &mut Vec<u8>) -> Result<(), StreamError> {
        Ok(())
    }
    fn done(&self) -> bool {
        true
    }
    fn metadata(&self, out: &mut Vec<u8>) {
        out.extend_from_slice(&self.told);
    }
}

/// `xz -l` over one file after another: each begun with its name and
/// size, then read through the spans it asks for, and listed once read.
/// The metadata tells why the last file's listing stopped, if it did;
/// `finish` ends the run with the totals.
struct XzListing {
    lister: xz::Lister,
    totaled: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ListedFile {
    name: String,
    size: u64,
}

impl Stream for XzListing {
    fn feed(&mut self, _input: &[u8], _out: &mut Vec<u8>) -> Result<(), StreamError> {
        Err(StreamError::new("xz -l reads its input through requests"))
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if !self.totaled {
            out.extend_from_slice(self.lister.totals().as_bytes());
            self.totaled = true;
        }
        Ok(())
    }

    fn begin(&mut self, config: &[u8]) -> Result<(), StreamError> {
        let ListedFile { name, size } = serde_json::from_slice(config)
            .map_err(|error| StreamError::new(format!("invalid xz -l file: {error}")))?;
        self.lister.begin(name, size);
        Ok(())
    }

    fn request(&mut self, _data: &mut Vec<u8>) -> Option<Vec<u8>> {
        let (offset, size) = self.lister.take_ask()?;
        serde_json::to_vec(&serde_json::json!({"op": "read", "offset": offset, "size": size})).ok()
    }

    fn respond(&mut self, reply: &[u8], data: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.respond_owned(reply, data.to_vec(), out)
    }

    fn respond_owned(
        &mut self,
        _reply: &[u8],
        data: Vec<u8>,
        out: &mut Vec<u8>,
    ) -> Result<(), StreamError> {
        if self.lister.respond(data, out) {
            Ok(())
        } else {
            Err(StreamError::new("xz -l: the host answered no request"))
        }
    }

    fn metadata(&self, out: &mut Vec<u8>) {
        serde_json::to_writer(out, &serde_json::json!({ "error": self.lister.error() }))
            .expect("listing error serializes");
    }
}

/// The bounded stream over an `Unpack`: a feed is held and decoded a window
/// of output per call, and a failure is reported as gzip's is.
struct Unpacker<U> {
    codec: U,
    input: Vec<u8>,
    at: usize,
    eof: bool,
    again: bool,
    ended: bool,
    failure: Option<Failure>,
    reported: bool,
}

impl<U: Unpack> Unpacker<U> {
    fn new(codec: U) -> Self {
        Self {
            codec,
            input: Vec::new(),
            at: 0,
            eof: false,
            again: false,
            ended: false,
            failure: None,
            reported: false,
        }
    }

    fn step(&mut self, out: &mut Vec<u8>) {
        let mut output = [0; OUTPUT];
        let step = self
            .codec
            .unpack(&self.input[self.at..], &mut output, self.eof);
        self.at += step.consumed;
        out.extend_from_slice(&output[..step.produced]);
        self.again = step.produced == OUTPUT;
        self.ended = step.ended || step.failure.is_some();
        self.failure = step.failure;
        if self.at == self.input.len() || self.ended {
            self.input.clear();
            self.at = 0;
        }
    }
}

impl<U: Unpack> Stream for Unpacker<U> {
    fn feed(&mut self, input: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        if input.len() > INPUT || self.busy() {
            return Err(StreamError::new(
                "compression input must be bounded and drained",
            ));
        }
        if !self.ended {
            self.input.extend_from_slice(input);
            self.step(out);
        }
        Ok(())
    }
    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.eof = true;
        if !self.ended {
            self.step(out);
        }
        Ok(())
    }
    fn busy(&self) -> bool {
        !self.ended && (self.at < self.input.len() || self.again || self.eof)
    }
    fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if !self.ended {
            self.step(out);
        }
        Ok(())
    }
    fn done(&self) -> bool {
        self.ended
    }
    fn status(&self) -> i32 {
        self.failure.as_ref().map_or(0, |f| f.exit_code)
    }
    fn metadata(&self, out: &mut Vec<u8>) {
        let mut facts = serde_json::Map::new();
        if let Some(compressed) = self.codec.taken() {
            facts.insert("compressed".into(), compressed.into());
        }
        if !facts.is_empty() {
            serde_json::to_writer(out, &facts).expect("codec facts serialize");
        }
    }
    fn take_stderr(&mut self, out: &mut Vec<u8>) {
        let notes = self.codec.take_notes();
        let failure = self.failure.as_ref().filter(|_| !self.reported);
        if failure.is_none() && notes.is_empty() {
            return;
        }
        self.reported |= failure.is_some();
        serde_json::to_writer(out, &Report { failure, notes }).expect("codec report serializes");
    }
}

/// The bounded stream over a `Pack`, a window of output per call; a
/// file the encoder refuses is reported as a decoder's failure is.
struct Packer<P> {
    codec: P,
    input: Vec<u8>,
    at: usize,
    eof: bool,
    again: bool,
    ended: bool,
    failure: Option<Failure>,
    reported: bool,
}

impl<P: Pack> Packer<P> {
    fn new(codec: P) -> Self {
        Self {
            codec,
            input: Vec::new(),
            at: 0,
            eof: false,
            again: false,
            ended: false,
            failure: None,
            reported: false,
        }
    }

    fn step(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if self.ended {
            return Ok(());
        }
        let mut output = [0; INPUT];
        let step = self
            .codec
            .pack(&self.input[self.at..], &mut output, self.eof)?;
        self.at += step.consumed;
        out.extend_from_slice(&output[..step.produced]);
        self.again = step.produced == INPUT;
        self.ended = step.ended;
        self.failure = step.failure;
        if self.at == self.input.len() || self.failure.is_some() {
            self.input.clear();
            self.at = 0;
        }
        Ok(())
    }
}

impl<P: Pack> Stream for Packer<P> {
    fn feed(&mut self, input: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        if input.len() > INPUT || self.busy() || self.eof {
            return Err(StreamError::new(
                "compression input must be bounded and drained",
            ));
        }
        if self.ended {
            return Ok(());
        }
        self.input.extend_from_slice(input);
        self.step(out)
    }
    fn done(&self) -> bool {
        self.failure.is_some()
    }
    fn status(&self) -> i32 {
        self.failure.as_ref().map_or(0, |f| f.exit_code)
    }
    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.eof = true;
        self.step(out)
    }
    fn busy(&self) -> bool {
        !self.ended && (self.at < self.input.len() || self.again || self.eof)
    }
    fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.step(out)
    }
    fn take_stderr(&mut self, out: &mut Vec<u8>) {
        let notes = self.codec.take_notes();
        let failure = self.failure.as_ref().filter(|_| !self.reported);
        if failure.is_none() && notes.is_empty() {
            return;
        }
        self.reported |= failure.is_some();
        serde_json::to_writer(out, &Report { failure, notes }).expect("codec report serializes");
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Part {
    Fixed,
    ExtraLength,
    Extra(usize),
    Name,
    Comment,
    HeaderCrc,
    Body,
    Trailer,
    Padding,
    Copy,
    End,
}

/// The longest stored name the first member's facts keep.
const NAME_LIMIT: usize = 4096;

/// What `gzip -l` and `-v` read off an input besides its data: the first
/// member's stored name, one character per byte, and time, the bytes its
/// header and trailer take
/// (none counted once a second member follows, as the reference counts
/// them), the bytes read, and the CRC and length the input's last eight
/// bytes claim.
#[derive(Default, Serialize)]
struct Facts {
    name: Option<String>,
    mtime: u32,
    header: u64,
    compressed: u64,
    crc: u32,
    size: u32,
}

struct Decoder {
    test: bool,
    passthrough: bool,
    list: bool,
    named: bool,
    members: u32,
    name: Vec<u8>,
    mtime: u32,
    header: u64,
    compressed: u64,
    tail: Vec<u8>,
    part: Part,
    fixed: Vec<u8>,
    flags: u8,
    header_crc: Crc,
    crc: Crc,
    held: Vec<u8>,
    inflater: Decompress,
    seen: bool,
    input: Vec<u8>,
    at: usize,
    again: bool,
    eof: bool,
    failure: Option<Failure>,
    reported: bool,
}

impl Decoder {
    fn new(test: bool, passthrough: bool) -> Self {
        Self {
            test,
            passthrough,
            list: false,
            named: false,
            members: 0,
            name: Vec::new(),
            mtime: 0,
            header: 0,
            compressed: 0,
            tail: Vec::with_capacity(8),
            part: Part::Fixed,
            fixed: Vec::with_capacity(10),
            flags: 0,
            header_crc: Crc::new(),
            crc: Crc::new(),
            held: Vec::with_capacity(32768),
            inflater: Decompress::new(false),
            seen: false,
            input: Vec::new(),
            at: 0,
            again: false,
            eof: false,
            failure: None,
            reported: false,
        }
    }

    /// A decoder that checks the whole input as `-t` does and writes
    /// nothing, for its facts, as `gzip -l` reads an input.
    fn listing() -> Self {
        Self {
            list: true,
            ..Self::new(true, false)
        }
    }

    /// Count header bytes of the first member, keeping its name.
    fn headed(&mut self, data: &[u8], name: bool) {
        if self.seen {
            return;
        }
        self.header += data.len() as u64;
        if name {
            let room = NAME_LIMIT.saturating_sub(self.name.len());
            let text = data.strip_suffix(&[0]).unwrap_or(data);
            self.name.extend_from_slice(&text[..text.len().min(room)]);
        }
    }

    fn facts(&self) -> Facts {
        let word = |at: usize| {
            self.tail
                .get(at..at + 4)
                .map_or(0, |b| u32::from_le_bytes(b.try_into().expect("word")))
        };
        Facts {
            name: self.named.then(|| crate::stream::byte_text(&self.name)),
            mtime: self.mtime,
            header: if self.members > 1 { 0 } else { self.header + 8 },
            compressed: self.compressed,
            crc: word(0),
            size: word(4),
        }
    }

    fn refuse(&mut self, reason: String, exit_code: i32) {
        self.fail(vec![reason], false, exit_code, self.seen, !self.seen);
    }

    fn fail(
        &mut self,
        reasons: Vec<String>,
        fatal: bool,
        exit_code: i32,
        keeps_output: bool,
        first_header: bool,
    ) {
        self.failure = Some(Failure {
            reasons,
            fatal,
            exit_code,
            keeps_output,
            first_header,
            progress: Vec::new(),
        });
        self.part = Part::End;
    }

    fn fixed_bytes(&mut self, data: &[u8], size: usize, header: bool) -> usize {
        let count = (size - self.fixed.len()).min(data.len());
        self.fixed.extend_from_slice(&data[..count]);
        if header {
            self.header_crc.update(&data[..count]);
            self.headed(&data[..count], false);
        }
        count
    }

    fn step(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        let input = std::mem::take(&mut self.input);
        let result = self.process(&input, out);
        self.input = input;
        if self.at == self.input.len() || self.part == Part::End {
            self.input.clear();
            self.at = 0;
        }
        result
    }

    fn process(&mut self, input: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        while self.part != Part::End {
            let data = &input[self.at..];
            if data.is_empty() && !self.again {
                let advances = match self.part {
                    Part::ExtraLength => self.flags & 4 == 0,
                    Part::Extra(0) => true,
                    Part::Name => self.flags & 8 == 0,
                    Part::Comment => self.flags & 16 == 0,
                    Part::HeaderCrc => self.flags & 2 == 0,
                    _ => false,
                };
                if !advances {
                    break;
                }
            }
            match self.part {
                Part::Fixed => {
                    if self.fixed.is_empty() && self.seen && !self.passthrough && data[0] == 0 {
                        self.part = Part::Padding;
                        continue;
                    }
                    let target = match self.fixed.len() {
                        0..=1 => 2,
                        2 => 3,
                        3 => 4,
                        _ => 10,
                    };
                    self.at += self.fixed_bytes(data, target, true);
                    if self.fixed.len() < target {
                        break;
                    }
                    if target == 2 && self.fixed != [0x1f, 0x8b] && self.fixed != [0x1f, 0x9e] {
                        if self.passthrough {
                            out.extend_from_slice(&self.fixed);
                            self.fixed.clear();
                            self.part = Part::Copy;
                            break;
                        }
                        self.refuse(
                            if self.seen {
                                "\ngzip: {}: decompression OK, trailing garbage ignored"
                            } else {
                                "\ngzip: {}: not in gzip format"
                            }
                            .into(),
                            if self.seen { 2 } else { 1 },
                        );
                    } else if target == 3 && self.fixed[2] != 8 {
                        self.refuse(
                            format!(
                                "gzip: {{}}: unknown method {} -- not supported",
                                self.fixed[2]
                            ),
                            1,
                        );
                    } else if target == 4 {
                        self.flags = self.fixed[3];
                        self.named |= !self.seen && self.flags & 8 != 0;
                        if self.flags & 0x20 != 0 {
                            self.refuse("gzip: {} is encrypted -- not supported".into(), 1);
                        } else if self.flags & 0xc0 != 0 {
                            self.refuse(
                                format!("gzip: {{}} has flags 0x{:x} -- not supported", self.flags),
                                1,
                            );
                        }
                    } else if target == 10 {
                        if !self.seen {
                            self.mtime =
                                u32::from_le_bytes(self.fixed[4..8].try_into().expect("mtime"));
                        }
                        self.fixed.clear();
                        self.part = Part::ExtraLength;
                    }
                }
                Part::ExtraLength => {
                    if self.flags & 4 == 0 {
                        self.part = Part::Name;
                        continue;
                    }
                    self.at += self.fixed_bytes(data, 2, true);
                    if self.fixed.len() < 2 {
                        break;
                    }
                    self.part = Part::Extra(usize::from(u16::from_le_bytes([
                        self.fixed[0],
                        self.fixed[1],
                    ])));
                    self.fixed.clear();
                }
                Part::Extra(left) => {
                    let count = left.min(data.len());
                    self.header_crc.update(&data[..count]);
                    self.headed(&data[..count], false);
                    self.at += count;
                    self.part = if count == left {
                        Part::Name
                    } else {
                        Part::Extra(left - count)
                    };
                }
                Part::Name | Part::Comment => {
                    let flag = if self.part == Part::Name { 8 } else { 16 };
                    if self.flags & flag != 0 {
                        let end = memchr::memchr(0, data);
                        let count = end.map_or(data.len(), |i| i + 1);
                        self.header_crc.update(&data[..count]);
                        self.headed(&data[..count], flag == 8);
                        self.at += count;
                        if end.is_none() {
                            break;
                        }
                    }
                    self.part = if self.part == Part::Name {
                        Part::Comment
                    } else {
                        Part::HeaderCrc
                    };
                }
                Part::HeaderCrc => {
                    if self.flags & 2 != 0 {
                        self.at += self.fixed_bytes(data, 2, false);
                        if self.fixed.len() < 2 {
                            break;
                        }
                        let stored = u16::from_le_bytes([self.fixed[0], self.fixed[1]]);
                        let computed = self.header_crc.sum() as u16;
                        if stored != computed {
                            self.refuse(format!("gzip: {{}}: header checksum 0x{stored:04x} != computed checksum 0x{computed:04x}"), 1);
                            continue;
                        }
                        if !self.seen {
                            self.header += 2;
                        }
                        self.fixed.clear();
                    }
                    self.inflater.reset(false);
                    self.crc.reset();
                    self.members += 1;
                    self.part = Part::Body;
                }
                Part::Body => {
                    let mut output = [0; OUTPUT];
                    let limit = OUTPUT - self.held.len();
                    let before_in = self.inflater.total_in();
                    let before_out = self.inflater.total_out();
                    let status =
                        self.inflater
                            .decompress(data, &mut output[..limit], FlushDecompress::None);
                    let consumed = (self.inflater.total_in() - before_in) as usize;
                    let produced = (self.inflater.total_out() - before_out) as usize;
                    self.at += consumed;
                    self.crc.update(&output[..produced]);
                    self.held.extend_from_slice(&output[..produced]);
                    // gzip only flushes complete windows before a body format error.
                    let emit = if matches!(status, Ok(Status::StreamEnd)) {
                        self.held.len()
                    } else {
                        self.held.len() / 32768 * 32768
                    };
                    if !self.list {
                        out.extend_from_slice(&self.held[..emit]);
                    }
                    self.held.drain(..emit);
                    self.again = produced == limit;
                    match status {
                        Err(_) => {
                            self.fail(vec![CORRUPT.into()], true, 1, false, false);
                            self.held.clear();
                        }
                        Ok(Status::StreamEnd) => {
                            self.again = false;
                            self.part = Part::Trailer;
                        }
                        _ => {}
                    }
                    if produced > 0 || !out.is_empty() {
                        return Ok(());
                    }
                    if consumed == 0 && self.part == Part::Body {
                        self.again = false;
                        break;
                    }
                }
                Part::Trailer => {
                    self.at += self.fixed_bytes(data, 8, false);
                    if self.fixed.len() < 8 {
                        break;
                    }
                    let mut reasons = Vec::new();
                    if u32::from_le_bytes(self.fixed[..4].try_into().expect("CRC"))
                        != self.crc.sum()
                    {
                        reasons.push("\ngzip: {}: invalid compressed data--crc error".into());
                    }
                    if u32::from_le_bytes(self.fixed[4..].try_into().expect("length"))
                        != self.crc.amount()
                    {
                        reasons.push("\ngzip: {}: invalid compressed data--length error".into());
                    }
                    if !reasons.is_empty() {
                        self.fail(reasons, !self.test, 1, true, false);
                        continue;
                    }
                    self.seen = true;
                    self.fixed.clear();
                    self.header_crc.reset();
                    self.part = Part::Fixed;
                }
                Part::Padding => {
                    self.at = input.len();
                    if data.iter().any(|b| *b != 0) {
                        self.refuse(
                            "\ngzip: {}: decompression OK, trailing garbage ignored".into(),
                            2,
                        );
                    }
                }
                Part::Copy => {
                    out.extend_from_slice(data);
                    self.at = input.len();
                    return Ok(());
                }
                Part::End => break,
            }
        }
        if self.eof && self.part != Part::End && !self.again && self.at == input.len() {
            let boundary = self.part == Part::Fixed;
            if self.part == Part::Copy || (self.passthrough && boundary && self.fixed.len() < 2) {
                out.extend_from_slice(&self.fixed);
                self.fixed.clear();
                self.part = Part::End;
            } else if self.part == Part::Padding || (self.seen && boundary && self.fixed.is_empty())
            {
                self.part = Part::End;
            } else {
                if self.list {
                    self.held.clear();
                }
                out.append(&mut self.held);
                let header = matches!(
                    self.part,
                    Part::Fixed
                        | Part::ExtraLength
                        | Part::Extra(_)
                        | Part::Name
                        | Part::Comment
                        | Part::HeaderCrc
                );
                let whole = self.part == Part::Trailer || (self.seen && header);
                let first = !self.seen && header;
                if !self.seen && self.part == Part::Fixed && self.fixed == [0] {
                    self.refuse("\ngzip: {}: not in gzip format".into(), 1);
                } else {
                    self.fail(vec![EOF.into()], true, 1, whole, first);
                }
            }
        }
        Ok(())
    }
}

impl Stream for Decoder {
    fn feed(&mut self, input: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        if input.len() > INPUT || self.busy() {
            return Err(StreamError::new(
                "compression input must be bounded and drained",
            ));
        }
        if self.part == Part::End {
            return Ok(());
        }
        self.compressed += input.len() as u64;
        let keep = self.tail.len() + input.len();
        if keep > 8 {
            self.tail.drain(..(keep - 8).min(self.tail.len()));
        }
        self.tail
            .extend_from_slice(&input[input.len().saturating_sub(8)..]);
        self.input.extend_from_slice(input);
        self.step(out)
    }
    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.eof = true;
        self.step(out)
    }
    fn busy(&self) -> bool {
        self.part != Part::End && (self.at < self.input.len() || self.again || self.eof)
    }
    fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.step(out)
    }
    fn done(&self) -> bool {
        self.part == Part::End
    }
    fn status(&self) -> i32 {
        self.failure.as_ref().map_or(0, |f| f.exit_code)
    }
    fn metadata(&self, out: &mut Vec<u8>) {
        serde_json::to_writer(out, &self.facts()).expect("gzip facts serialize");
    }
    fn take_stderr(&mut self, out: &mut Vec<u8>) {
        if let Some(failure) = self.failure.as_ref().filter(|_| !self.reported) {
            let report = Report {
                failure: Some(failure),
                notes: Notes::default(),
            };
            serde_json::to_writer(out, &report).expect("gzip failure serializes");
            self.reported = true;
        }
    }
}

struct Encoder {
    compressor: Compress,
    crc: Crc,
    header: Vec<u8>,
    header_at: usize,
    input: Vec<u8>,
    at: usize,
    eof: bool,
    ended: bool,
    again: bool,
}

impl Encoder {
    fn new(level: i32, name: Vec<u8>, mtime: u32) -> Self {
        let mut header = vec![0x1f, 0x8b, 8, if name.is_empty() { 0 } else { 8 }];
        header.extend_from_slice(&mtime.to_le_bytes());
        header.extend_from_slice(&[
            if level == 9 {
                2
            } else if level == 1 {
                4
            } else {
                0
            },
            3,
        ]);
        if !name.is_empty() {
            header.extend_from_slice(&name);
            header.push(0);
        }
        Self {
            compressor: Compress::new(
                Compression::new(if level < 0 { 6 } else { level as u32 }),
                false,
            ),
            crc: Crc::new(),
            header,
            header_at: 0,
            input: Vec::new(),
            at: 0,
            eof: false,
            ended: false,
            again: false,
        }
    }
    fn step(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if self.header_at < self.header.len() {
            let end = (self.header_at + INPUT).min(self.header.len());
            out.extend_from_slice(&self.header[self.header_at..end]);
            self.header_at = end;
            return Ok(());
        }
        if self.ended {
            return Ok(());
        }
        let mut output = [0; INPUT];
        let before_in = self.compressor.total_in();
        let before_out = self.compressor.total_out();
        let status = self
            .compressor
            .compress(
                &self.input[self.at..],
                &mut output,
                if self.eof {
                    FlushCompress::Finish
                } else {
                    FlushCompress::None
                },
            )
            .map_err(|e| StreamError::new(e.to_string()))?;
        self.at += (self.compressor.total_in() - before_in) as usize;
        let produced = (self.compressor.total_out() - before_out) as usize;
        out.extend_from_slice(&output[..produced]);
        self.again = produced == INPUT;
        if self.at == self.input.len() {
            self.input.clear();
            self.at = 0;
        }
        if status == Status::StreamEnd {
            self.ended = true;
            self.again = false;
            self.header = [
                self.crc.sum().to_le_bytes(),
                self.crc.amount().to_le_bytes(),
            ]
            .concat();
            self.header_at = 0;
        }
        Ok(())
    }
}

impl Stream for Encoder {
    fn feed(&mut self, input: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        if input.len() > INPUT || !self.input.is_empty() || self.again || self.eof {
            return Err(StreamError::new(
                "compression input must be bounded and drained",
            ));
        }
        self.crc.update(input);
        self.input.extend_from_slice(input);
        self.step(out)
    }
    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.eof = true;
        self.step(out)
    }
    fn busy(&self) -> bool {
        self.header_at < self.header.len()
            || !self.input.is_empty()
            || self.again
            || (self.eof && !self.ended)
    }
    fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.step(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HELLO: &[u8] = &[
        31, 139, 8, 0, 0, 0, 0, 0, 0, 3, 203, 72, 205, 201, 201, 231, 2, 0, 32, 48, 58, 54, 6, 0,
        0, 0,
    ];

    fn decode(
        data: &[u8],
        width: usize,
        test: bool,
        passthrough: bool,
    ) -> (Vec<u8>, Option<Failure>) {
        let mut decoder = Decoder::new(test, passthrough);
        let mut result = Vec::new();
        for input in data.chunks(width) {
            let mut out = Vec::new();
            decoder.feed(input, &mut out).unwrap();
            assert!(out.len() <= OUTPUT);
            result.extend(out);
            while decoder.busy() {
                let mut out = Vec::new();
                decoder.drain(&mut out).unwrap();
                assert!(out.len() <= OUTPUT);
                result.extend(out);
            }
            assert!(decoder.fixed.len() <= 10);
            assert!(decoder.input.len() <= INPUT);
            if decoder.done() {
                break;
            }
        }
        decoder.finish(&mut result).unwrap();
        (result, decoder.failure)
    }

    #[test]
    fn member_boundaries_and_failures_do_not_depend_on_chunks() {
        for width in 1..=HELLO.len() * 2 + 3 {
            let both = [HELLO, HELLO].concat();
            let (out, failure) = decode(&both, width, false, false);
            assert_eq!(out, b"hello\nhello\n");
            assert!(failure.is_none());
            let (out, failure) = decode(&[HELLO, b"junk"].concat(), width, false, false);
            assert_eq!(out, b"hello\n");
            let failure = failure.unwrap();
            assert_eq!(failure.exit_code, 2);
            assert!(!failure.fatal);
            assert!(failure.keeps_output);
            let (_, failure) = decode(&[HELLO, b"x"].concat(), width, false, false);
            assert_eq!(failure.unwrap().reasons, [EOF]);
            let (out, failure) = decode(&[HELLO, b"\0\0"].concat(), width, false, false);
            assert_eq!(out, b"hello\n");
            assert!(failure.is_none());
        }
    }

    #[test]
    fn every_truncation_retains_the_same_metadata_at_every_split() {
        for end in 0..HELLO.len() {
            let (expected, failure) = decode(&HELLO[..end], INPUT, false, false);
            let failure = serde_json::to_vec(&failure).unwrap();
            for width in 1..=HELLO.len() {
                let (out, actual) = decode(&HELLO[..end], width, false, false);
                assert_eq!(out, expected, "end {end}, width {width}");
                assert_eq!(
                    serde_json::to_vec(&actual).unwrap(),
                    failure,
                    "end {end}, width {width}"
                );
            }
        }
    }

    #[test]
    fn long_optional_headers_keep_only_fixed_fields() {
        let mut decoder = Decoder::new(false, false);
        let mut head = HELLO[..10].to_vec();
        head[3] = 0x1a;
        let mut header_crc = Crc::new();
        header_crc.update(&head);
        decoder.feed(&head, &mut Vec::new()).unwrap();
        for _ in 0..1024 {
            let chunk = [b'x'; INPUT];
            header_crc.update(&chunk);
            decoder.feed(&chunk, &mut Vec::new()).unwrap();
            assert!(decoder.input.is_empty());
            assert!(decoder.fixed.is_empty());
        }
        header_crc.update(b"\0comment\0");
        let tail = [
            b"\0comment\0".as_slice(),
            &(header_crc.sum() as u16).to_le_bytes(),
            &HELLO[10..],
        ]
        .concat();
        let mut out = Vec::new();
        decoder.feed(&tail, &mut out).unwrap();
        while decoder.busy() {
            decoder.drain(&mut out).unwrap();
        }
        decoder.finish(&mut out).unwrap();
        assert_eq!(out, b"hello\n");
        assert!(decoder.failure.is_none());
    }

    #[test]
    fn trailer_failures_retain_body_and_report_crc_before_length() {
        let broken = [&HELLO[..HELLO.len() - 8], &[0; 8]].concat();
        for width in 1..=broken.len() {
            for test in [false, true] {
                let (out, failure) = decode(&broken, width, test, false);
                assert_eq!(out, b"hello\n");
                let failure = failure.unwrap();
                assert_eq!(failure.reasons.len(), 2);
                assert!(failure.reasons[0].ends_with("crc error"));
                assert!(failure.reasons[1].ends_with("length error"));
                assert_eq!(failure.fatal, !test);
                assert!(failure.keeps_output);
            }
        }
    }

    #[test]
    fn a_stored_name_is_bytes() {
        let config = br#"{"operation":"encode","format":"gzip","name":"g\u00ff"}"#;
        let mut stream = open(config).unwrap();
        let mut member = Vec::new();
        stream.feed(b"x", &mut member).unwrap();
        while stream.busy() {
            stream.drain(&mut member).unwrap();
        }
        assert_eq!(&member[10..13], b"g\xff\0");
    }

    #[test]
    fn encoding_and_expansion_are_bounded_at_each_call() {
        let plain = vec![b'x'; OUTPUT * 100];
        let mut encoder = Encoder::new(9, "name".into(), 0);
        let mut encoded = Vec::new();
        for data in plain.chunks(INPUT) {
            let mut out = Vec::new();
            encoder.feed(data, &mut out).unwrap();
            assert!(out.len() <= INPUT);
            encoded.extend(out);
            while encoder.busy() {
                let mut out = Vec::new();
                encoder.drain(&mut out).unwrap();
                assert!(out.len() <= INPUT);
                encoded.extend(out);
            }
        }
        encoder.finish(&mut encoded).unwrap();
        while encoder.busy() {
            let mut out = Vec::new();
            encoder.drain(&mut out).unwrap();
            assert!(out.len() <= INPUT);
            encoded.extend(out);
        }
        let (out, failure) = decode(&encoded, INPUT, false, false);
        assert_eq!(out, plain);
        assert!(failure.is_none());
        let mut decoder = Decoder::new(false, false);
        assert!(decoder.feed(&[0; INPUT + 1], &mut Vec::new()).is_err());
    }

    #[test]
    fn a_listing_checks_the_input_and_reads_its_facts_in_any_chunks() {
        let mut encoder = Encoder::new(-1, "a.txt".into(), 0x3a7b8372);
        let mut encoded = Vec::new();
        encoder.feed(b"hello world hello\n", &mut encoded).unwrap();
        encoder.finish(&mut encoded).unwrap();
        while encoder.busy() {
            encoder.drain(&mut encoded).unwrap();
        }
        assert_eq!(&encoded[4..8], &0x3a7b8372u32.to_le_bytes());
        for width in 1..=encoded.len() {
            let mut decoder = Decoder::listing();
            let mut out = Vec::new();
            for input in encoded.chunks(width) {
                decoder.feed(input, &mut out).unwrap();
                while decoder.busy() {
                    decoder.drain(&mut out).unwrap();
                }
            }
            decoder.finish(&mut out).unwrap();
            assert!(out.is_empty());
            assert!(decoder.failure.is_none());
            let facts = decoder.facts();
            assert_eq!(facts.name.as_deref(), Some("a.txt"));
            assert_eq!(facts.mtime, 0x3a7b8372);
            assert_eq!(facts.header, 24);
            assert_eq!(facts.crc, 0x27a4fb3f);
            assert_eq!(facts.size, 18);
        }
        let mut decoder = Decoder::listing();
        decoder
            .feed(&[encoded.as_slice(), HELLO].concat(), &mut Vec::new())
            .unwrap();
        decoder.finish(&mut Vec::new()).unwrap();
        let facts = decoder.facts();
        assert_eq!((facts.header, facts.compressed, facts.size), (0, 67, 6));
        let mut decoder = Decoder::listing();
        decoder.feed(b"q", &mut Vec::new()).unwrap();
        decoder.finish(&mut Vec::new()).unwrap();
        assert!(decoder.failure.unwrap().reasons[0].ends_with("unexpected end of file"));
        let mut broken = encoded.clone();
        broken[16] ^= 0xff;
        let mut decoder = Decoder::listing();
        decoder.feed(&broken, &mut Vec::new()).unwrap();
        decoder.finish(&mut Vec::new()).unwrap();
        assert!(decoder.failure.unwrap().reasons[0].ends_with("format violated"));
    }

    #[test]
    fn passthrough_keeps_malformed_bytes_at_member_boundaries() {
        for data in [b"".as_slice(), b"\xff", b"\xff\xfe\0"] {
            for prefix in [b"".as_slice(), HELLO] {
                for width in 1..=7 {
                    let (out, failure) = decode(&[prefix, data].concat(), width, false, true);
                    assert_eq!(
                        out,
                        [
                            if prefix.is_empty() {
                                b"".as_slice()
                            } else {
                                b"hello\n"
                            },
                            data
                        ]
                        .concat()
                    );
                    assert!(failure.is_none());
                }
            }
        }
    }

    #[test]
    fn a_zero_output_member_end_does_not_spend_the_next_members_output_budget() {
        use std::io::Write;
        let first = vec![b'A'; 1000];
        let mut crc = Crc::new();
        crc.update(&first);
        let prefix = [&HELLO[..10], &[0, 232, 3, 23, 252], first.as_slice()].concat();
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&vec![b'B'; 100000]).unwrap();
        let second = encoder.finish().unwrap();
        let tail = [
            &[1, 0, 0, 255, 255],
            crc.sum().to_le_bytes().as_slice(),
            crc.amount().to_le_bytes().as_slice(),
            second.as_slice(),
        ]
        .concat();
        let mut decoder = Decoder::new(false, false);
        let mut out = Vec::new();
        decoder.feed(&prefix, &mut out).unwrap();
        assert!(out.is_empty());
        decoder.feed(&tail, &mut out).unwrap();
        assert!(out.len() <= OUTPUT);
        let mut result = out;
        while decoder.busy() {
            let mut out = Vec::new();
            decoder.drain(&mut out).unwrap();
            assert!(out.len() <= OUTPUT);
            result.extend(out);
        }
        decoder.finish(&mut result).unwrap();
        assert_eq!(result, [first, vec![b'B'; 100000]].concat());
        assert!(decoder.failure.is_none());
    }

    #[test]
    fn invalid_distances_and_block_types_are_format_errors() {
        for body in [b"\x03\x02\x00".as_slice(), b"\x07"] {
            let (out, failure) = decode(&[&HELLO[..10], body].concat(), 1, false, false);
            assert!(out.is_empty());
            assert_eq!(failure.unwrap().reasons, [CORRUPT]);
        }
    }

    #[test]
    fn terminal_metadata_is_taken_once_and_status_stays_failed() {
        let mut decoder = Decoder::new(false, false);
        decoder.feed(b"not gzip", &mut Vec::new()).unwrap();
        let mut record = Vec::new();
        decoder.take_stderr(&mut record);
        let report: serde_json::Value = serde_json::from_slice(&record).unwrap();
        assert_eq!(report["failure"]["exit_code"], 1);
        record.clear();
        decoder.take_stderr(&mut record);
        assert!(record.is_empty());
        assert_eq!(decoder.status(), 1);
        assert!(decoder.done());
    }

    fn codec(
        operation: &str,
        format: &str,
        data: &[u8],
        width: usize,
    ) -> (Vec<u8>, Option<String>) {
        let config = format!(r#"{{"operation":"{operation}","format":"{format}"}}"#);
        let mut stream = open(config.as_bytes()).unwrap();
        let mut out = Vec::new();
        for input in data.chunks(width.max(1)) {
            let mut window = Vec::new();
            stream.feed(input, &mut window).unwrap();
            assert!(window.len() <= OUTPUT);
            out.extend(window);
            while stream.busy() {
                let mut window = Vec::new();
                stream.drain(&mut window).unwrap();
                assert!(window.len() <= OUTPUT);
                out.extend(window);
            }
        }
        stream.finish(&mut out).unwrap();
        while stream.busy() {
            stream.drain(&mut out).unwrap();
        }
        let mut record = Vec::new();
        stream.take_stderr(&mut record);
        let report: serde_json::Value = if record.is_empty() {
            serde_json::Value::Null
        } else {
            serde_json::from_slice(&record).unwrap()
        };
        let reason = report["failure"]["reasons"][0].as_str().map(str::to_owned);
        (out, reason)
    }

    #[test]
    fn bzip2_and_xz_round_trip_at_every_width_and_concatenate() {
        let plain: Vec<u8> = (0..40000u32)
            .flat_map(|i| i.to_string().into_bytes())
            .collect();
        for format in ["bzip2", "xz"] {
            let (packed, _) = codec("encode", format, &plain, INPUT);
            for width in [1, 7, 4096, INPUT] {
                let (out, failure) = codec(
                    "decode",
                    format,
                    &[&packed[..], &packed[..]].concat(),
                    width,
                );
                assert!(
                    out == [&plain[..], &plain[..]].concat() && failure.is_none(),
                    "{format} {width}"
                );
            }
        }
        assert_eq!(
            codec("encode", "bzip2", b"", 1).0,
            b"BZh9\x17rE8P\x90\0\0\0\0"
        );
        let (empty, _) = codec("encode", "xz", b"", 1);
        assert_eq!(&empty[..12], b"\xfd7zXZ\0\0\x04\xe6\xd6\xb4\x46");
        assert_eq!(empty.len(), 32);
    }

    #[test]
    fn bzip2_failures_are_bzip2s_lines() {
        let (hello, _) = codec("encode", "bzip2", b"hello\n", INPUT);
        for width in [1, 5, INPUT] {
            let decode = |data: &[u8]| codec("decode", "bzip2", data, width);
            assert_eq!(
                decode(&hello[..hello.len() / 2]),
                (vec![], Some(bz2::ENDS.into()))
            );
            assert_eq!(decode(b""), (vec![], Some(bz2::ENDS.into())));
            assert_eq!(
                decode(b"BZh9junkjunkjunk").1.as_deref(),
                Some(bz2::INTEGRITY)
            );
            assert_eq!(decode(b"\0junk").1.as_deref(), Some(bz2::NOT_BZIP2));
            assert_eq!(
                decode(&[&hello[..], b"\0junk"].concat()),
                (b"hello\n".to_vec(), Some(bz2::TRAILING.into()))
            );
            assert_eq!(
                decode(&[&hello[..], b"B"].concat()),
                (b"hello\n".to_vec(), Some(bz2::ENDS.into()))
            );
        }
    }

    #[test]
    fn xz_failures_are_xzs_lines() {
        let (hello, _) = codec("encode", "xz", b"hello\n", INPUT);
        for width in [1, 5, INPUT] {
            let decode = |data: &[u8]| codec("decode", "xz", data, width);
            assert_eq!(decode(b""), (vec![], Some(xz::FORMAT.into())));
            assert_eq!(decode(b"\xfd7z"), (vec![], Some(xz::FORMAT.into())));
            assert_eq!(decode(b"PK\x03\x04junk").1.as_deref(), Some(xz::FORMAT));
            assert_eq!(decode(b"\xfd7zXZ\0").1.as_deref(), Some(xz::TRUNCATED));
            assert_eq!(
                decode(b"\xfd7zXZ\0junkjunkjunk").1.as_deref(),
                Some(xz::CORRUPT)
            );
            let tail = |junk: &[u8]| decode(&[&hello[..], junk].concat());
            assert_eq!(tail(b"\0\0\0\0"), (b"hello\n".to_vec(), None));
            assert_eq!(
                tail(b"\0\0\0"),
                (b"hello\n".to_vec(), Some(xz::CORRUPT.into()))
            );
            assert_eq!(
                tail(b"junk"),
                (b"hello\n".to_vec(), Some(xz::TRUNCATED.into()))
            );
            assert_eq!(
                tail(b"junkjunkjunkjunk"),
                (b"hello\n".to_vec(), Some(xz::CORRUPT.into()))
            );
            assert_eq!(
                decode(&hello[..hello.len() - 1]).1.as_deref(),
                Some(xz::TRUNCATED)
            );
        }
    }

    /// What a stream makes of `data`: its output, what it reports of a
    /// failure, and its exit status.
    fn run(config: &serde_json::Value, data: &[u8]) -> (Vec<u8>, serde_json::Value, i32) {
        let mut stream = open(config.to_string().as_bytes()).unwrap();
        let mut out = Vec::new();
        for input in data.chunks(INPUT) {
            if stream.done() {
                break;
            }
            stream.feed(input, &mut out).unwrap();
            while stream.busy() {
                stream.drain(&mut out).unwrap();
            }
        }
        stream.finish(&mut out).unwrap();
        while stream.busy() {
            stream.drain(&mut out).unwrap();
        }
        let mut record = Vec::new();
        stream.take_stderr(&mut record);
        let report = if record.is_empty() {
            serde_json::Value::Null
        } else {
            serde_json::from_slice(&record).unwrap()
        };
        (out, report, stream.status())
    }

    fn settled(format: &str, typed: serde_json::Value, used: bool) -> serde_json::Value {
        let config = serde_json::json!({
            "operation": "settle",
            "format": format,
            "typed": typed,
            "used": used,
        });
        let stream = open(config.to_string().as_bytes()).unwrap();
        let mut record = Vec::new();
        stream.metadata(&mut record);
        serde_json::from_slice(&record).unwrap()
    }

    #[test]
    fn settling_tells_a_refusal_a_listing_or_what_the_chains_come_to() {
        use serde_json::json;
        assert_eq!(
            settled("xz", json!([["lzma2", "dict=1"]]), true),
            json!({"refusal": [
                "Value of the option 'dict' must be in the range [4096, 1610612736]"
            ]})
        );
        assert_eq!(
            settled("xz", json!([["filters", "lzma2 \u{e9}"]]), false),
            json!({"refusal": [
                "Error in --filters=FILTERS option:",
                "lzma2 \u{e9}",
                "      ^",
                "Unknown filter name"
            ]})
        );
        let twice = json!([["lzma2", ""], ["lzma2", ""]]);
        assert_eq!(
            settled("xz", twice.clone(), true),
            json!({
                "custom": true,
                "warnings": [],
                "unfit": ["Unsupported filter chain or filter options"]
            })
        );
        assert_eq!(
            settled("xz", twice, false),
            json!({"custom": true, "warnings": [], "unfit": null})
        );
        assert_eq!(
            settled("lzma", json!([["block_list", "30000"]]), true),
            json!({
                "custom": false,
                "warnings": ["--block-list is ignored unless compressing to the .xz format"],
                "unfit": null
            })
        );
        assert_eq!(
            settled("raw", json!([["preset", "9"], ["extreme", ""]]), true),
            json!({"custom": false, "warnings": [], "unfit": null})
        );
        let help = settled(
            "xz",
            json!([["filters_help", ""], ["lzma2", "bogus"]]),
            true,
        );
        assert!(
            help["help"]
                .as_str()
                .unwrap()
                .ends_with("delta:dist=<1-256>\n")
        );
        let alone = |threaded: bool| {
            let config = json!({
                "operation": "settle",
                "format": "xz",
                "typed": [["x86", ""]],
                "threaded": threaded,
                "used": true,
            });
            let stream = open(config.to_string().as_bytes()).unwrap();
            let mut record = Vec::new();
            stream.metadata(&mut record);
            serde_json::from_slice::<serde_json::Value>(&record).unwrap()["unfit"][0].clone()
        };
        assert_eq!(alone(true), "Unsupported options in filter chain 0");
        assert_eq!(alone(false), "Unsupported filter chain or filter options");
        let wide = json!({
            "operation": "settle",
            "format": "xz",
            "typed": [["lzma2", "\u{4e2d}"]],
            "used": true,
        });
        assert!(open(wide.to_string().as_bytes()).is_err());
    }

    #[test]
    fn a_tape_settles_what_is_written_described_and_read_back() {
        use serde_json::json;
        let plain: Vec<u8> = (0..30000u32)
            .flat_map(|i| i.to_string().into_bytes())
            .collect();
        let encode = |format: &str, typed: serde_json::Value| json!({"operation": "encode", "format": format, "typed": typed});
        let nine = run(
            &json!({"operation": "encode", "format": "xz", "level": 9}),
            &plain,
        );
        assert_eq!(run(&encode("xz", json!([["preset", "9"]])), &plain), nine);
        assert_eq!(
            run(
                &encode("xz", json!([["lzma2", ""], ["preset", "9"]])),
                &plain
            ),
            nine
        );
        assert_ne!(
            run(
                &encode("xz", json!([["preset", "9"], ["lzma2", ""]])),
                &plain
            )
            .0,
            nine.0
        );
        let chain = json!([["x86", ""], ["lzma1", "dict=64KiB"]]);
        let (raw, report, status) = run(&encode("raw", chain.clone()), &plain);
        assert_eq!((report, status), (serde_json::Value::Null, 0));
        let decode = |typed: serde_json::Value| {
            run(
                &json!({"operation": "decode", "format": "raw", "typed": typed}),
                &raw,
            )
        };
        assert_eq!(decode(chain).0, plain);
        let (_, report, status) = decode(json!([["lzma2", ""]]));
        assert_eq!(report["failure"]["reasons"][0], xz::CORRUPT);
        assert_eq!(status, 1);
        let described = json!({
            "operation": "describe",
            "format": "raw",
            "typed": [["delta", ""], ["lzma2", ""]],
            "threads": 1,
            "decode": true,
        });
        assert_eq!(
            String::from_utf8(run(&described, b"").0).unwrap(),
            "Filter chain: --delta=dist=1 \
             --lzma2=dict=8MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,mf=bt4,depth=0\n\
             9 MiB of memory is required. The limiter is disabled.\n"
        );
        let unfit = encode("xz", json!([["lzma2", ""], ["lzma2", ""]]));
        assert!(open(unfit.to_string().as_bytes()).is_err());
    }

    #[test]
    fn a_file_the_encoder_refuses_is_reported_as_a_decoders_failure_is() {
        use serde_json::json;
        let plain: Vec<u8> = (0..30000u32)
            .flat_map(|i| i.to_string().into_bytes())
            .collect();
        let refused = json!({
            "operation": "encode",
            "format": "xz",
            "typed": [["arm", "start=3"], ["lzma2", ""]],
        });
        let (out, report, status) = run(&refused, &plain);
        assert_eq!(out, b"\xfd7zXZ\0\0\x04\xe6\xd6\xb4\x46");
        assert_eq!(
            report["failure"],
            json!({
                "reasons": [xz::UNSUPPORTED],
                "fatal": false,
                "exit_code": 1,
                "keeps_output": false,
                "first_header": false,
                "progress": [null],
            })
        );
        assert_eq!(status, 1);
        let mut stream = open(refused.to_string().as_bytes()).unwrap();
        let mut out = Vec::new();
        stream.feed(&plain[..INPUT], &mut out).unwrap();
        assert!(stream.done());
        stream.feed(&plain[..INPUT], &mut out).unwrap();
        stream.finish(&mut out).unwrap();
        assert_eq!(out.len(), 12);
        let mut record = Vec::new();
        stream.take_stderr(&mut record);
        assert!(!record.is_empty());
        record.clear();
        stream.take_stderr(&mut record);
        assert!(record.is_empty());
        let changing = json!({
            "operation": "encode",
            "format": "xz",
            "threaded": false,
            "typed": [
                ["filters1", "arm:start=3 lzma2"],
                ["block_list", "30000,1:30000"],
            ],
        });
        let (out, report, status) = run(&changing, &plain);
        assert_eq!((out.len(), status), (0, 1));
        assert_eq!(report["failure"]["fatal"], true);
        assert_eq!(
            report["failure"]["reasons"],
            json!(["xz: Error changing to filter chain 1: Unsupported options"])
        );
    }
}
