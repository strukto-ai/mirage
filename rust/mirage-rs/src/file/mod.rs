use serde::Deserialize;

use crate::{Stream, StreamError, latin1_opt, parse_config};

mod binary;
mod script;
#[cfg(test)]
mod tests;
mod text;

use script::Form;

/// How much of a file `file` reads: its format checks and its JSON and
/// CSV checks see this much, and a host feeds no more.
const MAGIC_WINDOW: usize = 7 * 1024 * 1024;
/// How much of it the encoding and text content checks see.
const TEXT_WINDOW: usize = 64 * 1024;

const DATA_MIME: &str = "application/octet-stream; charset=binary";

/// `kind` is an answer the host already knows (`directory`, `empty`, a
/// link's description); otherwise the stream sniffs the bytes fed to it,
/// the start of a file of `size` bytes whose last bytes are `tail` when
/// the file is longer than what is fed.
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Config {
    #[serde(deserialize_with = "latin1_opt")]
    kind: Option<Vec<u8>>,
    mime: bool,
    size: Option<u64>,
    #[serde(deserialize_with = "latin1_opt")]
    tail: Option<Vec<u8>>,
}

struct File {
    config: Config,
    head: Vec<u8>,
}

pub(crate) fn open(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    Ok(Box::new(File {
        config: parse_config(config)?,
        head: Vec::new(),
    }))
}

/// A description and the MIME answer that goes with it.
struct Said {
    words: Vec<u8>,
    mime: Vec<u8>,
}

impl Said {
    fn new(words: impl Into<Vec<u8>>, mime: impl Into<Vec<u8>>) -> Self {
        Said {
            words: words.into(),
            mime: mime.into(),
        }
    }
}

/// An answer the host knew: a directory and an empty file have MIME
/// types of their own; anything else is said the same either way.
fn known(kind: &[u8]) -> Said {
    match kind {
        b"directory" => Said::new(kind, "inode/directory; charset=binary"),
        b"empty" => Said::new(kind, "inode/x-empty; charset=binary"),
        _ => Said::new(kind, kind),
    }
}

/// What `file` says of a regular file from its first bytes.
fn sniff(head: &[u8], size: u64, tail: Option<&[u8]>) -> Said {
    if head.is_empty() {
        return Said::new("empty", "application/x-empty; charset=binary");
    }
    if size == 1 {
        return Said::new("very short file (no magic)", DATA_MIME);
    }
    let text = text::read(&head[..head.len().min(TEXT_WINDOW)]);
    let charset = text.as_ref().map_or("binary", text::Text::charset);
    let found = binary::detect(head, size, tail);
    if let Some(binary::Found {
        words,
        mime: Some(mime),
    }) = found
    {
        return Said::new(words, format!("{mime}; charset={charset}"));
    }
    let said = said_of_content(head, text, charset);
    match found {
        Some(found) => Said::new(found.words, said.mime),
        None => said,
    }
}

/// What the content of a file no format check named says: a script, a
/// text format, plain text or data.
fn said_of_content(head: &[u8], text: Option<text::Text<'_>>, charset: &str) -> Said {
    let Some(text) = text else {
        return match script::json(head).or_else(|| script::binary_shebang(head)) {
            Some(hit) => Said::new(hit.words, format!("{}; charset=binary", hit.mime)),
            None => Said::new("data", DATA_MIME),
        };
    };
    let encoding = text.encoding.words().as_bytes();
    let Some(hit) = script::detect(&text, head) else {
        return Said::new(
            [encoding, text.notes.as_bytes()].concat(),
            format!("text/plain; charset={charset}"),
        );
    };
    let mut words = hit.words;
    if let Form::Typed {
        joiner,
        executable,
        notes,
    } = hit.form
    {
        words.extend_from_slice(joiner.as_bytes());
        words.extend_from_slice(encoding);
        if executable {
            words.extend_from_slice(b" executable");
        }
        if notes {
            words.extend_from_slice(text.notes.as_bytes());
        }
    }
    Said::new(words, format!("{}; charset={charset}", hit.mime))
}

impl Stream for File {
    fn feed(&mut self, input: &[u8], _: &mut Vec<u8>) -> Result<(), StreamError> {
        let room = MAGIC_WINDOW - self.head.len();
        self.head.extend_from_slice(&input[..input.len().min(room)]);
        Ok(())
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        let said = match &self.config.kind {
            Some(kind) => known(kind),
            None => sniff(
                &self.head,
                self.config.size.unwrap_or(self.head.len() as u64),
                self.config.tail.as_deref(),
            ),
        };
        out.extend_from_slice(if self.config.mime {
            &said.mime
        } else {
            &said.words
        });
        Ok(())
    }
}
