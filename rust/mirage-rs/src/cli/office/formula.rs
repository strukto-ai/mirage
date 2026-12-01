use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use super::book::Book;
use super::read::{Doc, Grid};
use super::sheet::cell_ref;
mod functions;
mod value;
use value::{Address, Cell, Values, binary};

enum Input {
    Value(Cell),
    Formula(Arc<str>),
    Unknown,
}
struct Calculator<'a> {
    sheets: &'a [super::read::Entry],
    loaded: HashMap<usize, u32>,
    needed: HashSet<usize>,
    inputs: HashMap<Address, Input>,
    memo: HashMap<Address, Cell>,
    active: HashSet<Address>,
    budget: usize,
    frames: usize,
}

impl Grid {
    pub(super) async fn calculate(
        &mut self,
        doc: &Doc,
        book: &mut Book<'_>,
        sheet: usize,
        target: Option<(u32, u32)>,
    ) {
        let positions: Vec<_> = self
            .cells()
            .filter(|c| c.uncached() && target.is_none_or(|p| p == (c.row, c.col)))
            .map(|c| (sheet, c.row, c.col))
            .collect();
        if positions.is_empty() {
            return;
        }
        let mut calc = Calculator {
            sheets: &doc.sheets,
            loaded: HashMap::new(),
            needed: HashSet::new(),
            inputs: HashMap::new(),
            memo: HashMap::new(),
            active: HashSet::new(),
            budget: 1_000_000,
            frames: 0,
        };
        calc.load(doc, sheet, self);
        // Resolve only referenced workbook parts. A refused part stays unknown.
        let held = book.held;
        let mut pending = positions;
        let mut seen = HashSet::new();
        loop {
            pending.retain(|p| calc.value(*p).is_none());
            let mut progress = false;
            let mut needs: Vec<_> = calc.needed.drain().collect();
            needs.sort_unstable();
            for index in needs {
                let part = &doc.sheets[index].part;
                if seen.len() >= 64
                    || !seen.insert(index)
                    || book.size(part).is_none_or(|n| n > 8 * 1024 * 1024)
                {
                    continue;
                }
                if let Some(xml) = book.keep(part).await {
                    if book.held - held > 32 * 1024 * 1024 {
                        break;
                    }
                    calc.load(doc, index, &Grid::read(xml));
                    progress = true;
                }
            }
            if !progress || pending.is_empty() || calc.budget == 0 {
                break;
            }
        }
        book.held = held;
        for row in &mut self.rows {
            for c in &mut row.cells {
                if c.uncached()
                    && let Some(value) = calc.memo.get(&(sheet, c.row, c.col))
                {
                    c.computed = Some(value.cell_text());
                }
            }
        }
    }
}

impl Calculator<'_> {
    fn load(&mut self, doc: &Doc, sheet: usize, grid: &Grid) {
        self.loaded.insert(
            sheet,
            grid.rows.iter().map(|r| r.r).max().unwrap_or(1).max(1),
        );
        for c in grid.cells().filter(|c| !c.is_blank()) {
            let input = if c.uncached() {
                grid.formula_text(c)
                    .map_or(Input::Unknown, |s| Input::Formula(s.into()))
            } else if let Some(number) = doc.numeric_input(c) {
                Input::Value(match number {
                    Ok(n) => Cell::Number(n),
                    Err(e) => Cell::Error(e),
                })
            } else if super::read::type_name(c) == "Boolean" {
                Input::Value(Cell::Bool(doc.display(c) == "TRUE"))
            } else {
                Input::Value(Cell::Text(doc.display(c).into()))
            };
            self.inputs.insert((sheet, c.row, c.col), input);
        }
    }
    fn value(&mut self, pos: Address) -> Option<Cell> {
        if !self.loaded.contains_key(&pos.0) {
            self.needed.insert(pos.0);
            return None;
        }
        if let Some(v) = self.memo.get(&pos) {
            return Some(v.clone());
        }
        let formula = match self.inputs.get(&pos) {
            None => return Some(Cell::Blank),
            Some(Input::Unknown) => return None,
            Some(Input::Value(v)) => return Some(v.clone()),
            Some(Input::Formula(f)) => Arc::clone(f),
        };
        if self.budget == 0 || self.active.len() >= 48 || !self.active.insert(pos) {
            return None;
        }
        let mut parser = Parser {
            rest: &formula,
            calc: self,
            pos,
            depth: 0,
        };
        let result = parser
            .expression(0)
            .filter(|_| parser.rest.trim().is_empty())
            .map(|v| match v.first() {
                Cell::Blank => Cell::Number(0.),
                s => s.clone(),
            });
        self.active.remove(&pos);
        if let Some(ref v) = result {
            self.memo.insert(pos, v.clone());
        }
        result
    }
    fn range(&mut self, sheet: usize, from: (u32, u32), to: (u32, u32)) -> Option<Values> {
        if !self.loaded.contains_key(&sheet) {
            self.needed.insert(sheet);
            return None;
        }
        let r = from.0.min(to.0);
        let c = from.1.min(to.1);
        let rows = from.0.abs_diff(to.0) as usize + 1;
        let cols = from.1.abs_diff(to.1) as usize + 1;
        let size = rows.checked_mul(cols)?;
        self.budget = self.budget.checked_sub(size)?;
        let mut cells = Vec::with_capacity(size);
        for y in r..=from.0.max(to.0) {
            for x in c..=from.1.max(to.1) {
                cells.push(self.value((sheet, y, x))?);
            }
        }
        Some(Values {
            cells,
            rows,
            cols,
            origin: Some((sheet, r, c)),
        })
    }
    fn sheet(&self, name: &str) -> Option<usize> {
        self.sheets
            .iter()
            .position(|s| s.name.eq_ignore_ascii_case(name))
    }
}

struct Parser<'f, 'c, 's> {
    rest: &'f str,
    calc: &'c mut Calculator<'s>,
    pos: Address,
    depth: usize,
}
impl<'f> Parser<'f, '_, '_> {
    fn take(&mut self, t: &str) -> bool {
        self.rest = self.rest.trim_start();
        if let Some(rest) = self.rest.strip_prefix(t) {
            self.rest = rest;
            true
        } else {
            false
        }
    }
    fn expression(&mut self, min: u8) -> Option<Values> {
        if self.depth >= 48 || self.calc.frames >= 96 {
            return None;
        }
        self.calc.budget = self.calc.budget.checked_sub(1)?;
        self.depth += 1;
        self.calc.frames += 1;
        let result = self.expression_inner(min);
        self.calc.frames -= 1;
        self.depth -= 1;
        result
    }
    fn expression_inner(&mut self, min: u8) -> Option<Values> {
        let mut v = if self.take("-") {
            self.expression(6)?
                .map(|x| binary("*", x, &Cell::Number(-1.)))
        } else if self.take("+") {
            self.expression(6)?
        } else {
            self.atom()?
        };
        while self.take("%") {
            v = v.map(|x| binary("/", x, &Cell::Number(100.)));
        }
        loop {
            let text = self.rest.trim_start();
            let Some((op, prec)) = [
                ("<=", 1),
                (">=", 1),
                ("<>", 1),
                ("=", 1),
                ("<", 1),
                (">", 1),
                ("&", 2),
                ("+", 3),
                ("-", 3),
                ("*", 4),
                ("/", 4),
                ("^", 5),
            ]
            .into_iter()
            .find(|(s, _)| text.starts_with(s)) else {
                break;
            };
            if prec < min {
                break;
            }
            self.rest = &text[op.len()..];
            let right = self.expression(prec + 1)?;
            v = v.zip(&right, &mut self.calc.budget, |a, b| binary(op, a, b))?;
        }
        Some(v)
    }
    fn quoted(&mut self, q: char) -> Option<String> {
        self.rest = self.rest.strip_prefix(q)?;
        let mut out = String::new();
        loop {
            let (s, rest) = self.rest.split_once(q)?;
            out.push_str(s);
            self.rest = rest;
            if let Some(rest) = self.rest.strip_prefix(q) {
                self.rest = rest;
                out.push(q);
            } else {
                return Some(out);
            }
        }
    }
    fn word(&mut self) -> Option<String> {
        self.rest = self.rest.trim_start();
        let n = self
            .rest
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'$' | b'.' | b'_'))
            .count();
        if n == 0 {
            return None;
        }
        let (s, r) = self.rest.split_at(n);
        self.rest = r;
        Some(s.into())
    }
    fn reference(&mut self, first: String) -> Option<Values> {
        let (sheet, first) = if self.take("!") {
            (self.calc.sheet(&first)?, self.word()?)
        } else {
            (self.pos.0, first)
        };
        let first = first.replace('$', "");
        if first.bytes().all(|b| b.is_ascii_alphabetic()) && self.take(":") {
            let (_, c1) = cell_ref(&format!("{first}1"))?;
            let (_, c2) = cell_ref(&format!("{}1", self.word()?.replace('$', "")))?;
            let Some(&last_row) = self.calc.loaded.get(&sheet) else {
                self.calc.needed.insert(sheet);
                return None;
            };
            return self.calc.range(sheet, (1, c1), (last_row, c2));
        }
        let from = cell_ref(&first)?;
        let to = if self.take(":") {
            cell_ref(&self.word()?.replace('$', ""))?
        } else {
            from
        };
        self.calc.range(sheet, from, to)
    }
    fn eval_arg(&mut self, text: &str) -> Option<Values> {
        let mut sub = Parser {
            rest: text,
            calc: self.calc,
            pos: self.pos,
            depth: self.depth,
        };
        sub.expression(0).filter(|_| sub.rest.trim().is_empty())
    }
    fn conditional(&mut self, name: &str) -> Option<Values> {
        let (args, rest) = arguments(self.rest)?;
        self.rest = rest;
        let first = self.eval_arg(args.first()?)?;
        if name.eq_ignore_ascii_case("IFERROR") && args.len() == 2 {
            if first.cells.iter().all(|c| !matches!(c, Cell::Error(_))) {
                return Some(first);
            }
            let other = self.eval_arg(args[1])?;
            return self.function("IFERROR", &[first, other]);
        }
        if !name.eq_ignore_ascii_case("IF") || !(2..=3).contains(&args.len()) {
            return None;
        }
        if first.cells.len() == 1 {
            return match first.first().number() {
                Ok(n) if n != 0. => self.eval_arg(args[1]),
                Ok(_) if args.len() == 3 => self.eval_arg(args[2]),
                Ok(_) => Some(Values::one(Cell::Bool(false))),
                Err(e) => Some(Values::one(Cell::Error(e))),
            };
        }
        let yes = self.eval_arg(args[1])?;
        let no = if args.len() == 3 {
            self.eval_arg(args[2])?
        } else {
            Values::one(Cell::Bool(false))
        };
        self.function("IF", &[first, yes, no])
    }
    fn atom(&mut self) -> Option<Values> {
        if self.take("(") {
            let v = self.expression(0)?;
            return self.take(")").then_some(v);
        }
        if self.rest.starts_with('"') {
            return Some(Values::one(Cell::Text(self.quoted('"')?.into())));
        }
        if self.rest.starts_with('\'') {
            let name = self.quoted('\'')?;
            return self.reference(name);
        }
        if self.rest.starts_with('#') {
            for e in [
                "#REF!", "#DIV/0!", "#VALUE!", "#NAME?", "#NULL!", "#NUM!", "#N/A",
            ] {
                if self.take(e) {
                    return Some(Values::one(Cell::Error(e)));
                }
            }
            return None;
        }
        let s = self.rest;
        let mut n = s
            .bytes()
            .take_while(|b| b.is_ascii_digit() || *b == b'.')
            .count();
        if n > 0 && !s[n..].starts_with('!') {
            if matches!(s.as_bytes().get(n), Some(b'E' | b'e')) {
                n += 1;
                if matches!(s.as_bytes().get(n), Some(b'+' | b'-')) {
                    n += 1;
                }
                n += s[n..].bytes().take_while(u8::is_ascii_digit).count();
            }
            let v = s[..n].parse::<f64>().ok()?;
            self.rest = &s[n..];
            return Some(Values::one(Cell::numeric(v)));
        }
        let name = self.word()?;
        if self.take("(") {
            if name.eq_ignore_ascii_case("IF") || name.eq_ignore_ascii_case("IFERROR") {
                return self.conditional(&name);
            }
            let mut args = Vec::new();
            if !self.take(")") {
                loop {
                    if args.len() >= 255 {
                        return None;
                    }
                    args.push(self.expression(0)?);
                    if self.take(")") || self.rest.trim().is_empty() {
                        break;
                    }
                    if !self.take(",") {
                        return None;
                    }
                }
            }
            let upper = name.to_ascii_uppercase();
            return self.function(upper.strip_prefix("_XLFN.").unwrap_or(&upper), &args);
        }
        if name.eq_ignore_ascii_case("TRUE") || name.eq_ignore_ascii_case("FALSE") {
            return Some(Values::one(Cell::Bool(name.eq_ignore_ascii_case("TRUE"))));
        }
        self.reference(name)
    }
}

// Find conditional branches without evaluating the branch that was not selected.
fn arguments(text: &str) -> Option<(Vec<&str>, &str)> {
    let mut args = Vec::new();
    let mut start = 0;
    let mut depth = 0usize;
    let mut quoted = None;
    let mut chars = text.char_indices().peekable();
    while let Some((i, c)) = chars.next() {
        if let Some(q) = quoted {
            if c == q {
                if chars.peek().is_some_and(|(_, c)| *c == q) {
                    chars.next();
                } else {
                    quoted = None;
                }
            }
        } else if matches!(c, '"' | '\'') {
            quoted = Some(c);
        } else if c == '(' {
            depth += 1;
        } else if c == ')' && depth > 0 {
            depth -= 1;
        } else if depth == 0 && matches!(c, ',' | ')') {
            let tail = text[start..i].trim();
            if tail.is_empty()
                || tail.ends_with(['+', '-', '*', '/', '&', '^', '<', '>', '='])
                || args.len() >= 3
            {
                return None;
            }
            args.push(tail);
            start = i + 1;
            if c == ')' {
                return Some((args, &text[start..]));
            }
        }
    }
    let tail = text[start..].trim();
    if quoted.is_some() || tail.is_empty() || args.len() >= 3 {
        return None;
    }
    args.push(tail);
    Some((args, ""))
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

#[cfg(test)]
mod tests {
    use super::*;

    fn calculator(sheets: &[super::super::read::Entry]) -> Calculator<'_> {
        Calculator {
            sheets,
            loaded: (0..sheets.len().max(1)).map(|i| (i, 1)).collect(),
            needed: HashSet::new(),
            inputs: HashMap::new(),
            memo: HashMap::new(),
            active: HashSet::new(),
            budget: 1_000_000,
            frames: 0,
        }
    }
    fn formula(calc: &mut Calculator<'_>, row: u32, formula: &str) -> Option<Cell> {
        let pos = (0, row, 1);
        calc.inputs.insert(pos, Input::Formula(formula.into()));
        calc.value(pos)
    }
    #[test]
    fn a_long_chain_does_not_poison_shorter_paths() {
        let mut calc = calculator(&[]);
        for r in 1..=49 {
            calc.inputs.insert(
                (0, r, 1),
                Input::Formula(if r == 49 {
                    "1".into()
                } else {
                    format!("A{}+1", r + 1).into()
                }),
            );
        }
        assert_eq!(calc.value((0, 1, 1)), None);
        assert_eq!(calc.value((0, 48, 1)), Some(Cell::Number(2.)));
        assert_eq!(calc.value((0, 1, 1)), Some(Cell::Number(49.)));
    }
    #[test]
    fn round_uses_decimal_midpoints_in_both_directions() {
        assert_eq!(decimal_round(1.005, 2.), Some(1.01));
        assert_eq!(decimal_round(-1.005, 2.), Some(-1.01));
        assert_eq!(decimal_round(1.004, 2.), Some(1.));
        assert_eq!(decimal_round(150., -2.), Some(200.));
    }
    #[test]
    fn preview_arithmetic_errors_blank_references_and_cycles() {
        let mut c = calculator(&[]);
        c.inputs.insert((0, 1, 1), Input::Value(Cell::Number(4.)));
        c.inputs
            .insert((0, 1, 2), Input::Value(Cell::Text("text".into())));
        assert_eq!(
            formula(&mut c, 2, "ROUND(SUM(A1:B1)/3,2)"),
            Some(Cell::Number(1.33))
        );
        assert_eq!(
            formula(&mut c, 3, "AVERAGE(B1,C1)"),
            Some(Cell::Error("#DIV/0!"))
        );
        assert_eq!(formula(&mut c, 4, "A1/0"), Some(Cell::Error("#DIV/0!")));
        assert_eq!(formula(&mut c, 6, "A6"), None);
        assert_eq!(formula(&mut c, 7, "Other!A1"), None);
    }
    #[test]
    fn conditional_skips_cycles_and_renders_empty_strings_and_boolean_results() {
        let mut c = calculator(&[]);
        assert_eq!(formula(&mut c, 1, "IF(FALSE,A1,2)"), Some(Cell::Number(2.)));
        assert_eq!(
            formula(&mut c, 2, r#"IFERROR(#REF!,"")"#),
            Some(Cell::Text("".into()))
        );
        assert_eq!(formula(&mut c, 3, "ABS(1/0)"), Some(Cell::Error("#DIV/0!")));
        assert_eq!(formula(&mut c, 4, "TRUE()").unwrap().cell_text(), "1");
        assert_eq!(
            formula(&mut c, 5, "1/3").unwrap().cell_text(),
            "0.333333333333333"
        );
        assert_eq!(formula(&mut c, 6, "IF(FALSE,1+,2)"), None);
        assert_eq!(
            formula(&mut c, 7, "DATE(1900,2,29)"),
            Some(Cell::Number(61.))
        );
        assert_eq!(formula(&mut c, 8, "1E-9").unwrap().cell_text(), "1E-09");
    }
    #[test]
    fn cross_sheet_criteria_indirect_dates_and_matrix_errors() {
        let sheets = ["Summary", "Sales 22"].map(|s| super::super::read::Entry {
            name: s.into(),
            part: String::new(),
            state: None,
        });
        let mut c = calculator(&sheets);
        for (i, (key, amount, day)) in [("A", 2., 44564.), ("B", 5., 44565.), ("A", 7., 44573.)]
            .into_iter()
            .enumerate()
        {
            let r = i as u32 + 1;
            c.inputs
                .insert((1, r, 1), Input::Value(Cell::Text(key.into())));
            c.inputs
                .insert((1, r, 2), Input::Value(Cell::Number(amount)));
            c.inputs.insert((1, r, 3), Input::Value(Cell::Number(day)));
        }
        assert_eq!(
            formula(
                &mut c,
                1,
                r#"COUNTIFS('Sales 22'!A1:A3,"A",'Sales 22'!B1:B3,">=5")"#
            ),
            Some(Cell::Number(1.))
        );
        assert_eq!(
            formula(
                &mut c,
                2,
                r#"SUMIFS(INDIRECT("'Sales "&22&"'!B1:B3"),'Sales 22'!C1:C3,">="&DATE(2022,1,3),'Sales 22'!C1:C3,"<"&DATE(2022,1,10))"#
            ),
            Some(Cell::Number(7.))
        );
        assert_eq!(
            formula(&mut c, 3, "ISOWEEKNUM(DATE(2021,1,1))"),
            Some(Cell::Number(53.))
        );
        assert_eq!(
            formula(
                &mut c,
                4,
                "SUMPRODUCT(MMULT('Sales 22'!A1:B2,TRANSPOSE('Sales 22'!B1:C1)))"
            ),
            Some(Cell::Error("#VALUE!"))
        );
        assert_eq!(
            formula(&mut c, 5, "SUMPRODUCT('Sales 22'!B1:B3,'Sales 22'!B1:B3)"),
            Some(Cell::Number(78.))
        );
        assert_eq!(formula(&mut c, 6, "SUM('Sales 22'!A1:XFD1048576)"), None);
        assert_eq!(formula(&mut c, 7, "UnknownFn(123)"), None);
    }
}
