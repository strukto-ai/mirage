use std::cell::RefCell;
use std::collections::HashMap;

use mirage_rs::cache::index::ram::{Listed, RAMIndex};
use mirage_rs::cache::index::view::{Ask, Stored, View};
use mirage_rs::workspace::executor::codec::{Args, Item, one};

use crate::ARGS;

type Reply = Result<Item, String>;

/// The stores the host holds, by handle, until it drops each. A row is the
/// host's slot for it.
#[derive(Default)]
struct Stores {
    held: HashMap<u32, RAMIndex<u32>>,
    next: u32,
}

thread_local! {
    static STORES: RefCell<Stores> = RefCell::new(Stores::default());
    /// The reply of the last dedicated read.
    static REPLY: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

fn text(bytes: &[u8]) -> Item {
    match std::str::from_utf8(bytes) {
        Ok(_) => Item::Text(bytes.to_vec()),
        Err(_) => Item::Raw(bytes.to_vec()),
    }
}

fn maybe_text(bytes: Option<&[u8]>) -> Item {
    bytes.map_or(Item::Nil, text)
}

fn read_float(args: &mut Args) -> Result<Option<f64>, String> {
    args.maybe()?
        .map(|item| {
            let bytes = one(item, Args::bytes)?;
            let bytes: [u8; 8] = bytes.try_into().map_err(|_| "a float is not 8 bytes")?;
            Ok::<_, String>(f64::from_le_bytes(bytes))
        })
        .transpose()
}

fn read_now(args: &mut Args) -> Result<f64, String> {
    read_float(args)?.ok_or_else(|| "no time".to_string())
}

fn read_maybe_text(args: &mut Args) -> Result<Option<Vec<u8>>, String> {
    args.maybe()?.map(|item| one(item, Args::bytes)).transpose()
}

fn read_texts(args: &mut Args) -> Result<Vec<Vec<u8>>, String> {
    args.list()?
        .into_iter()
        .map(|item| one(item, Args::bytes))
        .collect()
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn read_slot(args: &mut Args) -> Result<u32, String> {
    Ok(args.int()? as u32)
}

/// Each `[name, slot, dir]` row of a listing or a snapshot.
fn read_rows(args: &mut Args) -> Result<Vec<(Vec<u8>, u32, bool)>, String> {
    args.list()?
        .into_iter()
        .map(|row| {
            let mut row = Args::new(one(row, Args::list)?);
            Ok((row.bytes()?, read_slot(&mut row)?, row.flag()?))
        })
        .collect()
}

fn slices(texts: &[Vec<u8>]) -> Vec<&[u8]> {
    texts.iter().map(Vec::as_slice).collect()
}

/// The slots a change let go of, for the host to free.
fn released(store: &mut RAMIndex<u32>) -> Item {
    Item::list(store.released.drain(..).map(Item::int))
}

/// One operation on a store, the handle its first argument but for `new`.
pub(crate) fn call(op: &str, args: &mut Args) -> Reply {
    STORES.with_borrow_mut(|stores| {
        if op == "new" {
            let ttl = read_now(args)?;
            stores.next = stores.next.wrapping_add(1).max(1);
            while stores.held.contains_key(&stores.next) {
                stores.next = stores.next.wrapping_add(1).max(1);
            }
            stores.held.insert(stores.next, RAMIndex::new(ttl));
            return Ok(Item::int(stores.next));
        }
        let handle = args.handle()?;
        if op == "drop" {
            stores.held.remove(&handle);
            return Ok(Item::Nil);
        }
        let store = stores
            .held
            .get_mut(&handle)
            .ok_or_else(|| format!("no index {handle}"))?;
        store_call(store, op, args)
    })
}

fn store_call(store: &mut RAMIndex<u32>, op: &str, args: &mut Args) -> Reply {
    Ok(match op {
        "seed" => {
            let rows = read_rows(args)?;
            let mut folders = Vec::new();
            let mut kids = Vec::new();
            for pair in args.list()? {
                let mut pair = Args::new(one(pair, Args::list)?);
                folders.push(pair.bytes()?);
                kids.push(read_texts(&mut pair)?);
            }
            let expires_at = read_now(args)?;
            let version = read_maybe_text(args)?;
            store.seed(
                rows.iter()
                    .map(|(key, slot, dir)| (key.as_slice(), *slot, *dir))
                    .collect(),
                folders
                    .iter()
                    .zip(&kids)
                    .map(|(folder, keys)| (folder.as_slice(), slices(keys)))
                    .collect(),
                expires_at,
                version.as_deref(),
            );
            released(store)
        }
        "entries" => Item::list(
            store
                .entries()
                .map(|(key, row)| Item::list([text(key), Item::int(row.row)])),
        ),
        "put" => {
            let key = args.bytes()?;
            let slot = read_slot(args)?;
            store.put(&key, slot, args.flag()?);
            released(store)
        }
        "add_entry" => {
            let key = args.bytes()?;
            let slot = read_slot(args)?;
            let dir = args.flag()?;
            let expired_at = read_float(args)?;
            store.add_entry(&key, slot, dir, expired_at, read_now(args)?);
            released(store)
        }
        "replace" => {
            let key = args.bytes()?;
            let slot = read_slot(args)?;
            let replaced = store.replace(&key, slot, args.flag()?);
            if !replaced {
                store.released.push(slot);
            }
            Item::list([Item::Bool(replaced), released(store)])
        }
        "set_dir" => {
            let key = args.bytes()?;
            let rows = read_rows(args)?;
            let expired_at = read_float(args)?;
            let partial = args.flag()?;
            let evict = args.flag()?;
            let excluded = read_texts(args)?;
            let version = read_maybe_text(args)?;
            let refill = read_maybe_text(args)?;
            let now = read_now(args)?;
            let gone = store.set_dir(
                &key,
                rows.iter()
                    .map(|(name, slot, dir)| (name.as_slice(), *slot, *dir))
                    .collect(),
                expired_at,
                partial,
                evict,
                &slices(&excluded),
                version.as_deref(),
                refill.as_deref(),
                now,
            );
            let gone =
                gone.map_or(Item::Nil, |gone| {
                    Item::list(gone.into_iter().map(|evicted| {
                        Item::list([text(&evicted.path), Item::Bool(evicted.folder)])
                    }))
                });
            Item::list([gone, released(store)])
        }
        "refill_token" => Item::int(store.refill_token()),
        "invalidate_missing" => {
            let paths = read_texts(args)?;
            Item::Bool(store.invalidate_missing(&slices(&paths), read_now(args)?))
        }
        "invalidate_entry" => {
            store.invalidate_entry(&args.bytes()?);
            released(store)
        }
        "invalidate_dir" => {
            store.invalidate_dir(&args.bytes()?);
            released(store)
        }
        "invalidate_prefix" => {
            let key = args.bytes()?;
            let excluded = read_texts(args)?;
            store.invalidate_prefix(&key, &slices(&excluded), args.flag()?);
            released(store)
        }
        "holds_subtree" => Item::Bool(store.holds_subtree(&args.bytes()?)),
        "invalidate" => {
            store.invalidate(read_now(args)?);
            Item::Nil
        }
        "clear" => {
            store.clear();
            released(store)
        }
        "stored_tree" => {
            let key = args.bytes()?;
            let prefix = read_maybe_text(args)?;
            let owned = args.flag()?;
            let nested = read_texts(args)?;
            let unverified = args.flag()?;
            let gated = args.flag()?;
            let mut served = Vec::new();
            for pair in args.list()? {
                let mut pair = Args::new(one(pair, Args::list)?);
                #[allow(clippy::cast_sign_loss)]
                let triple = (pair.bytes()?, pair.int()? as u64, pair.flag()?);
                served.push(triple);
            }
            let now = read_now(args)?;
            let nested = slices(&nested);
            let served: Vec<(&[u8], u64, bool)> = served
                .iter()
                .map(|(folder, stamp, serves)| (folder.as_slice(), *stamp, *serves))
                .collect();
            let view = View {
                prefix: prefix.as_deref(),
                owned,
                nested: &nested,
                unverified,
                gated,
                served: &served,
            };
            let base = if key.as_slice() == b"/" { 0 } else { key.len() };
            let answer = store.stored_tree(&view, &key, now).map(|rows| {
                rows.map(|rows| {
                    Item::list(rows.into_iter().map(|(child, slot)| {
                        Item::list([text(&child[base + 1..]), Item::int(*slot)])
                    }))
                })
            });
            match answer {
                Ok(None) => Item::list([Item::int(0)]),
                Ok(Some(found)) => Item::list([Item::int(1), found]),
                Err(Ask(folder, version, stamp)) => Item::list([
                    Item::int(3),
                    text(&folder),
                    maybe_text(version.as_deref()),
                    Item::int(stamp),
                ]),
            }
        }
        _ => return Err(format!("no index op {op}")),
    })
}

/// A dedicated read's arguments in the args buffer, read in order:
/// numbers little endian, a text as its `u32` length then its bytes, a
/// missing text as the length `u32::MAX`.
struct Wire<'a> {
    bytes: &'a [u8],
}

impl<'a> Wire<'a> {
    fn take(&mut self, len: usize) -> Option<&'a [u8]> {
        let (head, rest) = self.bytes.split_at_checked(len)?;
        self.bytes = rest;
        Some(head)
    }

    fn byte(&mut self) -> Option<u8> {
        self.take(1).map(|byte| byte[0])
    }

    fn word(&mut self) -> Option<u32> {
        self.take(4)
            .map(|word| u32::from_le_bytes([word[0], word[1], word[2], word[3]]))
    }

    fn float(&mut self) -> Option<f64> {
        self.take(8)
            .and_then(|bytes| bytes.try_into().ok())
            .map(f64::from_le_bytes)
    }

    fn text(&mut self) -> Option<&'a [u8]> {
        let len = self.word()?;
        self.take(len as usize)
    }

    fn maybe_text(&mut self) -> Option<Option<&'a [u8]>> {
        match self.word()? {
            u32::MAX => Some(None),
            len => self.take(len as usize).map(Some),
        }
    }
}

fn lay_text(reply: &mut Vec<u8>, text: Option<&[u8]>) {
    match text {
        None => reply.extend_from_slice(&u32::MAX.to_le_bytes()),
        Some(text) => {
            reply.extend_from_slice(&u32::try_from(text.len()).unwrap_or(u32::MAX).to_le_bytes());
            reply.extend_from_slice(text);
        }
    }
}

/// The reply of the last dedicated read.
#[unsafe(no_mangle)]
pub extern "C" fn mirage_rs_ram_index_reply() -> *const u8 {
    REPLY.with_borrow(|reply| reply.as_ptr())
}

/// The slot of the row store `handle` holds at the key in the args
/// buffer's first `len` bytes; -1 for none, -2 for no store `handle`.
#[unsafe(no_mangle)]
pub extern "C" fn mirage_rs_ram_index_get(handle: u32, len: usize) -> i32 {
    ARGS.with_borrow(|args| {
        let key = &args[..len.min(args.len())];
        STORES.with_borrow(|stores| match stores.held.get(&handle) {
            None => -2,
            Some(store) => store
                .get(key)
                .map_or(-1, |row| i32::try_from(row.row).unwrap_or(-2)),
        })
    })
}

/// A view's terms as the args buffer carries them: the prefix (missing
/// for a raw store), a byte of flags (1 owned, 2 unverified, 4 gated), the
/// nested prefixes (a count, then each) and the gate's answers so far (a
/// count, then each folder and a byte).
struct Terms<'a> {
    prefix: Option<&'a [u8]>,
    flags: u8,
    nested: Vec<&'a [u8]>,
    served: Vec<(&'a [u8], u64, bool)>,
}

impl<'a> Terms<'a> {
    fn read(wire: &mut Wire<'a>) -> Option<Self> {
        let prefix = wire.maybe_text()?;
        let flags = wire.byte()?;
        let count = wire.word()?;
        let nested = (0..count)
            .map(|_| wire.text())
            .collect::<Option<Vec<_>>>()?;
        let count = wire.word()?;
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let served = (0..count)
            .map(|_| Some((wire.text()?, wire.float()? as u64, wire.byte()? != 0)))
            .collect::<Option<Vec<_>>>()?;
        Some(Terms {
            prefix,
            flags,
            nested,
            served,
        })
    }

    fn view(&self) -> View<'_> {
        View {
            prefix: self.prefix,
            owned: self.flags & 1 != 0,
            nested: &self.nested,
            unverified: self.flags & 2 != 0,
            gated: self.flags & 4 != 0,
            served: &self.served,
        }
    }
}

/// Keys for the host to read in one pass: a byte saying whether every one
/// is ASCII, their count, each one's end as a `u32`, then their bytes.
fn lay_keys(reply: &mut Vec<u8>, keys: &[Vec<u8>]) {
    reply.push(u8::from(keys.iter().all(|key| key.is_ascii())));
    reply.extend_from_slice(&u32::try_from(keys.len()).unwrap_or(u32::MAX).to_le_bytes());
    let mut end = 0usize;
    for key in keys {
        end += key.len();
        reply.extend_from_slice(&u32::try_from(end).unwrap_or(u32::MAX).to_le_bytes());
    }
    for key in keys {
        reply.extend_from_slice(key);
    }
}

#[allow(clippy::cast_precision_loss)]
fn lay_ask(reply: &mut Vec<u8>, folder: &[u8], version: Option<&[u8]>, stamp: u64) {
    reply.push(3);
    lay_text(reply, Some(folder));
    lay_text(reply, version);
    reply.extend_from_slice(&(stamp as f64).to_le_bytes());
}

/// Run `answer` on store `handle` with a cleared reply: the reply's length,
/// -2 for no store `handle`.
fn reply_with(handle: u32, answer: impl FnOnce(&mut RAMIndex<u32>, &mut Vec<u8>)) -> i32 {
    STORES.with_borrow_mut(|stores| {
        let Some(store) = stores.held.get_mut(&handle) else {
            return -2;
        };
        REPLY.with_borrow_mut(|reply| {
            reply.clear();
            answer(store, reply);
            i32::try_from(reply.len()).unwrap_or(i32::MAX)
        })
    })
}

/// A stat store `handle`'s listings answer under a view's terms, from the
/// args buffer's first `len` bytes: the key, the terms and the time as an
/// `f64`. The reply at `mirage_rs_ram_index_reply`: a `Stored` tag byte,
/// then for a row its slot as a `u32`, for a gate question the folder and
/// the version. The reply's length; -1 for arguments that do not parse,
/// -2 for no store `handle`.
#[unsafe(no_mangle)]
pub extern "C" fn mirage_rs_ram_index_stat(handle: u32, len: usize) -> i32 {
    ARGS.with_borrow(|args| {
        let mut wire = Wire {
            bytes: &args[..len.min(args.len())],
        };
        let (Some(key), Some(terms), Some(now)) =
            (wire.text(), Terms::read(&mut wire), wire.float())
        else {
            return -1;
        };
        reply_with(handle, |store, reply| {
            match store.stored_stat(&terms.view(), key, now) {
                Stored::Pass => reply.push(0),
                Stored::Row(slot) => {
                    reply.push(1);
                    reply.extend_from_slice(&slot.to_le_bytes());
                }
                Stored::Absent => reply.push(2),
                Stored::Ask(folder, version, stamp) => {
                    lay_ask(reply, &folder, version.as_deref(), stamp)
                }
            }
        })
    })
}

/// A directory's listing under a view's terms, from the args buffer's
/// first `len` bytes: the key, a byte (1 for a glob word), the terms and
/// the time. The reply: a `Stored` tag byte, then for the listing its
/// children's keys as `lay_keys` writes them, for a gate question the
/// folder and the version. The reply's length; -1 and -2 as for
/// `mirage_rs_ram_index_stat`.
#[unsafe(no_mangle)]
pub extern "C" fn mirage_rs_ram_index_listing(handle: u32, len: usize) -> i32 {
    ARGS.with_borrow(|args| {
        let mut wire = Wire {
            bytes: &args[..len.min(args.len())],
        };
        let (Some(key), Some(glob), Some(terms), Some(now)) = (
            wire.text(),
            wire.byte(),
            Terms::read(&mut wire),
            wire.float(),
        ) else {
            return -1;
        };
        reply_with(handle, |store, reply| {
            match store.stored_listing(&terms.view(), key, glob != 0, now) {
                Ok(None) => reply.push(0),
                Ok(Some(children)) => {
                    reply.push(1);
                    lay_keys(reply, &children);
                }
                Err(Ask(folder, version, stamp)) => {
                    lay_ask(reply, &folder, version.as_deref(), stamp)
                }
            }
        })
    })
}

/// A folder's listing, from the args buffer's first `len` bytes: the key,
/// the child to narrow it to (missing for every child) and the time. The
/// reply: 0 for none held, 1 for one past its expiry, else 2, a byte of
/// flags (1 partial, 2 window), the version and the children's keys as
/// `lay_keys` writes them. The reply's length; -1 and -2 as for
/// `mirage_rs_ram_index_stat`.
#[unsafe(no_mangle)]
pub extern "C" fn mirage_rs_ram_index_list(handle: u32, len: usize) -> i32 {
    ARGS.with_borrow(|args| {
        let mut wire = Wire {
            bytes: &args[..len.min(args.len())],
        };
        let (Some(key), Some(child), Some(now)) = (wire.text(), wire.maybe_text(), wire.float())
        else {
            return -1;
        };
        reply_with(handle, |store, reply| {
            match store.list_dir(key, child, now) {
                Listed::Missing => reply.push(0),
                Listed::Expired => reply.push(1),
                Listed::Held {
                    children,
                    version,
                    partial,
                    window,
                    ..
                } => {
                    reply.push(2);
                    reply.push(u8::from(partial) | u8::from(window) << 1);
                    lay_text(reply, version.as_deref());
                    lay_keys(reply, &children);
                }
            }
        })
    })
}

/// The slot of each row a view owns among keys, from the args buffer's
/// first `len` bytes: the keys (a count, then each), the prefix, a byte
/// (1 owned) and the nested prefixes. The reply: a `u32` slot per key,
/// `u32::MAX` for none. The reply's length; -1 and -2 as for
/// `mirage_rs_ram_index_stat`.
#[unsafe(no_mangle)]
pub extern "C" fn mirage_rs_ram_index_rows(handle: u32, len: usize) -> i32 {
    ARGS.with_borrow(|args| {
        let mut wire = Wire {
            bytes: &args[..len.min(args.len())],
        };
        let Some(count) = wire.word() else {
            return -1;
        };
        let Some(keys) = (0..count).map(|_| wire.text()).collect::<Option<Vec<_>>>() else {
            return -1;
        };
        let (Some(prefix), Some(owned), Some(count)) =
            (wire.maybe_text(), wire.byte(), wire.word())
        else {
            return -1;
        };
        let Some(nested) = (0..count).map(|_| wire.text()).collect::<Option<Vec<_>>>() else {
            return -1;
        };
        let view = View {
            prefix,
            owned: owned != 0,
            nested: &nested,
            ..View::default()
        };
        reply_with(handle, |store, reply| {
            let mut slots = vec![u32::MAX; keys.len()];
            for (at, slot) in store.stored_rows(&view, &keys) {
                slots[at] = *slot;
            }
            for slot in slots {
                reply.extend_from_slice(&slot.to_le_bytes());
            }
        })
    })
}
