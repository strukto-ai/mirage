use sha2::{Digest as _, Sha256};

use crate::header::{self, Control, Digest, End, Entry, Header};
use crate::limits::{FRAME_BYTES, HEADER_BYTES, MAGIC};
use crate::order::Order;
use crate::reason::Reason;

/// What the decoder found next in the archive.
#[derive(Debug, Eq, PartialEq)]
pub enum Event<'a> {
    /// The control record, always first.
    Control(Control),
    /// The next entry. A file's body follows as [`Event::Body`] slices,
    /// then [`Event::BodyEnd`].
    Entry(Entry),
    /// The next bytes of the current file's body, borrowed from the input.
    Body(&'a [u8]),
    /// The current file's body is complete and matches its digest.
    BodyEnd,
    /// The end record, which matched everything before it. Nothing may follow.
    End(End),
}

enum State {
    Magic,
    Length,
    Header(usize),
    Body(u64),
    BodyEnd,
    Done(Digest),
    /// An error ended the archive; every later call returns it.
    Failed(Reason),
}

/// Reads an archive pushed to it in chunks of any size.
///
/// Call [`Decoder::next`] with the bytes at hand until it returns `None`,
/// which means it consumed them all and needs more; at the end of input,
/// [`Decoder::finish`] says whether the archive was complete. After an
/// error, every call returns that error.
pub struct Decoder {
    state: State,
    /// The magic, length prefix or header gathered so far.
    pending: Vec<u8>,
    digest: Sha256,
    body: Sha256,
    expected: Digest,
    metadata: u64,
    order: Option<Order>,
}

impl Default for Decoder {
    fn default() -> Self {
        Self::new()
    }
}

impl Decoder {
    pub fn new() -> Self {
        Self {
            state: State::Magic,
            pending: Vec::new(),
            digest: Sha256::new(),
            body: Sha256::new(),
            expected: Digest([0; 32]),
            metadata: 0,
            order: None,
        }
    }

    /// The next event in `input`, advancing it past what was consumed, or
    /// `None` once all of `input` is consumed without completing one.
    pub fn next<'a>(&mut self, input: &mut &'a [u8]) -> Result<Option<Event<'a>>, Reason> {
        if let State::Failed(reason) = self.state {
            return Err(reason);
        }
        let event = self.step(input);
        if let Err(reason) = event {
            self.state = State::Failed(reason);
        }
        event
    }

    fn step<'a>(&mut self, input: &mut &'a [u8]) -> Result<Option<Event<'a>>, Reason> {
        loop {
            match self.state {
                State::Failed(reason) => return Err(reason),
                State::Done(_) => {
                    return if input.is_empty() {
                        Ok(None)
                    } else {
                        Err(Reason::Trailing)
                    };
                }
                State::BodyEnd => {
                    let body = std::mem::replace(&mut self.body, Sha256::new());
                    if Digest(body.finalize().into()) != self.expected {
                        return Err(Reason::Digest);
                    }
                    self.state = State::Length;
                    return Ok(Some(Event::BodyEnd));
                }
                State::Body(left) => {
                    if input.is_empty() {
                        return Ok(None);
                    }
                    let take =
                        usize::try_from(left).map_or(input.len(), |left| left.min(input.len()));
                    let (chunk, rest) = input.split_at(take);
                    *input = rest;
                    self.digest.update(chunk);
                    self.body.update(chunk);
                    let left = left - take as u64;
                    self.state = if left == 0 {
                        State::BodyEnd
                    } else {
                        State::Body(left)
                    };
                    return Ok(Some(Event::Body(chunk)));
                }
                State::Magic => {
                    if !self.gather(input, MAGIC.len()) {
                        if !MAGIC.starts_with(&self.pending) {
                            return Err(Reason::Magic);
                        }
                        return Ok(None);
                    }
                    if self.pending != MAGIC {
                        return Err(Reason::Magic);
                    }
                    self.digest.update(&self.pending);
                    self.pending.clear();
                    self.state = State::Length;
                }
                State::Length => {
                    if !self.gather(input, 4) {
                        return Ok(None);
                    }
                    let length = u32::from_be_bytes(self.pending[..4].try_into().unwrap_or([0; 4]));
                    if !(1..=FRAME_BYTES).contains(&length) {
                        return Err(Reason::HeaderLength);
                    }
                    self.metadata += u64::from(length);
                    if self.metadata > HEADER_BYTES {
                        return Err(Reason::Limit);
                    }
                    self.state = State::Header(length as usize);
                }
                State::Header(length) => {
                    if !self.gather(input, 4 + length) {
                        return Ok(None);
                    }
                    return self.header().map(Some);
                }
            }
        }
    }

    /// Whether the input ended exactly at the end of a whole archive.
    pub fn finish(&self) -> Result<(), Reason> {
        self.transfer_digest().map(|_| ())
    }

    /// The SHA-256 of the whole archive, its magic through its end record,
    /// once the input ended exactly at that end; otherwise the error
    /// [`Decoder::finish`] returns.
    pub fn transfer_digest(&self) -> Result<Digest, Reason> {
        match self.state {
            State::Done(digest) => Ok(digest),
            State::Failed(reason) => Err(reason),
            _ => Err(Reason::Truncated),
        }
    }

    /// Moves bytes from `input` into `pending` until it holds `size`;
    /// whether it does.
    fn gather(&mut self, input: &mut &[u8], size: usize) -> bool {
        let take = size.saturating_sub(self.pending.len()).min(input.len());
        let (chunk, rest) = input.split_at(take);
        self.pending.extend_from_slice(chunk);
        *input = rest;
        self.pending.len() == size
    }

    fn header<'a>(&mut self) -> Result<Event<'a>, Reason> {
        let record = std::mem::take(&mut self.pending);
        let header = header::parse(&record[4..])?;
        let event = match (header, &mut self.order) {
            (Header::Control(control), None) => {
                self.order = Some(Order::new(control.purpose));
                Event::Control(control)
            }
            (Header::Entry(entry), Some(order)) => {
                order.admit(&entry)?;
                Event::Entry(entry)
            }
            (Header::End(end), Some(order)) => {
                if end.count != order.entries() || end.bytes != order.bytes() {
                    return Err(Reason::Size);
                }
                if Digest(self.digest.clone().finalize().into()) != end.sha256 {
                    return Err(Reason::Digest);
                }
                self.digest.update(&record);
                let digest = std::mem::take(&mut self.digest);
                self.state = State::Done(Digest(digest.finalize().into()));
                return Ok(Event::End(end));
            }
            _ => return Err(Reason::Order),
        };
        self.digest.update(&record);
        self.state = match &event {
            Event::Entry(Entry::File(file)) => {
                self.expected = file.sha256;
                if file.size == 0 {
                    State::BodyEnd
                } else {
                    State::Body(file.size)
                }
            }
            _ => State::Length,
        };
        Ok(event)
    }
}
