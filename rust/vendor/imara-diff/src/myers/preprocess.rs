// imara-diff 0.2.0 (Apache-2.0), https://github.com/pascalkuthe/imara-diff.
// Changed for Mirage: how common a token is follows git: counted over the
// whole files, against common_limit, and a pruned token's window counts
// it on both sides.

use crate::intern::Token;

/// The most occurrences a token's limit asks for, however long the file.
const MAX_EQLIMIT: u32 = 1024;

pub fn preprocess<'a>(
    before: &[Token],
    after: &[Token],
    whole_before: &[Token],
    whole_after: &[Token],
    removed: &'a mut [bool],
    added: &'a mut [bool],
) -> (PreprocessedFile, PreprocessedFile) {
    let (occurances_before, occurances_after) =
        token_occurrences(before, after, whole_before, whole_after);
    let file1 = PreprocessedFile::new(&occurances_before, before, removed);
    let file2 = PreprocessedFile::new(&occurances_after, after, added);
    (file1, file2)
}

/// The occurrences in the other file past which a token of a file of
/// `len` lines is too common to anchor a match: `1 << ceil(bits / 2)`,
/// `bits` being `len`'s bit length, at most `MAX_EQLIMIT` (git 2.50).
fn common_limit(len: usize) -> u32 {
    let bits = usize::BITS - len.leading_zeros();
    (1u64 << ((bits + 1) / 2)).min(u64::from(MAX_EQLIMIT)) as u32
}

/// How often each token occurs, in the whole file.
fn counted(whole: &[Token]) -> Vec<u32> {
    let mut occurrences = Vec::new();
    for token in whole {
        let bucket = token.0 as usize;
        if bucket >= occurrences.len() {
            occurrences.resize(bucket + 1, 0u32);
        }
        occurrences[bucket] += 1;
    }
    occurrences
}

fn token_occurrences(
    file1: &[Token],
    file2: &[Token],
    whole1: &[Token],
    whole2: &[Token],
) -> (Vec<Occurrences>, Vec<Occurrences>) {
    // A token is common once the other file holds it `common_limit` times,
    // the limit set by its own file's length and both counted over the
    // whole files, their shared opening and closing lines included.
    let eqlimit1 = common_limit(whole1.len());
    let eqlimit2 = common_limit(whole2.len());
    let occurrences1 = counted(whole1);
    let occurrences2 = counted(whole2);

    let token_occurrences2: Vec<_> = file2
        .iter()
        .map(|token| {
            let bucket = token.0 as usize;
            let occurrences1 = *occurrences1.get(bucket).unwrap_or(&0);
            Occurrences::from_occurrences(occurrences1, eqlimit2)
        })
        .collect();

    let token_occurrences1: Vec<_> = file1
        .iter()
        .map(|token| {
            let bucket = token.0 as usize;
            let occurrences2 = *occurrences2.get(bucket).unwrap_or(&0);
            Occurrences::from_occurrences(occurrences2, eqlimit1)
        })
        .collect();

    (token_occurrences1, token_occurrences2)
}

#[derive(Clone, Copy, Debug)]
enum Occurrences {
    /// Token does not occur in this file
    None,
    /// Token occurs at least once
    Some,
    /// Token occurs very frequently (exact number depends on file size).
    /// Such tokens are usually empty lines or braces and are often not meaningful to a diff
    Common,
}

impl Occurrences {
    pub fn from_occurrences(occurrences: u32, eqlimit: u32) -> Occurrences {
        if occurrences == 0 {
            Occurrences::None
        } else if occurrences >= eqlimit {
            Occurrences::Common
        } else {
            Occurrences::Some
        }
    }
}

#[derive(Debug)]
pub struct PreprocessedFile {
    pub indices: Vec<u32>,
    pub tokens: Vec<Token>,
}

impl PreprocessedFile {
    fn new(
        token_occurrences: &[Occurrences],
        tokens: &[Token],
        changed: &mut [bool],
    ) -> PreprocessedFile {
        let (tokens, indices) = prune_unmatched_tokens(tokens, token_occurrences, changed);
        PreprocessedFile { indices, tokens }
    }
}

fn prune_unmatched_tokens(
    file: &[Token],
    token_status: &[Occurrences],
    changed: &mut [bool],
) -> (Vec<Token>, Vec<u32>) {
    assert_eq!(token_status.len(), file.len());
    file.iter()
        .zip(token_status)
        .enumerate()
        .filter_map(|(i, (&token, &status))| {
            let prune = match status {
                Occurrences::None => true,
                Occurrences::Some => false,
                Occurrences::Common => should_prune_common_line(token_status, i),
            };
            if prune {
                changed[i] = true;
                None
            } else {
                Some((token, i as u32))
            }
        })
        .unzip()
}

/// Whether a common token is pruned: it is when unmatched tokens run on
/// both sides of it and outnumber three times the common ones among them,
/// the token itself counted on each side (git 2.50).
// TODO do not unnecessarily rescan lines
fn should_prune_common_line(token_status: &[Occurrences], pos: usize) -> bool {
    const WINDOW_SIZE: usize = 100;

    let mut unmatched_before = 0;
    let mut common_before = 1;

    let start = pos.saturating_sub(WINDOW_SIZE);
    for status in token_status[start..pos].iter().rev() {
        match status {
            Occurrences::None => {
                unmatched_before += 1;
            }
            Occurrences::Common => {
                common_before += 1;
            }
            Occurrences::Some => break,
        }
    }

    if unmatched_before == 0 {
        return false;
    }

    let end = token_status.len().min(pos + WINDOW_SIZE);
    let mut unmatched_after = 0;
    let mut common_after = 0;
    for status in token_status[pos..end].iter() {
        match status {
            Occurrences::None => {
                unmatched_after += 1;
            }
            Occurrences::Common => {
                common_after += 1;
            }
            Occurrences::Some => break,
        }
    }

    if unmatched_after == 0 {
        return false;
    }

    let common = common_before + common_after;
    let unmatched = unmatched_before + unmatched_after;

    unmatched > 3 * common
}
