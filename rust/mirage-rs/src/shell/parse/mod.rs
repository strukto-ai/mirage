//! bash's grammar as a hand-written parser: one pass over a line's bytes
//! builds the tree tree-sitter-bash 0.25.1 builds for it, with its node
//! kinds, field names and byte and point spans, so a host walks either
//! one alike. Where that grammar misreads bash, the tree is bash's
//! reading, spelled with the grammar's kinds. Written from POSIX's shell
//! grammar, the bash manual and the grammar's published node types; no
//! generated lexer, so no one function holds the whole of it.

mod arith;
mod command;
mod compound;
mod cond;
mod expansion;
mod heredoc;
mod heredoc_body;
mod lex;
mod lower;
mod parser;
mod reread;
mod scan;
mod test_command;
mod tree;
mod word;

#[cfg(test)]
mod tests;

pub use parser::Options;
pub use reread::reread_lines;
pub use tree::{FIELDS, Heredoc, KINDS, Node, Refusal, SourceMap, Tree, field_id};

/// Parse a program, extglob's groups on.
pub fn parse(source: &[u8]) -> Tree {
    parser::parse(source, &Options::default())
}

/// Parse a program read as `options` say.
pub fn parse_with(source: &[u8], options: &Options) -> Tree {
    parser::parse(source, options)
}

/// A single owned parse. Bindings advance it until the tree is ready,
/// giving their event loop a turn between batches. Drop to cancel.
pub struct Parse {
    work: std::pin::Pin<Box<dyn Future<Output = Tree> + Send>>,
}

impl Parse {
    pub fn new(source: Vec<u8>, options: Options) -> Self {
        Self {
            work: Box::pin(async move { parser::read(&source, &options, 4096).await }),
        }
    }

    /// Only the bindings drive this manually. Every Pending comes from
    /// a cooperative pause, never from waiting on an external event.
    pub fn advance(&mut self) -> std::task::Poll<Tree> {
        self.work
            .as_mut()
            .poll(&mut std::task::Context::from_waker(std::task::Waker::noop()))
    }
}
