use serde::{Deserialize, Serialize};

use crate::commands::builtin::utils::records::{Records, Take};
use crate::io::memory::memory_fits;
use crate::utils::utf8::unit_len;
use crate::{
    Stream, StreamError,
    constants::{KEPT, OUTPUT},
    parse_config,
};

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Order {
    Warn,
    Fail,
    Off,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Config {
    /// Each file's join field, counted from 0.
    keys: [u64; 2],
    #[serde(default = "default_files")]
    files: [usize; 2],
    /// Whether each file's unpairable lines print (`-a`, `-v`).
    unpaired: [bool; 2],
    /// Whether joined lines print; any `-v` clears it.
    paired: bool,
    #[serde(deserialize_with = "crate::latin1_opt")]
    filler: Option<Vec<u8>>,
    /// The `-o` list: a file number and a field counted from 0, file 0
    /// standing for the join field.
    columns: Vec<[u64; 2]>,
    auto_columns: bool,
    /// The `-t` character's bytes; none parts fields at runs of blanks,
    /// and a newline keeps each record whole.
    #[serde(deserialize_with = "crate::latin1_opt")]
    delimiter: Option<Vec<u8>>,
    #[serde(deserialize_with = "crate::latin1")]
    separator: Vec<u8>,
    fold_case: bool,
    zero_terminated: bool,
    order: Order,
    header: bool,
    /// Each operand as typed, for the order diagnostics.
    #[serde(deserialize_with = "crate::latin1_list")]
    names: Vec<Vec<u8>>,
    /// The locale's characters are UTF-8, so a tab matches only where a
    /// character starts.
    #[serde(default)]
    utf8: bool,
}

pub(crate) fn open(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    let value: serde_json::Value = parse_config(config)?;
    let config: Config = if value.get("options").is_some() {
        let raw: RawOptions = parse_config(config)?;
        raw.parse()?
    } else {
        parse_config(config)?
    };
    let one_character = |tab: &Vec<u8>| tab.len() == 1 || config.utf8 && one_utf8_character(tab);
    if config.names.len() != 2
        || config
            .delimiter
            .as_ref()
            .is_some_and(|tab| !one_character(tab))
    {
        return Err(StreamError::new("join takes two names and a tab"));
    }
    let layout = (!config.columns.is_empty()).then(|| config.columns.clone());
    Ok(Box::new(Join {
        terminator: if config.zero_terminated { 0 } else { b'\n' },
        sides: [0, 1].map(|n| Side {
            key: config.keys[n],
            shown: config.unpaired[n],
            input: Records::default(),
            count: 0,
            reported: false,
            line: None,
        }),
        config,
        layout,
        phase: Phase::Open(0),
        groups: [Vec::new(), Vec::new()],
        lone_seen: false,
        stderr: Vec::new(),
        status: 0,
    }))
}

fn default_files() -> [usize; 2] {
    [0, 1]
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawOptions {
    options: Vec<(String, serde_json::Value)>,
    operands: Vec<String>,
    argv: Vec<String>,
    /// The locale's characters are UTF-8, so a `-t` may be one of several
    /// bytes; otherwise it is one byte.
    #[serde(default)]
    utf8: bool,
}

/// Whether `byte` can be one of several bytes of a UTF-8 character: a lead
/// or a continuation byte.
fn in_some_character(byte: u8) -> bool {
    matches!(byte, 0x80..=0xbf | 0xc2..=0xf4)
}

/// Whether `raw` is one whole UTF-8 character.
fn one_utf8_character(raw: &[u8]) -> bool {
    std::str::from_utf8(raw).is_ok_and(|text| text.chars().count() == 1)
}

fn option_bytes(text: &str) -> Vec<u8> {
    text.chars().map(|ch| ch as u8).collect()
}

fn exhausted() -> StreamError {
    StreamError::refusal(b"join: memory exhausted", 1)
}

fn refusal(message: impl AsRef<str>) -> StreamError {
    StreamError::new(format!("join: {}", message.as_ref()))
}
fn number(text: &str) -> Option<u64> {
    let text = text.trim_start_matches([' ', '\t', '\n', '\r', '\x0b', '\x0c']);
    let text = text.strip_prefix('+').unwrap_or(text);
    if text.is_empty() || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(text.bytes().fold(0u64, |n, b| {
        n.saturating_mul(10).saturating_add(u64::from(b - b'0'))
    }))
}
fn field(text: &str) -> Result<u64, StreamError> {
    number(text)
        .filter(|n| *n != 0)
        .map(|n| n.min(i64::MAX as u64) - 1)
        .ok_or_else(|| {
            refusal(format!(
                "invalid field number: '{}'",
                crate::quoted(&option_bytes(text))
            ))
        })
}
fn file_number(text: &str) -> Result<usize, StreamError> {
    number(text)
        .filter(|n| matches!(n, 1 | 2))
        .map(|n| n as usize)
        .ok_or_else(|| {
            refusal(format!(
                "invalid file number: '{}'",
                crate::quoted(&option_bytes(text))
            ))
        })
}

struct Operand {
    position: usize,
    word: String,
    lone: Option<usize>,
    listed: bool,
}
struct Reading {
    config: Config,
    utf8: bool,
    keys: [Option<u64>; 2],
    names: Vec<Operand>,
    lone: Vec<(usize, bool)>,
    seen: usize,
}
impl Reading {
    fn new(utf8: bool) -> Self {
        Self {
            utf8,
            config: Config {
                keys: [0, 0],
                files: [0, 1],
                unpaired: [false; 2],
                paired: true,
                filler: None,
                columns: Vec::new(),
                auto_columns: false,
                delimiter: None,
                separator: vec![b' '],
                fold_case: false,
                zero_terminated: false,
                order: Order::Warn,
                header: false,
                names: Vec::new(),
                utf8,
            },
            keys: [None; 2],
            names: Vec::new(),
            lone: Vec::new(),
            seen: 0,
        }
    }
    fn set_key(&mut self, side: usize, key: u64) -> Result<(), StreamError> {
        if let Some(before) = self.keys[side] {
            if before != key {
                return Err(refusal(format!("incompatible join fields {before}, {key}")));
            }
        }
        self.keys[side] = Some(key);
        Ok(())
    }
    fn items(&mut self, text: &str) -> Result<(), StreamError> {
        let mut items: Vec<&str> = text.split([',', ' ', '\t']).collect();
        if items.len() > 1 && items.last() == Some(&"") {
            items.pop();
        }
        for item in items {
            let column = if item == "0" {
                [0, 0]
            } else if item.starts_with("1.") || item.starts_with("2.") {
                [u64::from(item.as_bytes()[0] - b'0'), field(&item[2..])?]
            } else {
                let kind = if matches!(item.as_bytes().first(), Some(b'0' | b'1' | b'2')) {
                    "invalid field specifier"
                } else {
                    "invalid file number in field spec"
                };
                return Err(refusal(format!(
                    "{kind}: '{}'",
                    crate::quoted(&option_bytes(item))
                )));
            };
            self.config.columns.push(column);
        }
        Ok(())
    }
    fn operand(
        &mut self,
        word: String,
        lone: Option<usize>,
        listed: bool,
    ) -> Result<(), StreamError> {
        let position = self.seen;
        self.seen += 1;
        if self.names.len() == 2 {
            let Some(at) = self.names.iter().position(|n| n.lone.is_some() || n.listed) else {
                return Err(refusal(format!(
                    "extra operand '{}'\nTry 'join --help' for more information.",
                    crate::quoted(&option_bytes(&word))
                )));
            };
            let taken = self.names.remove(at);
            if let Some(index) = taken.lone {
                self.lone[index].1 = true;
                self.set_key(self.lone[index].0 - 1, field(&taken.word)?)?;
            } else {
                self.items(&taken.word)?;
            }
        }
        self.names.push(Operand {
            position,
            word,
            lone,
            listed,
        });
        Ok(())
    }
    fn option(&mut self, name: &str, value: &serde_json::Value) -> Result<(), StreamError> {
        if value == &serde_json::Value::Bool(false) {
            return Ok(());
        }
        let text = if value == &serde_json::Value::Bool(true) {
            String::new()
        } else if let Some(text) = value.as_str() {
            text.to_owned()
        } else {
            value.to_string()
        };
        match name {
            "a" | "v" => {
                self.config.unpaired[file_number(&text)? - 1] = true;
                self.config.paired &= name == "a";
            }
            "e" => {
                let filler = option_bytes(&text);
                if self
                    .config
                    .filler
                    .as_ref()
                    .is_some_and(|old| old != &filler)
                {
                    return Err(refusal("conflicting empty-field replacement strings"));
                }
                self.config.filler = Some(filler);
            }
            "args_1" | "2" => self.set_key(usize::from(name == "2"), field(&text)?)?,
            "j" => {
                let key = field(&text)?;
                self.set_key(0, key)?;
                self.set_key(1, key)?;
            }
            "o" if text == "auto" => self.config.auto_columns = true,
            "o" => self.items(&text)?,
            "t" => {
                let raw = option_bytes(&text);
                let tab = match raw.as_slice() {
                    b"" => b"\n".to_vec(),
                    b"\\0" => vec![0],
                    [_] => raw.clone(),
                    _ if self.utf8 && one_utf8_character(&raw) => raw.clone(),
                    _ => {
                        return Err(refusal(format!(
                            "multi-character tab '{}'",
                            crate::quoted(&raw)
                        )));
                    }
                };
                if self
                    .config
                    .delimiter
                    .as_ref()
                    .is_some_and(|old| *old != tab)
                {
                    return Err(refusal("incompatible tabs"));
                }
                if !raw.is_empty() {
                    self.config.separator.clone_from(&tab);
                }
                self.config.delimiter = Some(tab);
            }
            "ignore_case" => self.config.fold_case = true,
            "zero_terminated" => self.config.zero_terminated = true,
            "check_order" => self.config.order = Order::Fail,
            "nocheck_order" => self.config.order = Order::Off,
            "header" => self.config.header = true,
            _ => {}
        }
        Ok(())
    }
}
impl RawOptions {
    fn parse(self) -> Result<Config, StreamError> {
        let mut reading = Reading::new(self.utf8);
        let mut spelled: Option<String> = None;
        let mut fresh = None;
        let mut listing = false;
        for (name, value) in self.options {
            let after_word = spelled.take();
            let after_lone = fresh.take();
            let after_list = std::mem::take(&mut listing);
            if name == "=" {
                spelled = value.as_str().map(str::to_owned);
            } else if name.is_empty() {
                let word = self
                    .operands
                    .get(reading.seen)
                    .cloned()
                    .unwrap_or_else(|| value.as_str().unwrap_or_default().to_owned());
                reading.operand(word, after_lone, after_list)?;
                listing = after_list;
            } else if name == "j" && matches!(after_word.as_deref(), Some("-j1" | "-j2")) {
                fresh = Some(reading.lone.len());
                reading.lone.push((
                    if after_word.as_deref() == Some("-j1") {
                        1
                    } else {
                        2
                    },
                    false,
                ));
            } else {
                reading.option(&name, &value)?;
                listing = name == "o" && value.as_str() != Some("auto");
            }
        }
        if reading.seen == 0 {
            for word in self.operands {
                reading.operand(word, None, false)?;
            }
        }
        if reading.names.len() < 2 && (reading.seen > 0 || !self.argv.is_empty()) {
            let last = reading
                .names
                .last()
                .map(|n| &n.word)
                .map(|last| self.argv.last().unwrap_or(last));
            let after = last
                .map(|last| format!(" after '{}'", crate::quoted(&option_bytes(last))))
                .unwrap_or_default();
            return Err(refusal(format!(
                "missing operand{after}\nTry 'join --help' for more information."
            )));
        }
        for file in [1, 2] {
            if reading
                .lone
                .iter()
                .any(|(number, claimed)| *number == file && !claimed)
            {
                reading.set_key(0, file as u64 - 1)?;
                reading.set_key(1, file as u64 - 1)?;
            }
        }
        if reading.names.len() == 2 {
            reading.config.files = [reading.names[0].position, reading.names[1].position];
            reading.config.names = reading
                .names
                .iter()
                .map(|n| option_bytes(&n.word))
                .collect();
        } else {
            reading.config.names = vec![Vec::new(), Vec::new()];
        }
        reading.config.keys = reading.keys.map(|key| key.unwrap_or(0));
        Ok(reading.config)
    }
}

struct Line {
    text: Vec<u8>,
    fields: Vec<(usize, usize)>,
    key: (usize, usize),
}

impl Line {
    fn field(&self, (start, end): (usize, usize)) -> &[u8] {
        &self.text[start..end]
    }

    fn key(&self) -> &[u8] {
        self.field(self.key)
    }
}

struct Side {
    key: u64,
    shown: bool,
    input: Records,
    count: u64,
    reported: bool,
    line: Option<Line>,
}

/// Where the walk is: each phase that reads waits there for its input.
#[derive(Clone, Copy)]
enum Phase {
    /// Taking each file's first record.
    Open(usize),
    /// Taking each file's first record after the header lines.
    AfterHeader(usize),
    Compare,
    /// Taking the next record of the file whose line went unpaired.
    Unpaired(usize),
    /// Gathering each file's run of records with the same key.
    Group(usize),
    /// Printing the product of two groups, at pair (left, right).
    Pairs(usize, usize),
    /// Past the other file's end, reading on only to print or check order.
    Tail(usize),
    /// Taking the next record there.
    TailRead(usize),
    Done,
}

/// GNU join's walk of two sorted inputs, which `wants` names one at a time,
/// keys compared byte by byte (upper-cased in ASCII under -i). A record
/// whose key sorts before the one above it is named under --check-order,
/// which stops there, and by default only once some line has gone
/// unpaired, once per file and closing with `input is not in sorted order`.
struct Join {
    config: Config,
    terminator: u8,
    sides: [Side; 2],
    layout: Option<Vec<[u64; 2]>>,
    phase: Phase,
    groups: [Vec<Line>; 2],
    lone_seen: bool,
    stderr: Vec<u8>,
    status: i32,
}

impl Join {
    /// Without -t a field is a run of bytes other than space and tab, and
    /// under -z a newline parts fields too; every other byte, \v, \f and
    /// \r included, belongs to a field.
    fn split(&self, side: usize, text: Vec<u8>) -> Line {
        let mut fields = Vec::new();
        match self.config.delimiter.as_deref() {
            _ if text.is_empty() => {}
            None => {
                let blank = |b: u8| b == b' ' || b == b'\t' || (b == b'\n' && self.terminator == 0);
                let mut at = 0;
                while at < text.len() {
                    if blank(text[at]) {
                        at += 1;
                        continue;
                    }
                    let start = at;
                    while at < text.len() && !blank(text[at]) {
                        at += 1;
                    }
                    fields.push((start, at));
                }
            }
            Some(b"\n") => fields.push((0, text.len())),
            Some(&[byte]) if self.config.utf8 && in_some_character(byte) => {
                // A tab of one byte that can be part of a character matches
                // only where it stands alone, so the search steps a
                // character at a time and a byte inside one never matches.
                // A byte no character holds, or a whole multibyte tab, which
                // starts with a lead byte no character holds inside it, is
                // found by the byte search below.
                let mut start = 0;
                let mut at = 0;
                while at < text.len() {
                    let len = unit_len(&text[at..]);
                    if text[at..at + len] == [byte] {
                        fields.push((start, at));
                        start = at + len;
                    }
                    at += len;
                }
                fields.push((start, text.len()));
            }
            Some(delimiter) => {
                let mut start = 0;
                for at in memchr::memmem::find_iter(&text, delimiter) {
                    fields.push((start, at));
                    start = at + delimiter.len();
                }
                fields.push((start, text.len()));
            }
        }
        let key = usize::try_from(self.sides[side].key)
            .ok()
            .and_then(|k| fields.get(k).copied())
            .unwrap_or((0, 0));
        Line { text, fields, key }
    }

    fn compare(&self, left: &[u8], right: &[u8]) -> std::cmp::Ordering {
        if self.config.fold_case {
            left.iter()
                .map(u8::to_ascii_uppercase)
                .cmp(right.iter().map(u8::to_ascii_uppercase))
        } else {
            left.cmp(right)
        }
    }

    /// Wait in the current phase if the input has not arrived yet.
    fn advance(&mut self, side: usize) -> bool {
        let line = match self.sides[side].input.next(self.terminator) {
            Take::Wait => return false,
            Take::End => {
                self.sides[side].line = None;
                return true;
            }
            Take::Record(text) => text,
        };
        self.sides[side].count += 1;
        let line = self.split(side, line);
        let check = match self.config.order {
            Order::Off => false,
            Order::Warn => self.lone_seen && !self.sides[side].reported,
            Order::Fail => true,
        };
        if check {
            // Every record in the group compares equal to its first key.
            let previous = match self.phase {
                Phase::Group(_) => self.groups[side].first(),
                Phase::Unpaired(_) | Phase::TailRead(_) => self.sides[side].line.as_ref(),
                _ => None,
            };
            if let Some(previous) = previous {
                if self.compare(line.key(), previous.key()).is_lt()
                    && self.out_of_order(side, &line)
                {
                    self.groups = Default::default();
                    self.phase = Phase::Done;
                    return false;
                }
            }
        }
        self.sides[side].line = Some(line);
        true
    }

    fn out_of_order(&mut self, side: usize, line: &Line) -> bool {
        let state = &mut self.sides[side];
        let shown = line.text.split(|b| *b == 0).next().unwrap_or_default();
        self.stderr.extend_from_slice(b"join: ");
        self.stderr.extend_from_slice(&self.config.names[side]);
        self.stderr
            .extend_from_slice(format!(":{}: is not sorted: ", state.count).as_bytes());
        self.stderr.extend_from_slice(shown);
        self.stderr.push(b'\n');
        self.status = 1;
        state.reported = true;
        self.config.order == Order::Fail
    }

    fn still_reading(&self, side: usize) -> bool {
        let state = &self.sides[side];
        state.shown
            || self.config.order == Order::Fail
            || (self.config.order == Order::Warn && !state.reported)
    }

    fn settle_layout(&mut self) {
        if self.layout.is_some() || !self.config.auto_columns {
            return;
        }
        let mut layout = vec![[0, 0]];
        for (number, side) in self.sides.iter().enumerate() {
            let count = side.line.as_ref().map_or(0, |line| line.fields.len());
            layout.extend(
                (0..count as u64)
                    .filter(|i| *i != side.key)
                    .map(|i| [number as u64 + 1, i]),
            );
        }
        self.layout = Some(layout);
    }

    fn print_field(&self, value: &[u8], first: bool, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if !first {
            out.extend_from_slice(&self.config.separator);
        }
        let value = match &self.config.filler {
            Some(filler) if value.is_empty() => filler,
            _ => value,
        };
        // A line may name one field any number of times.
        if !memory_fits(value.len()) {
            return Err(exhausted());
        }
        out.extend_from_slice(value);
        Ok(())
    }

    /// A joined line shows FILE1's spelling of the key, as -i joins `a`
    /// with `A`.
    fn print(&self, lines: [Option<&Line>; 2], out: &mut Vec<u8>) -> Result<(), StreamError> {
        let key = lines[0].or(lines[1]).unwrap().key();
        if let Some(layout) = &self.layout {
            for (at, &[number, index]) in layout.iter().enumerate() {
                let value = if number == 0 {
                    key
                } else {
                    match (lines[(number - 1) as usize], usize::try_from(index)) {
                        (Some(line), Ok(i)) if i < line.fields.len() => line.field(line.fields[i]),
                        _ => &[],
                    }
                };
                self.print_field(value, at == 0, out)?;
            }
        } else {
            self.print_field(key, true, out)?;
            for (side, line) in lines.into_iter().enumerate() {
                let Some(line) = line else { continue };
                for (index, &span) in line.fields.iter().enumerate() {
                    if index as u64 != self.sides[side].key {
                        self.print_field(line.field(span), false, out)?;
                    }
                }
            }
        }
        out.push(self.terminator);
        Ok(())
    }

    fn print_current(&self, side: usize, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if self.sides[side].shown {
            let mut lines = [None, None];
            lines[side] = self.sides[side].line.as_ref();
            self.print(lines, out)?;
        }
        Ok(())
    }

    fn pump(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        let limit = out.len().saturating_add(OUTPUT);
        loop {
            if out.len() >= limit && self.busy() {
                return Ok(());
            }
            match self.phase {
                Phase::Open(side) | Phase::AfterHeader(side) => {
                    let header = matches!(self.phase, Phase::AfterHeader(_));
                    if !self.advance(side) {
                        return Ok(());
                    }
                    if side == 0 {
                        self.phase = if header {
                            Phase::AfterHeader(1)
                        } else {
                            Phase::Open(1)
                        };
                        continue;
                    }
                    self.phase = Phase::Compare;
                    if !header {
                        self.settle_layout();
                        let lines = [self.sides[0].line.as_ref(), self.sides[1].line.as_ref()];
                        if self.config.header && lines.iter().any(Option::is_some) {
                            // Even -v prints headers, which never affect order checks.
                            self.print(lines, out)?;
                            self.phase = Phase::AfterHeader(0);
                        }
                    }
                }
                Phase::Compare => {
                    let (Some(left), Some(right)) = (&self.sides[0].line, &self.sides[1].line)
                    else {
                        self.phase = Phase::Tail(0);
                        continue;
                    };
                    let order = self.compare(left.key(), right.key());
                    if order.is_eq() {
                        for (group, side) in self.groups.iter_mut().zip(&mut self.sides) {
                            group.push(side.line.take().unwrap());
                        }
                        self.phase = Phase::Group(0);
                        continue;
                    }
                    // The next line is read, and its order checked, before
                    // this one counts as unpaired (GNU 9.7).
                    let side = usize::from(order.is_gt());
                    self.print_current(side, out)?;
                    self.phase = Phase::Unpaired(side);
                }
                Phase::Unpaired(side) => {
                    if !self.advance(side) {
                        return Ok(());
                    }
                    self.lone_seen = true;
                    self.phase = Phase::Compare;
                }
                Phase::Group(side) => {
                    if !self.advance(side) {
                        return Ok(());
                    }
                    match self.sides[side].line.take() {
                        Some(line) if self.compare(line.key(), self.groups[0][0].key()).is_eq() => {
                            if self.config.paired {
                                self.groups[side].push(line);
                            }
                        }
                        next => {
                            self.sides[side].line = next;
                            self.phase = if side == 0 {
                                Phase::Group(1)
                            } else {
                                Phase::Pairs(0, 0)
                            };
                        }
                    }
                }
                Phase::Pairs(mut i, mut j) => {
                    // Two groups of n equal keys make n * n lines, so they
                    // are handed on as they fill.
                    let [left, right] = &self.groups;
                    while self.config.paired && i < left.len() {
                        if out.len() >= limit {
                            self.phase = Phase::Pairs(i, j);
                            return Ok(());
                        }
                        self.print([Some(&left[i]), Some(&right[j])], out)?;
                        j += 1;
                        if j == right.len() {
                            i += 1;
                            j = 0;
                        }
                    }
                    for group in &mut self.groups {
                        group.clear();
                        if group.capacity() > KEPT / size_of::<Line>() {
                            *group = Vec::new();
                        }
                    }
                    self.phase = Phase::Compare;
                }
                Phase::Tail(side) => {
                    // Once the other file has ended no line counts as
                    // unpaired.
                    if self.sides[side].line.is_some() && self.still_reading(side) {
                        self.print_current(side, out)?;
                        self.phase = Phase::TailRead(side);
                    } else if side == 0 {
                        self.phase = Phase::Tail(1);
                    } else {
                        if self.config.order == Order::Warn && self.sides.iter().any(|s| s.reported)
                        {
                            self.stderr
                                .extend_from_slice(b"join: input is not in sorted order\n");
                        }
                        self.phase = Phase::Done;
                        return Ok(());
                    }
                }
                Phase::TailRead(side) => {
                    if !self.advance(side) {
                        return Ok(());
                    }
                    self.phase = Phase::Tail(side);
                }
                Phase::Done => return Ok(()),
            }
        }
    }
}

impl Stream for Join {
    fn metadata(&self, out: &mut Vec<u8>) {
        out.extend_from_slice(&serde_json::to_vec(&self.config).expect("join configuration"));
    }
    fn feed(&mut self, _: &[u8], _: &mut Vec<u8>) -> Result<(), StreamError> {
        Err(StreamError::new("join reads two inputs"))
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.pump(out)
    }

    fn wants(&self) -> Option<usize> {
        match self.phase {
            Phase::Open(side)
            | Phase::AfterHeader(side)
            | Phase::Unpaired(side)
            | Phase::Group(side)
            | Phase::TailRead(side) => Some(side),
            _ => None,
        }
    }

    fn feed_input(
        &mut self,
        side: usize,
        input: &[u8],
        out: &mut Vec<u8>,
    ) -> Result<(), StreamError> {
        self.sides[side.min(1)]
            .input
            .push(input)
            .map_err(|_| exhausted())?;
        self.pump(out)
    }

    fn end_input(&mut self, side: usize, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.sides[side.min(1)].input.end();
        self.pump(out)
    }

    fn busy(&self) -> bool {
        matches!(
            self.phase,
            Phase::Pairs(..) | Phase::Compare | Phase::Tail(_)
        )
    }

    fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.pump(out)
    }

    fn status(&self) -> i32 {
        self.status
    }

    fn take_stderr(&mut self, err: &mut Vec<u8>) {
        err.append(&mut self.stderr);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config;
    use crate::io::memory::within;

    fn join(options: &str, left: &[u8], right: &[u8]) -> (Vec<u8>, Vec<u8>, i32) {
        let config = config(
            r#"{"keys":[0,0],"unpaired":[false,false],"paired":true,"filler":null,"columns":[],"auto_columns":false,"delimiter":null,"separator":" ","fold_case":false,"zero_terminated":false,"order":"warn","header":false,"names":["a","b"]}"#,
            options,
        );
        let mut stream = open(config.as_bytes()).unwrap();
        let inputs = [left, right];
        let mut at = [0, 0];
        let mut out = Vec::new();
        loop {
            while stream.busy() {
                let mut piece = Vec::new();
                stream.drain(&mut piece).unwrap();
                assert!(piece.len() < OUTPUT + 4096);
                out.extend(piece);
            }
            let Some(side) = stream.wants() else { break };
            if at[side] == inputs[side].len() {
                stream.end_input(side, &mut out).unwrap();
            } else {
                let byte = &inputs[side][at[side]..at[side] + 1];
                stream.feed_input(side, byte, &mut out).unwrap();
                at[side] += 1;
            }
        }
        stream.finish(&mut out).unwrap();
        let mut err = Vec::new();
        stream.take_stderr(&mut err);
        (out, err, stream.status())
    }

    #[test]
    fn pairs_unpaired_lines_and_layouts() {
        let plain = join("{}", b"a 1\nb 2\nc 3\n", b"a x\nc y\nd z\n");
        assert_eq!(plain.0, b"a 1 x\nc 3 y\n");
        let options = r#"{"unpaired":[true,true],"filler":"-","columns":[[0,0],[1,1],[2,1]]}"#;
        let listed = join(options, b"a 1\nb 2\n", b"a x\nc y\n");
        assert_eq!(listed.0, b"a 1 x\nb 2 -\nc - y\n");
        let options = r#"{"delimiter":",","separator":",","auto_columns":true,"header":true}"#;
        let auto = join(options, b"k,v\na,1,extra\n", b"k,w\na,2\n");
        assert_eq!(auto.0, b"k,v,w\na,1,2\n");
        assert_eq!(
            join(r#"{"fold_case":true}"#, b"A 1\n", b"a 2\n").0,
            b"A 1 2\n"
        );
        let whole = join(r#"{"delimiter":"\n","separator":":"}"#, b"a b\n", b"a b\n");
        assert_eq!(whole.0, b"a b\n");
    }

    #[test]
    fn a_line_takes_no_more_at_once_than_the_host_allows() {
        let filler = "e".repeat(2000);
        let options = [["o", "1.2,2.7,1.2"], ["e", &filler]];
        let config = serde_json::json!({
            "options": options, "operands": ["a", "b"], "argv": ["a", "b"],
        });
        let run = || {
            let mut stream = open(config.to_string().as_bytes()).unwrap();
            let mut out = Vec::new();
            stream.feed_input(0, b"a 1\n", &mut out)?;
            stream.end_input(0, &mut out)?;
            stream.feed_input(1, b"a 2\n", &mut out)?;
            stream.end_input(1, &mut out)?;
            while stream.busy() {
                stream.drain(&mut out)?;
            }
            Ok::<_, StreamError>(out)
        };
        let refused = within(1000, run).unwrap_err();
        assert_eq!(refused.message, "join: memory exhausted");
        let whole = format!("1 {filler} 1\n");
        assert_eq!(within(3000, run).unwrap(), whole.as_bytes());
    }

    #[test]
    fn equal_key_groups_print_their_product_in_bounded_pieces() {
        let left = b"k l\n".repeat(300);
        let right = b"k r\n".repeat(300);
        assert_eq!(join("{}", &left, &right).0, b"k l r\n".repeat(90000));
    }

    #[test]
    fn expanded_unpaired_rows_yield_between_writes() {
        let config = br#"{"options":[["a","1"],["o","0,2.2"],["e","0123456789abcdef"]],"operands":["a","b"],"argv":["a","b"]}"#;
        for right in [b"z\n".as_slice(), b""] {
            let mut stream = open(config).unwrap();
            let mut out = Vec::new();
            stream
                .feed_input(0, &b"x\n".repeat(8192), &mut out)
                .unwrap();
            if right.is_empty() {
                stream.end_input(1, &mut out).unwrap();
            } else {
                stream.feed_input(1, right, &mut out).unwrap();
            }
            let mut total = 0;
            loop {
                assert!(out.len() < OUTPUT + 19);
                total += out.len();
                if !stream.busy() {
                    break;
                }
                out.clear();
                stream.drain(&mut out).unwrap();
            }
            assert_eq!(total, 8192 * 19);
            assert_eq!(stream.wants(), Some(0));
        }
    }

    #[test]
    fn disorder_is_named_once_a_line_goes_unpaired() {
        let unnamed = join("{}", b"a 1\nc 2\nb 3\n", b"a x\nz q\n");
        assert_eq!(unnamed, (b"a 1 x\n".to_vec(), vec![], 0));
        let named = join("{}", b"a 1\nc 2\nd 3\nb 4\n", b"a x\nz q\n");
        let notice = b"join: a:4: is not sorted: b 4\njoin: input is not in sorted order\n";
        assert_eq!((named.1, named.2), (notice.to_vec(), 1));
        let failed = join(r#"{"order":"fail"}"#, b"b 1\na 2\n", b"b x\n");
        let line = b"join: a:2: is not sorted: a 2\n";
        assert_eq!(failed, (vec![], line.to_vec(), 1));
    }

    #[test]
    fn a_utf8_locale_takes_one_whole_character_as_the_tab() {
        let tab = |utf8: bool, text: &str| {
            let raw = super::RawOptions {
                options: vec![("t".to_owned(), serde_json::Value::from(text))],
                operands: vec!["a".to_owned(), "b".to_owned()],
                argv: Vec::new(),
                utf8,
            };
            raw.parse()
                .map(|config| config.delimiter)
                .map_err(|r| r.message)
        };
        assert_eq!(
            tab(true, "\u{c3}\u{a9}"),
            Ok(Some("\u{e9}".as_bytes().to_vec()))
        );
        assert_eq!(tab(true, "\u{ff}"), Ok(Some(vec![0xff])));
        let refused = "join: multi-character tab '\\303\\251'";
        assert_eq!(tab(false, "\u{c3}\u{a9}"), Err(refused.to_owned()));
        assert!(tab(true, "ab").is_err());
        let options = r#"{"delimiter":"\u00c3\u00a9","separator":"\u00c3\u00a9","utf8":true}"#;
        let joined = join(
            options,
            "1\u{e9}a\u{e9}\u{e9}\n".as_bytes(),
            "1\u{e9}b\n".as_bytes(),
        );
        assert_eq!(joined.0, "1\u{e9}a\u{e9}\u{e9}\u{e9}b\n".as_bytes());
    }

    #[test]
    fn a_refused_operand_is_quoted_by_its_bytes() {
        let refused = |operands: &[&str]| {
            let raw = super::RawOptions {
                options: Vec::new(),
                operands: operands.iter().map(|&word| word.to_owned()).collect(),
                argv: operands.iter().map(|&word| word.to_owned()).collect(),
                utf8: true,
            };
            raw.parse().err().expect("a refusal").message
        };
        let hint = "Try 'join --help' for more information.";
        assert_eq!(
            refused(&["a", "b", "c\u{ff}"]),
            format!("join: extra operand 'c\\377'\n{hint}")
        );
        assert_eq!(
            refused(&["a\u{ff}"]),
            format!("join: missing operand after 'a\\377'\n{hint}")
        );
    }

    #[test]
    fn a_utf8_tab_never_matches_inside_a_character() {
        let options =
            |tab: &str| format!(r#"{{"delimiter":"{tab}","separator":"{tab}","utf8":true}}"#);
        let left = "\u{e9}X\n".as_bytes();
        let right = "\u{e9}Y\n".as_bytes();
        assert_eq!(join(&options("\\u00a9"), left, right).0, b"");
        assert_eq!(join(&options("\\u00c3"), left, right).0, b"");
        let joined = join(&options("\\u00a9"), b"1\xa9X\n", b"1\xa9Y\n");
        assert_eq!(joined.0, b"1\xa9X\xa9Y\n");
        let joined = join(&options("\\u00ff"), b"1\xffX\n", b"1\xffY\n");
        assert_eq!(joined.0, b"1\xffX\xffY\n");
        let ee = options("\\u00c3\\u00a9");
        let joined = join(&ee, "1\u{e9}a\n".as_bytes(), "1\u{e9}b\n".as_bytes());
        assert_eq!(joined.0, "1\u{e9}a\u{e9}b\n".as_bytes());
    }

    #[test]
    fn a_resolved_multibyte_tab_needs_a_utf8_locale() {
        let config = config(
            r#"{"keys":[0,0],"unpaired":[false,false],"paired":true,"filler":null,"columns":[],"auto_columns":false,"delimiter":null,"separator":" ","fold_case":false,"zero_terminated":false,"order":"warn","header":false,"names":["a","b"]}"#,
            r#"{"delimiter":"\u00c3\u00a9","separator":"\u00c3\u00a9"}"#,
        );
        assert!(open(config.as_bytes()).is_err());
    }

    #[test]
    fn a_resolved_tab_of_several_characters_is_refused() {
        let config = config(
            r#"{"keys":[0,0],"unpaired":[false,false],"paired":true,"filler":null,"columns":[],"auto_columns":false,"delimiter":null,"separator":" ","fold_case":false,"zero_terminated":false,"order":"warn","header":false,"names":["a","b"]}"#,
            r#"{"delimiter":"::","separator":"::"}"#,
        );
        assert!(open(config.as_bytes()).is_err());
    }
}
