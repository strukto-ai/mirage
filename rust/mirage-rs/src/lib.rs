#![forbid(unsafe_code)]

pub mod cache;
pub mod commands;
mod constants;
mod core;
mod deserialize;
#[cfg(test)]
mod host;
mod io;
pub mod mount;
mod policy;
mod request;
pub mod shell;
mod stream;
mod task;
mod utils;
pub mod view;
pub mod workspace;

use commands::builtin::general::{bc, colrm, date, envsubst, expr, seq};
use commands::builtin::generic::{
    awk, base32, base64, cat, cmp, column, comm, cut, diff, digest, expand, file, fold, grep,
    hexdump, iconv, join, jq, look, ls, nl, numfmt, od, paste, patch, reflow, rev, rg, sed, select,
    shuf, sort, split, stat, strings, tac, tar, tr, tsort, uniq, wc, xxd, zip,
};
use commands::builtin::utils::strftime;
use commands::builtin::{find_printf, rg_format};
use commands::cli::builtin::ntn::json_validate;
use commands::spec::scan;
use core::email::mime;
use io::{network, sync_archive};
use policy::document;
use utils::{compress, glob, quote, regex, sanitize, width};
use workspace::executor::builtins::{printf, xargs};

use constants::FLUSH;
use request::{StandardInput, standard_input};

pub use constants::{PIECE, STEPS};
pub(crate) use deserialize::{
    latin1, latin1_list, latin1_opt, parse_config, saturating_u64, saturating_u64_opt,
    saturating_usize, saturating_usize_opt,
};
pub use io::memory::allow_memory;
pub(crate) use stream::{Held, byte_text, descriptor, latin1_bytes};
pub use stream::{Stream, StreamError, drain_steps, release_capacity};
pub(crate) use utils::quote::{quoted, shell_quoted};

/// The most bounded steps a filter run whole (`run_filter`) takes before it
/// hands the stage back, so a stream that loops (`sed ':a;ba'`) holds no
/// host up.
const FILTER_STEPS: usize = 64;

/// Run the stream `kind`, opened from `config`, over the whole of `input`,
/// its standard input, holding what it writes: its status and output. It
/// reads that input through its requests, or is fed it, as `requests`
/// says; a read of `-` takes the input in one chunk and its end with the
/// read after, as a host's own reads hand it. None, having shown nothing,
/// when the host has to run the stage: the stream refused, asked for what
/// only a host reaching files serves, said something on stderr, wrote more
/// than a statement run in a loop holds, worked past `FILTER_STEPS`, or
/// stopped before the end of its input, where what writes to it may die of
/// SIGPIPE. The Python binding answers the walker's filters with it; the
/// TypeScript host runs the same steps over its own handle on the stream
/// (`runFilter`), the shell's Wasm module carrying no stream.
pub fn run_filter(
    kind: &str,
    config: &[u8],
    requests: bool,
    input: Vec<u8>,
) -> Option<(i32, Vec<u8>)> {
    let mut engine = open(kind, config).ok()?;
    let mut out = Vec::new();
    let mut steps = 0;
    let mut ended = input.is_empty();
    let mut input = Some(input);
    let mut opened = None;
    let held = |engine: &mut dyn Stream, out: &[u8]| {
        let mut said = Vec::new();
        engine.take_stderr(&mut said);
        said.is_empty() && out.len() <= FLUSH
    };
    let mut drained = |engine: &mut dyn Stream, out: &mut Vec<u8>| {
        while engine.busy() {
            steps += 1;
            if steps > FILTER_STEPS || engine.drain(out).is_err() || !held(engine, out) {
                return false;
            }
        }
        true
    };
    if !requests {
        let fed = engine.feed(&input.take().unwrap_or_default(), &mut out);
        if fed.is_err() || !held(engine.as_mut(), &out) || engine.done() && !ended {
            return None;
        }
        ended = true;
    }
    loop {
        if !drained(engine.as_mut(), &mut out) {
            return None;
        }
        if !requests {
            break;
        }
        let mut data = Vec::new();
        let Some(header) = engine.request(&mut data) else {
            break;
        };
        let replied = match standard_input(&header) {
            Some(StandardInput::Open(fd)) if opened.is_none() => {
                opened = Some(fd);
                match input.take().filter(|input| !input.is_empty()) {
                    Some(chunk) => engine.respond(b"{}", &chunk, &mut out),
                    None => engine.respond(b"{\"end\":true}", &[], &mut out),
                }
            }
            Some(StandardInput::Read(fd)) if opened == Some(fd) => {
                ended = true;
                engine.respond(b"{\"end\":true}", &[], &mut out)
            }
            Some(StandardInput::Close | StandardInput::Unread) => {
                engine.respond(b"{}", &[], &mut out)
            }
            _ => return None,
        };
        if replied.is_err() || !held(engine.as_mut(), &out) {
            return None;
        }
    }
    if engine.finish(&mut out).is_err()
        || !held(engine.as_mut(), &out)
        || !drained(engine.as_mut(), &mut out)
    {
        return None;
    }
    ended.then(|| (engine.status(), out))
}

/// Open the stream `kind` from its JSON configuration.
pub fn open(kind: &str, config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    match kind {
        "awk" => awk::open(config),
        "base32" => base32::open(config),
        "base64" => base64::open(config),
        "bc" => bc::open(config),
        "cmp" => cmp::open(config),
        "column" => column::open(config),
        "colrm" => colrm::open(config),
        "comm" => comm::open(config),
        "compress" => compress::open(config),
        "csplit" => split::csplit::open(config),
        "cut" => cut::open(config),
        "digest" => digest::open(config),
        "expand" => expand::open_expand(config),
        "envsubst" => envsubst::open(config),
        "file" => file::open(config),
        "fmt" => reflow::open(config),
        "fold" => fold::open(config),
        "diff" => diff::open(config),
        "glob" => glob::open(config),
        "glob_tails" => glob::open_tails(config),
        "grep" => grep::open(config),
        "hexdump" => hexdump::open(config),
        "iconv" => iconv::open(config),
        "join" => join::open(config),
        "jq_options" => jq::open_options(config),
        "jq_link" => jq::open_link(config),
        "jq_eval" => jq::open_eval(config),
        "jq" => jq::open_main(config),
        "look" => look::open(config),
        "mime" => mime::open(config),
        "msync_decode" => sync_archive::open_decode(config),
        "msync_encode" => sync_archive::open_encode(config),
        "network" => network::open(config),
        "cat" => cat::open(config),
        "nl" => nl::open(config),
        "numfmt" => numfmt::open(config),
        "od" => od::open(config),
        "paste" => paste::open(config),
        "patch" => patch::open(config),
        "policy" => policy::stream::open(config),
        "policy_compose" => policy::composition::open(config),
        "document" => document::open(config),
        "printf" => printf::open(config),
        "xargs" => xargs::open(config),
        "regex" => regex::stream::open(config),
        "rev" => rev::open(config),
        "rg" => rg::open(config),
        "rg_format" => rg_format::open(config),
        "scan" => scan::open(config),
        "quote" => quote::open(config),
        "ls_columns" => ls::open_columns(config),
        "width" => width::open(config),
        "date" => date::open(config),
        "date_lines" => date::open_lines(config),
        "expr" => expr::open(config),
        "find_printf" => find_printf::open(config),
        "strftime" => strftime::open(config),
        "json_validate" => json_validate::open(config),
        "sanitize" => sanitize::open(config),
        "sed" => sed::open(config),
        "select" => select::open(config),
        "seq" => seq::open(config),
        "shuf" => shuf::open(config),
        "sort" => sort::open(config),
        "split" => split::open(config),
        "stat" => stat::open(config),
        "strings" => strings::open(config),
        "tac" => tac::open(config),
        "tar" => tar::stream::open(config),
        "tr" => tr::open(config),
        "tsort" => tsort::open(config),
        "unexpand" => expand::open_unexpand(config),
        "uniq" => uniq::open(config),
        "unzip" => zip::open_unzip(config),
        "wc" => wc::open(config),
        #[cfg(feature = "gh")]
        "gh" => commands::cli::builtin::gh::open(config),
        "git_diff" => commands::cli::builtin::git::diff::open(config),
        "git_pack" => commands::cli::builtin::git::pack::open(config),
        "office-help" => commands::cli::builtin::office::help::open(config),
        "office" => commands::cli::builtin::office::stream::open(config),
        #[cfg(feature = "pdf")]
        "pdfinfo" => commands::cli::builtin::pdf::open_info(config),
        #[cfg(feature = "pdf")]
        "pdftotext" => commands::cli::builtin::pdf::open_text(config),
        "xxd" => xxd::open(config),
        "zip" => zip::open_zip(config),
        _ => Err(StreamError::new(format!("unknown stream: {kind}"))),
    }
}

#[cfg(test)]
pub(crate) fn run(kind: &str, config: &str, chunks: &[&[u8]]) -> (Vec<u8>, Option<StreamError>) {
    let mut stream = open(kind, config.as_bytes()).expect("stream opens");
    let mut out = Vec::new();
    for chunk in chunks {
        if let Err(err) = stream.feed(chunk, &mut out) {
            return (out, Some(err));
        }
        drain_all(stream.as_mut(), &mut out);
    }
    let err = stream.finish(&mut out).err();
    drain_all(stream.as_mut(), &mut out);
    (out, err)
}

/// A stream's JSON configuration: `defaults` with `options`' fields laid
/// over them.
#[cfg(test)]
pub(crate) fn config(defaults: &str, options: &str) -> String {
    let mut config: serde_json::Value = serde_json::from_str(defaults).expect("defaults");
    let options: serde_json::Value = serde_json::from_str(options).expect("options");
    for (name, value) in options.as_object().expect("an object") {
        config[name] = value.clone();
    }
    config.to_string()
}

#[cfg(test)]
pub(crate) fn drain_all(stream: &mut dyn Stream, out: &mut Vec<u8>) {
    while stream.busy() {
        while stream.busy() {
            stream.drain(out).expect("drain");
        }
        stream.feed(&[], out).expect("feed");
    }
}
