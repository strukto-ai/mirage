use mirage_rs::workspace::executor::codec::{Args, Item, one};

/// Text as the host holds it: UTF-8, a lone surrogate written as its own
/// three bytes, so a string crosses whole. Valid UTF-8 goes as text, which
/// the host decodes natively; the rest as bytes it decodes itself.
pub(crate) fn text(bytes: &[u8]) -> Item {
    match std::str::from_utf8(bytes) {
        Ok(_) => Item::Text(bytes.to_vec()),
        Err(_) => Item::Raw(bytes.to_vec()),
    }
}

pub(crate) fn read_float(args: &mut Args) -> Result<Option<f64>, String> {
    args.maybe()?
        .map(|item| {
            let bytes = one(item, Args::bytes)?;
            let bytes: [u8; 8] = bytes.try_into().map_err(|_| "a float is not 8 bytes")?;
            Ok::<_, String>(f64::from_le_bytes(bytes))
        })
        .transpose()
}

pub(crate) fn read_maybe_text(args: &mut Args) -> Result<Option<Vec<u8>>, String> {
    args.maybe()?.map(|item| one(item, Args::bytes)).transpose()
}

pub(crate) fn read_texts(args: &mut Args) -> Result<Vec<Vec<u8>>, String> {
    args.list()?
        .into_iter()
        .map(|item| one(item, Args::bytes))
        .collect()
}

/// A dedicated read's arguments in the args buffer, read in order:
/// numbers little endian, a text as its `u32` length then its bytes, a
/// missing text as the length `u32::MAX`.
pub(crate) struct Wire<'a> {
    pub(crate) bytes: &'a [u8],
}

impl<'a> Wire<'a> {
    pub(crate) fn take(&mut self, len: usize) -> Option<&'a [u8]> {
        let (head, rest) = self.bytes.split_at_checked(len)?;
        self.bytes = rest;
        Some(head)
    }

    pub(crate) fn byte(&mut self) -> Option<u8> {
        self.take(1).map(|byte| byte[0])
    }

    pub(crate) fn word(&mut self) -> Option<u32> {
        self.take(4)
            .map(|word| u32::from_le_bytes([word[0], word[1], word[2], word[3]]))
    }

    pub(crate) fn float(&mut self) -> Option<f64> {
        self.take(8)
            .and_then(|bytes| bytes.try_into().ok())
            .map(f64::from_le_bytes)
    }

    pub(crate) fn text(&mut self) -> Option<&'a [u8]> {
        let len = self.word()?;
        self.take(len as usize)
    }

    pub(crate) fn maybe_text(&mut self) -> Option<Option<&'a [u8]>> {
        match self.word()? {
            u32::MAX => Some(None),
            len => self.take(len as usize).map(Some),
        }
    }
}
