/// The digests a checksum list can name: the name a host passes, the tag
/// a BSD-style line gives it, and its length in bits (BLAKE2b's longest).
const DIGESTS: [(&str, &str, usize); 8] = [
    ("md5", "MD5", 128),
    ("sha1", "SHA1", 160),
    ("sha224", "SHA224", 224),
    ("sha256", "SHA256", 256),
    ("sha384", "SHA384", 384),
    ("sha512", "SHA512", 512),
    ("blake2b", "BLAKE2b", 512),
    ("sm3", "SM3", 256),
];

pub(super) const BLAKE2B: &str = "blake2b";

/// The tag a BSD-style line gives a digest.
pub(super) fn tag_of(algorithm: &str) -> Option<&'static str> {
    DIGESTS
        .iter()
        .find(|(name, _, _)| *name == algorithm)
        .map(|(_, tag, _)| *tag)
}

/// A digest's length in bits.
pub(super) fn bits_of(algorithm: &str) -> Option<usize> {
    DIGESTS
        .iter()
        .find(|(name, _, _)| *name == algorithm)
        .map(|(_, _, bits)| *bits)
}

/// The digest a tag names.
pub(super) fn named_by(tag: &str) -> Option<&'static str> {
    DIGESTS
        .iter()
        .find(|(_, name, _)| *name == tag)
        .map(|(algorithm, _, _)| *algorithm)
}

/// Every tag, longest first, so a tag that begins another is tried last.
pub(super) fn tags() -> impl Iterator<Item = &'static str> {
    let mut tags: Vec<&'static str> = DIGESTS.iter().map(|(_, tag, _)| *tag).collect();
    tags.sort_by_key(|tag| std::cmp::Reverse(tag.len()));
    tags.into_iter()
}
