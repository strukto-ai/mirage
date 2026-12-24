use memchr::memmem::{Finder, FinderRev};

use super::compile::Program;
use super::flat::{Flat, Token};
use crate::utils::regex::{Unit, unit_at, unit_before};

/// What a byte that is no character's stands as in a pattern and a text: its
/// value past this, which no class matches.
const ESCAPE: u32 = 0xDC00;

/// The units a search passes between two pauses.
const SLICE: usize = 1 << 14;

/// The bytes a search for plain text reads between two pauses.
const WINDOW: usize = 1 << 18;

/// A unit as patterns have it.
fn ordinal(unit: Unit, utf8: bool) -> u32 {
    match unit {
        Unit::Char(c) => u32::from(c),
        Unit::Byte(byte) if byte.is_ascii() && !utf8 => u32::from(byte),
        Unit::Byte(byte) => ESCAPE + u32::from(byte),
    }
}

/// Text a pattern is matched against: characters under a UTF-8 locale, and
/// bytes outside one.
#[derive(Clone, Copy)]
pub(crate) struct Text<'a> {
    pub(crate) bytes: &'a [u8],
    pub(crate) utf8: bool,
}

impl<'a> Text<'a> {
    /// The unit at `at` and its width in bytes.
    #[inline(always)]
    pub(crate) fn unit(self, at: usize) -> Option<(u32, usize)> {
        match self.bytes.get(at) {
            Some(&byte) if byte.is_ascii() => Some((u32::from(byte), 1)),
            Some(_) => unit_at(self.bytes, at, self.bytes.len(), self.utf8)
                .map(|(unit, width)| (ordinal(unit, self.utf8), width)),
            None => None,
        }
    }

    /// The unit that ends at `end` and its width in bytes.
    #[inline(always)]
    fn unit_before(self, end: usize) -> Option<(u32, usize)> {
        let unit = unit_before(self.bytes, 0, end, self.utf8)?;
        let width = match unit {
            Unit::Char(c) => c.len_utf8(),
            Unit::Byte(_) => 1,
        };
        Some((ordinal(unit, self.utf8), width))
    }

    /// Each unit, with where it starts.
    pub(crate) fn units(self) -> impl Iterator<Item = (usize, u32)> + 'a {
        let mut at = 0;
        std::iter::from_fn(move || {
            let (unit, width) = self.unit(at)?;
            at += width;
            Some((at - width, unit))
        })
    }
}

/// Lets the host run others after each slice of work.
pub(crate) struct Pace<'p, P> {
    pause: &'p mut P,
    left: usize,
}

impl<'p, P, E> Pace<'p, P>
where
    P: AsyncFnMut() -> Result<(), E>,
{
    pub(crate) fn new(pause: &'p mut P) -> Self {
        Pace { pause, left: SLICE }
    }

    pub(crate) async fn spend(&mut self, work: usize) -> Result<(), E> {
        match self.left.checked_sub(work) {
            Some(left) => self.left = left,
            None => {
                self.left = SLICE;
                (self.pause)().await?;
            }
        }
        Ok(())
    }
}

/// The tokens between two stars, each of which takes one unit.
struct Run {
    tokens: Vec<Token>,
    nocase: bool,
    /// How to find the run where it is plain text.
    plain: Option<Box<(Finder<'static>, FinderRev<'static>)>>,
}

type Found = Option<(usize, usize)>;

impl Run {
    fn new(tokens: Vec<Token>, nocase: bool, utf8: bool) -> Run {
        let spelled = tokens.iter().map(|token| match token {
            Token::Literal(unit) if !nocase => match unit.checked_sub(ESCAPE) {
                Some(byte @ 0x80..=0xFF) if !utf8 => Some(vec![byte as u8]),
                _ => char::from_u32(*unit)
                    .filter(|c| utf8 || c.is_ascii())
                    .map(|c| c.to_string().into_bytes()),
            },
            _ => None,
        });
        let plain = spelled
            .collect::<Option<Vec<_>>>()
            .map(|bytes| bytes.concat())
            .filter(|bytes| !bytes.is_empty())
            .map(|bytes| {
                Box::new((
                    Finder::new(&bytes).into_owned(),
                    FinderRev::new(&bytes).into_owned(),
                ))
            });
        Run {
            tokens,
            nocase,
            plain,
        }
    }

    /// Where the run ends when it starts at `at`.
    fn after(&self, text: Text<'_>, mut at: usize) -> Option<usize> {
        for token in &self.tokens {
            let (unit, width) = text.unit(at)?;
            if !token.accepts(unit, self.nocase) {
                return None;
            }
            at += width;
        }
        Some(at)
    }

    /// Where the run starts when it ends at `end`.
    fn before(&self, text: Text<'_>, mut end: usize) -> Option<usize> {
        for token in self.tokens.iter().rev() {
            let (unit, width) = text.unit_before(end)?;
            if !token.accepts(unit, self.nocase) {
                return None;
            }
            end -= width;
        }
        Some(end)
    }

    /// Where the run first is at or after `from`.
    async fn first<P, E>(
        &self,
        text: Text<'_>,
        from: usize,
        pace: &mut Pace<'_, P>,
    ) -> Result<Found, E>
    where
        P: AsyncFnMut() -> Result<(), E>,
    {
        let mut at = from;
        if let Some(plain) = &self.plain {
            let width = plain.0.needle().len();
            loop {
                let edge = text.bytes.len().min(at + WINDOW + width);
                if let Some(found) = plain.0.find(&text.bytes[at..edge]) {
                    pace.spend(self.tokens.len()).await?;
                    return Ok(Some((at + found, at + found + width)));
                }
                if edge == text.bytes.len() {
                    return Ok(None);
                }
                at = edge - width + 1;
                pace.spend(SLICE).await?;
            }
        }
        loop {
            if let Some(end) = self.after(text, at) {
                pace.spend(self.tokens.len()).await?;
                return Ok(Some((at, end)));
            }
            let Some((_, width)) = text.unit(at) else {
                return Ok(None);
            };
            at += width;
            pace.spend(self.tokens.len()).await?;
        }
    }

    /// Where the run last is in `floor..to`.
    async fn last<P, E>(
        &self,
        text: Text<'_>,
        floor: usize,
        to: usize,
        pace: &mut Pace<'_, P>,
    ) -> Result<Found, E>
    where
        P: AsyncFnMut() -> Result<(), E>,
    {
        let mut end = to;
        if let Some(plain) = &self.plain {
            let width = plain.1.needle().len();
            loop {
                let start = floor.max(end.saturating_sub(WINDOW + width));
                if let Some(found) = plain.1.rfind(&text.bytes[start..end]) {
                    pace.spend(self.tokens.len()).await?;
                    return Ok(Some((start + found, start + found + width)));
                }
                if start == floor {
                    return Ok(None);
                }
                end = start + width - 1;
                pace.spend(SLICE).await?;
            }
        }
        while end >= floor {
            if let Some(start) = self.before(text, end) {
                pace.spend(self.tokens.len()).await?;
                return Ok((start >= floor).then_some((start, end)));
            }
            let Some((_, width)) = text.unit_before(end) else {
                return Ok(None);
            };
            end -= width;
            pace.spend(self.tokens.len()).await?;
        }
        Ok(None)
    }
}

/// A pattern with no extglob group, as the runs of tokens its stars part.
/// Where it matches follows from where each run is found, a star taking
/// whatever stands between two, so a match keeps nothing for each unit of
/// the text.
pub(crate) struct Segments {
    runs: Vec<Run>,
}

/// What a walk over a text's matches knows of the text still ahead: where
/// each middle run is next, and where the last run is last.
#[derive(Default)]
pub(crate) struct Ahead {
    middle: Vec<(usize, usize)>,
    last: Option<Found>,
}

impl Segments {
    pub(super) fn new(program: &Program, utf8: bool) -> Option<Segments> {
        let nocase = program.nocase;
        let mut runs = vec![Vec::new()];
        for token in Flat::new(program)?.tokens {
            match token {
                Token::Star => runs.push(Vec::new()),
                token => runs.last_mut()?.push(token),
            }
        }
        let count = runs.len();
        Some(Segments {
            runs: runs
                .into_iter()
                .enumerate()
                // A star beside another adds nothing.
                .filter(|(at, run)| *at == 0 || at + 1 == count || !run.is_empty())
                .map(|(_, run)| Run::new(run, nocase, utf8))
                .collect(),
        })
    }

    /// The runs before the first star, between the stars and after the last
    /// one; None for a pattern with no star.
    fn parted(&self) -> Option<(&Run, &[Run], &Run)> {
        match self.runs.as_slice() {
            [first, middle @ .., last] => Some((first, middle, last)),
            _ => None,
        }
    }

    /// Whether the pattern matches a text of one unit.
    pub(crate) fn takes(&self, unit: u32) -> bool {
        let mut tokens = self.runs.iter().flat_map(|run| {
            run.tokens
                .iter()
                .map(|token| token.accepts(unit, run.nocase))
        });
        match (tokens.next(), tokens.next()) {
            (None, _) => self.runs.len() > 1,
            (Some(takes), None) => takes,
            _ => false,
        }
    }

    /// Whether the pattern matches the whole of `text`.
    pub(crate) async fn matches<P, E>(
        &self,
        text: Text<'_>,
        pace: &mut Pace<'_, P>,
    ) -> Result<bool, E>
    where
        P: AsyncFnMut() -> Result<(), E>,
    {
        let len = text.bytes.len();
        let Some((first, middle, last)) = self.parted() else {
            return Ok(self.runs[0].after(text, 0) == Some(len));
        };
        let (Some(mut at), Some(end)) = (first.after(text, 0), last.before(text, len)) else {
            return Ok(false);
        };
        for run in middle {
            match run.first(text, at, pace).await? {
                Some((_, after)) => at = after,
                None => return Ok(false),
            }
        }
        Ok(at <= end)
    }

    /// Where the shortest or longest start of `text` the pattern matches
    /// ends.
    pub(crate) async fn prefix<P, E>(
        &self,
        text: Text<'_>,
        longest: bool,
        pace: &mut Pace<'_, P>,
    ) -> Result<Option<usize>, E>
    where
        P: AsyncFnMut() -> Result<(), E>,
    {
        let Some((first, middle, last)) = self.parted() else {
            return Ok(self.runs[0].after(text, 0));
        };
        let Some(mut at) = first.after(text, 0) else {
            return Ok(None);
        };
        for run in middle {
            match run.first(text, at, pace).await? {
                Some((_, after)) => at = after,
                None => return Ok(None),
            }
        }
        let found = if longest {
            last.last(text, at, text.bytes.len(), pace).await?
        } else {
            last.first(text, at, pace).await?
        };
        Ok(found.map(|(_, end)| end))
    }

    /// Where the shortest or longest end of `text` the pattern matches
    /// starts.
    pub(crate) async fn suffix<P, E>(
        &self,
        text: Text<'_>,
        longest: bool,
        pace: &mut Pace<'_, P>,
    ) -> Result<Option<usize>, E>
    where
        P: AsyncFnMut() -> Result<(), E>,
    {
        let len = text.bytes.len();
        let Some((first, middle, last)) = self.parted() else {
            return Ok(self.runs[0].before(text, len));
        };
        let Some(mut end) = last.before(text, len) else {
            return Ok(None);
        };
        for run in middle.iter().rev() {
            match run.last(text, 0, end, pace).await? {
                Some((before, _)) => end = before,
                None => return Ok(None),
            }
        }
        let found = if longest {
            let found = first.first(text, 0, pace).await?;
            found.filter(|&(_, after)| after <= end)
        } else {
            first.last(text, 0, end, pace).await?
        };
        Ok(found.map(|(start, _)| start))
    }

    /// The leftmost longest match that starts at or after `from`. What is
    /// too near the end of the text for one start is for every later one,
    /// so `ahead`, kept from one call to the next, is looked for once.
    pub(crate) async fn next<P, E>(
        &self,
        text: Text<'_>,
        from: usize,
        ahead: &mut Ahead,
        pace: &mut Pace<'_, P>,
    ) -> Result<Found, E>
    where
        P: AsyncFnMut() -> Result<(), E>,
    {
        let Some((first, middle, last)) = self.parted() else {
            return self.runs[0].first(text, from, pace).await;
        };
        let Some((start, mut at)) = first.first(text, from, pace).await? else {
            return Ok(None);
        };
        for (index, run) in middle.iter().enumerate() {
            if ahead.middle.len() == index {
                ahead.middle.push((0, 0));
            }
            if ahead.middle[index].0 < at || ahead.middle[index].1 == 0 {
                match run.first(text, at, pace).await? {
                    Some(found) => ahead.middle[index] = found,
                    None => return Ok(None),
                }
            }
            at = ahead.middle[index].1;
        }
        if ahead.last.is_none() {
            ahead.last = Some(last.last(text, at, text.bytes.len(), pace).await?);
        }
        let end = ahead.last.flatten().filter(|&(before, _)| before >= at);
        Ok(end.map(|(_, end)| (start, end)))
    }
}
