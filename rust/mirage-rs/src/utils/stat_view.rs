/// FNV-1a, 64-bit: the same arithmetic on both hosts and in every runtime,
/// so one path reports one inode whoever asks.
const FNV_OFFSET: u64 = 0xCBF2_9CE4_8422_2325;
const FNV_PRIME: u64 = 0x0100_0000_01B3;

/// A stable, distinct id for one name, as a stat's ino and dev: the top 48
/// bits of its hash, which a JS number holds exactly.
pub fn ident(text: &[u8]) -> u64 {
    text.iter().fold(FNV_OFFSET, |value, byte| {
        (value ^ u64::from(*byte)).wrapping_mul(FNV_PRIME)
    }) >> 16
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_id_is_the_one_both_hosts_compute() {
        assert_eq!(ident(b"/"), 192_842_459_547_137);
        assert_eq!(ident(b"/data/"), 184_978_018_498_295);
        assert_eq!(ident(b""), 224_242_874_745_890);
    }
}
