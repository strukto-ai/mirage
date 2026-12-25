//! What a comparison is asked: how it takes lines as equal and what it prints.

use serde::Deserialize;

use super::typed::{Mode, WIDEST};

#[derive(Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct Config {
    pub(super) mode: Mode,
    #[serde(deserialize_with = "crate::saturating_usize")]
    pub(super) context: usize,
    /// The options diff checks as it reads them, `[name, value]` each in
    /// the order typed, a value one character per byte and a bare option's
    /// null. When given they settle `mode`, `context`, `tab_size` and the
    /// formats, which `metadata` then reports.
    pub(super) typed: Option<Vec<(String, Option<String>)>>,
    pub(super) ignore_case: bool,
    pub(super) ignore_all_space: bool,
    pub(super) ignore_space_change: bool,
    pub(super) ignore_tab_expansion: bool,
    pub(super) ignore_trailing_space: bool,
    pub(super) strip_trailing_cr: bool,
    pub(super) ignore_blank_lines: bool,
    /// `-I` patterns, one character per byte.
    pub(super) ignore_lines: Vec<String>,
    /// `-F` patterns, one character per byte; `-p` is `show_c_function`.
    pub(super) function_lines: Vec<String>,
    pub(super) show_c_function: bool,
    pub(super) expand_tabs: bool,
    pub(super) initial_tab: bool,
    /// `-W` values as typed.
    pub(super) widths: Vec<String>,
    pub(super) suppress_common: bool,
    pub(super) left_column: bool,
    pub(super) text: bool,
    pub(super) brief: bool,
    /// `-d`: search every line against every other, however many there
    /// are, where a large comparison otherwise pins the lines each side
    /// holds once.
    pub(super) minimal: bool,
    pub(super) utf8: bool,
    /// Each side's name in a report, and its line above the hunks.
    #[serde(deserialize_with = "crate::latin1")]
    pub(super) old_label: Vec<u8>,
    #[serde(deserialize_with = "crate::latin1")]
    pub(super) new_label: Vec<u8>,
    #[serde(deserialize_with = "crate::latin1")]
    pub(super) old_header: Vec<u8>,
    #[serde(deserialize_with = "crate::latin1")]
    pub(super) new_header: Vec<u8>,
    /// The columns between tab stops.
    #[serde(deserialize_with = "crate::saturating_usize")]
    pub(super) tab_size: usize,
    /// A merged output's old, new and unchanged line formats, one character
    /// per byte.
    pub(super) line_formats: [String; 3],
    /// Its old, new, unchanged and changed group formats.
    pub(super) group_formats: [String; 4],
}
impl Default for Config {
    fn default() -> Self {
        Self {
            mode: Mode::Normal,
            context: 3,
            typed: None,
            ignore_case: false,
            ignore_all_space: false,
            ignore_space_change: false,
            ignore_tab_expansion: false,
            ignore_trailing_space: false,
            strip_trailing_cr: false,
            ignore_blank_lines: false,
            ignore_lines: Vec::new(),
            function_lines: Vec::new(),
            show_c_function: false,
            expand_tabs: false,
            initial_tab: false,
            widths: Vec::new(),
            suppress_common: false,
            left_column: false,
            text: false,
            brief: false,
            minimal: false,
            utf8: false,
            old_label: "a".into(),
            new_label: "b".into(),
            old_header: Vec::new(),
            new_header: Vec::new(),
            tab_size: 8,
            line_formats: ["%l\n", "%l\n", "%l\n"].map(String::from),
            group_formats: ["%<", "%>", "%=", "%<%>"].map(String::from),
        }
    }
}

impl Config {
    /// The tab stop output is laid out to, none past `WIDEST`.
    pub(super) fn tab_stop(&self) -> usize {
        self.tab_size.min(WIDEST)
    }

    /// Whether the options compare a line by anything but its bytes.
    pub(super) fn rewrites(&self) -> bool {
        self.ignore_case || self.ignore_tab_expansion || self.drops_end()
    }

    /// Whether the blanks that end a line are set aside.
    pub(super) fn drops_end(&self) -> bool {
        self.ignore_all_space || self.ignore_space_change || self.ignore_trailing_space
    }
}
