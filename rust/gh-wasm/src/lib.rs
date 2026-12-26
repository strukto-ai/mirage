//! The streams' Wasm exports over the GitHub CLI alone, kept out of the
//! main module so that one stays under the browser's compile limit.

use mirage_rs::{Stream, StreamError};

#[path = "../../wasm/src/streams.rs"]
mod streams;

fn allocate_stream_handle(state: &mut streams::State) -> Option<u32> {
    state.allocate_handle(0, |_| false)
}

fn open_stream(kind: &str, config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    match kind {
        "gh" => mirage_rs::commands::cli::builtin::gh::open(config),
        other => Err(StreamError::new(format!("unknown stream {other}"))),
    }
}
