//! The JSON a header is parsed from and written as. Parsing keeps every
//! object's keys in a map and refuses one that repeats a key, at any depth,
//! which `serde_json::Value` would silently resolve to the last. Writing
//! emits the one canonical spelling: keys sorted, no spaces, non-ASCII
//! text as is, and only `"`, `\` and C0 controls escaped.

use std::cell::Cell;
use std::collections::BTreeMap;
use std::fmt;

use serde::de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor};

use crate::reason::Reason;

/// A parsed JSON value. Numbers keep the form the parser gave them, so a
/// float or a negative never passes for a count.
#[derive(Debug, PartialEq)]
pub(crate) enum Json {
    Null,
    Bool,
    Unsigned(u64),
    Other,
    String(String),
    Array,
    Object(BTreeMap<String, Json>),
}

/// Parses one header's bytes as a JSON object: [`Reason::Json`] for
/// anything that is not a single JSON value or whose value is not an
/// object, then [`Reason::DuplicateKey`] for a repeated key. A number
/// outside a double's range, or nesting past the parser's 128 levels, is
/// not JSON this reads.
pub(crate) fn parse_object(raw: &[u8]) -> Result<BTreeMap<String, Json>, Reason> {
    let duplicate = Cell::new(false);
    let mut parser = serde_json::Deserializer::from_slice(raw);
    let value = Seed(&duplicate)
        .deserialize(&mut parser)
        .and_then(|value| parser.end().map(|()| value))
        .map_err(|_| Reason::Json)?;
    let Json::Object(fields) = value else {
        return Err(Reason::Json);
    };
    if duplicate.get() {
        return Err(Reason::DuplicateKey);
    }
    Ok(fields)
}

#[derive(Clone, Copy)]
struct Seed<'a>(&'a Cell<bool>);

impl<'de> DeserializeSeed<'de> for Seed<'_> {
    type Value = Json;

    fn deserialize<D: de::Deserializer<'de>>(self, deserializer: D) -> Result<Json, D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for Seed<'_> {
    type Value = Json;

    fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("a JSON value")
    }

    fn visit_unit<E>(self) -> Result<Json, E> {
        Ok(Json::Null)
    }

    fn visit_bool<E>(self, _: bool) -> Result<Json, E> {
        Ok(Json::Bool)
    }

    fn visit_u64<E>(self, value: u64) -> Result<Json, E> {
        Ok(Json::Unsigned(value))
    }

    fn visit_i64<E>(self, value: i64) -> Result<Json, E> {
        Ok(u64::try_from(value).map_or(Json::Other, Json::Unsigned))
    }

    fn visit_f64<E>(self, _: f64) -> Result<Json, E> {
        Ok(Json::Other)
    }

    fn visit_str<E>(self, value: &str) -> Result<Json, E> {
        Ok(Json::String(value.to_owned()))
    }

    fn visit_string<E>(self, value: String) -> Result<Json, E> {
        Ok(Json::String(value))
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut items: A) -> Result<Json, A::Error> {
        while items.next_element_seed(self)?.is_some() {}
        Ok(Json::Array)
    }

    fn visit_map<A: MapAccess<'de>>(self, mut entries: A) -> Result<Json, A::Error> {
        let mut object = BTreeMap::new();
        while let Some(key) = entries.next_key::<String>()? {
            let value = entries.next_value_seed(self)?;
            if object.insert(key, value).is_some() {
                self.0.set(true);
            }
        }
        Ok(Json::Object(object))
    }
}

/// Writes one canonical object, its members already in sorted key order.
pub(crate) struct Writer<'a> {
    out: &'a mut Vec<u8>,
    first: bool,
}

impl<'a> Writer<'a> {
    pub(crate) fn object(out: &'a mut Vec<u8>) -> Self {
        out.push(b'{');
        Self { out, first: true }
    }

    fn key(&mut self, key: &str) {
        if !self.first {
            self.out.push(b',');
        }
        self.first = false;
        string(self.out, key);
        self.out.push(b':');
    }

    pub(crate) fn string(&mut self, key: &str, value: &str) -> &mut Self {
        self.key(key);
        string(self.out, value);
        self
    }

    pub(crate) fn integer(&mut self, key: &str, value: u64) -> &mut Self {
        self.key(key);
        self.out.extend_from_slice(value.to_string().as_bytes());
        self
    }

    pub(crate) fn optional_string(&mut self, key: &str, value: Option<&str>) -> &mut Self {
        match value {
            Some(value) => self.string(key, value),
            None => self.null(key),
        }
    }

    pub(crate) fn optional_integer(&mut self, key: &str, value: Option<u64>) -> &mut Self {
        match value {
            Some(value) => self.integer(key, value),
            None => self.null(key),
        }
    }

    fn null(&mut self, key: &str) -> &mut Self {
        self.key(key);
        self.out.extend_from_slice(b"null");
        self
    }

    pub(crate) fn close(&mut self) {
        self.out.push(b'}');
    }
}

fn string(out: &mut Vec<u8>, value: &str) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    out.push(b'"');
    for &byte in value.as_bytes() {
        match byte {
            b'"' => out.extend_from_slice(b"\\\""),
            b'\\' => out.extend_from_slice(b"\\\\"),
            b'\n' => out.extend_from_slice(b"\\n"),
            b'\r' => out.extend_from_slice(b"\\r"),
            b'\t' => out.extend_from_slice(b"\\t"),
            0x08 => out.extend_from_slice(b"\\b"),
            0x0c => out.extend_from_slice(b"\\f"),
            0x00..=0x1f => out.extend_from_slice(&[
                b'\\',
                b'u',
                b'0',
                b'0',
                HEX[usize::from(byte >> 4)],
                HEX[usize::from(byte & 0xf)],
            ]),
            _ => out.push(byte),
        }
    }
    out.push(b'"');
}

#[cfg(test)]
mod tests {
    use super::*;

    fn written(value: &str) -> String {
        let mut out = Vec::new();
        string(&mut out, value);
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn escapes_only_quotes_backslashes_and_c0_controls() {
        assert_eq!(written("a\"b\\c"), r#""a\"b\\c""#);
        assert_eq!(written("\n\r\t\u{8}\u{c}"), r#""\n\r\t\b\f""#);
        assert_eq!(written("\u{0}\u{1f}"), r#""\u0000\u001f""#);
        assert_eq!(written("/\u{7f}é\u{1f600}"), "\"/\u{7f}é\u{1f600}\"");
    }

    #[test]
    fn finds_duplicate_keys_at_any_depth() {
        assert_eq!(parse_object(br#"{"a":1,"a":1}"#), Err(Reason::DuplicateKey));
        assert_eq!(
            parse_object(br#"{"a":[{"b":1,"b":2}]}"#),
            Err(Reason::DuplicateKey)
        );
        assert_eq!(parse_object(br#"{"a":1,}"#), Err(Reason::Json));
        assert_eq!(parse_object(br#"{"a":1,"a":2,}"#), Err(Reason::Json));
        assert_eq!(parse_object(b"{} {}"), Err(Reason::Json));
        assert_eq!(parse_object(b"NaN"), Err(Reason::Json));
        assert_eq!(parse_object(br#""\ud800""#), Err(Reason::Json));
    }

    #[test]
    fn refuses_a_value_that_is_not_an_object_before_its_duplicate_keys() {
        assert_eq!(parse_object(br#"[{"a":1,"a":2}]"#), Err(Reason::Json));
        assert_eq!(parse_object(b"1"), Err(Reason::Json));
    }

    #[test]
    fn keeps_number_forms_apart() {
        let object = |raw: &[u8]| parse_object(raw).unwrap().remove("n").unwrap();
        assert_eq!(
            object(br#"{"n":9007199254740991}"#),
            Json::Unsigned((1 << 53) - 1)
        );
        assert_eq!(object(br#"{"n":-1}"#), Json::Other);
        assert_eq!(object(br#"{"n":-0}"#), Json::Other);
        assert_eq!(object(br#"{"n":1.0}"#), Json::Other);
        assert_eq!(object(br#"{"n":18446744073709551616}"#), Json::Other);
        assert_eq!(object(br#"{"n":true}"#), Json::Bool);
    }
}
