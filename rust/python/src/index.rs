use std::borrow::Cow;

use pyo3::prelude::*;
use pyo3::types::{PyDict, PyList, PyTuple};
use streams::cache::index::ram::{Listed, RAMIndex as Inner};
use streams::cache::index::view::{Ask, Stored, Tree, View};

use crate::text::{from_utf8, maybe_text, texts_of, utf8_of};

/// A row the host keeps, and whether it is a directory.
type Held = (Py<PyAny>, bool);

const PASS: u8 = 0;
const ROW: u8 = 1;
const ABSENT: u8 = 2;
const ASK: u8 = 3;
const OVER: u8 = 4;

fn keys_py<'py>(py: Python<'py>, keys: &[Vec<u8>]) -> PyResult<Bound<'py, PyList>> {
    let list = PyList::empty(py);
    for key in keys {
        list.append(from_utf8(py, key)?)?;
    }
    Ok(list)
}

fn ask_py<'py>(
    py: Python<'py>,
    folder: &[u8],
    version: Option<&[u8]>,
    stamp: u64,
) -> PyResult<Bound<'py, PyAny>> {
    Ok(PyTuple::new(
        py,
        [
            from_utf8(py, folder)?,
            maybe_text(py, version)?,
            stamp.into_pyobject(py)?.into_any(),
        ],
    )?
    .into_any())
}

/// A mount view's terms as the host hands them: the prefix (None for a
/// raw store), whether it still owns it, the nested mounts' prefixes,
/// whether the store is unverified, whether a gate is asked, what the
/// reader is served from (`View::since`), and the gate's answers so far.
struct Terms<'a> {
    prefix: Option<Cow<'a, [u8]>>,
    owned: bool,
    nested: Vec<Vec<u8>>,
    unverified: bool,
    gated: bool,
    since: u64,
    served: Vec<(Cow<'a, [u8]>, u64, bool)>,
}

impl<'a> Terms<'a> {
    fn of(
        prefix: &'a Bound<'_, PyAny>,
        owned: bool,
        nested: &'a Bound<'_, PyAny>,
        unverified: bool,
        gated: bool,
        since: u64,
        served: &'a Bound<'_, PyAny>,
    ) -> PyResult<Self> {
        let prefix = if prefix.is_none() {
            None
        } else {
            Some(utf8_of(prefix)?)
        };
        let mut answers = Vec::new();
        for pair in served.try_iter()? {
            let (folder, stamp, serves): (Bound<'_, PyAny>, u64, bool) = pair?.extract()?;
            answers.push((Cow::Owned(utf8_of(&folder)?.into_owned()), stamp, serves));
        }
        Ok(Self {
            prefix,
            owned,
            nested: texts_of(nested)?,
            unverified,
            gated,
            since,
            served: answers,
        })
    }
}

/// The in-memory index mirage-rs keeps (`RAMIndex` in mirage-rs), its rows
/// the host's own objects, asked by `RAMIndexCacheStore`.
#[pyclass(module = "mirage._rs")]
pub(crate) struct RAMIndex {
    inner: Inner<Py<PyAny>>,
    directory: Py<PyAny>,
}

impl RAMIndex {
    fn dir(&self, row: &Bound<'_, PyAny>) -> PyResult<bool> {
        Ok(row.getattr("type")?.is(self.directory.bind(row.py())))
    }

    /// Each `(name, row)` pair's name, and its row with whether it is a
    /// directory.
    fn rows(&self, entries: &Bound<'_, PyAny>) -> PyResult<(Vec<Vec<u8>>, Vec<Held>)> {
        let mut names = Vec::new();
        let mut rows = Vec::new();
        for pair in entries.try_iter()? {
            let (name, row): (Bound<'_, PyAny>, Bound<'_, PyAny>) = pair?.extract()?;
            rows.push((row.clone().unbind(), self.dir(&row)?));
            names.push(utf8_of(&name)?.into_owned());
        }
        Ok((names, rows))
    }

    fn settle(&mut self) {
        self.inner.released.clear();
    }

    fn view<'t>(
        terms: &'t Terms<'_>,
        nested: &'t [&'t [u8]],
        served: &'t [(&'t [u8], u64, bool)],
    ) -> View<'t> {
        View {
            prefix: terms.prefix.as_deref(),
            owned: terms.owned,
            nested,
            unverified: terms.unverified,
            gated: terms.gated,
            served,
            since: terms.since,
        }
    }
}

#[pymethods]
impl RAMIndex {
    /// Args: `ttl`, the seconds a listing lives when its writer names no
    /// expiry; `directory`, the row type that marks a directory; `rows`,
    /// the most rows held before a write sheds the folders used longest
    /// ago, None for no bound.
    #[new]
    #[pyo3(signature = (ttl, directory, rows=None))]
    fn new(ttl: f64, directory: Py<PyAny>, rows: Option<usize>) -> Self {
        let mut inner = Inner::new(ttl);
        inner.set_limit(rows);
        Self { inner, directory }
    }

    #[getter]
    fn ttl(&self) -> f64 {
        self.inner.ttl()
    }

    /// Merge a snapshot: `entries` a dict of rows by path, `children` a
    /// dict of each listed folder's children.
    fn seed(
        &mut self,
        entries: &Bound<'_, PyDict>,
        children: &Bound<'_, PyDict>,
        expires_at: f64,
        version: Option<&Bound<'_, PyAny>>,
    ) -> PyResult<()> {
        let (names, rows) = self.rows(&entries.items().into_any())?;
        let mut folders = Vec::new();
        let mut kids = Vec::new();
        for (folder, keys) in children.iter() {
            folders.push(utf8_of(&folder)?.into_owned());
            kids.push(texts_of(&keys)?);
        }
        let version = version.map(utf8_of).transpose()?;
        let entries = names
            .iter()
            .zip(rows)
            .map(|(name, (row, dir))| (&name[..], row, dir))
            .collect();
        let children = folders
            .iter()
            .zip(&kids)
            .map(|(folder, keys)| (&folder[..], keys.iter().map(|key| &key[..]).collect()))
            .collect();
        self.inner
            .seed(entries, children, expires_at, version.as_deref());
        self.settle();
        Ok(())
    }

    fn get<'py>(&self, py: Python<'py>, key: &Bound<'py, PyAny>) -> PyResult<Option<Py<PyAny>>> {
        Ok(self
            .inner
            .get(&utf8_of(key)?)
            .map(|row| row.row.clone_ref(py)))
    }

    /// Every row, as a dict by path.
    fn entries<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, PyDict>> {
        let out = PyDict::new(py);
        for (key, row) in self.inner.entries() {
            out.set_item(from_utf8(py, key)?, row.row.bind(py))?;
        }
        Ok(out)
    }

    fn put(&mut self, key: &Bound<'_, PyAny>, row: &Bound<'_, PyAny>) -> PyResult<()> {
        let dir = self.dir(row)?;
        self.inner.put(&utf8_of(key)?, row.clone().unbind(), dir);
        self.settle();
        Ok(())
    }

    fn add_entry(
        &mut self,
        key: &Bound<'_, PyAny>,
        row: &Bound<'_, PyAny>,
        expired_at: Option<f64>,
        now: f64,
        since: u64,
    ) -> PyResult<()> {
        let dir = self.dir(row)?;
        self.inner.add_entry(
            &utf8_of(key)?,
            row.clone().unbind(),
            dir,
            expired_at,
            now,
            since,
        );
        self.settle();
        Ok(())
    }

    /// Replace a row that is there: False when none is.
    fn replace(&mut self, key: &Bound<'_, PyAny>, row: &Bound<'_, PyAny>) -> PyResult<bool> {
        let dir = self.dir(row)?;
        let replaced = self
            .inner
            .replace(&utf8_of(key)?, row.clone().unbind(), dir);
        self.settle();
        Ok(replaced)
    }

    /// A folder's listing: `(0, ...)` for none held, `(1, ...)` for one
    /// past its expiry, else `(2, children, version, partial, window)`.
    fn list_dir<'py>(
        &mut self,
        py: Python<'py>,
        key: &Bound<'py, PyAny>,
        child: Option<&Bound<'py, PyAny>>,
        now: f64,
        since: u64,
    ) -> PyResult<Bound<'py, PyTuple>> {
        let child = child.map(utf8_of).transpose()?;
        let listed = self
            .inner
            .list_dir(&utf8_of(key)?, child.as_deref(), now, since);
        let (status, children, version, partial, window) = match listed {
            Listed::Missing => (0u8, None, None, false, false),
            Listed::Expired => (1, None, None, false, false),
            Listed::Held {
                children,
                version,
                partial,
                window,
                ..
            } => (2, Some(children), version, partial, window),
        };
        let children = match children {
            Some(children) => keys_py(py, &children)?.into_any(),
            None => py.None().into_bound(py),
        };
        (
            status,
            children,
            maybe_text(py, version.as_deref())?,
            partial,
            window,
        )
            .into_pyobject(py)
    }

    /// The one listing write: the children a complete listing no longer
    /// names as `(path, folder)` pairs, None for a retired `refill` token.
    #[allow(clippy::too_many_arguments)]
    #[pyo3(signature = (key, entries, expired_at, partial, evict, excluded, version, refill, now))]
    fn set_dir<'py>(
        &mut self,
        py: Python<'py>,
        key: &Bound<'py, PyAny>,
        entries: &Bound<'py, PyAny>,
        expired_at: Option<f64>,
        partial: bool,
        evict: bool,
        excluded: &Bound<'py, PyAny>,
        version: Option<&Bound<'py, PyAny>>,
        refill: Option<&Bound<'py, PyAny>>,
        now: f64,
    ) -> PyResult<Option<Bound<'py, PyList>>> {
        let (names, rows) = self.rows(entries)?;
        let excluded = texts_of(excluded)?;
        let excluded: Vec<&[u8]> = excluded.iter().map(|text| &text[..]).collect();
        let version = version.map(utf8_of).transpose()?;
        let refill = refill.map(utf8_of).transpose()?;
        let rows = names
            .iter()
            .zip(rows)
            .map(|(name, (row, dir))| (&name[..], row, dir))
            .collect();
        let gone = self.inner.set_dir(
            &utf8_of(key)?,
            rows,
            expired_at,
            partial,
            evict,
            &excluded,
            version.as_deref(),
            refill.as_deref(),
            now,
        );
        self.settle();
        let Some(gone) = gone else {
            return Ok(None);
        };
        let out = PyList::empty(py);
        for evicted in gone {
            out.append((from_utf8(py, &evicted.path)?, evicted.folder))?;
        }
        Ok(Some(out))
    }

    fn refill_token(&self) -> u64 {
        self.inner.refill_token()
    }

    /// Outdate every listing fetched so far: the `since` a later reader
    /// asks with.
    fn outdate(&mut self) -> u64 {
        self.inner.outdate()
    }

    fn invalidate_missing(&mut self, paths: &Bound<'_, PyAny>, now: f64) -> PyResult<bool> {
        let paths = texts_of(paths)?;
        let paths: Vec<&[u8]> = paths.iter().map(|path| &path[..]).collect();
        Ok(self.inner.invalidate_missing(&paths, now))
    }

    fn invalidate_entry(&mut self, key: &Bound<'_, PyAny>) -> PyResult<()> {
        self.inner.invalidate_entry(&utf8_of(key)?);
        self.settle();
        Ok(())
    }

    fn invalidate_dir(&mut self, key: &Bound<'_, PyAny>) -> PyResult<()> {
        self.inner.invalidate_dir(&utf8_of(key)?);
        self.settle();
        Ok(())
    }

    fn invalidate_prefix(
        &mut self,
        key: &Bound<'_, PyAny>,
        excluded: &Bound<'_, PyAny>,
        remember: bool,
    ) -> PyResult<()> {
        let excluded = texts_of(excluded)?;
        let excluded: Vec<&[u8]> = excluded.iter().map(|text| &text[..]).collect();
        self.inner
            .invalidate_prefix(&utf8_of(key)?, &excluded, remember);
        self.settle();
        Ok(())
    }

    fn holds_subtree(&self, key: &Bound<'_, PyAny>) -> PyResult<bool> {
        Ok(self.inner.holds_subtree(&utf8_of(key)?))
    }

    fn invalidate(&mut self, now: f64) {
        self.inner.invalidate(now);
    }

    fn clear(&mut self) {
        self.inner.clear();
    }

    /// A stat the stored listings answer under a view's terms: `(0, None)`
    /// for none, `(1, row)`, `(2, None)` for an absence a complete listing
    /// proves, `(3, (folder, version))` for a gate question.
    #[allow(clippy::too_many_arguments)]
    fn stored_stat<'py>(
        &mut self,
        py: Python<'py>,
        key: &Bound<'py, PyAny>,
        prefix: &Bound<'py, PyAny>,
        owned: bool,
        nested: &Bound<'py, PyAny>,
        unverified: bool,
        gated: bool,
        since: u64,
        served: &Bound<'py, PyAny>,
        now: f64,
    ) -> PyResult<(u8, Bound<'py, PyAny>)> {
        let terms = Terms::of(prefix, owned, nested, unverified, gated, since, served)?;
        let nested: Vec<&[u8]> = terms.nested.iter().map(|text| &text[..]).collect();
        let served: Vec<(&[u8], u64, bool)> = terms
            .served
            .iter()
            .map(|(folder, stamp, serves)| (&folder[..], *stamp, *serves))
            .collect();
        let view = Self::view(&terms, &nested, &served);
        let none = py.None().into_bound(py);
        Ok(match self.inner.stored_stat(&view, &utf8_of(key)?, now) {
            Stored::Pass => (PASS, none),
            Stored::Row(row) => (ROW, row.bind(py).clone()),
            Stored::Absent => (ABSENT, none),
            Stored::Ask(folder, version, stamp) => {
                (ASK, ask_py(py, &folder, version.as_deref(), stamp)?)
            }
        })
    }

    /// The rows held at `keys` a mount's view owns, as a dict by key in
    /// the order of `keys`: the prefix (None for a raw store), whether the
    /// mount still owns it, and the nested mounts' prefixes.
    fn get_many<'py>(
        &self,
        py: Python<'py>,
        keys: &Bound<'py, PyList>,
        prefix: &Bound<'py, PyAny>,
        owned: bool,
        nested: &Bound<'py, PyAny>,
    ) -> PyResult<Bound<'py, PyDict>> {
        let prefix = if prefix.is_none() {
            None
        } else {
            Some(utf8_of(prefix)?.into_owned())
        };
        let nested = texts_of(nested)?;
        let nested: Vec<&[u8]> = nested.iter().map(|text| &text[..]).collect();
        let view = View {
            prefix: prefix.as_deref(),
            owned,
            nested: &nested,
            ..View::default()
        };
        let out = PyDict::new(py);
        for key in keys.iter() {
            let text = utf8_of(&key)?;
            if !view.owns(&text) {
                continue;
            }
            if let Some(row) = self.inner.get(&text) {
                out.set_item(&key, row.row.bind(py))?;
            }
        }
        Ok(out)
    }

    /// A directory's listing under a view's terms: `(0, None)` for none
    /// held, `(1, children)`, `(3, (folder, version))` for a gate question.
    #[allow(clippy::too_many_arguments)]
    fn stored_listing<'py>(
        &mut self,
        py: Python<'py>,
        key: &Bound<'py, PyAny>,
        glob: bool,
        prefix: &Bound<'py, PyAny>,
        owned: bool,
        nested: &Bound<'py, PyAny>,
        unverified: bool,
        gated: bool,
        since: u64,
        served: &Bound<'py, PyAny>,
        now: f64,
    ) -> PyResult<(u8, Bound<'py, PyAny>)> {
        let terms = Terms::of(prefix, owned, nested, unverified, gated, since, served)?;
        let nested: Vec<&[u8]> = terms.nested.iter().map(|text| &text[..]).collect();
        let served: Vec<(&[u8], u64, bool)> = terms
            .served
            .iter()
            .map(|(folder, stamp, serves)| (&folder[..], *stamp, *serves))
            .collect();
        let view = Self::view(&terms, &nested, &served);
        Ok(
            match self.inner.stored_listing(&view, &utf8_of(key)?, glob, now) {
                Ok(None) => (PASS, py.None().into_bound(py)),
                Ok(Some(children)) => (ROW, keys_py(py, &children)?.into_any()),
                Err(Ask(folder, version, stamp)) => {
                    (ASK, ask_py(py, &folder, version.as_deref(), stamp)?)
                }
            },
        )
    }

    /// Every entry below a directory under a view's terms: `(0, None)`
    /// while a listing is missing, `(1, rows)` as a dict by the path below
    /// the directory, `(3, (folder, version, stamp))` for a gate question,
    /// `(4, None)` when a level read is needed to stay within the limit.
    #[allow(clippy::too_many_arguments)]
    #[pyo3(signature = (key, prefix, owned, nested, unverified, gated, since, served, now, limit=None, level=false))]
    fn stored_tree<'py>(
        &mut self,
        py: Python<'py>,
        key: &Bound<'py, PyAny>,
        prefix: &Bound<'py, PyAny>,
        owned: bool,
        nested: &Bound<'py, PyAny>,
        unverified: bool,
        gated: bool,
        since: u64,
        served: &Bound<'py, PyAny>,
        now: f64,
        limit: Option<usize>,
        level: bool,
    ) -> PyResult<(u8, Bound<'py, PyAny>)> {
        let terms = Terms::of(prefix, owned, nested, unverified, gated, since, served)?;
        let nested: Vec<&[u8]> = terms.nested.iter().map(|text| &text[..]).collect();
        let served: Vec<(&[u8], u64, bool)> = terms
            .served
            .iter()
            .map(|(folder, stamp, serves)| (&folder[..], *stamp, *serves))
            .collect();
        let view = Self::view(&terms, &nested, &served);
        let key = utf8_of(key)?;
        let base = if &key[..] == b"/" { 0 } else { key.len() };
        let answer = if level {
            Ok(self
                .inner
                .stored_level(&view, &key, now, limit.unwrap_or(usize::MAX)))
        } else {
            self.inner.stored_tree(&view, &key, now, limit)
        };
        Ok(match answer {
            Ok(Tree::Missing) => (PASS, py.None().into_bound(py)),
            Ok(Tree::Over) => (OVER, py.None().into_bound(py)),
            Ok(Tree::Rows(rows)) => {
                let out = PyDict::new(py);
                for (child, row) in rows {
                    out.set_item(from_utf8(py, &child[base + 1..])?, row.bind(py))?;
                }
                (ROW, out.into_any())
            }
            Err(Ask(folder, version, stamp)) => {
                (ASK, ask_py(py, &folder, version.as_deref(), stamp)?)
            }
        })
    }
}
