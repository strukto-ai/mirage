//! The streams' Wasm exports over pdftotext and pdfinfo alone, kept out of
//! the main module so that one stays under the browser's compile limit.

use mirage_rs::{Stream, StreamError};

#[path = "../../wasm/src/streams.rs"]
mod streams;

fn open_stream(kind: &str, config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    match kind {
        "pdftotext" => mirage_rs::commands::cli::builtin::pdf::open_text(config),
        "pdfinfo" => mirage_rs::commands::cli::builtin::pdf::open_info(config),
        other => Err(StreamError::new(format!("unknown stream {other}"))),
    }
}

/// Open a stream from the args buffer: `kind_len` bytes of kind, then
/// `config_len` bytes of JSON config. Returns 0 on a refusal, whose message
/// `mirage_rs_error(0)` reads.
#[unsafe(no_mangle)]
pub extern "C" fn mirage_rs_open(kind_len: usize, config_len: usize) -> u32 {
    streams::open(kind_len, config_len, open_stream, |state| {
        state.allocate_handle(0, |_| false)
    })
}
