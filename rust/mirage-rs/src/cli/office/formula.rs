use std::collections::{HashMap, HashSet};

use super::node::number_text;
use super::read::{CellData, Doc, Grid};
use super::sheet::cell_ref;

type Position = (u32, u32);
type Number = Result<f64, &'static str>;

impl Grid {
    pub(super) fn calculate(&mut self, doc: &Doc) {
        if !self.cells().any(CellData::uncached) {
            return;
        }
        let values = evaluate(doc, self);
        for row in &mut self.rows {
            for cell in &mut row.cells {
                if let Some(value) = values.get(&(cell.row, cell.col)) {
                    cell.computed = Some(match value {
                        Ok(n) => number_text(*n),
                        Err(error) => error.to_string(),
                    });
                }
            }
        }
    }
}

// An unsupported expression or a dependency cycle leaves the preview unknown.
// Excel errors, including errors from a referenced cell, are values.
fn evaluate(doc: &Doc, grid: &Grid) -> HashMap<Position, Number> {
    let mut cells = HashMap::new();
    let mut formulas = HashMap::new();
    let mut positions = Vec::new();
    for cell in grid.cells() {
        let pos = (cell.row, cell.col);
        if cell.uncached() {
            if let Some(formula) = grid.formula_text(cell) {
                formulas.insert(pos, formula);
                positions.push(pos);
            } else {
                cells.insert(pos, None);
            }
        } else if !cell.is_blank() {
            cells.insert(pos, doc.numeric_input(cell));
        }
    }
    let mut calc = Calculator {
        cells,
        formulas,
        active: HashSet::new(),
        budget: 1_000_000,
        depth_stops: 0,
    };
    let mut result = HashMap::new();
    for pos in positions {
        if let Some(value) = calc.value(pos) {
            result.insert(pos, value);
        }
    }
    result
}

struct Calculator {
    cells: HashMap<Position, Option<Number>>,
    formulas: HashMap<Position, String>,
    active: HashSet<Position>,
    budget: usize,
    depth_stops: usize,
}

impl Calculator {
    fn value(&mut self, pos: Position) -> Option<Number> {
        if let Some(value) = self.cells.get(&pos) {
            return *value;
        }
        let Some(formula) = self.formulas.get(&pos) else {
            return Some(Ok(0.0));
        };
        if self.active.len() >= 48 {
            self.depth_stops += 1;
            return None;
        }
        let depth_stops = self.depth_stops;
        if self.budget == 0 || !self.active.insert(pos) {
            return None;
        }
        let formula = formula.clone();
        let mut parser = Parser {
            rest: formula.as_bytes(),
            calc: self,
            depth: 0,
        };
        let value = parser.expression(0).filter(|_| parser.peek().is_none());
        self.active.remove(&pos);
        // A shorter dependency path can still reach a value after this path hit its depth limit.
        if self.depth_stops == depth_stops {
            self.cells.insert(pos, value);
        }
        value
    }
}

struct Parser<'a> {
    rest: &'a [u8],
    calc: &'a mut Calculator,
    depth: usize,
}

impl Parser<'_> {
    fn peek(&mut self) -> Option<u8> {
        self.rest = self.rest.trim_ascii_start();
        self.rest.first().copied()
    }

    fn take(&mut self, token: u8) -> bool {
        if self.peek() == Some(token) {
            self.rest = &self.rest[1..];
            true
        } else {
            false
        }
    }

    fn expression(&mut self, minimum: u8) -> Option<Number> {
        if self.depth >= 48 || self.calc.budget == 0 {
            return None;
        }
        self.depth += 1;
        self.calc.budget -= 1;
        let mut left = if self.take(b'-') {
            self.expression(5)?.map(|x| -x)
        } else if self.take(b'+') {
            self.expression(5)?
        } else {
            self.atom()?
        };
        while self.take(b'%') {
            left = left.map(|x| x / 100.0);
        }
        while let Some(op) = self.peek() {
            let prec = match op {
                b'+' | b'-' => 1,
                b'*' | b'/' => 2,
                b'^' => 3,
                _ => break,
            };
            if prec < minimum {
                break;
            }
            self.rest = &self.rest[1..];
            let right = self.expression(prec + 1)?;
            left = left.and_then(|a| {
                right.and_then(|b| {
                    let n = match op {
                        b'+' => a + b,
                        b'-' => a - b,
                        b'*' => a * b,
                        b'/' if b == 0.0 => return Err("#DIV/0!"),
                        b'/' => a / b,
                        _ => a.powf(b),
                    };
                    if n.is_finite() { Ok(n) } else { Err("#NUM!") }
                })
            });
        }
        self.depth -= 1;
        Some(left)
    }

    fn token(&mut self) -> Option<String> {
        self.peek()?;
        let count = self
            .rest
            .iter()
            .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'$' | b'_' | b'.'))
            .count();
        if count == 0 {
            return None;
        }
        let token = std::str::from_utf8(&self.rest[..count])
            .ok()?
            .to_ascii_uppercase();
        self.rest = &self.rest[count..];
        Some(token)
    }

    fn atom(&mut self) -> Option<Number> {
        if self.take(b'(') {
            let value = self.expression(0)?;
            return self.take(b')').then_some(value);
        }
        let start = self.peek()?;
        if start.is_ascii_digit() || start == b'.' {
            let mut n = self
                .rest
                .iter()
                .take_while(|b| b.is_ascii_digit() || **b == b'.')
                .count();
            if matches!(self.rest.get(n), Some(b'e' | b'E')) {
                n += 1;
                if matches!(self.rest.get(n), Some(b'+' | b'-')) {
                    n += 1;
                }
                n += self.rest[n..]
                    .iter()
                    .take_while(|b| b.is_ascii_digit())
                    .count();
            }
            let value = std::str::from_utf8(&self.rest[..n])
                .ok()?
                .parse::<f64>()
                .ok()?;
            self.rest = &self.rest[n..];
            return value.is_finite().then_some(Ok(value));
        }
        let name = self.token()?;
        if self.take(b'(') {
            return self.aggregate(&name);
        }
        self.calc.value(cell_ref(&name.replace('$', ""))?)
    }

    fn aggregate(&mut self, name: &str) -> Option<Number> {
        if !matches!(
            name,
            "SUM" | "AVERAGE" | "MIN" | "MAX" | "COUNT" | "ABS" | "ROUND"
        ) {
            return None;
        }
        let mut args = Vec::new();
        if !self.take(b')') {
            loop {
                let start = self.rest;
                let from = self.token().and_then(|s| cell_ref(&s.replace('$', "")));
                let aggregate_ref = matches!(name, "SUM" | "COUNT" | "AVERAGE" | "MIN" | "MAX");
                let range = if let Some(first) = from {
                    if self.take(b':') {
                        if !aggregate_ref {
                            return None;
                        }
                        let last = cell_ref(&self.token()?.replace('$', ""))?;
                        Some((first, last))
                    } else if aggregate_ref && matches!(self.peek(), Some(b',' | b')')) {
                        Some((first, first))
                    } else {
                        None
                    }
                } else {
                    None
                };
                if let Some(((r1, c1), (r2, c2))) = range {
                    let count = (r2.abs_diff(r1) as u64 + 1) * (c2.abs_diff(c1) as u64 + 1);
                    if count > self.calc.budget as u64 {
                        return None;
                    }
                    self.calc.budget -= count as usize;
                    for r in r1.min(r2)..=r1.max(r2) {
                        for c in c1.min(c2)..=c1.max(c2) {
                            let p = (r, c);
                            if self.calc.formulas.contains_key(&p)
                                || self.calc.cells.get(&p).is_some_and(Option::is_some)
                            {
                                args.push(self.calc.value(p)?);
                            }
                        }
                    }
                } else {
                    self.rest = start;
                    args.push(self.expression(0)?);
                }
                if self.take(b')') {
                    break;
                }
                if !self.take(b',') {
                    return None;
                }
            }
        }
        if name == "COUNT" {
            return Some(Ok(args.iter().filter(|v| v.is_ok()).count() as f64));
        }
        let values = match args.into_iter().collect::<NumberList>() {
            Ok(v) => v,
            Err(error) => return Some(Err(error)),
        };
        let value = match name {
            "SUM" => values.iter().sum(),
            "AVERAGE" if values.is_empty() => return Some(Err("#DIV/0!")),
            "AVERAGE" => values.iter().sum::<f64>() / values.len() as f64,
            "MIN" => values.into_iter().reduce(f64::min).unwrap_or(0.0),
            "MAX" => values.into_iter().reduce(f64::max).unwrap_or(0.0),
            "ABS" if values.len() == 1 => values[0].abs(),
            "ROUND" if values.len() == 2 => decimal_round(values[0], values[1])?,
            _ => return None,
        };
        Some(if value.is_finite() {
            Ok(value)
        } else {
            Err("#NUM!")
        })
    }
}

// Excel stores 15 significant decimal digits. Round that significand using integers
// so a binary multiplication cannot move a decimal tie below the midpoint.
fn decimal_round(value: f64, places: f64) -> Option<f64> {
    let scientific = format!("{:.14e}", value.abs());
    let (digits, exponent) = scientific.split_once('e')?;
    let exponent = exponent.parse::<i32>().ok()?;
    let keep = f64::from(exponent + 1) + places.trunc();
    if keep >= 15.0 {
        return Some(value);
    }
    if keep < 0.0 {
        return Some(0.0);
    }
    let digits = digits.replace('.', "").parse::<u64>().ok()?;
    let discard = 15 - keep as u32;
    let scale = 10_u64.pow(discard);
    let rounded = (digits + scale / 2) / scale;
    format!("{rounded}e{}", exponent - 14 + discard as i32)
        .parse::<f64>()
        .ok()
        .map(|n| n.copysign(value))
}

type NumberList = Result<Vec<f64>, &'static str>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_long_chain_does_not_poison_shorter_paths() {
        let mut calc = Calculator {
            cells: HashMap::new(),
            formulas: (1..=49)
                .map(|r| {
                    (
                        (r, 1),
                        if r == 49 {
                            "1".into()
                        } else {
                            format!("A{}+1", r + 1)
                        },
                    )
                })
                .collect(),
            active: HashSet::new(),
            budget: 1000,
            depth_stops: 0,
        };
        assert_eq!(calc.value((1, 1)), None);
        assert_eq!(calc.value((48, 1)), Some(Ok(2.0)));
        assert_eq!(calc.value((1, 1)), Some(Ok(49.0)));
    }

    #[test]
    fn round_uses_decimal_midpoints_in_both_directions() {
        assert_eq!(decimal_round(1.005, 2.0), Some(1.01));
        assert_eq!(decimal_round(-1.005, 2.0), Some(-1.01));
        assert_eq!(decimal_round(1.004, 2.0), Some(1.0));
        assert_eq!(decimal_round(150.0, -2.0), Some(200.0));
    }

    #[test]
    fn preview_arithmetic_errors_blank_references_and_cycles() {
        let mut calc = Calculator {
            cells: HashMap::from([((1, 1), Some(Ok(4.0))), ((1, 2), None)]),
            formulas: HashMap::from([
                ((2, 1), "ROUND(SUM(A1:B1)/3,2)".into()),
                ((3, 1), "AVERAGE(B1,C1)".into()),
                ((4, 1), "A1/0".into()),
                ((5, 1), "A6".into()),
                ((6, 1), "A5".into()),
                ((7, 1), "Other!A1".into()),
            ]),
            active: HashSet::new(),
            budget: 1000,
            depth_stops: 0,
        };
        assert_eq!(calc.value((2, 1)), Some(Ok(1.33)));
        assert_eq!(calc.value((3, 1)), Some(Err("#DIV/0!")));
        assert_eq!(calc.value((4, 1)), Some(Err("#DIV/0!")));
        assert_eq!(calc.value((5, 1)), None);
        assert_eq!(calc.value((7, 1)), None);
    }
}
