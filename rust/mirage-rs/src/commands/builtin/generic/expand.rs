use serde::{Deserialize, Serialize};

use crate::utils::width::TAB_WIDTH;
use crate::{Stream, StreamError, constants::OUTPUT, parse_config};

/// One resolved `-t` list: the explicit stops in typed order, `/N`'s
/// multiple past them and `+N`'s step from the last of them. All empty is
/// the default size 8.
#[derive(Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Tabs {
    #[serde(deserialize_with = "stops")]
    stops: Vec<u64>,
    #[serde(deserialize_with = "crate::saturating_u64")]
    extend: u64,
    #[serde(deserialize_with = "crate::saturating_u64")]
    increment: u64,
}

fn stops<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Vec<u64>, D::Error> {
    #[derive(Deserialize)]
    struct Stop(#[serde(deserialize_with = "crate::saturating_u64")] u64);
    Ok(Vec::<Stop>::deserialize(deserializer)?
        .into_iter()
        .map(|Stop(stop)| stop)
        .collect())
}

#[derive(Deserialize)]
#[serde(untagged)]
enum TabInput {
    Stops(Tabs),
    Lists(#[serde(deserialize_with = "crate::latin1_list")] Vec<Vec<u8>>),
}

impl TabInput {
    fn parse(self, prog: &str) -> Result<Tabs, StreamError> {
        match self {
            Self::Stops(tabs) => Ok(tabs),
            Self::Lists(lists) => Tabs::parse(&lists, prog),
        }
    }
}

impl Tabs {
    fn parse(lists: &[Vec<u8>], prog: &str) -> Result<Self, StreamError> {
        let mut tabs = Self::default();
        for raw in lists {
            let mut at = 0;
            let mut waiting = Vec::new();
            let mut given = None;
            let mut problems = Vec::new();
            while at < raw.len() {
                match raw[at] {
                    b',' | b' ' | b'\t' => {
                        at += 1;
                        continue;
                    }
                    b'+' | b'/' => {
                        waiting.push(raw[at]);
                        at += 1;
                        continue;
                    }
                    b'0'..=b'9' => {}
                    _ => {
                        problems.push(format!(
                            "{prog}: tab size contains invalid character(s): '{}'",
                            crate::quoted(&raw[at..])
                        ));
                        break;
                    }
                }
                let mut value = 0u64;
                let mut oversized = false;
                let mut misplaced = Vec::new();
                while at < raw.len() && !matches!(raw[at], b',' | b' ' | b'\t') {
                    let byte = raw[at];
                    if matches!(byte, b'+' | b'/') {
                        problems.push(format!(
                            "{prog}: '{}' specifier not at start of number: '{}'",
                            char::from(byte),
                            crate::quoted(&raw[at..])
                        ));
                        misplaced.push(byte);
                        at += 1;
                    } else if byte.is_ascii_digit() {
                        let start = at;
                        let mut run = 0u64;
                        while at < raw.len() && raw[at].is_ascii_digit() {
                            run = run
                                .saturating_mul(10)
                                .saturating_add(u64::from(raw[at] - b'0'));
                            value = value
                                .saturating_mul(10)
                                .saturating_add(u64::from(raw[at] - b'0'));
                            at += 1;
                        }
                        if run > i64::MAX as u64 {
                            problems.push(format!(
                                "{prog}: tab stop is too large '{}'",
                                crate::quoted(&raw[start..at])
                            ));
                            oversized = true;
                        }
                    } else {
                        problems.push(format!(
                            "{prog}: tab size contains invalid character(s): '{}'",
                            crate::quoted(&raw[at..])
                        ));
                        return Err(StreamError::new(problems.join("\n")));
                    }
                }
                if !oversized {
                    if waiting.is_empty() {
                        if let Some(given) = given {
                            problems.push(format!(
                                "{prog}: '{}' specifier only allowed with the last value",
                                char::from(given)
                            ));
                            break;
                        }
                        tabs.stops.push(value);
                    } else {
                        let size = if waiting.contains(&b'/') { b'/' } else { b'+' };
                        let (own, other) = if size == b'/' {
                            (&mut tabs.extend, tabs.increment)
                        } else {
                            (&mut tabs.increment, tabs.extend)
                        };
                        if *own != 0 {
                            problems.push(format!(
                                "{prog}: '{}' specifier only allowed with the last value",
                                char::from(size)
                            ));
                            break;
                        }
                        if value != 0 {
                            if other != 0 {
                                problems.push(format!(
                                    "{prog}: '/' specifier is mutually exclusive with '+'"
                                ));
                                break;
                            }
                            *own = value;
                            given = waiting.last().copied();
                            waiting.clear();
                        }
                    }
                }
                waiting.extend(misplaced);
            }
            if !problems.is_empty() {
                return Err(StreamError::new(problems.join("\n")));
            }
        }
        let mut previous = 0;
        for &stop in &tabs.stops {
            if stop == 0 {
                return Err(StreamError::new(format!("{prog}: tab size cannot be 0")));
            }
            if stop <= previous {
                return Err(StreamError::new(format!(
                    "{prog}: tab sizes must be ascending"
                )));
            }
            previous = stop;
        }
        Ok(tabs)
    }

    /// The column a TAB in `column` pads to: the first stop past it, then
    /// `/N`'s next multiple, `+N`'s next step, one stop repeating as a
    /// size, several stops one blank at a time, none the default 8.
    fn next(&self, column: u64) -> u64 {
        if let Some(&stop) = self.stops.iter().find(|&&stop| stop > column) {
            return stop;
        }
        if self.extend != 0 {
            return column.saturating_add(self.extend - column % self.extend);
        }
        let last = self.stops.last().copied().unwrap_or(0);
        if let Some(steps) = (column - last).checked_div(self.increment) {
            return last.saturating_add(self.increment.saturating_mul(steps + 1));
        }
        match self.stops.as_slice() {
            [size] => column.saturating_add(size - column % size),
            [] => column + TAB_WIDTH - column % TAB_WIDTH,
            _ => column.saturating_add(1),
        }
    }

    /// Whether `column` is a tab stop, which the blanks before it may be
    /// joined into a TAB at. Past several explicit stops there is none.
    fn is_stop(&self, column: u64) -> bool {
        if column == 0 {
            return false;
        }
        let last = self.stops.last().copied().unwrap_or(0);
        if column <= last {
            return self.stops.contains(&column);
        }
        if self.extend != 0 {
            column % self.extend == 0
        } else if self.increment != 0 {
            (column - last) % self.increment == 0
        } else {
            match self.stops.as_slice() {
                [size] => column % size == 0,
                [] => column % TAB_WIDTH == 0,
                _ => false,
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ExpandConfig {
    tabs: TabInput,
    initial_only: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UnexpandConfig {
    tabs: TabInput,
    all: bool,
}

pub(crate) fn open_expand(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    let config = parse_config::<ExpandConfig>(config)?;
    Ok(Box::new(Expand {
        tabs: config.tabs.parse("expand")?,
        initial_only: config.initial_only,
        column: 0,
        leading: true,
        pad: 0,
        input: Vec::new(),
        at: 0,
    }))
}

pub(crate) fn open_unexpand(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    let config = parse_config::<UnexpandConfig>(config)?;
    Ok(Box::new(Unexpand {
        tabs: config.tabs.parse("unexpand")?,
        all: config.all,
        column: 0,
        converting: true,
        leading: true,
        blanks: Vec::new(),
        run: 0,
        lone: None,
    }))
}

/// expand as GNU 9.7 expands, a byte a column: a TAB pads with blanks to
/// its stop, a backspace steps back one column (never past 0) and only a
/// newline starts the count again. With `initial_only` only the blanks
/// before a line's first other byte are expanded.
struct Expand {
    tabs: Tabs,
    initial_only: bool,
    column: u64,
    leading: bool,
    /// Blanks still owed for the last TAB.
    pad: u64,
    input: Vec<u8>,
    at: usize,
}

impl Expand {
    /// Up to a window of output, a run of bytes that are no TAB, newline or
    /// backspace copied at once. A push per byte stores the vector's length
    /// each time, and that store stalls behind the byte's own when the
    /// buffer sits in a transparent huge page, where glibc 2.42 and later
    /// leave it once the heap has grown.
    fn step(&mut self, out: &mut Vec<u8>) {
        let limit = out.len() + OUTPUT;
        loop {
            if self.pad > 0 {
                let room = (limit.saturating_sub(out.len()) as u64).min(self.pad);
                out.resize(out.len() + room as usize, b' ');
                self.pad -= room;
                if self.pad > 0 {
                    return;
                }
            }
            // A full window can also consume the last byte. In that
            // case busy() is false and no drain will retire the input.
            let Some(&byte) = self.input.get(self.at) else {
                self.input.clear();
                crate::release_capacity(&mut self.input);
                self.at = 0;
                return;
            };
            if out.len() >= limit {
                return;
            }
            let rest = &self.input[self.at..];
            let window = &rest[..rest.len().min(limit - out.len())];
            let plain = memchr::memchr3(b'\t', b'\n', b'\x08', window).unwrap_or(window.len());
            if plain > 0 {
                let run = &window[..plain];
                out.extend_from_slice(run);
                self.column = self.column.saturating_add(plain as u64);
                if self.leading {
                    self.leading = run.iter().all(|&byte| byte == b' ');
                }
                self.at += plain;
                continue;
            }
            self.at += 1;
            match byte {
                b'\t' if self.leading || !self.initial_only => {
                    let target = self.tabs.next(self.column);
                    self.pad = target - self.column;
                    self.column = target;
                }
                b'\n' => {
                    out.push(byte);
                    self.column = 0;
                    self.leading = true;
                }
                b'\x08' => {
                    out.push(byte);
                    self.column = self.column.saturating_sub(1);
                    self.leading = false;
                }
                _ => {
                    out.push(byte);
                    self.column = self.column.saturating_add(1);
                    self.leading &= byte == b' ';
                }
            }
        }
    }
}

impl Stream for Expand {
    fn metadata(&self, out: &mut Vec<u8>) {
        out.extend_from_slice(&serde_json::to_vec(&self.tabs).expect("tab configuration"));
    }
    fn feed(&mut self, input: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        if self.busy() {
            return Err(StreamError::new("expand input must be drained"));
        }
        self.input.extend_from_slice(input);
        self.step(out);
        Ok(())
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.step(out);
        Ok(())
    }

    fn busy(&self) -> bool {
        self.pad > 0 || self.at < self.input.len()
    }

    fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.step(out);
        Ok(())
    }
}

/// unexpand as GNU 9.7 unexpands, a byte a column: the blanks that reach a
/// tab stop become one TAB, only a line's leading blanks unless `all`. A
/// lone space before a stop becomes one when it leads the line, follows
/// other blanks, or is followed by a blank with a stop still ahead; a blank
/// with none ahead ends the converting. A backspace steps back one column.
struct Unexpand {
    tabs: Tabs,
    all: bool,
    column: u64,
    converting: bool,
    leading: bool,
    /// The blanks read since the last stop.
    blanks: Vec<u8>,
    /// The blanks read since the last other byte.
    run: usize,
    /// A lone space reached a stop. A following convertible blank can
    /// promote it to a TAB even when the run so far did not.
    lone: Option<bool>,
}

impl Tabs {
    /// Whether a tab stop lies past `column`.
    fn ahead(&self, column: u64) -> bool {
        self.extend != 0
            || self.increment != 0
            || self.stops.len() < 2
            || self.stops.last().is_some_and(|&last| last > column)
    }
}

impl Stream for Unexpand {
    fn metadata(&self, out: &mut Vec<u8>) {
        out.extend_from_slice(&serde_json::to_vec(&self.tabs).expect("tab configuration"));
    }
    /// With nothing held, a run of bytes that change nothing but the column
    /// is copied at once, for the reason `Expand::step` gives. While
    /// converting the run ends at a blank, newline or backspace; past the
    /// converting part of a line it is the rest of the line, since the
    /// column and the runs are read only while converting and the newline
    /// starts both over.
    fn feed(&mut self, input: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        out.reserve(input.len());
        let mut at = 0;
        while let Some(&byte) = input.get(at) {
            if self.lone.is_none() && self.blanks.is_empty() {
                let rest = &input[at..];
                let plain = if self.converting {
                    rest.iter()
                        .position(|&byte| matches!(byte, b' ' | b'\t' | b'\n' | b'\x08'))
                } else {
                    memchr::memchr(b'\n', rest)
                }
                .unwrap_or(rest.len());
                if plain > 0 {
                    out.extend_from_slice(&rest[..plain]);
                    if self.converting {
                        self.column = self.column.saturating_add(plain as u64);
                        self.run = 0;
                        self.converting = self.all;
                        self.leading = false;
                    }
                    at += plain;
                    continue;
                }
            }
            at += 1;
            let blank = byte == b' ' || byte == b'\t';
            let converting = self.converting && blank && self.tabs.ahead(self.column);
            if let Some(tab) = self.lone.take() {
                out.push(if tab || converting { b'\t' } else { b' ' });
            }
            if converting {
                self.column = if byte == b'\t' {
                    self.tabs.next(self.column)
                } else {
                    self.column.saturating_add(1)
                };
                self.blanks.push(byte);
                self.run += 1;
                if self.tabs.is_stop(self.column) {
                    if self.blanks == b" " {
                        self.lone = Some(self.leading || self.run > 1);
                    } else {
                        out.push(b'\t');
                    }
                    self.blanks.clear();
                    crate::release_capacity(&mut self.blanks);
                }
                continue;
            }
            if !self.blanks.is_empty() {
                out.append(&mut self.blanks);
                crate::release_capacity(&mut self.blanks);
            }
            out.push(byte);
            if blank {
                self.converting = false;
                continue;
            }
            self.run = 0;
            match byte {
                b'\n' => {
                    self.column = 0;
                    self.converting = true;
                    self.leading = true;
                    continue;
                }
                b'\x08' => self.column = self.column.saturating_sub(1),
                _ => self.column = self.column.saturating_add(1),
            }
            self.converting &= self.all;
            self.leading = false;
        }
        Ok(())
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if let Some(tab) = self.lone.take() {
            out.push(if tab { b'\t' } else { b' ' });
        }
        out.append(&mut self.blanks);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use crate::{open, run};

    fn tabs(stops: &[u64], extend: u64, increment: u64) -> Value {
        json!({"stops": stops, "extend": extend, "increment": increment})
    }

    fn splits(kind: &str, config: &Value, input: &[u8]) -> Vec<u8> {
        let config = config.to_string();
        let whole = run(kind, &config, &[input]).0;
        for split in 0..=input.len() {
            assert_eq!(
                run(kind, &config, &[&input[..split], &input[split..]]).0,
                whole
            );
        }
        whole
    }

    fn expand(tabs: Value, initial_only: bool, input: &[u8]) -> Vec<u8> {
        splits(
            "expand",
            &json!({"tabs": tabs, "initial_only": initial_only}),
            input,
        )
    }

    fn unexpand(tabs: Value, all: bool, input: &[u8]) -> Vec<u8> {
        splits("unexpand", &json!({"tabs": tabs, "all": all}), input)
    }

    #[test]
    fn expand_pads_to_each_kind_of_stop() {
        let input = b"a\tb\tc\td\te\n";
        assert_eq!(
            expand(tabs(&[], 0, 0), false, input),
            b"a       b       c       d       e\n"
        );
        assert_eq!(expand(tabs(&[3], 0, 0), false, input), b"a  b  c  d  e\n");
        assert_eq!(expand(tabs(&[2, 5], 0, 0), false, input), b"a b  c d e\n");
        assert_eq!(expand(tabs(&[2], 4, 0), false, input), b"a b c   d   e\n");
        assert_eq!(expand(tabs(&[2], 0, 4), false, input), b"a b   c   d   e\n");
        assert_eq!(
            expand(tabs(&[], 0, 0), false, b"a\r\x08\x08\tb\xc3\xa9\tc\n"),
            b"a\r\x08\x08        b\xc3\xa9     c\n"
        );
        assert_eq!(
            expand(tabs(&[1, 3], 0, 0), true, b"\ta\tb\n \tc\n"),
            b" a\tb\n   c\n"
        );
    }

    #[test]
    fn exact_windows_end_before_the_next_input() {
        let config = br#"{"tabs":[],"initial_only":false}"#;
        let mut stream = open("expand", config).unwrap();
        let mut out = Vec::new();
        for input in [vec![b'x'; super::OUTPUT], vec![b'\t'; super::OUTPUT / 4]] {
            stream.feed(&input, &mut out).unwrap();
            while stream.busy() {
                stream.drain(&mut out).unwrap();
            }
        }
        stream.feed(b"x\ty\n", &mut out).unwrap();
        stream.finish(&mut out).unwrap();
        assert_eq!(
            out,
            [
                vec![b'x'; super::OUTPUT],
                vec![b' '; super::OUTPUT * 2],
                b"x       y\n".to_vec()
            ]
            .concat()
        );
    }

    #[test]
    fn a_far_stop_pads_a_window_per_call() {
        let config = json!({"tabs": tabs(&[1 << 20], 0, 0), "initial_only": false}).to_string();
        let mut stream = open("expand", config.as_bytes()).unwrap();
        let mut out = Vec::new();
        stream.feed(b"\tx", &mut out).unwrap();
        assert!(out.len() <= 64 * 1024 && stream.busy());
        while stream.busy() {
            let mut window = Vec::new();
            stream.drain(&mut window).unwrap();
            assert!(window.len() <= 64 * 1024);
            out.extend(window);
        }
        assert_eq!(out.len(), (1 << 20) + 1);
    }

    // A run of plain bytes is copied at once but still stops at the
    // window, so one call over a long line writes at most a window and the
    // rest drains; the run's letters end the leading blanks, so `-i` keeps
    // the TAB after them.
    #[test]
    fn a_long_run_copies_a_window_per_call() {
        let config = json!({"tabs": tabs(&[], 0, 0), "initial_only": true}).to_string();
        let line: Vec<u8> = [b"  ".as_slice(), &b"word ".repeat(40_000), b"\tx\n"].concat();
        let mut stream = open("expand", config.as_bytes()).unwrap();
        let mut out = Vec::new();
        stream.feed(&line, &mut out).unwrap();
        assert!(out.len() <= 64 * 1024 && stream.busy());
        while stream.busy() {
            let mut window = Vec::new();
            stream.drain(&mut window).unwrap();
            assert!(window.len() <= 64 * 1024);
            out.extend(window);
        }
        stream.finish(&mut out).unwrap();
        assert_eq!(out, line);
    }

    #[test]
    fn unexpand_joins_blanks_that_reach_a_stop() {
        let eight = tabs(&[], 0, 0);
        assert_eq!(
            unexpand(eight.clone(), false, b"        a        b\n"),
            b"\ta        b\n"
        );
        assert_eq!(
            unexpand(eight.clone(), true, b"        a        b\n"),
            b"\ta\t b\n"
        );
        assert_eq!(
            unexpand(eight.clone(), true, b"abcdefg x\nabcdefg  x\n"),
            b"abcdefg x\nabcdefg\t x\n"
        );
        assert_eq!(
            unexpand(eight, false, b"\x08        a\n"),
            b"\x08        a\n"
        );
        let one = tabs(&[1], 0, 0);
        assert_eq!(unexpand(one.clone(), true, b" \rc\n"), b"\t\rc\n");
        assert_eq!(unexpand(one, true, b"\x08 \n"), b"\x08 \n");
        assert_eq!(
            unexpand(tabs(&[3, 7], 0, 0), true, b"   aaa \t\x08\n"),
            b"\taaa \t\x08\n"
        );
    }

    #[test]
    fn unexpand_keeps_the_last_adjacent_stop_when_more_blanks_follow() {
        assert_eq!(
            unexpand(tabs(&[2, 3], 0, 0), true, b"    A\n\t  B\nab  C\n"),
            b"\t\t A\n\t\t B\nab  C\n"
        );
    }

    #[test]
    fn a_tab_goes_strictly_past_its_column() {
        let cases = [
            (tabs(&[], 0, 0), 0, 8),
            (tabs(&[], 0, 0), 3, 8),
            (tabs(&[], 0, 0), 8, 16),
            (tabs(&[3], 0, 0), 0, 3),
            (tabs(&[3], 0, 0), 3, 6),
            (tabs(&[5, 9], 0, 0), 0, 5),
            (tabs(&[5, 9], 0, 0), 5, 9),
            (tabs(&[5, 9], 0, 0), 9, 10),
            (tabs(&[5, 9], 0, 0), 20, 21),
            (tabs(&[], 4, 0), 0, 4),
            (tabs(&[], 4, 0), 4, 8),
            (tabs(&[], 0, 4), 0, 4),
            (tabs(&[], 0, 4), 5, 8),
            (tabs(&[2], 4, 0), 3, 4),
            (tabs(&[2], 4, 0), 5, 8),
            (tabs(&[2], 0, 4), 3, 6),
            (tabs(&[2], 0, 4), 7, 10),
        ];
        for (tabs, column, expected) in cases {
            let tabs: super::Tabs = serde_json::from_value(tabs).unwrap();
            assert_eq!(tabs.next(column), expected, "column {column}");
        }
    }
}
