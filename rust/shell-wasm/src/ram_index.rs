use std::cell::RefCell;
use std::collections::HashMap;

use mirage_rs::cache::index::ram::{Listed, RAMIndex};
use mirage_rs::cache::index::view::{Ask, Stored, Tree, View};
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
            let rows = args.maybe()?.map(|item| one(item, Args::int)).transpose()?;
            stores.next = stores.next.wrapping_add(1).max(1);
            while stores.held.contains_key(&stores.next) {
                stores.next = stores.next.wrapping_add(1).max(1);
            }
            let mut store = RAMIndex::new(ttl);
            store.set_limit(rows.and_then(|rows| usize::try_from(rows).ok()));
            stores.held.insert(stores.next, store);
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
        "refill_token" => Item::int(store.refill_token()),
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
            Item::Nil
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
fn lay_keys<'a>(reply: &mut Vec<u8>, keys: impl ExactSizeIterator<Item = &'a [u8]> + Clone) {
    reply.push(u8::from(keys.clone().all(<[u8]>::is_ascii)));
    reply.extend_from_slice(&u32::try_from(keys.len()).unwrap_or(u32::MAX).to_le_bytes());
    let mut end = 0usize;
    for key in keys.clone() {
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
/// the time and the last stamp decoded by the host. A listing answers
/// with its stamp and, unless unchanged, its keys. Zero never reuses a
/// previous answer. The reply's length; -1 and -2 as for
/// `mirage_rs_ram_index_stat`.
#[unsafe(no_mangle)]
pub extern "C" fn mirage_rs_ram_index_listing(handle: u32, len: usize) -> i32 {
    ARGS.with_borrow(|args| {
        let mut wire = Wire {
            bytes: &args[..len.min(args.len())],
        };
        let (Some(key), Some(glob), Some(terms), Some(now), Some(last)) = (
            wire.text(),
            wire.byte(),
            Terms::read(&mut wire),
            wire.float(),
            wire.take(8),
        ) else {
            return -1;
        };
        reply_with(handle, |store, reply| {
            let view = terms.view();
            // Only an unfiltered listing is completely identified by its
            // stamp. Probe without materializing the children on a hit.
            let mut stamp = 0u64;
            if view.nested.is_empty()
                && !view.gated
                && !view.unverified
                && view.owns(key)
                && let Listed::Held {
                    stamp: held,
                    partial: false,
                    window,
                    ..
                } = store.list_dir(key, Some(b""), now)
                && (glob == 0 || !window)
            {
                stamp = held;
                if stamp != 0 && stamp.to_le_bytes() == last {
                    reply.push(1);
                    reply.extend_from_slice(last);
                    return;
                }
            }
            match store.stored_listing(&view, key, glob != 0, now) {
                Ok(None) => reply.push(0),
                Ok(Some(children)) => {
                    reply.push(1);
                    reply.extend_from_slice(&stamp.to_le_bytes());
                    lay_keys(reply, children.iter().map(Vec::as_slice));
                }
                Err(Ask(folder, version, stamp)) => {
                    lay_ask(reply, &folder, version.as_deref(), stamp)
                }
            }
        })
    })
}

/// A stat request followed by a row limit (u32::MAX for unlimited) and a level-only flag.
/// An oversized tree answers with tag 4. A complete tree answers with the relative
/// keys in listing format followed by one host row slot per key.
#[unsafe(no_mangle)]
pub extern "C" fn mirage_rs_ram_index_tree(handle: u32, len: usize) -> i32 {
    ARGS.with_borrow(|args| {
        let mut wire = Wire {
            bytes: &args[..len.min(args.len())],
        };
        let (Some(key), Some(terms), Some(now), Some(cap), Some(level)) = (
            wire.text(),
            Terms::read(&mut wire),
            wire.float(),
            wire.word(),
            wire.byte(),
        ) else {
            return -1;
        };
        let limit = (cap != u32::MAX).then_some(cap as usize);
        reply_with(handle, |store, reply| {
            let answer = if level != 0 {
                Ok(store.stored_level(&terms.view(), key, now, cap as usize))
            } else {
                store.stored_tree(&terms.view(), key, now, limit)
            };
            match answer {
                Ok(Tree::Missing) => reply.push(0),
                Ok(Tree::Over) => reply.push(4),
                Ok(Tree::Rows(rows)) => {
                    reply.push(1);
                    let start = if key == b"/" { 1 } else { key.len() + 1 };
                    lay_keys(reply, rows.iter().map(|(path, _)| &path[start..]));
                    for (_, slot) in rows {
                        reply.extend_from_slice(&slot.to_le_bytes());
                    }
                }
                Err(Ask(folder, version, stamp)) => {
                    lay_ask(reply, &folder, version.as_deref(), stamp)
                }
            }
        })
    })
}

/// Observe all the paths a batch read found. Borrow each key directly
/// from the argument buffer. The one-byte answer says whether any listing expired.
#[unsafe(no_mangle)]
pub extern "C" fn mirage_rs_ram_index_observe(handle: u32, len: usize) -> i32 {
    ARGS.with_borrow(|args| {
        let mut wire = Wire {
            bytes: &args[..len.min(args.len())],
        };
        let (Some(now), Some(count)) = (wire.float(), wire.word()) else {
            return -1;
        };
        let Some(paths) = (0..count).map(|_| wire.text()).collect::<Option<Vec<_>>>() else {
            return -1;
        };
        reply_with(handle, |store, reply| {
            reply.push(u8::from(store.invalidate_missing(&paths, now)));
        })
    })
}

/// Set a listing directly from the host buffer. Borrow the names until
/// the store packs them together, and send released slots back as words.
#[unsafe(no_mangle)]
pub extern "C" fn mirage_rs_ram_index_set_dir(handle: u32, len: usize) -> i32 {
    ARGS.with_borrow(|args| {
        let mut wire = Wire {
            bytes: &args[..len.min(args.len())],
        };
        let (
            Some(key),
            Some(flags),
            Some(expiry),
            Some(now),
            Some(version),
            Some(refill),
            Some(count),
        ) = (
            wire.text(),
            wire.byte(),
            wire.float(),
            wire.float(),
            wire.maybe_text(),
            wire.maybe_text(),
            wire.word(),
        )
        else {
            return -1;
        };
        let Some(excluded) = (0..count).map(|_| wire.text()).collect::<Option<Vec<_>>>() else {
            return -1;
        };
        let Some(count) = wire.word() else { return -1 };
        let Some(rows) = (0..count)
            .map(|_| Some((wire.text()?, wire.word()?, wire.byte()? != 0)))
            .collect::<Option<Vec<_>>>()
        else {
            return -1;
        };
        reply_with(handle, |store, reply| {
            let gone = store.set_dir(
                key,
                rows,
                (flags & 1 != 0).then_some(expiry),
                flags & 2 != 0,
                flags & 4 != 0,
                &excluded,
                version,
                refill,
                now,
            );
            reply.extend_from_slice(
                &u32::try_from(store.released.len())
                    .unwrap_or(u32::MAX)
                    .to_le_bytes(),
            );
            for slot in store.released.drain(..) {
                reply.extend_from_slice(&slot.to_le_bytes());
            }
            match gone {
                None => reply.push(0),
                Some(entries) => {
                    reply.push(1);
                    lay_keys(reply, entries.iter().map(|entry| entry.path.as_slice()));
                    reply.extend(entries.iter().map(|entry| u8::from(entry.folder)));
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
                    lay_keys(reply, children.iter().map(Vec::as_slice));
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
