use super::super::sheet::cell_ref;
use super::value::{Cell, Values, comparison};
use super::{Parser, decimal_round};
use crate::commands::builtin::generic::jq::time::{civil, days_from_civil};

fn number(v: &Values) -> Option<f64> {
    match v.first() {
        Cell::Error(_) => None,
        c => Some(c.number().unwrap_or(0.)),
    }
}
fn error(e: &str) -> Option<Values> {
    Some(Values::one(Cell::Error(e.into())))
}
fn scalar(n: f64) -> Option<Values> {
    Some(Values::one(Cell::numeric(n)))
}

impl Parser<'_, '_, '_, '_> {
    pub(super) async fn function(&mut self, name: &str, args: &[Values]) -> Option<Values> {
        let lift = matches!(
            name,
            "ABS"
                | "MOD"
                | "ROUND"
                | "ROUNDUP"
                | "VALUE"
                | "TEXT"
                | "DATE"
                | "DAY"
                | "MONTH"
                | "YEAR"
                | "EDATE"
                | "WEEKDAY"
                | "ISOWEEKNUM"
                | "CHAR"
        );
        if (lift
            || matches!(
                name,
                "INDIRECT"
                    | "MATCH"
                    | "LOOKUP"
                    | "INDEX"
                    | "OFFSET"
                    | "MMULT"
                    | "COUNTIF"
                    | "COUNTIFS"
                    | "SUMIF"
                    | "SUMIFS"
                    | "AND"
                    | "OR"
            ))
            && let Some(e) = scalar_error(args)
        {
            return error(e);
        }
        if lift && args.iter().any(|v| v.cells.len() > 1) {
            return self.lift(name, args).await;
        }
        match (name, args) {
            ("TRUE" | "FALSE", []) => Some(Values::one(Cell::Bool(name == "TRUE"))),
            ("INDIRECT", [v]) => {
                let text = v.first().text();
                let (sheet, range) = match text.rsplit_once('!') {
                    Some((s, r)) => {
                        let sheet = s
                            .strip_prefix('\'')
                            .and_then(|s| s.strip_suffix('\''))
                            .unwrap_or(s)
                            .replace("''", "'");
                        let Some(index) = self.calc.sheet(&sheet) else {
                            return error("#REF!");
                        };
                        (index, r)
                    }
                    None => (self.pos.0, text.as_str()),
                };
                let (first, last) = range.split_once(':').unwrap_or((range, range));
                let (Some(a), Some(b)) = (
                    cell_ref(&first.replace('$', "")),
                    cell_ref(&last.replace('$', "")),
                ) else {
                    return error("#REF!");
                };
                self.calc.range(sheet, a, b).await
            }
            ("COUNTIF" | "COUNTIFS" | "SUMIF" | "SUMIFS", _) => {
                ifs(name, args, &mut self.calc.budget)
            }
            ("TRANSPOSE", [a]) => {
                self.calc.budget = self.calc.budget.checked_sub(a.cells.len())?;
                let cells = (0..a.cols)
                    .flat_map(|c| (0..a.rows).map(move |r| a.get(r, c).clone()))
                    .collect();
                Some(Values {
                    cells,
                    rows: a.cols,
                    cols: a.rows,
                    origin: None,
                })
            }
            ("MMULT", [a, b]) => multiply(a, b, &mut self.calc.budget),
            ("SUMPRODUCT", [a, ..]) => {
                if args.iter().any(|v| v.rows != a.rows || v.cols != a.cols) {
                    return error("#VALUE!");
                }
                self.calc.budget = self
                    .calc
                    .budget
                    .checked_sub(a.cells.len().checked_mul(args.len())?)?;
                let mut sum = 0.;
                for i in 0..a.cells.len() {
                    let mut product = 1.;
                    for v in args {
                        match &v.cells[i] {
                            Cell::Number(n) => product *= n,
                            Cell::Error(e) => return error(e),
                            _ => product = 0.,
                        }
                    }
                    sum += product;
                }
                scalar(sum)
            }
            ("IF", [test, yes, no]) => select(test, yes, no, &mut self.calc.budget),
            ("IF", [test, yes]) => select(
                test,
                yes,
                &Values::one(Cell::Bool(false)),
                &mut self.calc.budget,
            ),
            ("IFERROR", [a, b]) => a.zip(b, &mut self.calc.budget, |x, y, _| {
                Some(if matches!(x, Cell::Error(_)) {
                    y.clone()
                } else {
                    x.clone()
                })
            }),
            ("ISBLANK", [a]) => Some(Values {
                cells: a
                    .cells
                    .iter()
                    .map(|v| Cell::Bool(*v == Cell::Blank))
                    .collect(),
                rows: a.rows,
                cols: a.cols,
                origin: None,
            }),
            ("AND" | "OR", [_, ..]) => {
                let mut truth = name == "AND";
                for v in args.iter().flat_map(|v| &v.cells) {
                    let b = v.number().unwrap_or(0.) != 0.;
                    if name == "AND" {
                        truth &= b;
                    } else {
                        truth |= b;
                    }
                }
                Some(Values::one(Cell::Bool(truth)))
            }
            ("SUM" | "COUNT" | "COUNTA" | "AVERAGE" | "MIN" | "MAX" | "MEDIAN", _) => {
                aggregate(name, args)
            }
            ("ABS", [a]) => scalar(number(a)?.abs()),
            ("ROUND", [a, b]) => scalar(decimal_round(number(a)?, number(b)?)?),
            ("MOD", [a, b]) => {
                let b = number(b)?;
                if b == 0. {
                    error("#DIV/0!")
                } else {
                    let a = number(a)?;
                    scalar(a - b * (a / b).floor())
                }
            }
            ("CHAR", [a]) => {
                let n = number(a)?.trunc();
                if !(1.0..=127.).contains(&n) {
                    return None;
                }
                Some(Values::one(Cell::Text(
                    char::from(n as u8).to_string().into(),
                )))
            }
            ("VALUE", [a]) => match a.first().number() {
                Ok(n) => scalar(n),
                Err(e) => error(e),
            },
            ("DATE" | "WEEKDAY" | "ISOWEEKNUM" | "YEAR" | "MONTH" | "DAY" | "EDATE", _) => {
                date(name, args)
            }
            ("MATCH", [key, range] | [key, range, _]) if range.rows == 1 || range.cols == 1 => {
                let mode = match args.get(2) {
                    Some(v) => number(v)?,
                    None => 1.,
                };
                match lookup_index(key.first(), range, mode, &mut self.calc.budget)? {
                    Some(i) => scalar((i + 1) as f64),
                    None => error("#N/A"),
                }
            }
            ("LOOKUP", [key, range, results])
                if range.cells.len() == results.cells.len()
                    && (range.cols == 1 || range.rows == 1) =>
            {
                match lookup_index(key.first(), range, 1., &mut self.calc.budget)? {
                    Some(i) => Some(Values::one(results.cells[i].clone())),
                    None => error("#N/A"),
                }
            }
            ("INDEX", [a, r] | [a, r, _]) => {
                let index = number(r)?.trunc();
                let (r, c) = match args.get(2) {
                    Some(c) => (index, number(c)?.trunc()),
                    None if a.rows == 1 => (1., index),
                    None => (index, if a.cols == 1 { 1. } else { 0. }),
                };
                if r < 0. || c < 0. || r > a.rows as f64 || c > a.cols as f64 {
                    return error("#REF!");
                }
                let (r, c) = (r as usize, c as usize);
                let (rs, cs) = (
                    if r == 0 { a.rows } else { 1 },
                    if c == 0 { a.cols } else { 1 },
                );
                let (r, c) = (r.saturating_sub(1), c.saturating_sub(1));
                let cells = (r..r + rs)
                    .flat_map(|i| (c..c + cs).map(move |j| a.get(i, j).clone()))
                    .collect();
                Some(Values {
                    cells,
                    rows: rs,
                    cols: cs,
                    origin: a.origin.map(|(s, i, j)| (s, i + r as u32, j + c as u32)),
                })
            }
            ("OFFSET", [base, rest @ ..]) => {
                self.offset(base.origin?, base.rows, base.cols, rest).await
            }
            ("ROUNDUP", [a, b]) => {
                let a = number(a)?;
                let digits = number(b)?.trunc();
                if digits.abs() > 308. {
                    return None;
                }
                let scale = 10f64.powi(digits as i32);
                scalar((a.abs() * scale).ceil().copysign(a) / scale)
            }
            ("TEXT", [a, pattern]) => {
                let Cell::Text(pattern) = pattern.first() else {
                    return None;
                };
                if pattern.is_empty() || pattern.len() > 32 || !pattern.bytes().all(|b| b == b'0') {
                    return None;
                }
                let n = number(a)?.round();
                let width = pattern.len();
                let digits = format!("{:0width$.0}", n.abs());
                Some(Values::one(Cell::Text(
                    if n < 0. { format!("-{digits}") } else { digits }.into(),
                )))
            }
            ("ROW", []) => scalar(f64::from(self.pos.1)),
            ("COLUMN", []) => scalar(f64::from(self.pos.2)),
            ("ROW", [a]) => scalar(f64::from(a.origin?.1)),
            ("COLUMN", [a]) => scalar(f64::from(a.origin?.2)),
            ("ROWS", [a]) => scalar(a.rows as f64),
            ("COLUMNS", [a]) => scalar(a.cols as f64),
            _ => None,
        }
    }
    async fn lift(&mut self, name: &str, args: &[Values]) -> Option<Values> {
        let rows = args.iter().map(|v| v.rows).max()?;
        let cols = args.iter().map(|v| v.cols).max()?;
        let size = rows.checked_mul(cols)?;
        self.calc.budget = self
            .calc
            .budget
            .checked_sub(size.checked_mul(args.len())?)?;
        let mut cells = Vec::with_capacity(size);
        let mut elements: Vec<_> = args.iter().map(|_| Values::one(Cell::Blank)).collect();
        for r in 0..rows {
            for c in 0..cols {
                let mut present = true;
                for (a, element) in args.iter().zip(&mut elements) {
                    let row = if a.rows == 1 { 0 } else { r };
                    let col = if a.cols == 1 { 0 } else { c };
                    if row >= a.rows || col >= a.cols {
                        present = false;
                        break;
                    }
                    element.cells[0] = a.get(row, col).clone();
                }
                let result = if present {
                    Box::pin(self.function(name, &elements))
                        .await?
                        .cells
                        .pop()?
                } else {
                    Cell::Error("#N/A".into())
                };
                if let Cell::Text(s) = &result {
                    self.calc.budget = self.calc.budget.checked_sub(s.len())?;
                }
                cells.push(result);
            }
        }
        Some(Values {
            cells,
            rows,
            cols,
            origin: None,
        })
    }
    pub(super) async fn offset(
        &mut self,
        (sheet, row, col): super::Address,
        rows: usize,
        cols: usize,
        args: &[Values],
    ) -> Option<Values> {
        let [dr, dc, ..] = args else {
            return None;
        };
        if args.len() > 4 {
            return None;
        }
        if let Some(e) = scalar_error(args) {
            return error(e);
        }
        let y = f64::from(row) + number(dr)?.trunc();
        let x = f64::from(col) + number(dc)?.trunc();
        let height = match args.get(2) {
            Some(v) => number(v)?.trunc(),
            None => rows as f64,
        };
        let width = match args.get(3) {
            Some(v) => number(v)?.trunc(),
            None => cols as f64,
        };
        if y < 1.
            || x < 1.
            || height < 1.
            || width < 1.
            || y + height - 1. > 1_048_576.
            || x + width - 1. > 16384.
        {
            return error("#REF!");
        }
        self.calc
            .range(
                sheet,
                (y as u32, x as u32),
                ((y + height - 1.) as u32, (x + width - 1.) as u32),
            )
            .await
    }
}

fn scalar_error(args: &[Values]) -> Option<&str> {
    args.iter().find_map(|v| match v.cells.as_slice() {
        [Cell::Error(e)] => Some(e.as_ref()),
        _ => None,
    })
}

fn aggregate(name: &str, args: &[Values]) -> Option<Values> {
    let mut numbers = Vec::new();
    let mut nonempty = 0;
    for a in args {
        for c in &a.cells {
            if !matches!(c, Cell::Blank) {
                nonempty += 1;
            }
            match c {
                Cell::Number(n) => numbers.push(*n),
                Cell::Error(e) if !matches!(name, "COUNT" | "COUNTA") => return error(e),
                Cell::Bool(_) | Cell::Text(_)
                    if a.origin.is_none() && a.cells.len() == 1 && name != "COUNTA" =>
                {
                    match c.number() {
                        Ok(n) => numbers.push(n),
                        Err(_) if name == "COUNT" => (),
                        Err(e) => return error(e),
                    }
                }
                _ => (),
            }
        }
    }
    scalar(match name {
        "SUM" => numbers.iter().sum(),
        "COUNT" => numbers.len() as f64,
        "COUNTA" => nonempty as f64,
        "AVERAGE" if numbers.is_empty() => return error("#DIV/0!"),
        "AVERAGE" => numbers.iter().sum::<f64>() / numbers.len() as f64,
        "MIN" => numbers.into_iter().reduce(f64::min).unwrap_or(0.),
        "MAX" => numbers.into_iter().reduce(f64::max).unwrap_or(0.),
        "MEDIAN" if numbers.is_empty() => return error("#NUM!"),
        "MEDIAN" => {
            numbers.sort_by(f64::total_cmp);
            let mid = numbers.len() / 2;
            if numbers.len() % 2 == 1 {
                numbers[mid]
            } else {
                (numbers[mid - 1] + numbers[mid]) / 2.
            }
        }
        _ => return None,
    })
}

fn select(test: &Values, yes: &Values, no: &Values, budget: &mut usize) -> Option<Values> {
    let rows = test.rows.max(yes.rows).max(no.rows);
    let cols = test.cols.max(yes.cols).max(no.cols);
    if [test, yes, no]
        .iter()
        .any(|v| (v.rows != 1 && v.rows != rows) || (v.cols != 1 && v.cols != cols))
    {
        return error("#VALUE!");
    }
    let size = rows.checked_mul(cols)?;
    *budget = budget.checked_sub(size)?;
    let mut cells = Vec::with_capacity(size);
    for r in 0..rows {
        for c in 0..cols {
            cells.push(match test.get(r % test.rows, c % test.cols).number() {
                Ok(n) => {
                    let v = if n != 0. { yes } else { no };
                    v.get(r % v.rows, c % v.cols).clone()
                }
                Err(e) => Cell::Error(e.into()),
            });
        }
    }
    Some(Values {
        cells,
        rows,
        cols,
        origin: None,
    })
}

fn lookup_index(
    key: &Cell,
    range: &Values,
    mode: f64,
    budget: &mut usize,
) -> Option<Option<usize>> {
    if !matches!(mode, 0. | 1. | -1.) || matches!(key,Cell::Text(s) if s.contains(['*','?','~'])) {
        return None;
    }
    let mut result = None;
    for (i, v) in range.cells.iter().enumerate() {
        if std::mem::discriminant(v) != std::mem::discriminant(key) {
            continue;
        }
        let cmp = v.compare(key, budget)?;
        if mode == 0. {
            if cmp.is_eq() {
                return Some(Some(i));
            }
        } else if (mode > 0. && cmp.is_le()) || (mode < 0. && cmp.is_ge()) {
            result = Some(i);
        } else {
            break;
        }
    }
    Some(result)
}
enum Criterion {
    Any,
    Number(&'static str, f64),
    Text(&'static str, String),
}
impl Criterion {
    fn parse(cell: &Cell, budget: &mut usize) -> Option<Self> {
        if let Cell::Text(text) = cell {
            *budget = budget.checked_sub(text.len())?;
        }
        let text = cell.text();
        if text.is_empty() {
            return Some(Self::Any);
        }
        let op = ["<>", ">=", "<=", ">", "<", "="]
            .into_iter()
            .find(|op| text.starts_with(op));
        let rhs = &text[op.map_or(0, str::len)..];
        if rhs.contains(['*', '?', '~']) {
            return None;
        }
        let op = op.unwrap_or("=");
        Some(match rhs.parse::<f64>() {
            Ok(n) => Self::Number(op, n),
            Err(_) => Self::Text(op, rhs.to_lowercase()),
        })
    }
    fn matches(&self, cell: &Cell, budget: &mut usize) -> Option<bool> {
        if matches!(self, Self::Any) {
            return Some(true);
        }
        if let Cell::Text(text) = cell {
            *budget = budget.checked_sub(text.len())?;
        }
        Some(match self {
            Self::Any => true,
            Self::Number(op, n) => comparison(op, cell.number().unwrap_or(0.).partial_cmp(n)?),
            Self::Text(op, rhs) => comparison(op, cell.text().to_lowercase().cmp(rhs)),
        })
    }
}

fn ifs(name: &str, args: &[Values], budget: &mut usize) -> Option<Values> {
    let (sum, criteria) = match (name, args) {
        ("SUMIF", [_, _, s]) => (Some(s), &args[..2]),
        ("SUMIF", [r, _]) => (Some(r), args),
        ("SUMIFS", [s, rest @ ..]) => (Some(s), rest),
        ("COUNTIF", [_, _]) | ("COUNTIFS", _) => (None, args),
        _ => return None,
    };
    let pairs = criteria.chunks_exact(2);
    if pairs.len() == 0 || !pairs.remainder().is_empty() {
        return None;
    }
    let mut tests = Vec::with_capacity(pairs.len());
    for pair in pairs {
        let [cell] = pair[1].cells.as_slice() else {
            return None;
        };
        tests.push((&pair[0], Criterion::parse(cell, budget)?));
    }
    // Native SUMIF(S) and COUNTIFS compare matching positions in the
    // flattened ranges; a shorter range contributes no rows beyond its end.
    let size = tests
        .iter()
        .map(|(range, _)| range.cells.len())
        .chain(sum.map(|s| s.cells.len()))
        .min()?;
    *budget = budget.checked_sub(size.checked_mul(criteria.len() / 2)?)?;
    let mut n = 0.;
    'rows: for i in 0..size {
        for (range, test) in &tests {
            if !test.matches(&range.cells[i], budget)? {
                continue 'rows;
            }
        }
        n += match sum.map(|s| &s.cells[i]) {
            None => 1.,
            Some(Cell::Number(v)) => *v,
            Some(Cell::Bool(v)) => f64::from(u8::from(*v)),
            _ => 0.,
        };
    }
    scalar(n)
}

fn multiply(a: &Values, b: &Values, budget: &mut usize) -> Option<Values> {
    if a.cols != b.rows
        || a.cells
            .iter()
            .chain(&b.cells)
            .any(|c| !matches!(c, Cell::Number(_)))
    {
        return error("#VALUE!");
    }
    let size = a.rows.checked_mul(b.cols)?;
    *budget = budget.checked_sub(size.checked_mul(a.cols)?)?;
    let mut cells = Vec::with_capacity(size);
    for r in 0..a.rows {
        for c in 0..b.cols {
            let mut n = 0.;
            for k in 0..a.cols {
                n += a.get(r, k).number().ok()? * b.get(k, c).number().ok()?;
            }
            cells.push(Cell::numeric(n));
        }
    }
    Some(Values {
        cells,
        rows: a.rows,
        cols: b.cols,
        origin: None,
    })
}

fn date(name: &str, args: &[Values]) -> Option<Values> {
    // OfficeCLI evaluates date functions with OLE Automation day numbers.
    let to_serial = |days: i64| days + 25569;
    let raw = number(args.first()?)?;
    let n = raw.trunc();
    // DateTime.FromOADate accepts dates from 0100-01-01 through 9999-12-31.
    const OLE_DAYS: std::ops::RangeInclusive<i64> = -657434..=2958465;
    if name == "DATE" && !(0.0..=9999.).contains(&n) {
        return error("#NUM!");
    }
    if name != "DATE" && !OLE_DAYS.contains(&(n as i64)) {
        return None;
    }
    let serial = n as i64;
    let days = serial - 25569;
    let (y, m, d) = civil(days);
    match (name, args) {
        ("YEAR", [_]) => scalar(y as f64),
        ("MONTH", [_]) => scalar(m as f64),
        ("DAY", [_]) => scalar(d as f64),
        ("ISOWEEKNUM", [_]) => {
            let thursday = days + 3 - (days + 3).rem_euclid(7);
            scalar((1 + (thursday - days_from_civil(civil(thursday).0, 1, 1)) / 7) as f64)
        }
        ("WEEKDAY", [_] | [_, _]) => {
            let t = if args.len() == 1 {
                1.
            } else {
                number(&args[1])?
            };
            let day = (days + 3).rem_euclid(7);
            scalar(match t as i32 {
                1 => (day + 1) % 7 + 1,
                2 | 11 => day + 1,
                3 => day,
                _ => return None,
            } as f64)
        }
        ("DATE", [_, mo, da]) => {
            let year = if serial < 1900 { serial + 1900 } else { serial };
            let month = number(mo)?.trunc();
            let day = number(da)?.trunc();
            if year > 9999 || month.abs() > 120000. || day.abs() > 3_000_000. {
                return error("#NUM!");
            }
            let i = month as i64 - 1;
            let month_year = year + i.div_euclid(12);
            if !(1..=9999).contains(&month_year) {
                return error("#NUM!");
            }
            let v =
                to_serial(days_from_civil(month_year, 1 + i.rem_euclid(12), 1)) + day as i64 - 1;
            if !OLE_DAYS.contains(&v) {
                return error("#NUM!");
            }
            scalar(v as f64)
        }
        ("EDATE", [_, months]) => {
            let months = number(months)?.trunc();
            if months.abs() > 120000. {
                return None;
            }
            let month = m - 1 + months as i64;
            let y = y + month.div_euclid(12);
            let m = 1 + month.rem_euclid(12);
            let next = days_from_civil(y + i64::from(m == 12), m % 12 + 1, 1);
            let result = to_serial((days_from_civil(y, m, 1) + d - 1).min(next - 1));
            if !OLE_DAYS.contains(&result) {
                return None;
            }
            let time = raw.fract().abs();
            scalar(if result < 0 {
                result as f64 - time
            } else {
                result as f64 + time
            })
        }
        _ => None,
    }
}
