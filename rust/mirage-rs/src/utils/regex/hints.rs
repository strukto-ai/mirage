use std::borrow::Cow;
use std::collections::HashSet;

use serde::Serialize;

use super::class::word_char;
use super::parse::{Ast, Unit};
use super::requirement::Requirement;

/// Whole literals for caseless UTF-8 grep. The grouped index covers Unicode
/// simple folds.
pub(super) fn caseless_grep_literals(asts: &[Ast], word: bool) -> Option<SearchHints> {
    let texts = asts
        .iter()
        .flat_map(|ast| match ast {
            Ast::Alternate(arms) => arms.as_slice(),
            _ => std::slice::from_ref(ast),
        })
        .map(|ast| {
            let units = match ast {
                Ast::Concat(items) => items.as_slice(),
                _ => std::slice::from_ref(ast),
            };
            units
                .iter()
                .map(|unit| match unit {
                    Ast::Unit(Unit::Char(c)) => Some(*c),
                    _ => None,
                })
                .collect::<Option<String>>()
        })
        .collect::<Option<Vec<_>>>()?;
    SearchHints::literals(texts.iter().map(String::as_str), word, true)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct SearchHints {
    pub(crate) texts: Vec<String>,
    pub(crate) whole_word: bool,
    pub(crate) ignore_case: bool,
}

#[derive(Default, Serialize)]
pub(crate) struct SearchMetadata {
    pub(crate) grouped: Option<SearchHints>,
    pub(crate) legacy: Option<SearchHints>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) requires: Option<Requirement>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) outer_ignore_case: Option<bool>,
}

impl SearchMetadata {
    pub(crate) fn for_index(
        grouped: Option<SearchHints>,
        legacy: Option<SearchHints>,
        word_index: bool,
    ) -> Self {
        let normalize = |hint: SearchHints| hint.for_index(word_index);
        let grouped = grouped.and_then(normalize);
        let legacy = legacy.and_then(normalize);
        Self {
            grouped: grouped.filter(|hints| Some(hints) != legacy.as_ref()),
            legacy,
            requires: None,
            outer_ignore_case: None,
        }
    }

    pub(crate) fn with_requirements(
        mut self,
        requires: Option<Requirement>,
        unicode: bool,
    ) -> Self {
        self.requires = requires.or_else(|| {
            self.grouped
                .iter()
                .chain(self.legacy.iter())
                .find_map(|hints| Requirement::from_hints(&hints.texts, hints.ignore_case, unicode))
        });
        self
    }
}

impl SearchHints {
    // -w checks the characters outside the match, so it accepts "foo-"
    // in "foo--" where a word index may not. Check both ends of every term.
    fn for_index(mut self, word_index: bool) -> Option<Self> {
        if self.whole_word {
            self.whole_word = word_index
                && self.texts.iter().all(|text| {
                    text.chars().next().is_some_and(word_char)
                        && text.chars().next_back().is_some_and(word_char)
                });
            if !self.whole_word && self.texts.iter().any(|text| text.len() < 3) {
                return None;
            }
        }
        Some(self)
    }

    pub(crate) fn literals<'a>(
        texts: impl IntoIterator<Item = &'a str>,
        whole_word: bool,
        ignore_case: bool,
    ) -> Option<Self> {
        let min_len = if whole_word { 1 } else { 3 };
        let mut seen = HashSet::new();
        let mut literals = Vec::new();
        for text in texts {
            if text.len() < min_len || text.contains('\n') {
                return None;
            }
            // Match posix::required before deduplicating. Full Unicode
            // lowercasing can change the set of simple case matches.
            let term = if ignore_case && text.bytes().any(|b| b.is_ascii_uppercase()) {
                Cow::Owned(text.to_ascii_lowercase())
            } else {
                Cow::Borrowed(text)
            };
            if seen.insert(term.clone()) {
                literals.push(term.into_owned());
            }
        }
        (!literals.is_empty()).then_some(Self {
            texts: literals,
            whole_word,
            ignore_case,
        })
    }

    pub(crate) fn legacy_words<'a>(
        texts: impl IntoIterator<Item = &'a str>,
        fixed: bool,
        whole_word: bool,
        ignore_case: bool,
        unicode: bool,
    ) -> Option<Self> {
        if !whole_word {
            return None;
        }
        let words = Self::literals(texts, true, ignore_case)?;
        words
            .texts
            .iter()
            .all(|word| {
                (fixed || verbatim_regex(word))
                    && (!ignore_case
                        || (word.is_ascii()
                            && !(unicode && word.bytes().any(|b| matches!(b, b'i' | b'k' | b's')))))
            })
            .then_some(words)
    }

    pub(crate) fn substrings(needles: Vec<Vec<u8>>, ignore_case: bool) -> Option<Self> {
        let texts = needles
            .into_iter()
            .map(String::from_utf8)
            .collect::<Result<Vec<_>, _>>()
            .ok()?;
        Self::literals(texts.iter().map(String::as_str), false, ignore_case)
    }
}

/// The plain regex spelling shared by the legacy word and grouped rg lookups.
pub(crate) fn verbatim_regex(text: &str) -> bool {
    text.chars()
        .all(|ch| ch.is_alphanumeric() || ch.is_whitespace() || matches!(ch, '-' | '_'))
}
