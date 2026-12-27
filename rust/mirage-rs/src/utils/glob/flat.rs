use super::compile::{Atom, Program, is};

pub(super) enum Token {
    Star,
    Any,
    Literal(u32),
    Bracket { negate: bool, atoms: Vec<Atom> },
}

impl Token {
    pub(super) fn accepts(&self, cp: u32, nocase: bool) -> bool {
        match self {
            Self::Star | Self::Any => true,
            Self::Literal(unit) => super::compile::equal(*unit, cp, nocase),
            Self::Bracket { negate, atoms } => {
                atoms.iter().any(|atom| atom.contains(cp, nocase)) != *negate
            }
        }
    }
}

/// A pattern with no extglob group, as the evaluator reads it: every token
/// but a star takes one character, so a whole match needs no allocation
/// and only the last star seen as a point to retry from.
pub(super) struct Flat {
    pub(super) tokens: Vec<Token>,
    nocase: bool,
}

impl Flat {
    pub(super) fn new(program: &Program) -> Option<Self> {
        if program.extglob && !program.groups.is_empty() {
            return None;
        }
        let mut tokens = Vec::new();
        let mut state = 0;
        while let Some(&cp) = program.units.get(state) {
            if let Some(bracket) = program.brackets.get(&state) {
                tokens.push(Token::Bracket {
                    negate: bracket.negate && bracket.valid,
                    atoms: if bracket.valid {
                        bracket.atoms.clone()
                    } else {
                        Vec::new()
                    },
                });
                state = bracket.end;
                continue;
            }
            tokens.push(if is(cp, b'*') {
                Token::Star
            } else if is(cp, b'?') {
                Token::Any
            } else {
                Token::Literal(program.literal(cp))
            });
            state += 1;
        }
        Some(Self {
            tokens,
            nocase: program.nocase,
        })
    }

    /// The one subject the pattern matches, when every token is a literal:
    /// a host compares names against it without a call.
    pub(super) fn literal(&self) -> Option<Vec<u32>> {
        if self.nocase {
            return None;
        }
        self.tokens
            .iter()
            .map(|token| match token {
                Token::Literal(unit) => Some(*unit),
                _ => None,
            })
            .collect()
    }

    /// Each token a match could take next once it has read `subject`, and
    /// last whether it could end there.
    pub(super) fn reached(&self, subject: &[u32]) -> Vec<bool> {
        let mut now = vec![false; self.tokens.len() + 1];
        now[0] = true;
        self.past_stars(&mut now);
        for &cp in subject {
            let mut next = vec![false; now.len()];
            for (at, token) in self.tokens.iter().enumerate() {
                if now[at] && token.accepts(cp, self.nocase) {
                    next[at + usize::from(!matches!(token, Token::Star))] = true;
                }
            }
            self.past_stars(&mut next);
            now = next;
        }
        now
    }

    fn past_stars(&self, at: &mut [bool]) {
        for (index, token) in self.tokens.iter().enumerate() {
            at[index + 1] |= at[index] && matches!(token, Token::Star);
        }
    }

    /// Whether `subject` matches whole; `period` keeps every wildcard off
    /// its first character.
    pub(super) fn matches(&self, subject: &[u32], period: bool) -> bool {
        let mut resume = Resume::default();
        loop {
            if let Some(answer) = self.advance(subject, period, &mut resume, usize::MAX) {
                return answer;
            }
        }
    }

    /// Go on with `matches` for `steps` tokens at most: None once they run
    /// out, `resume` keeping where the match stands.
    pub(super) fn advance(
        &self,
        subject: &[u32],
        period: bool,
        resume: &mut Resume,
        steps: usize,
    ) -> Option<bool> {
        let tokens = &self.tokens;
        if period
            && tokens
                .first()
                .is_some_and(|token| !matches!(token, Token::Literal(_)))
        {
            return Some(false);
        }
        let Resume {
            mut at,
            mut next,
            mut retry,
        } = *resume;
        for _ in 0..steps {
            match tokens.get(at) {
                Some(Token::Star) => {
                    retry = Some((at + 1, next));
                    at += 1;
                    continue;
                }
                Some(token)
                    if subject
                        .get(next)
                        .is_some_and(|&cp| token.accepts(cp, self.nocase)) =>
                {
                    at += 1;
                    next += 1;
                    continue;
                }
                None if next == subject.len() => return Some(true),
                // A star at the end takes all that is left.
                None if matches!(tokens.last(), Some(Token::Star)) => return Some(true),
                _ => {}
            }
            match retry {
                Some((star, from)) if from < subject.len() => {
                    retry = Some((star, from + 1));
                    at = star;
                    next = from + 1;
                }
                _ => return Some(false),
            }
        }
        *resume = Resume { at, next, retry };
        None
    }
}

/// Where a match stands: the token and the unit it is at, and those to try
/// again from after the last star.
#[derive(Clone, Copy, Default)]
pub(super) struct Resume {
    at: usize,
    next: usize,
    retry: Option<(usize, usize)>,
}
