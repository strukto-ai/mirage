//! The typed refusal every operation returns.

use std::io;

use serde_json::{Map, Value};

/// A typed refusal, sent back as `{"code", "message", ...details}`.
#[derive(Debug)]
pub struct Failure {
    pub code: &'static str,
    pub message: String,
    pub details: Map<String, Value>,
}

impl Failure {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            details: Map::new(),
        }
    }

    pub fn with(mut self, key: &str, value: impl Into<Value>) -> Self {
        self.details.insert(key.to_owned(), value.into());
        self
    }

    pub fn to_json(&self) -> Value {
        let mut error = self.details.clone();
        error.insert("code".into(), self.code.into());
        error.insert("message".into(), self.message.clone().into());
        Value::Object(error)
    }
}

impl From<io::Error> for Failure {
    fn from(error: io::Error) -> Self {
        Self::new("io", error.to_string())
    }
}

impl From<rustix::io::Errno> for Failure {
    fn from(errno: rustix::io::Errno) -> Self {
        Self::from(io::Error::from(errno))
    }
}

impl From<msync::Reason> for Failure {
    fn from(reason: msync::Reason) -> Self {
        match reason {
            msync::Reason::Limit => Self::new("limit", "Archive limit exceeded"),
            reason => {
                Self::new("archive", "Invalid MSYNC1 archive").with("reason", reason.as_str())
            }
        }
    }
}

pub type Result<T> = std::result::Result<T, Failure>;
