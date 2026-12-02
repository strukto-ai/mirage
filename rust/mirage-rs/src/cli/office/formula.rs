use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use super::book::Book;
use super::read::{Doc, Grid};
use super::sheet::cell_ref;
mod functions;
mod value;
use value::{Address, Cell, Values, binary};

struct Reference {
    sheet: usize,
    from: (u32, u32),
    to: (u32, u32),
}

#[derive(Clone)]
enum Input {
    Value(Cell),
    Formula(Arc<str>),
    Unknown,
}
#[derive(Clone, Default)]
struct SheetInputs {
    last_row: u32,
    cells: HashMap<(u32, u32), Input>,
}
impl SheetInputs {
    fn read(doc: &Doc, grid: &Grid) -> Self {
        let mut cells = HashMap::new();
        for c in grid.cells().filter(|c| !c.is_blank()) {
            let input = if c.uncached() {
                grid.formula_text(c)
                    .map_or(Input::Unknown, |s| Input::Formula(s.into()))
            } else if let Some(number) = doc.numeric_input(c) {
                Input::Value(match number {
                    Ok(n) => Cell::Number(n),
                    Err(e) => Cell::Error(e.into()),
                })
            } else if super::read::type_name(c) == "Boolean" {
                Input::Value(Cell::Bool(doc.display(c) == "TRUE"))
            } else {
                Input::Value(Cell::Text(doc.display(c).into()))
            };
            cells.insert((c.row, c.col), input);
        }
        Self {
            last_row: grid.rows.iter().map(|r| r.r).max().unwrap_or(1).max(1),
            cells,
        }
    }
}

const CACHE_BYTES: u64 = 32 * 1024 * 1024;

// Shared only for the duration of one get or query. Batch mutations therefore
// cannot leave a previous command's parsed inputs in the next preview.
#[derive(Default)]
pub(super) struct InputCache {
    sheets: HashMap<usize, Arc<SheetInputs>>,
    bytes: u64,
    output_bytes: u64,
}
impl InputCache {
    pub(super) fn release(self, book: &mut Book<'_>) {
        book.held -= self.bytes + self.output_bytes;
    }
}
struct Source<'a, 'h> {
    book: &'a mut Book<'h>,
    doc: &'a Doc,
    cache: &'a mut InputCache,
    requested: HashSet<usize>,
    bytes: u64,
}
impl Source<'_, '_> {
    async fn index(&mut self, grid: &Grid) -> (Arc<SheetInputs>, u64) {
        let cost = grid.input_cost(self.doc);
        self.book.reserve(cost).await;
        (Arc::new(SheetInputs::read(self.doc, grid)), cost)
    }
    async fn dependency(&mut self, sheet: usize) -> Option<Arc<SheetInputs>> {
        if let Some(index) = self.cache.sheets.get(&sheet) {
            return Some(index.clone());
        }
        let part = &self.doc.sheets.get(sheet)?.part;
        if self.requested.len() >= 64 || !self.requested.insert(sheet) {
            return None;
        }
        let bytes = self.book.size(part)?;
        if bytes > 8 * 1024 * 1024 || self.bytes + bytes > CACHE_BYTES {
            return None;
        }
        self.bytes += bytes;
        let before = self.book.held;
        let xml = self.book.keep(part).await?;
        let grid_cost = self.book.held - before;
        let grid = Grid::read(xml);
        let (inputs, cost) = self.index(&grid).await;
        if self.cache.sheets.len() < 64 && self.cache.bytes + cost <= CACHE_BYTES {
            self.cache.bytes += cost;
            self.cache.sheets.insert(sheet, inputs.clone());
        }
        self.book.held -= grid_cost;
        Some(inputs)
    }
}
struct Calculator<'a, 'h> {
    sheets: &'a [super::read::Entry],
    source: Option<Source<'a, 'h>>,
    loaded: HashMap<usize, Arc<SheetInputs>>,
    memo: HashMap<Address, Cell>,
    active: HashSet<Address>,
    deferred: Vec<Address>,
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
        cache: &mut InputCache,
    ) {
        if !self
            .cells()
            .any(|c| c.uncached() && target.is_none_or(|p| p == (c.row, c.col)))
        {
            return;
        }
        let held = book.held;
        let cached = cache.bytes;
        let tag_cost = book.tag_cost;
        book.tag_cost = super::package::TAG_COST;
        if self.retained_parse == 0 {
            book.reserve(self.parsed_cost()).await;
        }
        let mut source = Source {
            book,
            doc,
            cache,
            requested: HashSet::new(),
            bytes: 0,
        };
        let inputs = match source.cache.sheets.get(&sheet) {
            Some(inputs) => inputs.clone(),
            None => source.index(self).await.0,
        };
        let mut calc = Calculator {
            sheets: &doc.sheets,
            source: Some(source),
            loaded: HashMap::from([(sheet, inputs)]),
            memo: HashMap::new(),
            active: HashSet::new(),
            deferred: Vec::new(),
            budget: 1_000_000,
            frames: 0,
        };
        let positions: Vec<_> = self
            .cells()
            .filter(|c| c.uncached() && target.is_none_or(|p| p == (c.row, c.col)))
            .map(|c| (sheet, c.row, c.col))
            .collect();
        calc.preview(positions).await;
        let memo = calc.memo;
        let output = self
            .cells()
            .filter(|c| c.uncached())
            .filter_map(|c| memo.get(&(sheet, c.row, c.col)))
            .map(Cell::output_bytes)
            .sum();
        book.reserve(output).await;
        cache.output_bytes += output;
        for c in self.rows.iter_mut().flat_map(|r| &mut r.cells) {
            if c.uncached()
                && let Some(v) = memo.get(&(sheet, c.row, c.col))
            {
                c.computed = Some(v.cell_text());
            }
        }
        book.held = held + (cache.bytes - cached) + output;
        book.tag_cost = tag_cost;
    }
}
impl Calculator<'_, '_> {
    async fn preview(&mut self, mut pending: Vec<Address>) {
        let mut scheduled = HashSet::new();
        while !pending.is_empty() && self.budget > 0 {
            let before = self.memo.len();
            let mut unresolved = Vec::new();
            for pos in pending {
                if self.value(pos).await.is_none() {
                    unresolved.push(pos);
                }
            }
            self.deferred.retain(|p| scheduled.insert(*p));
            if self.memo.len() == before && self.deferred.is_empty() {
                break;
            }
            pending = std::mem::take(&mut self.deferred);
            pending.extend(unresolved);
        }
    }
    async fn ensure(&mut self, sheet: usize) -> Option<()> {
        if !self.loaded.contains_key(&sheet) {
            let inputs = self.source.as_mut()?.dependency(sheet).await?;
            self.loaded.insert(sheet, inputs);
        }
        Some(())
    }
    async fn value(&mut self, pos: Address) -> Option<Cell> {
        if let Some(v) = self.memo.get(&pos) {
            return Some(v.clone());
        }
        let formula = match self.loaded.get(&pos.0)?.cells.get(&(pos.1, pos.2)) {
            None => return Some(Cell::Blank),
            Some(Input::Unknown) => return None,
            Some(Input::Value(v)) => return Some(v.clone()),
            Some(Input::Formula(f)) => Arc::clone(f),
        };
        if self.budget == 0 || self.active.contains(&pos) {
            return None;
        }
        if self.active.len() >= 48 || self.frames >= 96 {
            self.deferred.push(pos);
            return None;
        }
        self.active.insert(pos);
        let mut parser = Parser {
            rest: &formula,
            calc: self,
            pos,
            depth: 0,
        };
        let result = parser
            .expression(0)
            .await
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
    async fn range(&mut self, sheet: usize, from: (u32, u32), to: (u32, u32)) -> Option<Values> {
        self.ensure(sheet).await?;
        let r = from.0.min(to.0);
        let c = from.1.min(to.1);
        let rows = from.0.abs_diff(to.0) as usize + 1;
        let cols = from.1.abs_diff(to.1) as usize + 1;
        let size = rows.checked_mul(cols)?;
        self.budget = self.budget.checked_sub(size)?;
        let mut cells = Vec::with_capacity(size);
        for y in r..=from.0.max(to.0) {
            for x in c..=from.1.max(to.1) {
                cells.push(self.value((sheet, y, x)).await?);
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

struct Parser<'f, 'c, 's, 'h> {
    rest: &'f str,
    calc: &'c mut Calculator<'s, 'h>,
    pos: Address,
    depth: usize,
}
impl<'f> Parser<'f, '_, '_, '_> {
    fn take(&mut self, t: &str) -> bool {
        self.rest = self.rest.trim_start();
        if let Some(rest) = self.rest.strip_prefix(t) {
            self.rest = rest;
            true
        } else {
            false
        }
    }
    async fn expression(&mut self, min: u8) -> Option<Values> {
        if self.depth >= 48 || self.calc.frames >= 96 {
            return None;
        }
        self.calc.budget = self.calc.budget.checked_sub(1)?;
        self.depth += 1;
        self.calc.frames += 1;
        let result = Box::pin(self.expression_inner(min)).await;
        self.calc.frames -= 1;
        self.depth -= 1;
        result
    }
    async fn expression_inner(&mut self, min: u8) -> Option<Values> {
        let mut v = if self.take("-") {
            self.expression(6).await?.map(&mut self.calc.budget, |x| {
                binary("*", x, &Cell::Number(-1.))
            })?
        } else if self.take("+") {
            self.expression(6).await?
        } else {
            self.atom().await?
        };
        while self.take("%") {
            v = v.map(&mut self.calc.budget, |x| {
                binary("/", x, &Cell::Number(100.))
            })?;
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
            let right = self.expression(prec + 1).await?;
            v = v.zip(&right, &mut self.calc.budget, |a, b, remaining| {
                if op == "&" {
                    value::concatenate(a, b, *remaining)
                } else if matches!(op, "=" | "<>" | "<" | ">" | "<=" | ">=")
                    && !matches!(a, Cell::Error(_))
                    && !matches!(b, Cell::Error(_))
                {
                    Some(Cell::Bool(value::comparison(op, a.compare(b, remaining)?)))
                } else {
                    Some(binary(op, a, b))
                }
            })?;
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
    async fn bounds(&mut self, first: String) -> Option<Reference> {
        let (sheet, first) = if self.take("!") {
            (self.calc.sheet(&first)?, self.word()?)
        } else {
            (self.pos.0, first)
        };
        let first = first.replace('$', "");
        if first.bytes().all(|b| b.is_ascii_alphabetic()) && self.take(":") {
            let (_, c1) = cell_ref(&format!("{first}1"))?;
            let (_, c2) = cell_ref(&format!("{}1", self.word()?.replace('$', "")))?;
            self.calc.ensure(sheet).await?;
            let last_row = self.calc.loaded.get(&sheet)?.last_row;
            return Some(Reference {
                sheet,
                from: (1, c1),
                to: (last_row, c2),
            });
        }
        let from = cell_ref(&first)?;
        let to = if self.take(":") {
            cell_ref(&self.word()?.replace('$', ""))?
        } else {
            from
        };
        Some(Reference { sheet, from, to })
    }
    async fn reference(&mut self, first: String) -> Option<Values> {
        let r = self.bounds(first).await?;
        self.calc.range(r.sheet, r.from, r.to).await
    }
    // Direct address arguments only need their coordinates. Other expressions
    // (such as INDEX) still go through the regular value-returning dispatch.
    async fn direct_reference(&mut self) -> Option<Reference> {
        let rest = self.rest;
        self.rest = self.rest.trim_start();
        let first = if self.rest.starts_with('\'') {
            self.quoted('\'')
        } else {
            self.word()
        };
        let bounds = match first {
            Some(name) => self.bounds(name).await,
            None => None,
        };
        if bounds.is_some() && self.rest.trim_start().starts_with([',', ')']) {
            bounds
        } else {
            self.rest = rest;
            None
        }
    }
    async fn eval_arg(&mut self, text: &str) -> Option<Values> {
        let mut sub = Parser {
            rest: text,
            calc: self.calc,
            pos: self.pos,
            depth: self.depth,
        };
        sub.expression(0)
            .await
            .filter(|_| sub.rest.trim().is_empty())
    }
    async fn conditional(&mut self, name: &str) -> Option<Values> {
        let (args, rest) = arguments(self.rest)?;
        self.rest = rest;
        let first = self.eval_arg(args.first()?).await?;
        if name.eq_ignore_ascii_case("IFERROR") && args.len() == 2 {
            if first.cells.iter().all(|c| !matches!(c, Cell::Error(_))) {
                return Some(first);
            }
            let other = self.eval_arg(args[1]).await?;
            return self.function("IFERROR", &[first, other]).await;
        }
        if !name.eq_ignore_ascii_case("IF") || !(2..=3).contains(&args.len()) {
            return None;
        }
        if first.cells.len() == 1 {
            return match first.first().number() {
                Ok(n) if n != 0. => self.eval_arg(args[1]).await,
                Ok(_) if args.len() == 3 => self.eval_arg(args[2]).await,
                Ok(_) => Some(Values::one(Cell::Bool(false))),
                Err(e) => Some(Values::one(Cell::Error(e.into()))),
            };
        }
        let yes = self.eval_arg(args[1]).await?;
        let no = if args.len() == 3 {
            self.eval_arg(args[2]).await?
        } else {
            Values::one(Cell::Bool(false))
        };
        self.function("IF", &[first, yes, no]).await
    }
    async fn atom(&mut self) -> Option<Values> {
        if self.take("(") {
            let v = self.expression(0).await?;
            return self.take(")").then_some(v);
        }
        if self.rest.starts_with('"') {
            return Some(Values::one(Cell::Text(self.quoted('"')?.into())));
        }
        if self.rest.starts_with('\'') {
            let name = self.quoted('\'')?;
            return self.reference(name).await;
        }
        if self.rest.starts_with('#') {
            for e in [
                "#REF!", "#DIV/0!", "#VALUE!", "#NAME?", "#NULL!", "#NUM!", "#N/A",
            ] {
                if self.take(e) {
                    return Some(Values::one(Cell::Error(e.into())));
                }
            }
            return None;
        }
        let s = self.rest;
        let mut n = s
            .bytes()
            .take_while(|b| b.is_ascii_digit() || *b == b'.')
            .count();
        if n > 0 {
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
                return self.conditional(&name).await;
            }
            let upper = name.to_ascii_uppercase();
            let name = upper.strip_prefix("_XLFN.").unwrap_or(&upper);
            let reference = if matches!(name, "ROW" | "COLUMN" | "ROWS" | "COLUMNS" | "OFFSET") {
                self.direct_reference().await
            } else {
                None
            };
            let mut args = Vec::new();
            if !self.take(")") {
                if reference.is_some() && !self.take(",") {
                    return None;
                }
                loop {
                    if args.len() >= 255 {
                        return None;
                    }
                    args.push(self.expression(0).await?);
                    if self.take(")") || self.rest.trim().is_empty() {
                        break;
                    }
                    if !self.take(",") {
                        return None;
                    }
                }
            }
            if let Some(r) = reference {
                let row = r.from.0.min(r.to.0);
                let col = r.from.1.min(r.to.1);
                let rows = r.from.0.abs_diff(r.to.0) as usize + 1;
                let cols = r.from.1.abs_diff(r.to.1) as usize + 1;
                if name == "OFFSET" {
                    return self.offset((r.sheet, row, col), rows, cols, &args).await;
                }
                if !args.is_empty() {
                    return None;
                }
                let n = match name {
                    "ROW" => row as usize,
                    "COLUMN" => col as usize,
                    "ROWS" => rows,
                    "COLUMNS" => cols,
                    _ => return None,
                };
                return Some(Values::one(Cell::Number(n as f64)));
            }
            return self.function(name, &args).await;
        }
        if name.eq_ignore_ascii_case("TRUE") || name.eq_ignore_ascii_case("FALSE") {
            return Some(Values::one(Cell::Bool(name.eq_ignore_ascii_case("TRUE"))));
        }
        self.reference(name).await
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

    fn calculator<'a>(sheets: &'a [super::super::read::Entry]) -> Calculator<'a, 'a> {
        Calculator {
            sheets,
            loaded: (0..sheets.len().max(1))
                .map(|i| {
                    (
                        i,
                        Arc::new(SheetInputs {
                            last_row: 1,
                            ..Default::default()
                        }),
                    )
                })
                .collect(),
            source: None,
            memo: HashMap::new(),
            active: HashSet::new(),
            deferred: Vec::new(),
            budget: 1_000_000,
            frames: 0,
        }
    }
    fn ready<F: std::future::Future>(f: F) -> F::Output {
        use std::task::{Context, Poll, Waker};
        let Poll::Ready(out) = std::pin::pin!(f).poll(&mut Context::from_waker(Waker::noop()))
        else {
            panic!("in-memory test unexpectedly requested I/O");
        };
        out
    }
    impl Calculator<'_, '_> {
        fn input(&mut self, (sheet, row, col): Address, input: Input) {
            Arc::make_mut(self.loaded.get_mut(&sheet).unwrap())
                .cells
                .insert((row, col), input);
        }
    }
    fn formula(calc: &mut Calculator<'_, '_>, row: u32, formula: &str) -> Option<Cell> {
        let pos = (0, row, 1);
        calc.input(pos, Input::Formula(formula.into()));
        ready(calc.value(pos))
    }
    #[test]
    fn a_long_chain_does_not_poison_shorter_paths() {
        let mut calc = calculator(&[]);
        for r in 1..=49 {
            calc.input(
                (0, r, 1),
                Input::Formula(if r == 49 {
                    "1".into()
                } else {
                    format!("A{}+1", r + 1).into()
                }),
            );
        }
        ready(calc.preview((1..=49).map(|r| (0, r, 1)).collect()));
        assert_eq!(calc.memo.get(&(0, 1, 1)), Some(&Cell::Number(49.)));
    }
    #[test]
    fn a_single_requested_cell_resolves_long_dependencies_and_stops_on_cycles() {
        for cycle in [false, true] {
            let mut calc = calculator(&[]);
            for row in 1..=110 {
                let value = if row == 110 {
                    if cycle {
                        Input::Formula("A1".into())
                    } else {
                        Input::Value(Cell::Number(1.))
                    }
                } else {
                    Input::Formula(format!("A{}+1", row + 1).into())
                };
                calc.input((0, row, 1), value);
            }
            ready(calc.preview(vec![(0, 1, 1)]));
            assert_eq!(
                calc.memo.get(&(0, 1, 1)),
                if cycle {
                    None
                } else {
                    Some(&Cell::Number(110.))
                }
            );
            assert!(calc.budget > 0);
        }
    }
    #[test]
    fn date_limits_follow_native_officecli() {
        let mut c = calculator(&[]);
        for (i, (f, expected)) in [
            ("DATE(9999,12,31)", Some("2958465")),
            ("DATE(9999,12,32)", Some("#NUM!")),
            ("DATE(9999,13,1)", Some("#NUM!")),
            ("EDATE(2958465,1)", None),
            ("EDATE(0,-1)", Some("-30")),
            ("EDATE(4.5,0)", Some("4.5")),
            ("EDATE(-4.5,0)", Some("-4.5")),
            ("YEAR(2958466)", None),
            ("YEAR(-657434)", Some("100")),
            ("YEAR(-657435)", None),
        ]
        .into_iter()
        .enumerate()
        {
            assert_eq!(
                formula(&mut c, i as u32 + 1, f)
                    .map(|v| v.cell_text())
                    .as_deref(),
                expected,
                "{f}"
            );
        }
    }
    #[test]
    fn lifted_text_results_charge_their_output_bytes() {
        let mut c = calculator(&[]);
        c.budget = 25;
        assert!(formula(&mut c, 1, r#"TEXT(B1:B3,"00000000000000000000")"#).is_none());
        c.budget = 150;
        assert_eq!(
            formula(&mut c, 2, r#"TEXT(B1:B3,"00000000000000000000")"#),
            Some(Cell::Text("0".repeat(20).into()))
        );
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
        c.input((0, 1, 1), Input::Value(Cell::Number(4.)));
        c.input((0, 1, 2), Input::Value(Cell::Text("text".into())));
        assert_eq!(
            formula(&mut c, 2, "ROUND(SUM(A1:B1)/3,2)"),
            Some(Cell::Number(1.33))
        );
        assert_eq!(
            formula(&mut c, 3, "AVERAGE(B1,C1)"),
            Some(Cell::Error("#DIV/0!".into()))
        );
        assert_eq!(
            formula(&mut c, 4, "A1/0"),
            Some(Cell::Error("#DIV/0!".into()))
        );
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
        assert_eq!(
            formula(&mut c, 3, "ABS(1/0)"),
            Some(Cell::Error("#DIV/0!".into()))
        );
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
    fn reviewed_formula_previews_match_officecli() {
        let mut c = calculator(&[]);
        for (r, n) in [(1, 2.), (2, -3.)] {
            c.input((0, r, 2), Input::Value(Cell::Number(n)));
        }
        c.input((0, 1, 3), Input::Value(Cell::Text("Retail".into())));
        c.input((0, 2, 4), Input::Value(Cell::Number(0.)));
        c.input((0, 1, 4), Input::Value(Cell::Text("Retail".into())));
        Arc::make_mut(c.loaded.get_mut(&0).unwrap()).last_row = 2;
        for (i, (f, want)) in [
            (r#"COUNTIF(C1:C2,"")"#, "2"),
            ("COUNTIF(D1:D2,0)", "2"),
            ("COUNTIF(B1:B2,1/0)", "#DIV/0!"),
            ("SUMPRODUCT(ABS(B1:B2))", "5"),
            ("ROUNDUP(1.1,2)", "1.11"),
            ("ROWS(B:B)", "2"),
            ("MATCH(1/0,B1:B2,0)", "#DIV/0!"),
            ("INDEX(B1:B2,1/0)", "#DIV/0!"),
            ("MMULT(1/0,1)", "#DIV/0!"),
            ("MEDIAN(9E307)", "9E+307"),
            ("MEDIAN(9E307,9E307)", "#NUM!"),
            ("SUM(1", "1"),
            ("IF(FALSE,1,2", "2"),
            ("AND(C1:C2)", "0"),
            ("OR(C1:C2)", "0"),
            (r#"SUMIFS(B1:B2,C1:C3,"")"#, "-1"),
        ]
        .iter()
        .enumerate()
        {
            assert_eq!(
                formula(&mut c, 10 + i as u32, f).unwrap().cell_text(),
                *want,
                "{f}"
            );
        }
        for (row, f, want) in [
            (30, "ROW(A30)", 30.),
            (31, "COLUMN(A31)", 1.),
            (32, "ROWS(A32:A33)", 2.),
            (33, "COLUMNS(A33:B33)", 2.),
            (34, "OFFSET(A34,-33,1)", 2.),
        ] {
            assert_eq!(formula(&mut c, row, f), Some(Cell::Number(want)), "{f}");
        }
    }

    #[test]
    fn concatenation_charges_bytes_without_changing_native_text() {
        let mut c = calculator(&[]);
        for (col, text) in [
            (2, "é".repeat(10000)),
            (3, "😀".repeat(9000)),
            (4, "x".repeat(17000)),
        ] {
            c.input((0, 1, col), Input::Value(Cell::Text(text.into())));
        }
        for (row, f, len) in [
            (2, "B1&B1", 20000),
            (3, "C1&C1", 18000),
            (4, "D1&D1", 34000),
        ] {
            let Some(Cell::Text(s)) = formula(&mut c, row, f) else {
                panic!("expected text");
            };
            assert_eq!(s.chars().count(), len);
        }
        c.budget = 100;
        assert_eq!(formula(&mut c, 5, "B1&B1"), None);
    }

    #[test]
    fn each_unary_array_pass_uses_the_workbook_budget() {
        let mut c = calculator(&[]);
        c.budget = 20;
        assert!(formula(&mut c, 1, "SUM(B1:B4%%%%)").is_none());
        c.budget = 30;
        assert_eq!(formula(&mut c, 2, "SUM(B1:B4%%%%)"), Some(Cell::Number(0.)));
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
            c.input((1, r, 1), Input::Value(Cell::Text(key.into())));
            c.input((1, r, 2), Input::Value(Cell::Number(amount)));
            c.input((1, r, 3), Input::Value(Cell::Number(day)));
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
            Some(Cell::Error("#VALUE!".into()))
        );
        assert_eq!(
            formula(&mut c, 5, "SUMPRODUCT('Sales 22'!B1:B3,'Sales 22'!B1:B3)"),
            Some(Cell::Number(78.))
        );
        assert_eq!(formula(&mut c, 6, "SUM('Sales 22'!A1:XFD1048576)"), None);
        assert_eq!(formula(&mut c, 7, "UnknownFn(123)"), None);
    }
}
