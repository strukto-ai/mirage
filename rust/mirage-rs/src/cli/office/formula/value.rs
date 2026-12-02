use super::super::node::number_text;
use std::cmp::Ordering;
use std::sync::Arc;

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Cell {
    Blank,
    Number(f64),
    Text(Arc<str>),
    Bool(bool),
    Error(Arc<str>),
}
impl Cell {
    pub(super) fn text(&self) -> String {
        match self {
            Self::Blank => String::new(),
            Self::Number(n) => number_text(*n),
            Self::Text(s) => s.to_string(),
            Self::Bool(true) => "TRUE".into(),
            Self::Bool(false) => "FALSE".into(),
            Self::Error(e) => e.to_string(),
        }
    }
    // Strings copy their existing bytes. Finite doubles render in at most
    // 24 bytes with the fixed/scientific formatting used by cell_text.
    pub(super) fn output_bytes(&self) -> u64 {
        match self {
            Self::Text(s) | Self::Error(s) => s.len() as u64,
            Self::Number(_) => 32,
            Self::Bool(_) => 1,
            Self::Blank => 0,
        }
    }
    pub(super) fn cell_text(&self) -> String {
        match self {
            Self::Bool(b) => u8::from(*b).to_string(),
            Self::Number(n) if *n != 0. => {
                let exp = n.abs().log10().floor() as i32;
                let places = 14 - exp;
                let value = if (0..=15).contains(&places) {
                    let scale = 10_f64.powi(places);
                    (n * scale).round_ties_even() / scale
                } else {
                    *n
                };
                if value != 0. && !(1e-4..1e17).contains(&value.abs()) {
                    let scientific = format!("{value:E}");
                    let (m, e) = scientific.split_once('E').expect("exponential notation");
                    format!("{m}E{:+03}", e.parse::<i32>().expect("decimal exponent"))
                } else {
                    number_text(value)
                }
            }
            _ => self.text(),
        }
    }
    pub(super) fn number(&self) -> Result<f64, &str> {
        match self {
            Self::Number(n) => Ok(*n),
            Self::Bool(b) => Ok(u8::from(*b) as f64),
            Self::Blank => Ok(0.),
            Self::Text(s) => s
                .trim()
                .parse::<f64>()
                .ok()
                .filter(|n| n.is_finite())
                .ok_or("#VALUE!"),
            Self::Error(e) => Err(e.as_ref()),
        }
    }
    pub(super) fn numeric(n: f64) -> Self {
        if n.is_finite() {
            Self::Number(n)
        } else {
            Self::Error("#NUM!".into())
        }
    }
    fn rank(&self) -> u8 {
        match self {
            Self::Blank | Self::Number(_) => 0,
            Self::Text(_) => 1,
            Self::Bool(_) => 2,
            Self::Error(_) => 3,
        }
    }
    pub(super) fn compare(&self, rhs: &Self, budget: &mut usize) -> Option<Ordering> {
        if let (Self::Text(a), Self::Text(b)) = (self, rhs) {
            *budget = budget.checked_sub(a.len())?.checked_sub(b.len())?;
        }
        Some(self.order(rhs))
    }
    fn order(&self, rhs: &Self) -> Ordering {
        match (self, rhs) {
            (Self::Number(a), Self::Number(b)) => a.partial_cmp(b).unwrap_or(Ordering::Equal),
            (Self::Text(a), Self::Text(b)) => a.to_lowercase().cmp(&b.to_lowercase()),
            (Self::Bool(a), Self::Bool(b)) => a.cmp(b),
            (Self::Blank, Self::Number(_)) => Self::Number(0.).order(rhs),
            (Self::Number(_), Self::Blank) => self.order(&Self::Number(0.)),
            (Self::Blank, Self::Text(b)) => "".cmp(b.as_ref()),
            (Self::Text(a), Self::Blank) => a.as_ref().cmp(""),
            _ => self.rank().cmp(&rhs.rank()),
        }
    }
}
pub(super) type Address = (usize, u32, u32);

pub(super) struct Values {
    pub cells: Vec<Cell>,
    pub rows: usize,
    pub cols: usize,
    pub origin: Option<Address>,
}
impl Values {
    pub(super) fn one(v: Cell) -> Self {
        Self {
            cells: vec![v],
            rows: 1,
            cols: 1,
            origin: None,
        }
    }
    pub(super) fn first(&self) -> &Cell {
        &self.cells[0]
    }
    pub(super) fn get(&self, r: usize, c: usize) -> &Cell {
        &self.cells[r * self.cols + c]
    }
    pub(super) fn map(mut self, budget: &mut usize, f: impl Fn(&Cell) -> Cell) -> Option<Self> {
        *budget = budget.checked_sub(self.cells.len())?;
        self.origin = None;
        for c in &mut self.cells {
            *c = f(c);
        }
        Some(self)
    }
    pub(super) fn zip(
        &self,
        other: &Self,
        budget: &mut usize,
        f: impl Fn(&Cell, &Cell, &mut usize) -> Option<Cell>,
    ) -> Option<Self> {
        let rows = self.rows.max(other.rows);
        let cols = self.cols.max(other.cols);
        if [self.rows, other.rows].iter().any(|&n| n != 1 && n != rows)
            || [self.cols, other.cols].iter().any(|&n| n != 1 && n != cols)
        {
            return Some(Self::one(Cell::Error("#VALUE!".into())));
        }
        let size = rows.checked_mul(cols)?;
        *budget = budget.checked_sub(size)?;
        let mut cells = Vec::with_capacity(size);
        for r in 0..rows {
            for c in 0..cols {
                let value = f(
                    self.get(r % self.rows, c % self.cols),
                    other.get(r % other.rows, c % other.cols),
                    budget,
                )?;
                if let Cell::Text(s) = &value {
                    *budget = budget.checked_sub(s.len())?;
                }
                cells.push(value);
            }
        }
        Some(Self {
            cells,
            rows,
            cols,
            origin: None,
        })
    }
}

pub(super) fn comparison(operator: &str, cmp: Ordering) -> bool {
    match operator {
        "=" => cmp.is_eq(),
        "<>" => !cmp.is_eq(),
        "<" => cmp.is_lt(),
        ">" => cmp.is_gt(),
        "<=" => cmp.is_le(),
        _ => cmp.is_ge(),
    }
}

pub(super) fn concatenate(a: &Cell, b: &Cell, remaining: usize) -> Option<Cell> {
    use std::borrow::Cow;
    fn text(c: &Cell) -> Cow<'_, str> {
        if let Cell::Text(s) = c {
            Cow::Borrowed(s)
        } else {
            Cow::Owned(c.text())
        }
    }
    for c in [a, b] {
        if matches!(c, Cell::Error(_)) {
            return Some(c.clone());
        }
    }
    let a = text(a);
    let b = text(b);
    let len = a.len().checked_add(b.len())?;
    if len > remaining {
        return None;
    }
    let mut out = String::with_capacity(len);
    out.push_str(&a);
    out.push_str(&b);
    Some(Cell::Text(out.into()))
}

pub(super) fn binary(op: &str, a: &Cell, b: &Cell) -> Cell {
    if let Cell::Error(_) = a {
        return a.clone();
    }
    if let Cell::Error(_) = b {
        return b.clone();
    }
    let (Ok(x), Ok(y)) = (a.number(), b.number()) else {
        return Cell::Error("#VALUE!".into());
    };
    Cell::numeric(match op {
        "+" => x + y,
        "-" => x - y,
        "*" => x * y,
        "/" if y == 0. => return Cell::Error("#DIV/0!".into()),
        "/" => x / y,
        _ => x.powf(y),
    })
}
