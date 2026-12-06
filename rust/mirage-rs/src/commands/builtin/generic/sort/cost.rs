/// A record's bytes that count as one more comparison's work, about what a
/// keyed comparison of two short records costs.
pub(super) const COST_BYTES: usize = 256;

pub(super) fn weight(record: &[u8]) -> usize {
    1 + record.len() / COST_BYTES
}

/// What comparing two records may cost: each can be read to its end.
pub(super) fn cost(a: &[u8], b: &[u8]) -> usize {
    lengths_cost(a.len(), b.len())
}

/// `cost` from the two records' lengths.
pub(super) fn lengths_cost(a: usize, b: usize) -> usize {
    1 + a / COST_BYTES + b / COST_BYTES
}
