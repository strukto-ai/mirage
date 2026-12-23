use std::borrow::Cow;

use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyString};

/// Shell text as bytes: UTF-8, a lone surrogate standing for the byte it
/// escapes.
pub(crate) fn bytes_of(value: &Bound<'_, PyAny>) -> PyResult<Vec<u8>> {
    let text = match value.cast::<PyString>() {
        Ok(text) => text.clone(),
        Err(_) => value.str()?,
    };
    match text.to_str() {
        Ok(text) => Ok(text.as_bytes().to_vec()),
        Err(_) => text
            .call_method1("encode", ("utf-8", "surrogateescape"))?
            .extract(),
    }
}

/// Bytes as shell text, the inverse of `bytes_of`.
pub(crate) fn text_of<'py>(py: Python<'py>, bytes: &[u8]) -> PyResult<Bound<'py, PyAny>> {
    match std::str::from_utf8(bytes) {
        Ok(text) => Ok(PyString::new(py, text).into_any()),
        Err(_) => PyBytes::new(py, bytes).call_method1("decode", ("utf-8", "surrogateescape")),
    }
}

/// Text as UTF-8, a lone surrogate written as its own three bytes the way
/// `surrogatepass` writes it, so a string crosses whole; borrowed from the
/// string where it is valid UTF-8.
pub(crate) fn utf8_of<'a>(value: &'a Bound<'_, PyAny>) -> PyResult<Cow<'a, [u8]>> {
    let Ok(text) = value.cast::<PyString>() else {
        let text = value.str()?;
        return Ok(Cow::Owned(utf8_of(text.as_any())?.into_owned()));
    };
    match text.to_str() {
        Ok(text) => Ok(Cow::Borrowed(text.as_bytes())),
        Err(_) => Ok(Cow::Owned(
            text.call_method1("encode", ("utf-8", "surrogatepass"))?
                .extract()?,
        )),
    }
}

/// UTF-8 as text, the inverse of `utf8_of`.
pub(crate) fn from_utf8<'py>(py: Python<'py>, bytes: &[u8]) -> PyResult<Bound<'py, PyAny>> {
    match std::str::from_utf8(bytes) {
        Ok(text) => Ok(PyString::new(py, text).into_any()),
        Err(_) => PyBytes::new(py, bytes).call_method1("decode", ("utf-8", "surrogatepass")),
    }
}

/// Each of a host's texts as UTF-8.
pub(crate) fn texts_of(values: &Bound<'_, PyAny>) -> PyResult<Vec<Vec<u8>>> {
    values
        .try_iter()?
        .map(|value| Ok(utf8_of(&value?)?.into_owned()))
        .collect()
}

/// UTF-8 as text, or None.
pub(crate) fn maybe_text<'py>(
    py: Python<'py>,
    value: Option<&[u8]>,
) -> PyResult<Bound<'py, PyAny>> {
    match value {
        Some(value) => from_utf8(py, value),
        None => Ok(py.None().into_bound(py)),
    }
}
