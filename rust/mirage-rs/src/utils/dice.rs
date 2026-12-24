/// Numbers that look random and are the same on every run, for a test that
/// compares two ways to an answer over patterns and texts nobody picked.
pub(crate) struct Dice(pub(crate) u64);

impl Dice {
    pub(crate) fn roll(&mut self, sides: usize) -> usize {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        (self.0 >> 33) as usize % sides
    }

    pub(crate) fn pick<T: Copy>(&mut self, from: &[T]) -> T {
        from[self.roll(from.len())]
    }

    /// Up to `most` of the parts, one after another.
    pub(crate) fn text(&mut self, parts: &[&[u8]], most: usize) -> Vec<u8> {
        (0..self.roll(most + 1))
            .flat_map(|_| self.pick(parts).to_vec())
            .collect()
    }

    /// A POSIX extended expression made of most of what one can be, but for
    /// back-references.
    pub(crate) fn extended(&mut self, depth: usize) -> String {
        const UNITS: &[&str] = &[
            "a",
            "b",
            "ab",
            "é",
            "É",
            ".",
            "[ab]",
            "[^a]",
            "[aé]",
            r"\w",
            r"\W",
            r"\s",
            r"\S",
            "[[:alpha:]]",
            " ",
        ];
        const EDGES: &[&str] = &[r"\b", r"\B", r"\<", r"\>", "^", "$", r"\`", r"\'"];
        let mut out = String::new();
        for _ in 0..1 + self.roll(3) {
            match self.roll(6) {
                0 => {
                    out.push_str(self.pick(EDGES));
                    continue;
                }
                1 | 2 if depth > 0 => {
                    let one = self.extended(depth - 1);
                    if self.roll(2) == 0 {
                        out.push_str(&format!("({one})"));
                    } else {
                        out.push_str(&format!("({one}|{})", self.extended(depth - 1)));
                    }
                }
                _ => out.push_str(self.pick(UNITS)),
            }
            out.push_str(self.pick(&["", "", "", "?", "*", "+", "{0,2}", "{2}", "{1,3}", "{2,}"]));
        }
        out
    }

    /// A PCRE2 pattern made of most of what one can be, or, `plain`, of
    /// what needs no backtracker.
    pub(crate) fn perl(&mut self, depth: usize, plain: bool) -> String {
        const UNITS: &[&str] = &[
            "a",
            "b",
            "ab",
            "é",
            "É",
            ".",
            "[ab]",
            "[^a]",
            "[aé]",
            r"\w",
            r"\W",
            r"\d",
            r"\s",
            r"\S",
            "[[:alpha:]]",
            " ",
        ];
        const EDGES: &[&str] = &[
            r"\b", r"\B", "^", "$", r"\A", r"\z", r"\Z", r"(?<!\w)", r"(?!\w)", "[[:<:]]",
            "[[:>:]]",
        ];
        const ODD_EDGES: &[&str] = &[r"\G", r"\K", "(?!a)", "(?<=a)", "(?<!b)"];
        const GROUPS: &[&str] = &["(", "(", "(?:", "(?i:", "(?s:", "(?m:"];
        const ODD_GROUPS: &[&str] = &["(?>", "(?=", "(?!", "(?<=", "(?<!"];
        let mut out = String::new();
        for _ in 0..1 + self.roll(3) {
            let odd = !plain && self.roll(4) == 0;
            match self.roll(6) {
                0 => {
                    out.push_str(self.pick(if odd { ODD_EDGES } else { EDGES }));
                    continue;
                }
                1 | 2 if depth > 0 => {
                    out.push_str(self.pick(if odd { ODD_GROUPS } else { GROUPS }));
                    out.push_str(&self.perl(depth - 1, plain));
                    if self.roll(2) == 0 {
                        out.push('|');
                        out.push_str(&self.perl(depth - 1, plain));
                    }
                    out.push(')');
                }
                // Not in a group, where it could stand in the one it repeats.
                _ if odd && depth > 1 => out.push_str(self.pick(&[r"\1", r"\R"])),
                _ => out.push_str(self.pick(UNITS)),
            }
            let count = self.pick(&["", "", "", "?", "*", "+", "{0,2}", "{2}", "{1,3}", "{2,}"]);
            let suffix = self.pick(if plain {
                &["", "", "?"]
            } else {
                &["", "", "?", "+"]
            });
            out.push_str(count);
            out.push_str(if count.is_empty() { "" } else { suffix });
        }
        out
    }
}
