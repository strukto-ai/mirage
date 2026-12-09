use std::collections::HashSet;

use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict, PyInt, PyIterator, PyList, PyTuple};
use streams::workspace::dispatcher::{
    self, Checked, Entry, Errno, Event, Held, Op, PathSpec, StatAnswer, Subject, Walk, Which,
};
use streams::workspace::mount::namespace::{Change, Namespace as Inner, NodeMeta, Owner, Patch};

use crate::text::{from_utf8, utf8_of};

/// An owner or group: a number as its id, refused past what an `i64`
/// holds, or a name.
fn owner_of(value: &Bound<'_, PyAny>) -> PyResult<Option<Owner>> {
    if value.is_none() {
        return Ok(None);
    }
    if value.is_instance_of::<PyInt>() {
        return Ok(Some(Owner::Id(value.extract::<i64>()?)));
    }
    Ok(Some(Owner::Name(utf8_of(value)?.into_owned())))
}

fn owner_py<'py>(py: Python<'py>, owner: &Option<Owner>) -> PyResult<Bound<'py, PyAny>> {
    match owner {
        None => Ok(py.None().into_bound(py)),
        Some(Owner::Id(id)) => Ok(id.into_pyobject(py)?.into_any()),
        Some(Owner::Name(name)) => from_utf8(py, name),
    }
}

fn texts_of(values: &Bound<'_, PyAny>) -> PyResult<Vec<Vec<u8>>> {
    values
        .try_iter()?
        .map(|value| Ok(utf8_of(&value?)?.into_owned()))
        .collect()
}

fn maybe_text<'py>(py: Python<'py>, value: Option<&[u8]>) -> PyResult<Bound<'py, PyAny>> {
    match value {
        Some(value) => from_utf8(py, value),
        None => Ok(py.None().into_bound(py)),
    }
}

/// A node from its row: `(target, mtime, mode, uid, gid, atime,
/// observed_mtime, xattrs)`, the xattrs a list of `(name, value)`.
fn meta_of(row: &Bound<'_, PyAny>) -> PyResult<NodeMeta> {
    let row = row.cast::<PyTuple>()?;
    let text = |at: usize| -> PyResult<Option<Vec<u8>>> {
        let item = row.get_item(at)?;
        if item.is_none() {
            Ok(None)
        } else {
            Ok(Some(utf8_of(&item)?.into_owned()))
        }
    };
    let xattrs = row
        .get_item(7)?
        .try_iter()?
        .map(|pair| {
            let (name, value): (Bound<'_, PyAny>, Vec<u8>) = pair?.extract()?;
            Ok((utf8_of(&name)?.into_owned(), value))
        })
        .collect::<PyResult<Vec<_>>>()?;
    Ok(NodeMeta {
        target: text(0)?,
        mtime: row.get_item(1)?.extract()?,
        mode: row.get_item(2)?.extract()?,
        uid: owner_of(&row.get_item(3)?)?,
        gid: owner_of(&row.get_item(4)?)?,
        atime: text(5)?,
        observed_mtime: row.get_item(6)?.extract()?,
        xattrs,
    })
}

/// A node as its row, the inverse of `meta_of`.
fn row_of<'py>(py: Python<'py>, meta: &NodeMeta) -> PyResult<Bound<'py, PyTuple>> {
    row_with(py, maybe_text(py, meta.target.as_deref())?, meta)
}

/// A node as its row, `target` the string standing for its target.
fn row_with<'py>(
    py: Python<'py>,
    target: Bound<'py, PyAny>,
    meta: &NodeMeta,
) -> PyResult<Bound<'py, PyTuple>> {
    let xattrs = PyList::empty(py);
    for (name, value) in &meta.xattrs {
        xattrs.append((from_utf8(py, name)?, PyBytes::new(py, value)))?;
    }
    PyTuple::new(
        py,
        [
            target,
            meta.mtime.into_pyobject(py)?.into_any(),
            meta.mode.into_pyobject(py)?.into_any(),
            owner_py(py, &meta.uid)?,
            owner_py(py, &meta.gid)?,
            maybe_text(py, meta.atime.as_deref())?,
            meta.observed_mtime.into_pyobject(py)?.into_any(),
            xattrs.into_any(),
        ],
    )
}

/// A change as `(changed, row)`: unchanged, deleted (no row), or stored.
fn change_of<'py>(
    py: Python<'py>,
    change: Change,
) -> PyResult<(bool, Option<Bound<'py, PyTuple>>)> {
    Ok(match change {
        Change::Unchanged => (false, None),
        Change::Deleted => (true, None),
        Change::Stored(meta) => (true, Some(row_of(py, &meta)?)),
    })
}

fn paths_py<'py>(py: Python<'py>, paths: &[impl AsRef<[u8]>]) -> PyResult<Bound<'py, PyList>> {
    let list = PyList::empty(py);
    for path in paths {
        list.append(from_utf8(py, path.as_ref())?)?;
    }
    Ok(list)
}

/// A path operand's spellings, owned: `(path, raw, dotted, walk_error)`.
struct Spelled {
    path: Vec<u8>,
    raw: Vec<u8>,
    dotted: Option<Vec<u8>>,
    walk_error: bool,
}

impl Spelled {
    fn of(item: &Bound<'_, PyAny>) -> PyResult<Self> {
        let (path, raw, dotted, walk_error): (
            Bound<'_, PyAny>,
            Bound<'_, PyAny>,
            Bound<'_, PyAny>,
            bool,
        ) = item.extract()?;
        Ok(Self {
            path: utf8_of(&path)?.into_owned(),
            raw: utf8_of(&raw)?.into_owned(),
            dotted: if dotted.is_none() {
                None
            } else {
                Some(utf8_of(&dotted)?.into_owned())
            },
            walk_error,
        })
    }

    fn spec(&self) -> PathSpec<'_> {
        PathSpec {
            path: &self.path,
            raw: &self.raw,
            dotted: self.dotted.as_deref(),
            walk_error: self.walk_error,
        }
    }
}

/// An op's arguments, owned, for the walk to borrow.
struct Args {
    classes: u32,
    path: Spelled,
    dst: Option<Spelled>,
    operands: Vec<Spelled>,
    nofollow: bool,
}

impl Args {
    fn of(
        classes: u32,
        path: &Bound<'_, PyAny>,
        dst: &Bound<'_, PyAny>,
        operands: &Bound<'_, PyAny>,
        nofollow: bool,
    ) -> PyResult<Self> {
        Ok(Self {
            classes,
            path: Spelled::of(path)?,
            dst: if dst.is_none() {
                None
            } else {
                Some(Spelled::of(dst)?)
            },
            operands: operands
                .try_iter()?
                .map(|item| Spelled::of(&item?))
                .collect::<PyResult<_>>()?,
            nofollow,
        })
    }

    fn op(&self) -> Op<'_> {
        Op {
            classes: self.classes,
            path: self.path.spec(),
            dst: self.dst.as_ref().map(Spelled::spec),
            operands: self.operands.iter().map(Spelled::spec).collect(),
            nofollow: self.nofollow,
        }
    }
}

fn probes_of(probed: &Bound<'_, PyAny>) -> PyResult<Vec<(Vec<u8>, bool, bool)>> {
    probed
        .try_iter()?
        .map(|item| {
            let (path, exists, is_dir): (Bound<'_, PyAny>, bool, bool) = item?.extract()?;
            Ok((utf8_of(&path)?.into_owned(), exists, is_dir))
        })
        .collect()
}

fn visibility(vis: Option<&[u8]>) -> PyResult<Option<std::rc::Rc<dispatcher::VisibilityMatcher>>> {
    vis.map(|config| {
        dispatcher::matcher(config)
            .map_err(|err| pyo3::exceptions::PyValueError::new_err(err.message))
    })
    .transpose()
}

fn which_py(which: Which) -> i64 {
    match which {
        Which::Path => -1,
        Which::Dst => -2,
        Which::Operand(at) => i64::try_from(at).unwrap_or(i64::MAX),
    }
}

fn errno_py(errno: Errno) -> u8 {
    match errno {
        Errno::Enoent => 0,
        Errno::Eacces => 1,
        Errno::Eisdir => 2,
        Errno::Enotdir => 3,
        Errno::Einval => 4,
        Errno::Eexist => 5,
        Errno::Eloop => 6,
        Errno::DotEnoent => 7,
        Errno::DotEnotdir => 8,
        Errno::Walk => 9,
    }
}

fn subject_py<'py>(py: Python<'py>, subject: &Subject) -> PyResult<Bound<'py, PyTuple>> {
    match subject {
        Subject::Typed(which) => (0, which_py(*which)).into_pyobject(py),
        Subject::Walked(which) => (1, which_py(*which)).into_pyobject(py),
        Subject::Followed(which) => (2, which_py(*which)).into_pyobject(py),
        Subject::Text(text) => (3, from_utf8(py, text)?).into_pyobject(py),
    }
}

/// The walk's events as tuples, each led by its tag.
fn events_py<'py>(py: Python<'py>, events: &[Event]) -> PyResult<Bound<'py, PyList>> {
    let list = PyList::empty(py);
    for event in events {
        let item = match event {
            Event::Probe(path, kept) => (0, from_utf8(py, path)?, *kept).into_pyobject(py)?,
            Event::Judge(subjects) => {
                let named = PyList::empty(py);
                for subject in subjects {
                    named.append(subject_py(py, subject)?)?;
                }
                (1, named).into_pyobject(py)?
            }
            Event::Refuse(errno, subject) => {
                (2, errno_py(*errno), subject_py(py, subject)?).into_pyobject(py)?
            }
            Event::Walked(which, text) => {
                (3, which_py(*which), from_utf8(py, text)?).into_pyobject(py)?
            }
            Event::KeepFollowing => (4,).into_pyobject(py)?,
            Event::NoFollow => (5,).into_pyobject(py)?,
            Event::Follow => (7,).into_pyobject(py)?,
            Event::FollowLater => (8,).into_pyobject(py)?,
            Event::Followed(which, text) => {
                (9, which_py(*which), from_utf8(py, text)?).into_pyobject(py)?
            }
            Event::Operands => (10,).into_pyobject(py)?,
        };
        list.append(item)?;
    }
    Ok(list)
}

/// What the namespace sets on a stat row, as the keywords a row is
/// replaced with: only the fields it sets, the modified time as epoch
/// seconds for the host to write as its stamp.
fn patch_py<'py>(py: Python<'py>, patch: &Patch) -> PyResult<Bound<'py, PyDict>> {
    let fields = PyDict::new(py);
    fields.set_item("dev", patch.dev)?;
    if let Some(name) = &patch.name {
        fields.set_item("name", from_utf8(py, name)?)?;
    }
    if let Some(mode) = patch.mode {
        fields.set_item("mode", mode)?;
    }
    if patch.uid.is_some() {
        fields.set_item("uid", owner_py(py, &patch.uid)?)?;
    }
    if patch.gid.is_some() {
        fields.set_item("gid", owner_py(py, &patch.gid)?)?;
    }
    if let Some(atime) = &patch.atime {
        fields.set_item("atime", from_utf8(py, atime)?)?;
    }
    if let Some(modified) = patch.modified {
        fields.set_item("modified", modified)?;
    }
    if let Some(nlink) = patch.nlink {
        fields.set_item("nlink", nlink)?;
    }
    Ok(fields)
}

/// What a store holds at a folder, from its code: 0 nothing, 1 a
/// directory, 2 something else, 3 not asked.
fn checked_of(code: u8) -> Checked {
    match code {
        0 => Checked::Missing,
        1 => Checked::Directory,
        2 => Checked::Other,
        _ => Checked::Unchecked,
    }
}

/// The node table mirage-rs keeps (`Namespace` in mirage-rs), asked by the
/// workspace's namespace, which keeps its store.
#[pyclass(module = "mirage._rs")]
pub(crate) struct Namespace(Inner);

#[pymethods]
impl Namespace {
    #[new]
    fn new() -> Self {
        Self(Inner::new())
    }

    fn load(&mut self, entries: &Bound<'_, PyAny>, bin_free: bool, now: f64) -> PyResult<()> {
        let entries = entries
            .try_iter()?
            .map(|pair| {
                let (path, row): (Bound<'_, PyAny>, Bound<'_, PyAny>) = pair?.extract()?;
                Ok((utf8_of(&path)?.into_owned(), meta_of(&row)?))
            })
            .collect::<PyResult<Vec<_>>>()?;
        self.0.load(entries, bin_free, now);
        Ok(())
    }

    fn mount_added(&mut self, prefix: &Bound<'_, PyAny>) -> PyResult<()> {
        self.0.mount_added(&utf8_of(prefix)?);
        Ok(())
    }

    fn __len__(&self) -> usize {
        self.0.len()
    }

    /// Take `prefixes` as the mount table, in the registry's order.
    fn set_mounts(&mut self, prefixes: &Bound<'_, PyAny>) -> PyResult<()> {
        let held = texts_of(prefixes)?;
        let slices: Vec<&[u8]> = held.iter().map(Vec::as_slice).collect();
        self.0.set_mounts(&slices);
        Ok(())
    }

    /// The device `path` is on; `hidden` names by place the mounts a
    /// callback keeps from the caller's session.
    fn device(&self, path: &Bound<'_, PyAny>, hidden: Vec<usize>) -> PyResult<u64> {
        Ok(dispatcher::device(&self.0, &hidden, &utf8_of(path)?))
    }

    /// The name and link count of the directory `path` stats as where it
    /// exists only as namespace structure, or None.
    fn namespace_stat<'py>(
        &self,
        py: Python<'py>,
        path: &Bound<'py, PyAny>,
        vis: Option<&[u8]>,
        hidden: Vec<usize>,
    ) -> PyResult<Option<(Bound<'py, PyAny>, u64)>> {
        let vis = visibility(vis)?;
        let prefixes = self.0.mount_prefixes(&hidden);
        streams::view::namespace_view::namespace_stat(
            vis.as_deref(),
            &prefixes,
            &self.0,
            &utf8_of(path)?,
        )
        .map(|(name, nlink)| Ok((from_utf8(py, &name)?, nlink)))
        .transpose()
    }

    /// The stat of `path` as the dispatcher answers it, from its store's
    /// row as `(directory, root, dated, nlink)`, None for a miss, and the
    /// codes of what the store holds at each folder asked so far: `(0,
    /// None)` for a miss that stands, `(1, names)` to ask the store about
    /// each name below the path, `(2, fields)` for a directory the
    /// namespace makes, `(3, fields)` for the row with `fields` set.
    #[allow(clippy::too_many_arguments)]
    fn stat_answer<'py>(
        &self,
        py: Python<'py>,
        path: &Bound<'py, PyAny>,
        vis: Option<&[u8]>,
        hidden: Vec<usize>,
        held: Option<(bool, bool, bool, Option<u64>)>,
        checked: Vec<u8>,
    ) -> PyResult<(u8, Bound<'py, PyAny>)> {
        let vis = visibility(vis)?;
        let held = held.map(|(directory, root, dated, nlink)| Held {
            directory,
            root,
            dated,
            nlink,
        });
        let checked: Vec<Checked> = checked.into_iter().map(checked_of).collect();
        let answer = dispatcher::stat_answer(
            &self.0,
            vis.as_deref(),
            &hidden,
            &utf8_of(path)?,
            held,
            &checked,
        );
        Ok(match answer {
            StatAnswer::Missing => (0, py.None().into_bound(py)),
            StatAnswer::Check(names) => (1, paths_py(py, &names)?.into_any()),
            StatAnswer::Made(patch) => (2, patch_py(py, &patch)?.into_any()),
            StatAnswer::Row(patch) => (3, patch_py(py, &patch)?.into_any()),
        })
    }

    /// What the dispatcher sets on each row of a subtree read of `path`,
    /// each entry given as `(rel, dated, nlink)`, as the fields of
    /// `stat_answer`.
    fn tree_answer<'py>(
        &self,
        py: Python<'py>,
        path: &Bound<'py, PyAny>,
        vis: Option<&[u8]>,
        hidden: Vec<usize>,
        entries: &Bound<'py, PyAny>,
    ) -> PyResult<Bound<'py, PyList>> {
        let vis = visibility(vis)?;
        let held = entries
            .try_iter()?
            .map(|item| {
                let (rel, dated, nlink): (Bound<'_, PyAny>, bool, Option<u64>) = item?.extract()?;
                Ok((utf8_of(&rel)?.into_owned(), dated, nlink))
            })
            .collect::<PyResult<Vec<_>>>()?;
        let entries: Vec<Entry<'_>> = held
            .iter()
            .map(|(rel, dated, nlink)| Entry {
                rel,
                dated: *dated,
                nlink: *nlink,
            })
            .collect();
        let patches =
            dispatcher::tree_answer(&self.0, vis.as_deref(), &hidden, &utf8_of(path)?, &entries);
        let list = PyList::empty(py);
        for patch in &patches {
            list.append(patch_py(py, patch)?)?;
        }
        Ok(list)
    }

    /// The walk of an op and, where it needs no probe, its follow, as event
    /// tuples; `vis` is the session's visibility in the policy stream's
    /// shape, None for none, and `probed` the probes asked, each as
    /// `(path, exists, is_dir)`.
    #[allow(clippy::too_many_arguments)]
    fn walk<'py>(
        &self,
        py: Python<'py>,
        classes: u32,
        path: &Bound<'py, PyAny>,
        dst: &Bound<'py, PyAny>,
        operands: &Bound<'py, PyAny>,
        nofollow: bool,
        vis: Option<&[u8]>,
        probed: &Bound<'py, PyAny>,
    ) -> PyResult<Bound<'py, PyList>> {
        let args = Args::of(classes, path, dst, operands, nofollow)?;
        let vis = visibility(vis)?;
        let events = dispatcher::walk(&self.0, vis.as_deref(), &args.op(), &probes_of(probed)?);
        events_py(py, &events)
    }

    /// The follow a walk left for later, from where the walk left the op:
    /// `walked` is `(path, dst, nofollow, no_follow)`, or None to walk the
    /// other path arguments alone.
    #[allow(clippy::too_many_arguments)]
    fn follow_later<'py>(
        &self,
        py: Python<'py>,
        classes: u32,
        path: &Bound<'py, PyAny>,
        dst: &Bound<'py, PyAny>,
        operands: &Bound<'py, PyAny>,
        walked: &Bound<'py, PyAny>,
        vis: Option<&[u8]>,
        probed: &Bound<'py, PyAny>,
    ) -> PyResult<Bound<'py, PyList>> {
        let args = Args::of(classes, path, dst, operands, false)?;
        let walk = if walked.is_none() {
            None
        } else {
            let (walked_path, walked_dst, nofollow, no_follow): (
                Bound<'py, PyAny>,
                Bound<'py, PyAny>,
                bool,
                bool,
            ) = walked.extract()?;
            Some(Walk {
                path: utf8_of(&walked_path)?.into_owned(),
                dst: if walked_dst.is_none() {
                    None
                } else {
                    Some(utf8_of(&walked_dst)?.into_owned())
                },
                nofollow,
                no_follow,
            })
        };
        let vis = visibility(vis)?;
        let events = dispatcher::follow(
            &self.0,
            vis.as_deref(),
            &args.op(),
            walk.as_ref(),
            &probes_of(probed)?,
        );
        events_py(py, &events)
    }

    fn __iter__<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, PyIterator>> {
        paths_py(py, &self.0.paths())?.try_iter()
    }

    fn stored_nodes<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, PyList>> {
        let list = PyList::empty(py);
        for (path, meta) in self.0.stored_nodes() {
            list.append((from_utf8(py, &path)?, row_of(py, &meta)?))?;
        }
        Ok(list)
    }

    fn symlink_targets<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, PyList>> {
        let list = PyList::empty(py);
        for (path, target) in self.0.symlink_targets() {
            list.append((from_utf8(py, path)?, from_utf8(py, target)?))?;
        }
        Ok(list)
    }

    /// A path's node as its row, or None, its extended attributes left
    /// out: `xattrs` reads them, and a stat never shows them.
    fn meta_for<'py>(
        &self,
        py: Python<'py>,
        path: &Bound<'py, PyAny>,
    ) -> PyResult<Option<Bound<'py, PyTuple>>> {
        self.0
            .node(&utf8_of(path)?)
            .map(|node| row_of(py, &node.stat()))
            .transpose()
    }

    /// Each path's node as its row, or None, in one call, its extended
    /// attributes left out as in `meta_for`.
    fn meta_for_each<'py>(
        &self,
        py: Python<'py>,
        paths: &Bound<'py, PyAny>,
    ) -> PyResult<Bound<'py, PyList>> {
        let list = PyList::empty(py);
        for path in paths.try_iter()? {
            match self.0.node(&utf8_of(&path?)?) {
                Some(node) => list.append(row_of(py, &node.stat())?)?,
                None => list.append(py.None())?,
            }
        }
        Ok(list)
    }

    fn symlink<'py>(
        &mut self,
        py: Python<'py>,
        link: &Bound<'py, PyAny>,
        target: &Bound<'py, PyAny>,
        mtime: f64,
    ) -> PyResult<Bound<'py, PyTuple>> {
        let meta = self.0.symlink(&utf8_of(link)?, &utf8_of(target)?, mtime);
        row_with(py, target.clone(), &meta)
    }

    #[allow(clippy::too_many_arguments)]
    fn set_attrs<'py>(
        &mut self,
        py: Python<'py>,
        path: &Bound<'py, PyAny>,
        mode: Option<i64>,
        uid: &Bound<'py, PyAny>,
        gid: &Bound<'py, PyAny>,
        atime: &Bound<'py, PyAny>,
        mtime: Option<f64>,
    ) -> PyResult<Bound<'py, PyTuple>> {
        let atime = if atime.is_none() {
            None
        } else {
            Some(utf8_of(atime)?.into_owned())
        };
        let meta = self.0.set_attrs(
            &utf8_of(path)?,
            mode,
            owner_of(uid)?,
            owner_of(gid)?,
            atime,
            mtime,
        );
        row_of(py, &meta)
    }

    fn xattrs<'py>(
        &self,
        py: Python<'py>,
        path: &Bound<'py, PyAny>,
    ) -> PyResult<Bound<'py, PyList>> {
        let list = PyList::empty(py);
        for (name, value) in self.0.xattrs(&utf8_of(path)?) {
            list.append((from_utf8(py, name)?, PyBytes::new(py, value)))?;
        }
        Ok(list)
    }

    fn has_xattrs(&self, path: &Bound<'_, PyAny>) -> PyResult<bool> {
        Ok(self.0.has_xattrs(&utf8_of(path)?))
    }

    fn set_xattr<'py>(
        &mut self,
        py: Python<'py>,
        path: &Bound<'py, PyAny>,
        name: &Bound<'py, PyAny>,
        value: &[u8],
    ) -> PyResult<Bound<'py, PyTuple>> {
        let meta = self.0.set_xattr(&utf8_of(path)?, &utf8_of(name)?, value);
        row_of(py, &meta)
    }

    fn remove_xattr<'py>(
        &mut self,
        py: Python<'py>,
        path: &Bound<'py, PyAny>,
        name: &Bound<'py, PyAny>,
    ) -> PyResult<(bool, Option<Bound<'py, PyTuple>>)> {
        let change = self.0.remove_xattr(&utf8_of(path)?, &utf8_of(name)?);
        change_of(py, change)
    }

    fn drop_attrs<'py>(
        &mut self,
        py: Python<'py>,
        path: &Bound<'py, PyAny>,
        fields: Vec<String>,
    ) -> PyResult<(bool, Option<Bound<'py, PyTuple>>)> {
        let fields: Vec<&str> = fields.iter().map(String::as_str).collect();
        let change = self.0.drop_attrs(&utf8_of(path)?, &fields);
        change_of(py, change)
    }

    fn drop_overlay(&mut self, path: &Bound<'_, PyAny>) -> PyResult<bool> {
        Ok(self.0.drop_overlay(&utf8_of(path)?))
    }

    fn drop_overlays_under<'py>(
        &mut self,
        py: Python<'py>,
        roots: &Bound<'py, PyAny>,
        excluded: &Bound<'py, PyAny>,
    ) -> PyResult<Bound<'py, PyList>> {
        let roots = texts_of(roots)?;
        let excluded = texts_of(excluded)?;
        let roots: Vec<&[u8]> = roots.iter().map(Vec::as_slice).collect();
        let excluded: Vec<&[u8]> = excluded.iter().map(Vec::as_slice).collect();
        paths_py(py, &self.0.drop_overlays_under(&roots, &excluded))
    }

    fn clear_times<'py>(
        &mut self,
        py: Python<'py>,
        path: &Bound<'py, PyAny>,
        observed: Option<f64>,
        system_time: bool,
    ) -> PyResult<(bool, Option<Bound<'py, PyTuple>>)> {
        let change = self.0.clear_times(&utf8_of(path)?, observed, system_time);
        change_of(py, change)
    }

    fn unlink(&mut self, path: &Bound<'_, PyAny>) -> PyResult<bool> {
        Ok(self.0.unlink(&utf8_of(path)?))
    }

    fn unlink_glob<'py>(
        &mut self,
        py: Python<'py>,
        pattern: &Bound<'py, PyAny>,
        keep: &Bound<'py, PyAny>,
    ) -> PyResult<Bound<'py, PyList>> {
        let keep: HashSet<Vec<u8>> = texts_of(keep)?.into_iter().collect();
        paths_py(py, &self.0.unlink_glob(&utf8_of(pattern)?, &keep))
    }

    fn rename<'py>(
        &mut self,
        py: Python<'py>,
        src: &Bound<'py, PyAny>,
        dst: &Bound<'py, PyAny>,
    ) -> PyResult<Option<Bound<'py, PyTuple>>> {
        self.0
            .rename(&utf8_of(src)?, &utf8_of(dst)?)
            .map(|meta| row_of(py, &meta))
            .transpose()
    }

    fn rename_under<'py>(
        &mut self,
        py: Python<'py>,
        src: &Bound<'py, PyAny>,
        dst: &Bound<'py, PyAny>,
        roots: &Bound<'py, PyAny>,
    ) -> PyResult<(Bound<'py, PyList>, Bound<'py, PyList>)> {
        let roots = texts_of(roots)?;
        let roots: Vec<&[u8]> = roots.iter().map(Vec::as_slice).collect();
        let (moved, landed) = self.0.rename_under(&utf8_of(src)?, &utf8_of(dst)?, &roots);
        let rows = PyList::empty(py);
        for (path, meta) in landed {
            rows.append((from_utf8(py, &path)?, row_of(py, &meta)?))?;
        }
        Ok((paths_py(py, &moved)?, rows))
    }

    fn purge_under<'py>(
        &mut self,
        py: Python<'py>,
        directory: &Bound<'py, PyAny>,
        keep: &Bound<'py, PyAny>,
        roots: &Bound<'py, PyAny>,
    ) -> PyResult<Bound<'py, PyList>> {
        let keep: HashSet<Vec<u8>> = texts_of(keep)?.into_iter().collect();
        let roots = texts_of(roots)?;
        let roots: Vec<&[u8]> = roots.iter().map(Vec::as_slice).collect();
        paths_py(py, &self.0.purge_under(&utf8_of(directory)?, &keep, &roots))
    }
}
