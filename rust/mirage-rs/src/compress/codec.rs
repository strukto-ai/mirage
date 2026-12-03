use serde::Serialize;

use crate::StreamError;

/// What one call into a codec past gzip did: the input it consumed, the
/// output it wrote, and whether its data ended or failed there.
#[derive(Default)]
pub(super) struct Step {
    pub(super) consumed: usize,
    pub(super) produced: usize,
    pub(super) ended: bool,
    pub(super) failure: Option<Failure>,
}

/// A decoder whose failures are its program's own lines. With `eof` no
/// input follows `input`, and a call that can make no progress then ends
/// or fails.
pub(super) trait Unpack: Send + Sync {
    fn unpack(&mut self, input: &[u8], output: &mut [u8], eof: bool) -> Step;

    /// The input the decoder has taken as its data's, which xz -v reports
    /// in place of what was read; None from a codec that does not count.
    fn taken(&self) -> Option<u64> {
        None
    }

    /// What the decoder's program has written since it was last asked;
    /// nothing from a codec whose host needs no account.
    fn take_notes(&mut self) -> Notes {
        Notes::default()
    }
}

/// An encoder; with `eof` it flushes and ends its data.
pub(super) trait Pack: Send + Sync {
    fn pack(&mut self, input: &[u8], output: &mut [u8], eof: bool) -> Result<Step, StreamError>;

    /// What the encoder's program has written since it was last asked;
    /// nothing from a codec whose host needs no account.
    fn take_notes(&mut self) -> Notes {
        Notes::default()
    }
}

/// What a codec's program has written since the codec was last asked: its
/// output's writes in order, each run of one size as the size and how many,
/// and on standard error bzip2 -vv's account of its blocks, each piece with
/// the bytes of output written before it. A host orders the two as the
/// program's buffered standard output does.
#[derive(Default, Serialize)]
pub(super) struct Notes {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(super) writes: Vec<(usize, usize)>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(super) said: Vec<(u64, String)>,
}

impl Notes {
    /// One write of `size` bytes.
    pub(super) fn write(&mut self, size: usize) {
        match self.writes.last_mut() {
            Some((last, count)) if *last == size => *count += 1,
            _ => self.writes.push((size, 1)),
        }
    }

    /// `text` said once `at` bytes of output were written.
    pub(super) fn say(&mut self, at: u64, text: &str) {
        if text.is_empty() {
            return;
        }
        match self.said.last_mut() {
            Some((last, said)) if *last == at => said.push_str(text),
            _ => self.said.push((at, text.to_owned())),
        }
    }

    pub(super) fn is_empty(&self) -> bool {
        self.writes.is_empty() && self.said.is_empty()
    }
}

/// What a codec stream hands its host from `take_stderr`: a failure not
/// yet reported, and the notes since the last call.
#[derive(Serialize)]
pub(super) struct Report<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) failure: Option<&'a Failure>,
    #[serde(flatten)]
    pub(super) notes: Notes,
}

#[derive(Serialize)]
pub(super) struct Failure {
    pub(super) reasons: Vec<String>,
    pub(super) fatal: bool,
    pub(super) exit_code: i32,
    pub(super) keeps_output: bool,
    pub(super) first_header: bool,
    /// For each reason, the input xz had taken and the output it had made
    /// when it said it, which xz -v frames the line with; None for a line
    /// said before its progress began. Empty from other codecs.
    pub(super) progress: Vec<Option<[u64; 2]>>,
}
