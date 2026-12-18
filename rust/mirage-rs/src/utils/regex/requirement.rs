use std::borrow::Borrow;

use regex_syntax::hir::{Class, Hir, HirKind};
use serde::Serialize;

const MAX_DEPTH: usize = 8;
const MAX_LEAVES: usize = 64;
const MAX_TEXT: usize = 64;

/// A necessary condition on the bytes consumed by the matcher.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub(crate) enum Requirement {
    Substring { text: String },
    FoldedSubstring { text: String },
    AllOf { parts: Vec<Requirement> },
    AnyOf { parts: Vec<Requirement> },
}

impl Requirement {
    pub(crate) fn from_hir(hir: &Hir) -> Option<Self> {
        let mut leaves = MAX_LEAVES;
        from_hir(hir, MAX_DEPTH, &mut leaves)
    }

    /// Weaken an existing hint to the byte comparisons this tree supports.
    /// A Unicode fold may match non-ASCII bytes at i, k or s.
    pub(super) fn from_hints(texts: &[String], folded: bool, unicode: bool) -> Option<Self> {
        if texts.len() > MAX_LEAVES {
            return None;
        }
        let parts = texts
            .iter()
            .map(|text| {
                let text = if folded && unicode {
                    text.split(|c: char| {
                        !c.is_ascii() || matches!(c.to_ascii_lowercase(), 'i' | 'k' | 's')
                    })
                    .max_by_key(|part| part.len())?
                } else {
                    text
                };
                let mut run = LiteralRun::default();
                run.append(text, folded);
                run.take()
            })
            .collect::<Option<Vec<_>>>()?;
        branch(parts, |parts| Self::AnyOf { parts })
    }
}

/// A pattern list is an alternation. Every arm must have a condition.
pub(super) struct Alternatives {
    parts: Option<Vec<Requirement>>,
    leaves: usize,
    depth: usize,
}

impl Alternatives {
    pub(super) fn new(enabled: bool, count: usize) -> Self {
        Self {
            parts: (enabled && count <= MAX_LEAVES).then(Vec::new),
            leaves: MAX_LEAVES,
            depth: MAX_DEPTH - usize::from(count > 1),
        }
    }

    pub(super) fn push<T: Borrow<Hir>>(&mut self, hir: impl FnOnce() -> Option<T>) {
        if let Some(parts) = &mut self.parts {
            if let Some(part) =
                hir().and_then(|hir| from_hir(hir.borrow(), self.depth, &mut self.leaves))
            {
                parts.push(part);
            } else {
                self.parts = None;
            }
        }
    }

    pub(super) fn finish(self) -> Option<Requirement> {
        let parts = self.parts?.into_iter().flat_map(|part| match part {
            Requirement::AnyOf { parts } => parts,
            part => vec![part],
        });
        branch(parts.collect(), |parts| Requirement::AnyOf { parts })
    }
}

fn branch<T>(mut parts: Vec<T>, wrap: impl FnOnce(Vec<T>) -> T) -> Option<T> {
    match parts.len() {
        0 => None,
        1 => parts.pop(),
        _ => Some(wrap(parts)),
    }
}

#[derive(Default)]
struct LiteralRun {
    text: String,
    folded: bool,
    truncated: bool,
}

impl LiteralRun {
    fn append(&mut self, text: &str, folded: bool) {
        if self.truncated {
            return;
        }
        let mut len = text.len().min(MAX_TEXT - self.text.len());
        while !text.is_char_boundary(len) {
            len -= 1;
        }
        self.text.push_str(&text[..len]);
        self.folded |= folded;
        self.truncated = len < text.len();
    }

    fn take(&mut self) -> Option<Requirement> {
        let LiteralRun { text, folded, .. } = std::mem::take(self);
        if text.is_empty() || text.contains(['\n', '\0']) {
            return None;
        }
        Some(if folded {
            Requirement::FoldedSubstring {
                text: text.to_ascii_lowercase(),
            }
        } else {
            Requirement::Substring { text }
        })
    }
}

/// A folded ASCII letter is sound only when every member of the class
/// folds to that byte. Larger or Unicode classes leave this position open.
fn ascii_pair(class: &Class) -> Option<u8> {
    let (upper, lower) = match class {
        Class::Bytes(class) => {
            let [a, b] = class.ranges() else {
                return None;
            };
            (a.start() == a.end() && b.start() == b.end()).then_some((a.start(), b.start()))?
        }
        Class::Unicode(class) => {
            let [a, b] = class.ranges() else {
                return None;
            };
            if a.start() != a.end() || b.start() != b.end() {
                return None;
            }
            (u8::try_from(a.start()).ok()?, u8::try_from(b.start()).ok()?)
        }
    };
    (upper.is_ascii_uppercase() && upper.to_ascii_lowercase() == lower).then_some(lower)
}

fn append_literal(hir: &Hir, run: &mut LiteralRun) -> bool {
    match hir.kind() {
        HirKind::Literal(literal) => {
            let Ok(text) = std::str::from_utf8(&literal.0) else {
                return false;
            };
            if text.contains(['\n', '\0']) {
                return false;
            }
            run.append(text, false);
            true
        }
        HirKind::Class(class) => {
            let Some(byte) = ascii_pair(class) else {
                return false;
            };
            run.append(char::from(byte).encode_utf8(&mut [0; 4]), true);
            true
        }
        _ => false,
    }
}

/// Reclaim the budget when a branch has no proved condition. Its parent
/// can still use other mandatory factors.
fn from_hir(hir: &Hir, depth: usize, leaves: &mut usize) -> Option<Requirement> {
    if depth == 0 || *leaves == 0 {
        return None;
    }
    let mut remaining = *leaves;
    let required = extract(hir, depth, &mut remaining)?;
    *leaves = remaining;
    Some(required)
}

fn extract(hir: &Hir, depth: usize, leaves: &mut usize) -> Option<Requirement> {
    match hir.kind() {
        HirKind::Concat(parts) => concat(parts, depth - 1, leaves),
        HirKind::Alternation(parts) => {
            if parts.len() > *leaves {
                return None;
            }
            let parts = parts
                .iter()
                .map(|part| from_hir(part, depth - 1, leaves))
                .collect::<Option<Vec<_>>>()?;
            branch(parts, |parts| Requirement::AnyOf { parts })
        }
        HirKind::Capture(capture) => from_hir(&capture.sub, depth - 1, leaves),
        HirKind::Repetition(repeat) if repeat.min >= 1 => from_hir(&repeat.sub, depth - 1, leaves),
        _ => {
            let mut run = LiteralRun::default();
            append_literal(hir, &mut run);
            take_literal(&mut run, leaves)
        }
    }
}

fn take_literal(run: &mut LiteralRun, leaves: &mut usize) -> Option<Requirement> {
    let remaining = leaves.checked_sub(1)?;
    let leaf = run.take()?;
    *leaves = remaining;
    Some(leaf)
}

fn concat(parts: &[Hir], depth: usize, leaves: &mut usize) -> Option<Requirement> {
    if depth == 0 {
        return None;
    }
    let mut kept = Vec::new();
    let mut run = LiteralRun::default();
    for part in parts {
        if *leaves == 0 {
            break;
        }
        if !append_literal(part, &mut run) {
            kept.extend(take_literal(&mut run, leaves));
            kept.extend(from_hir(part, depth, leaves));
        }
    }
    kept.extend(take_literal(&mut run, leaves));
    branch(kept, |parts| Requirement::AllOf { parts })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn admits(requirement: &Requirement, data: &[u8]) -> bool {
        match requirement {
            Requirement::Substring { text } => {
                memchr::memmem::find(data, text.as_bytes()).is_some()
            }
            Requirement::FoldedSubstring { text } => data
                .windows(text.len())
                .any(|bytes| bytes.eq_ignore_ascii_case(text.as_bytes())),
            Requirement::AllOf { parts } => parts.iter().all(|part| admits(part, data)),
            Requirement::AnyOf { parts } => parts.iter().any(|part| admits(part, data)),
        }
    }

    #[test]
    fn requirements_admit_matches_with_non_ascii_case_folds() {
        let pattern = "(?i:needle|kit.zzz|signed)";
        let hir = regex_syntax::Parser::new().parse(pattern).unwrap();
        let requirement = Requirement::from_hir(&hir).unwrap();
        let regex = regex_automata::meta::Regex::builder()
            .build_from_hir(&hir)
            .unwrap();
        for data in ["Needle", "Kit-zzz", "ſigned"] {
            assert!(regex.is_match(data), "{data}");
            assert!(admits(&requirement, data.as_bytes()), "{data}");
        }
        assert!(!admits(&requirement, b"kit"));
    }

    #[test]
    fn bounds_preserve_all_alternatives_or_drop_the_whole_branch() {
        let hir = Hir::alternation(
            (0..=MAX_LEAVES)
                .map(|i| Hir::literal(format!("{i}term").as_bytes()))
                .collect(),
        );
        assert!(Requirement::from_hir(&hir).is_none());
        let hir = Hir::concat(vec![hir, Hir::literal(*b"mandatory")]);
        assert_eq!(
            Requirement::from_hir(&hir),
            Some(Requirement::Substring {
                text: "mandatory".to_owned()
            })
        );

        let text = "界".repeat(MAX_TEXT);
        let hir = Hir::literal(text.as_bytes());
        assert_eq!(
            Requirement::from_hir(&hir),
            Some(Requirement::Substring {
                text: "界".repeat(MAX_TEXT / "界".len())
            })
        );
    }
}
