//! Transfers: bulk bytes the host and the guest exchange as numbered
//! parts of [`SYNC_PART_BYTES`] under `<home>/transfers/<id>/`, described
//! on the wire by `{"id", "parts", "size", "sha256"}`.

use std::fs::{self, File};
use std::io::{Read, Write};
use std::os::fd::AsFd;
use std::path::Path;

use rustix::fs::Mode;
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};

use super::durable::{now_ns, sync_dir};
use super::failure::{Failure, Result};
use super::protocol::{SYNC_PART_BYTES, hex, is_identifier};
use super::tree::{Kind, dir_flags, read_flags, stat_fd};

/// A transfer reference, as the wire carries it.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Xfer {
    pub id: String,
    pub parts: u64,
    pub size: u64,
    pub sha256: String,
}

impl Xfer {
    pub fn parse(value: &Value) -> Result<Self> {
        let bad = || Failure::new("bad_request", "Invalid transfer reference");
        let object = value.as_object().ok_or_else(bad)?;
        if object.len() != 4 {
            return Err(bad());
        }
        let text = |key: &str| object.get(key).and_then(Value::as_str).ok_or_else(bad);
        let number = |key: &str| {
            object
                .get(key)
                .and_then(Value::as_u64)
                .filter(|n| (1..=msync::MAX_INT).contains(n))
                .ok_or_else(bad)
        };
        let xfer = Self {
            id: text("id")?.to_owned(),
            parts: number("parts")?,
            size: number("size")?,
            sha256: text("sha256")?.to_owned(),
        };
        if !is_identifier(&xfer.id)
            || xfer.parts != xfer.size.div_ceil(SYNC_PART_BYTES)
            || !is_digest(&xfer.sha256)
        {
            return Err(bad());
        }
        Ok(xfer)
    }

    pub fn to_json(&self) -> Value {
        json!({"id": self.id, "parts": self.parts, "size": self.size, "sha256": self.sha256})
    }
}

pub fn is_digest(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Copies transfer `xfer`'s parts into `out`, checking each part's size
/// and the whole digest.
pub fn read(transfers: &Path, xfer: &Xfer, out: &mut impl Write) -> Result<()> {
    let failed = |message: &str| Failure::new("transfer", message.to_owned());
    let dir = rustix::fs::openat(
        rustix::fs::CWD,
        transfers.join(&xfer.id),
        dir_flags(),
        Mode::empty(),
    )
    .map_err(|_| failed("Cannot read the transfer parts"))?;
    let present =
        super::tree::names(dir.as_fd()).map_err(|_| failed("Cannot list the transfer"))?;
    if present.len() as u64 != xfer.parts {
        return Err(failed("Transfer part count differs"));
    }
    let mut digest = Sha256::new();
    let mut buffer = vec![0; 256 * 1024];
    for part in 0..xfer.parts {
        let size = (xfer.size - part * SYNC_PART_BYTES).min(SYNC_PART_BYTES);
        let fd = rustix::fs::openat(&dir, part.to_string().as_str(), read_flags(), Mode::empty())
            .map_err(|_| failed("Cannot read the transfer parts"))?;
        let info = stat_fd(fd.as_fd())?;
        if info.kind() != Kind::File || info.size != size {
            return Err(failed("Transfer part size differs"));
        }
        let mut file = File::from(fd);
        let mut left = size;
        while left > 0 {
            let want = buffer.len().min(left as usize);
            let count = file.read(&mut buffer[..want])?;
            if count == 0 {
                return Err(failed("Transfer part ended early"));
            }
            digest.update(&buffer[..count]);
            out.write_all(&buffer[..count])?;
            left -= count as u64;
        }
        if file.read(&mut buffer[..1])? != 0 {
            return Err(failed("Transfer part grew during upload"));
        }
    }
    if hex(&digest.finalize()) != xfer.sha256 {
        return Err(failed("Transfer digest differs"));
    }
    Ok(())
}

/// Publishes what `input` holds as transfer `id`, replacing any transfer
/// of that id. Only one part is in memory at a time.
pub fn publish(transfers: &Path, id: &str, input: &mut impl Read) -> Result<Xfer> {
    let staging = transfers.join(format!(".stage-{}-{}", std::process::id(), now_ns()));
    fs::create_dir(&staging)?;
    let published = (|| {
        let mut digest = Sha256::new();
        let mut size = 0;
        let mut parts = 0;
        let mut chunk = Vec::new();
        loop {
            chunk.clear();
            input
                .by_ref()
                .take(SYNC_PART_BYTES)
                .read_to_end(&mut chunk)?;
            if chunk.is_empty() {
                break;
            }
            digest.update(&chunk);
            size += chunk.len() as u64;
            let mut part = File::create(staging.join(parts.to_string()))?;
            part.write_all(&chunk)?;
            part.sync_all()?;
            parts += 1;
        }
        sync_dir(&staging)?;
        remove(transfers, id)?;
        fs::rename(&staging, transfers.join(id))?;
        sync_dir(transfers)?;
        Ok::<_, Failure>(Xfer {
            id: id.to_owned(),
            parts,
            size,
            sha256: hex(&digest.finalize()),
        })
    })();
    if published.is_err() {
        let _ = fs::remove_dir_all(&staging);
    }
    published
}

/// Removes transfer `id`; a missing one is already removed.
pub fn remove(transfers: &Path, id: &str) -> Result<()> {
    match fs::remove_dir_all(transfers.join(id)) {
        Ok(()) => Ok(sync_dir(transfers)?),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}
