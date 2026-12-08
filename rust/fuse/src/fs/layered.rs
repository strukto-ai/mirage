use super::*;
use crate::upper::{Step, View, merge, relative};
use std::fs::{File, OpenOptions};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{FileExt, OpenOptionsExt, PermissionsExt};

impl MirageFs {
    /// `path` relative to the mount's root, as the upper layer takes it.
    pub(super) fn rel(&self, path: &str) -> Result<String, Errno> {
        relative(&self.shared.root, path).ok_or(Errno::ENOENT)
    }

    /// Whether `path` is an entry of the upper layer, which carries no
    /// extended attribute.
    pub(super) fn upper_entry(&self, path: &str) -> bool {
        self.layer.as_ref().is_some_and(|layer| {
            self.rel(path)
                .is_ok_and(|rel| matches!(layer.upper.view(&rel), Ok(View::Upper { .. })))
        })
    }

    /// Have the host record `paths` as changed on this machine before the
    /// change is made, unless a marker it confirmed covers them already.
    pub(super) fn mark(&self, layer: &Layer, paths: &[&str]) -> Result<(), Errno> {
        let (epoch, needed): (u64, Vec<&str>) = {
            let coverage = locked(&layer.coverage);
            let needed = paths
                .iter()
                .copied()
                .filter(|path| !coverage.covers(path))
                .collect();
            (coverage.epoch, needed)
        };
        if needed.is_empty() {
            return Ok(());
        }
        let frame = self.call("dirty", json!({ "epoch": epoch, "paths": needed }), &[])?;
        let covered = frame
            .head
            .get("covered")
            .and_then(Value::as_array)
            .ok_or(Errno::EIO)?;
        let mut coverage = locked(&layer.coverage);
        coverage
            .paths
            .extend(covered.iter().filter_map(|p| p.as_str().map(String::from)));
        if needed.iter().all(|path| coverage.covers(path)) {
            Ok(())
        } else {
            Err(Errno::EIO)
        }
    }

    /// The store's attributes for `path`, None when it has nothing there.
    fn lower(&self, path: &str) -> Result<Option<Attrs>, Errno> {
        match self.stat(path) {
            Ok(attrs) => Ok(Some(attrs)),
            Err(err) if err == Errno::ENOENT || err == Errno::ENOTDIR => Ok(None),
            Err(err) => Err(err),
        }
    }

    /// What the merged view holds at `path`: the upper layer's entry and
    /// its view, or the store's.
    pub(super) fn merged(&self, layer: &Layer, path: &str) -> Result<(Attrs, View), Errno> {
        let view = layer.upper.view(&self.rel(path)?).map_err(os)?;
        match view {
            View::Upper {
                ref meta,
                lower,
                opaque,
            } => {
                let mut attrs = attrs_of(meta);
                if meta.is_dir()
                    && lower
                    && !opaque
                    && let Some(below) = self.lower(path)?
                    && below.is(S_IFDIR)
                {
                    attrs.mtime = attrs.mtime.max(below.mtime);
                    attrs.kept = below.kept;
                    attrs.watched = below.watched;
                }
                Ok((attrs, view))
            }
            View::Gone => Err(Errno::ENOENT),
            View::NotDir | View::Symlink { .. } => Err(Errno::ENOTDIR),
            View::Lower => Ok((self.stat(path)?, view)),
        }
    }

    /// Folder `dir`'s rows in the merged view.
    pub(super) fn merged_rows(
        &self,
        layer: &Layer,
        dir: &str,
    ) -> Result<Vec<(String, Attrs)>, Errno> {
        let listing = layer.upper.list(&self.rel(dir)?).map_err(os)?;
        let lower = if listing.lower {
            match self.list(dir) {
                Ok((rows, _)) => rows,
                Err(err) if err == Errno::ENOENT || err == Errno::ENOTDIR => Vec::new(),
                Err(err) => return Err(err),
            }
        } else {
            Vec::new()
        };
        let mine = listing
            .rows
            .iter()
            .map(|(name, meta)| (name.clone(), attrs_of(meta)))
            .collect();
        Ok(merge(lower, mine, &listing.hide))
    }

    /// Make the folders `path` is in under `tree/`, as the store holds
    /// them, so an entry can be placed there.
    fn parents(&self, layer: &Layer, path: &str) -> Result<(), Errno> {
        match split(path) {
            Some((dir, _)) => self.folder_up(layer, &dir),
            None => Ok(()),
        }
    }

    /// Refuse to add or take away `path` when the machine set its folder's
    /// mode to keep this process out, as the kernel would on a mount that
    /// checked modes. An upper folder answers with its own mode, a store
    /// folder with its newest attributes.
    fn may_change(&self, layer: &Layer, path: &str) -> Result<(), Errno> {
        let Some((dir, _)) = split(path) else {
            return Ok(());
        };
        let attrs = match layer.upper.view(&self.rel(&dir)?).map_err(os)? {
            View::Upper { meta, .. } => attrs_of(&meta),
            View::Lower => self.stat(&dir)?,
            _ => return Ok(()),
        };
        if allows(&attrs, 0o300) {
            Ok(())
        } else {
            Err(Errno::EACCES)
        }
    }

    /// Make folder `dir` under `tree/` as the store holds it, with the
    /// folders it is in. A folder the merged view does not hold fails the
    /// change.
    fn folder_up(&self, layer: &Layer, dir: &str) -> Result<(), Errno> {
        if self.rel(dir)?.is_empty() {
            return Ok(());
        }
        let (attrs, view) = self.merged(layer, dir)?;
        if !attrs.is(S_IFDIR) {
            return Err(Errno::ENOTDIR);
        }
        if matches!(view, View::Upper { .. }) {
            return Ok(());
        }
        self.parents(layer, dir)?;
        layer
            .upper
            .make_folder(&self.rel(dir)?, attrs.mode)
            .map_err(os)
    }

    /// Copy the store's entry at `path`, a file or symlink with `attrs`,
    /// into `work/`, and the name it is staged under.
    fn copy_up(&self, layer: &Layer, path: &str, attrs: &Attrs) -> Result<String, Errno> {
        let (staged, ()) = if attrs.is(S_IFLNK) {
            let frame = self.call("readlink", json!({ "path": path }), &[])?;
            let target = frame.str("target").unwrap_or("");
            layer
                .upper
                .staged(0, None, |at| std::os::unix::fs::symlink(target, at))?
        } else if attrs.is(S_IFREG) {
            layer.upper.staged(attrs.size, Some(attrs.mode), |at| {
                self.copy_bytes(path, at, attrs)
            })?
        } else {
            return Err(Errno::EPERM);
        };
        Ok(staged)
    }

    fn copy_bytes(&self, path: &str, at: &Path, attrs: &Attrs) -> Result<(), Errno> {
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(attrs.mode & 0o7777)
            .open(at)
            .map_err(os)?;
        let opened = self.call(
            "open",
            json!({ "path": path, "read": true, "write": false, "truncate": false, "append": false, "first": 0 }),
            &[],
        )?;
        let host = opened.u64("fh").ok_or(Errno::EIO)?;
        let window = READ_WINDOW;
        let mut offset = 0;
        let read = loop {
            let body = match self.read_host(host, offset, window) {
                Ok(body) => body,
                Err(err) => break Err(err),
            };
            if let Err(err) = file.write_all_at(&body, offset) {
                break Err(os(err));
            }
            offset += body.len() as u64;
            if (body.len() as u64) < window {
                break Ok(());
            }
        };
        self.link.post("release", json!({ "fh": host }));
        read?;
        set_times(at, attrs.atime, attrs.mtime)
    }

    /// Bring the store's file or symlink at `path` into the upper layer, so
    /// a change to it lands there. `empty` stages an empty file in its
    /// place, as a truncating open does. The kernel drops what it holds of
    /// the inode, which now names the upper copy, and the opens of the
    /// store's file read the copy from now on.
    fn bring_up(&self, layer: &Layer, path: &str, attrs: &Attrs, empty: bool) -> Result<(), Errno> {
        self.parents(layer, path)?;
        let staged = if empty && attrs.is(S_IFREG) {
            let (staged, _) = layer.upper.staged(0, Some(attrs.mode), |at| {
                OpenOptions::new().write(true).create_new(true).open(at)
            })?;
            staged
        } else {
            self.copy_up(layer, path, attrs)?
        };
        let rel = self.rel(path)?;
        layer
            .upper
            .commit(vec![Step::Place {
                staged,
                path: rel.clone(),
            }])
            .map_err(os)?;
        if attrs.is(S_IFREG) {
            self.read_up(path, &layer.upper.tree(&rel))?;
        }
        self.changed(path);
        if let Some(&ino) = self.st().inodes.get(path) {
            self.shared.note(Note::Inode(ino));
        }
        Ok(())
    }

    /// Move the opens of the store's file at `path` onto its upper copy at
    /// `at`, letting go of their host handles and the bytes they held.
    fn read_up(&self, path: &str, at: &Path) -> Result<(), Errno> {
        let readers = |open: &Open| open.path == path && !open.detached && open.local.is_none();
        if !self.st().opens.values().any(readers) {
            return Ok(());
        }
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(at)
            .map_err(os)?;
        let file = Arc::new(file);
        let mut hosts = Vec::new();
        {
            let mut st = self.st();
            for open in st.opens.values_mut().filter(|open| readers(open)) {
                hosts.extend(open.host.take());
                open.data = None;
                open.attrs = None;
                open.cached = false;
                open.local = Some(file.clone());
            }
            st.drop_reads(|p| p == path);
        }
        for host in hosts {
            self.link.post("release", json!({ "fh": host }));
            self.link.released(host);
        }
        Ok(())
    }

    /// Open the store's file at `path` to read. A copy-up moves only the
    /// opens it finds, so one that finished while this open was on its way
    /// is caught after: the open moves onto the upper copy then.
    fn open_lower(
        &self,
        layer: &Layer,
        ino: INodeNo,
        path: &str,
        flags: i32,
    ) -> Result<(u64, FopenFlags), Errno> {
        let (fh, opened) = self.open_store(ino, path, flags)?;
        let rel = self.rel(path)?;
        let raced = matches!(layer.upper.view(&rel), Ok(View::Upper { .. }));
        if raced && let Err(err) = self.read_up(path, &layer.upper.tree(&rel)) {
            self.release_open(ino.0, fh);
            return Err(err);
        }
        Ok((fh, opened))
    }

    /// Whether a handle holds the upper file at `path`: removed, its bytes
    /// stay on disk, and charged, until the last one lets go.
    fn held_open(&self, path: &str) -> bool {
        self.st()
            .opens
            .values()
            .any(|open| open.path == path && !open.detached && open.local.is_some())
    }

    /// Whether the store holds an entry at `path` that the upper layer's
    /// view lets show through: one an upper entry shadows, or one in view.
    fn lower_has(&self, view: &View, path: &str) -> Result<bool, Errno> {
        match view {
            View::Upper { lower: false, .. } | View::Gone => Ok(false),
            _ => Ok(self.lower(path)?.is_some()),
        }
    }

    /// Open `path` through the upper layer: a write open of the store's
    /// file brings it up first, and the kernel drops what it held of the
    /// inode; a read-only open of the store's file is the host's.
    pub(super) fn layered_open(
        &self,
        layer: &Layer,
        ino: INodeNo,
        path: &str,
        flags: i32,
    ) -> Result<(u64, FopenFlags), Errno> {
        let writes = flags & libc::O_ACCMODE != libc::O_RDONLY || flags & libc::O_TRUNC != 0;
        let truncate = flags & libc::O_TRUNC != 0;
        let _held = writes.then(|| layer.hold(&[path]));
        let (attrs, view) = self.merged(layer, path)?;
        let crossed = match view {
            View::Upper { .. } => false,
            View::Lower if !writes => return self.open_lower(layer, ino, path, flags),
            View::Lower => true,
            _ => return Err(Errno::ENOENT),
        };
        let reads = flags & libc::O_ACCMODE != libc::O_WRONLY;
        if crossed && !(allows(&attrs, 0o200) && (!reads || allows(&attrs, 0o400))) {
            return Err(Errno::EACCES);
        }
        if writes {
            self.mark(layer, &[path])?;
        }
        if crossed {
            self.bring_up(layer, path, &attrs, truncate)?;
        }
        let file = OpenOptions::new()
            .read(reads)
            .write(flags & libc::O_ACCMODE != libc::O_RDONLY || truncate)
            .custom_flags(libc::O_NOFOLLOW)
            .open(layer.upper.tree(&self.rel(path)?))
            .map_err(os)?;
        if truncate && !crossed {
            let size = file.metadata().map_err(os)?.len();
            file.set_len(0).map_err(os)?;
            let _ = layer.upper.quota.reserve(-(size as i64), 0);
            self.rewritten(path, |_| None);
        }
        let fh = self.opened_local(path, file, writes);
        Ok((fh, FopenFlags::empty()))
    }

    /// Register an open of the upper file `file` at `path`.
    pub(super) fn opened_local(&self, path: &str, file: File, writes: bool) -> u64 {
        let mut st = self.st();
        let fh = st.next_fh;
        st.next_fh += 1;
        st.opens.insert(
            fh,
            Open {
                path: path.to_string(),
                host: None,
                data: None,
                attrs: None,
                writes,
                detached: false,
                apart: false,
                cached: false,
                revoked: false,
                watched: false,
                local: Some(Arc::new(file)),
            },
        );
        fh
    }

    /// Write `data` at `offset` to the upper file open as `fh`, holding
    /// what it grows the file by against the quota.
    pub(super) fn write_local(
        &self,
        layer: &Layer,
        file: &File,
        offset: u64,
        data: &[u8],
    ) -> Result<(), Errno> {
        let size = file.metadata().map_err(os)?.len();
        let grows = (offset + data.len() as u64).saturating_sub(size);
        layer.upper.quota.reserve(grows as i64, 0).map_err(os)?;
        if let Err(err) = file.write_all_at(data, offset) {
            let _ = layer.upper.quota.reserve(-(grows as i64), 0);
            return Err(os(err));
        }
        Ok(())
    }

    /// Create the upper file `path` with `mode`, unless the merged view
    /// holds one: then open that one, or refuse when `exclusive`. Gives the
    /// inode, its attributes, the handle and how the kernel caches it.
    pub(super) fn layered_create(
        &self,
        layer: &Layer,
        path: &str,
        mode: u32,
        flags: i32,
    ) -> Result<(u64, Attrs, u64, FopenFlags), Errno> {
        let held = layer.hold(&[path]);
        match self.merged(layer, path) {
            Ok(_) if flags & libc::O_EXCL != 0 => return Err(Errno::EEXIST),
            Ok(_) => {
                drop(held);
                let flags = flags & !libc::O_CREAT;
                let ino = self.ino(path);
                let (fh, opened) = self.layered_open(layer, INodeNo(ino), path, flags)?;
                let attrs = match self.merged(layer, path) {
                    Ok((attrs, _)) => attrs,
                    Err(err) => {
                        self.release_open(ino, fh);
                        return Err(err);
                    }
                };
                return Ok((self.lookup_ino(path), attrs, fh, opened));
            }
            Err(err) if err != Errno::ENOENT => return Err(err),
            Err(_) => {}
        }
        self.may_change(layer, path)?;
        self.mark(layer, &[path])?;
        self.parents(layer, path)?;
        let (staged, file) = layer.upper.staged(0, Some(mode), |at| {
            OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .open(at)
        })?;
        let rel = self.rel(path)?;
        layer
            .upper
            .commit(vec![
                Step::Unhide { path: rel.clone() },
                Step::Place { staged, path: rel },
            ])
            .map_err(os)?;
        self.changed(path);
        let attrs = attrs_of(&file.metadata().map_err(os)?);
        let fh = self.opened_local(path, file, true);
        Ok((self.lookup_ino(path), attrs, fh, FopenFlags::empty()))
    }

    /// Make the upper folder or symlink `path` with `make`, given `mode`
    /// (None for a symlink): a `folder` hides the store's entries under
    /// it, so the store is never asked about what is in it.
    pub(super) fn layered_make(
        &self,
        layer: &Layer,
        path: &str,
        folder: bool,
        mode: Option<u32>,
        make: impl FnOnce(&Path) -> std::io::Result<()>,
    ) -> Result<Attrs, Errno> {
        let _held = layer.hold(&[path]);
        match self.merged(layer, path) {
            Ok(_) => return Err(Errno::EEXIST),
            Err(err) if err != Errno::ENOENT => return Err(err),
            Err(_) => {}
        }
        self.may_change(layer, path)?;
        self.mark(layer, &[path])?;
        self.parents(layer, path)?;
        let (staged, ()) = layer.upper.staged(0, mode, make)?;
        let rel = self.rel(path)?;
        let mut steps = vec![
            Step::Unhide { path: rel.clone() },
            Step::Place {
                staged,
                path: rel.clone(),
            },
        ];
        if folder {
            steps.push(Step::Opaque { path: rel.clone() });
        }
        layer.upper.commit(steps).map_err(os)?;
        self.changed(path);
        Ok(self.merged(layer, path)?.0)
    }

    /// Remove `path` from the merged view: its upper entry, and a
    /// whiteout over the store's. A folder must be empty in the merged
    /// view.
    pub(super) fn layered_remove(
        &self,
        layer: &Layer,
        path: &str,
        folder: bool,
    ) -> Result<(), Errno> {
        let _held = layer.hold(&[path]);
        let (attrs, view) = self.merged(layer, path)?;
        if folder != attrs.is(S_IFDIR) {
            return Err(if folder {
                Errno::ENOTDIR
            } else {
                Errno::EISDIR
            });
        }
        if folder && !self.merged_rows(layer, path)?.is_empty() {
            return Err(Errno::ENOTEMPTY);
        }
        self.may_change(layer, path)?;
        self.mark(layer, &[path])?;
        let rel = self.rel(path)?;
        let mut steps = Vec::new();
        if let View::Upper { ref meta, .. } = view {
            steps.push(Step::Remove { path: rel.clone() });
            let size = if meta.is_file() && !self.held_open(path) {
                meta.len()
            } else {
                0
            };
            let _ = layer.upper.quota.reserve(-(size as i64), -1);
        }
        if self.lower_has(&view, path)? {
            steps.push(Step::Hide { path: rel });
        }
        layer.upper.commit(steps).map_err(os)?;
        {
            let mut st = self.st();
            MirageFs::detach(&mut st, path);
            st.inodes.retain(|p, _| !reaches(path, p));
        }
        self.changed(path);
        Ok(())
    }

    /// Rename `from` to `to` in the merged view. A folder that shows the
    /// store's entries does not move (`EXDEV`): a program copies it.
    pub(super) fn layered_rename(
        &self,
        layer: &Layer,
        from: &str,
        to: &str,
        noreplace: bool,
    ) -> Result<(), Errno> {
        if from == to {
            return Ok(());
        }
        if reaches(from, to) {
            return Err(Errno::EINVAL);
        }
        let _held = layer.hold(&[from, to]);
        let (source, view) = self.merged(layer, from)?;
        let folder = source.is(S_IFDIR);
        let target = match self.merged(layer, to) {
            Ok((attrs, _)) => Some(attrs),
            Err(err) if err == Errno::ENOENT => None,
            Err(err) => return Err(err),
        };
        if let Some(target) = &target {
            if noreplace {
                return Err(Errno::EEXIST);
            }
            match (folder, target.is(S_IFDIR)) {
                (false, true) => return Err(Errno::EISDIR),
                (true, false) => return Err(Errno::ENOTDIR),
                (true, true) if !self.merged_rows(layer, to)?.is_empty() => {
                    return Err(Errno::ENOTEMPTY);
                }
                _ => {}
            }
        }
        let below = self.lower_has(&view, from)?;
        let opaque = matches!(view, View::Upper { opaque: true, .. });
        if folder && below && !opaque {
            return Err(Errno::EXDEV);
        }
        self.may_change(layer, from)?;
        self.may_change(layer, to)?;
        self.mark(layer, &[from, to])?;
        self.parents(layer, to)?;
        let (rel_from, rel_to) = (self.rel(from)?, self.rel(to)?);
        let copy = layer.upper.tree(&rel_to);
        let copied = !matches!(view, View::Upper { .. }) && source.is(S_IFREG);
        let mut steps = match view {
            View::Upper { .. } => vec![Step::Move {
                from: rel_from.clone(),
                to: rel_to.clone(),
            }],
            _ => {
                let staged = self.copy_up(layer, from, &source)?;
                vec![Step::Place {
                    staged,
                    path: rel_to.clone(),
                }]
            }
        };
        steps.push(Step::Unhide {
            path: rel_to.clone(),
        });
        if folder {
            steps.push(Step::Opaque { path: rel_to });
        }
        if below {
            steps.push(Step::Hide { path: rel_from });
        }
        if let Some(replaced) = target.filter(|t| t.is(S_IFREG) || t.is(S_IFLNK))
            && let Ok(View::Upper { .. }) = layer.upper.view(&self.rel(to)?)
        {
            let size = if self.held_open(to) { 0 } else { replaced.size };
            let _ = layer.upper.quota.reserve(-(size as i64), -1);
        }
        layer.upper.commit(steps).map_err(os)?;
        let mut notes = Vec::new();
        {
            let mut st = self.st();
            self.shared.forget_in(&mut st, from, &mut notes, true);
            self.shared.forget_in(&mut st, to, &mut notes, true);
            MirageFs::renamed(&mut st, from, to);
        }
        if copied {
            self.read_up(to, &copy)?;
        }
        self.shared.arrived.notify_all();
        for note in notes {
            self.shared.note(note);
        }
        Ok(())
    }

    /// Change `path`'s mode, size or times in the upper layer, bringing the
    /// store's entry up first; or those of the upper file open as `local`,
    /// whatever name it has now.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn layered_setattr(
        &self,
        layer: &Layer,
        path: &str,
        local: Option<&File>,
        mode: Option<u32>,
        size: Option<u64>,
        atime: Option<TimeOrNow>,
        mtime: Option<TimeOrNow>,
    ) -> Result<Attrs, Errno> {
        if let Some(file) = local {
            if let Some(mode) = mode {
                file.set_permissions(std::fs::Permissions::from_mode(mode & 0o7777))
                    .map_err(os)?;
            }
            if let Some(size) = size {
                let before = file.metadata().map_err(os)?.len();
                layer
                    .upper
                    .quota
                    .reserve(size as i64 - before as i64, 0)
                    .map_err(os)?;
                file.set_len(size).map_err(os)?;
                self.rewritten(path, |_| None);
            }
            if atime.is_some() || mtime.is_some() {
                let times = times(pick(atime), pick(mtime));
                if unsafe { libc::futimens(file.as_raw_fd(), times.as_ptr()) } != 0 {
                    return Err(os(std::io::Error::last_os_error()));
                }
            }
            self.changed(path);
            return Ok(attrs_of(&file.metadata().map_err(os)?));
        }
        let _held = layer.hold(&[path]);
        let (attrs, view) = self.merged(layer, path)?;
        if size.is_some() && !matches!(view, View::Upper { .. }) && !allows(&attrs, 0o200) {
            return Err(Errno::EACCES);
        }
        self.mark(layer, &[path])?;
        if !matches!(view, View::Upper { .. }) {
            if attrs.is(S_IFDIR) {
                self.folder_up(layer, path)?;
            } else {
                self.bring_up(layer, path, &attrs, size == Some(0))?;
            }
        }
        let at = layer.upper.tree(&self.rel(path)?);
        if let Some(mode) = mode
            && !attrs.is(S_IFLNK)
        {
            std::fs::set_permissions(&at, std::fs::Permissions::from_mode(mode & 0o7777))
                .map_err(os)?;
        }
        if let Some(size) = size {
            let file = OpenOptions::new()
                .write(true)
                .custom_flags(libc::O_NOFOLLOW)
                .open(&at)
                .map_err(os)?;
            let before = file.metadata().map_err(os)?.len();
            layer
                .upper
                .quota
                .reserve(size as i64 - before as i64, 0)
                .map_err(os)?;
            file.set_len(size).map_err(os)?;
            self.rewritten(path, |_| None);
        }
        if atime.is_some() || mtime.is_some() {
            set_times_opt(&at, pick(atime), pick(mtime))?;
        }
        self.changed(path);
        Ok(self.merged(layer, path)?.0)
    }

    /// The filesystem's size as the upper layer's quota and disk bound it.
    pub(super) fn layered_statfs(&self, layer: &Layer) -> Result<[u64; 5], Errno> {
        let at = std::ffi::CString::new(layer.upper.tree("").as_os_str().as_encoded_bytes())
            .map_err(|_| Errno::EINVAL)?;
        let mut vfs: libc::statvfs = unsafe { std::mem::zeroed() };
        if unsafe { libc::statvfs(at.as_ptr(), &mut vfs) } != 0 {
            return Err(os(std::io::Error::last_os_error()));
        }
        let block = 4096u64;
        let (max_bytes, max_entries) = layer.upper.quota.limits();
        let (bytes, entries) = layer.upper.quota.used();
        let disk = vfs.f_bavail as u64 * vfs.f_frsize as u64;
        let free = max_bytes.saturating_sub(bytes).min(disk) / block;
        Ok([
            max_bytes / block,
            free,
            free,
            max_entries,
            max_entries.saturating_sub(entries),
        ])
    }
}

/// Set `at`'s access and modification times, in milliseconds since the
/// epoch, without following a symlink.
fn set_times(at: &Path, atime: f64, mtime: f64) -> Result<(), Errno> {
    set_times_opt(at, Some(atime), Some(mtime))
}

/// Whether this process may use the store's entry with `attrs`, which the
/// mount shows as its own, as the owner `bits` say: as its upper copy
/// will let it.
fn allows(attrs: &Attrs, bits: u32) -> bool {
    attrs.mode & bits == bits || unsafe { libc::geteuid() } == 0
}

/// A time a setattr asks for, in milliseconds since the epoch.
fn pick(time: Option<TimeOrNow>) -> Option<f64> {
    time.and_then(|t| ms(t).as_f64())
}

/// Access and modification times, in milliseconds since the epoch, as
/// utimensat and futimens take them: None leaves one as it is.
fn times(atime: Option<f64>, mtime: Option<f64>) -> [libc::timespec; 2] {
    let spec = |t: Option<f64>| match t {
        None => libc::timespec {
            tv_sec: 0,
            tv_nsec: libc::UTIME_OMIT,
        },
        Some(ms) => libc::timespec {
            tv_sec: (ms / 1000.0).floor() as _,
            tv_nsec: ((ms.rem_euclid(1000.0)) * 1e6) as _,
        },
    };
    [spec(atime), spec(mtime)]
}

fn set_times_opt(at: &Path, atime: Option<f64>, mtime: Option<f64>) -> Result<(), Errno> {
    let times = times(atime, mtime);
    let path =
        std::ffi::CString::new(at.as_os_str().as_encoded_bytes()).map_err(|_| Errno::EINVAL)?;
    let done = unsafe {
        libc::utimensat(
            libc::AT_FDCWD,
            path.as_ptr(),
            times.as_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if done != 0 {
        return Err(os(std::io::Error::last_os_error()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proto::{read_frame, write_frame};
    use std::os::unix::net::UnixStream;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::mpsc::channel;

    struct Scratch(std::path::PathBuf);

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// The host end of a layered client's pipe, played by the test.
    struct Host {
        requests: UnixStream,
        replies: UnixStream,
    }

    impl Host {
        /// Answer the next request, which must be `op`, with `head` and
        /// `body`.
        fn answer(&mut self, op: &str, head: Value, body: &[u8]) -> Frame {
            let request = read_frame(&mut self.requests)
                .expect("the client sent no request in time")
                .expect("the client closed its pipe");
            assert_eq!(request.str("op"), Some(op), "{:?}", request.head);
            let Value::Object(mut head) = head else {
                unreachable!()
            };
            if let Some(id) = request.u64("id") {
                head.insert("id".into(), id.into());
            }
            write_frame(&mut self.replies, &head, body).unwrap();
            request
        }

        fn idle(&mut self) {
            let mut buf = [0u8; 1];
            self.requests.set_nonblocking(true).unwrap();
            let err = std::io::Read::read(&mut self.requests, &mut buf).unwrap_err();
            self.requests.set_nonblocking(false).unwrap();
            assert_eq!(err.kind(), std::io::ErrorKind::WouldBlock);
        }
    }

    fn file(size: u64) -> Value {
        json!({"a": {"m": 0o100644, "s": size, "t": 1000.0}, "k": true})
    }

    fn folder() -> Value {
        json!({"a": {"m": 0o040755, "t": 1000.0}, "k": true})
    }

    fn missing() -> Value {
        json!({"errno": "ENOENT"})
    }

    fn covered(paths: &[&str]) -> Value {
        json!({ "epoch": 1, "covered": paths })
    }

    fn layered(max_bytes: u64) -> (Arc<MirageFs>, Host, Scratch) {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let scratch = Scratch(std::env::temp_dir().join(format!(
            "mirage-layered-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        )));
        let _ = std::fs::remove_dir_all(&scratch.0);
        let upper = Upper::open(&scratch.0, max_bytes, 1000).unwrap();
        let (client_out, requests) = UnixStream::pair().unwrap();
        requests
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let (replies, mut client_in) = UnixStream::pair().unwrap();
        let link = Arc::new(Link::new(Box::new(client_out)));
        let (notes, _) = channel();
        let shared = Arc::new(Shared::new("/w".into(), notes));
        {
            let (link, shared) = (link.clone(), shared.clone());
            std::thread::spawn(move || link.serve(&mut client_in, |f| shared.push(f)));
        }
        let fs = MirageFs::new(link, shared, Served::default()).layered(Layer::new(
            Arc::new(upper),
            1,
            Vec::new(),
        ));
        (Arc::new(fs), Host { requests, replies }, scratch)
    }

    fn layer(fs: &MirageFs) -> &Layer {
        fs.layer.as_ref().unwrap()
    }

    fn on<T: Send + 'static>(
        fs: &Arc<MirageFs>,
        f: impl FnOnce(&MirageFs) -> T + Send + 'static,
    ) -> std::thread::JoinHandle<T> {
        let fs = fs.clone();
        std::thread::spawn(move || f(&fs))
    }

    fn local(fs: &MirageFs, fh: u64) -> Arc<File> {
        fs.st().opens[&fh].local.clone().unwrap()
    }

    #[test]
    fn a_write_open_of_a_store_file_is_marked_first_then_copied_up() {
        let (fs, mut host, _scratch) = layered(1 << 20);
        let opening = on(&fs, |fs| {
            fs.layered_open(
                layer(fs),
                INodeNo(fs.lookup_ino("/w/a")),
                "/w/a",
                libc::O_RDWR,
            )
        });
        host.answer("getattr", file(3), b"");
        let marked = host.answer("dirty", covered(&["/w/a"]), b"");
        assert_eq!(marked.head["paths"], json!(["/w/a"]));
        assert_eq!(marked.u64("epoch"), Some(1));
        host.answer("open", json!({"fh": 9}), b"");
        host.answer("read", json!({}), b"abc");
        host.answer("release", json!({}), b"");
        let (fh, mode) = opening.join().unwrap().unwrap();
        assert_eq!(mode, FopenFlags::empty());
        fs.write_local(layer(&fs), &local(&fs, fh), 3, b"d")
            .unwrap();
        let tree = layer(&fs).upper.tree("a");
        assert_eq!(std::fs::read(tree).unwrap(), b"abcd");
        assert_eq!(fs.merged(layer(&fs), "/w/a").unwrap().0.size, 4);
        host.idle();
    }

    #[test]
    fn a_change_waits_for_one_that_holds_a_folder_above_or_a_path_under_it() {
        let held: HashSet<String> = ["/w/d".to_string()].into();
        assert!(super::super::overlapping(&held, &["/w/d"]));
        assert!(super::super::overlapping(&held, &["/w/d/f"]));
        assert!(super::super::overlapping(&held, &["/w"]));
        assert!(!super::super::overlapping(&held, &["/w/e", "/w/dd"]));
        let (fs, _host, _scratch) = layered(1 << 20);
        let first = layer(&fs).hold(&["/w/d"]);
        let (started, start) = channel();
        let waiting = on(&fs, move |fs| {
            started.send(()).unwrap();
            layer(fs).hold(&["/w/d/f"]).paths.len()
        });
        start.recv().unwrap();
        drop(on(&fs, |fs| layer(fs).hold(&["/w/e"]).paths.len()).join());
        drop(first);
        assert_eq!(waiting.join().unwrap(), 1);
    }

    #[test]
    fn a_reader_of_the_store_file_reads_the_copy_once_a_writer_brings_it_up() {
        let (fs, mut host, _scratch) = layered(1 << 20);
        let unkept = json!({"a": {"m": 0o100644, "s": 3, "t": 1000.0}, "k": false});
        let reading = on(&fs, |fs| {
            let ino = fs.lookup_ino("/w/a");
            fs.open_store(INodeNo(ino), "/w/a", libc::O_RDONLY)
        });
        host.answer("getattr", unkept, b"");
        host.answer("open", json!({"fh": 7}), b"");
        let (reader, _) = reading.join().unwrap().unwrap();
        let opening = on(&fs, |fs| {
            fs.layered_open(
                layer(fs),
                INodeNo(fs.lookup_ino("/w/a")),
                "/w/a",
                libc::O_RDWR,
            )
        });
        host.answer("dirty", covered(&["/w/a"]), b"");
        host.answer("open", json!({"fh": 9}), b"");
        host.answer("read", json!({}), b"abc");
        assert_eq!(host.answer("release", json!({}), b"").u64("fh"), Some(9));
        assert_eq!(host.answer("release", json!({}), b"").u64("fh"), Some(7));
        let (writer, _) = opening.join().unwrap().unwrap();
        fs.write_local(layer(&fs), &local(&fs, writer), 0, b"X")
            .unwrap();
        let mut seen = [0u8; 3];
        local(&fs, reader).read_exact_at(&mut seen, 0).unwrap();
        assert_eq!(&seen, b"Xbc");
        host.idle();
    }

    #[test]
    fn a_write_open_of_a_read_only_store_file_is_refused_before_it_marks() {
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let (fs, mut host, _scratch) = layered(1 << 20);
        let opening = on(&fs, |fs| {
            fs.layered_open(
                layer(fs),
                INodeNo(fs.lookup_ino("/w/a")),
                "/w/a",
                libc::O_RDWR,
            )
        });
        let read_only = json!({"a": {"m": 0o100444, "s": 3, "t": 1000.0}, "k": true});
        host.answer("getattr", read_only, b"");
        assert_eq!(opening.join().unwrap().unwrap_err(), Errno::EACCES);
        host.idle();
        assert!(!layer(&fs).upper.nonempty().unwrap());
    }

    #[test]
    fn a_read_only_open_that_truncates_needs_a_writable_file() {
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let (fs, mut host, _scratch) = layered(1 << 20);
        let truncating = |fs: &Arc<MirageFs>, path: &'static str| {
            on(fs, move |fs| {
                fs.layered_open(
                    layer(fs),
                    INodeNo(fs.lookup_ino(path)),
                    path,
                    libc::O_RDONLY | libc::O_TRUNC,
                )
            })
        };
        for (path, mode) in [("/w/a", 0o100444), ("/w/c", 0o100200)] {
            let opening = truncating(&fs, path);
            let shut = json!({"a": {"m": mode, "s": 3, "t": 1000.0}, "k": true});
            host.answer("getattr", shut, b"");
            assert_eq!(opening.join().unwrap().unwrap_err(), Errno::EACCES);
        }
        assert!(!layer(&fs).upper.nonempty().unwrap());
        let creating = on(&fs, |fs| {
            fs.layered_create(layer(fs), "/w/b", 0o644, libc::O_CREAT | libc::O_RDWR)
        });
        host.answer("getattr", missing(), b"");
        host.answer("dirty", covered(&["/w/b"]), b"");
        let (_, _, fh, _) = creating.join().unwrap().unwrap();
        fs.write_local(layer(&fs), &local(&fs, fh), 0, b"abc")
            .unwrap();
        truncating(&fs, "/w/b").join().unwrap().unwrap();
        assert_eq!(std::fs::read(layer(&fs).upper.tree("b")).unwrap(), b"");
        host.idle();
    }

    #[test]
    fn a_reader_of_a_renamed_store_file_reads_its_copy() {
        let (fs, mut host, _scratch) = layered(1 << 20);
        let unkept = json!({"a": {"m": 0o100644, "s": 3, "t": 1000.0}, "k": false});
        let reading = on(&fs, |fs| {
            let ino = fs.lookup_ino("/w/a");
            fs.open_store(INodeNo(ino), "/w/a", libc::O_RDONLY)
        });
        host.answer("getattr", unkept, b"");
        host.answer("open", json!({"fh": 7}), b"");
        let (reader, _) = reading.join().unwrap().unwrap();
        let renaming = on(&fs, |fs| {
            fs.layered_rename(layer(fs), "/w/a", "/w/c", false)
        });
        host.answer("getattr", missing(), b"");
        host.answer("dirty", covered(&["/w/a", "/w/c"]), b"");
        host.answer("open", json!({"fh": 4}), b"");
        host.answer("read", json!({}), b"abc");
        assert_eq!(host.answer("release", json!({}), b"").u64("fh"), Some(4));
        assert_eq!(host.answer("release", json!({}), b"").u64("fh"), Some(7));
        renaming.join().unwrap().unwrap();
        std::fs::write(layer(&fs).upper.tree("c"), b"Xbc").unwrap();
        let mut seen = [0u8; 3];
        local(&fs, reader).read_exact_at(&mut seen, 0).unwrap();
        assert_eq!(&seen, b"Xbc");
        assert_eq!(fs.st().opens[&reader].path, "/w/c");
        host.idle();
    }

    #[test]
    fn a_reader_whose_file_came_up_while_it_opened_reads_the_copy() {
        let (fs, mut host, _scratch) = layered(1 << 20);
        let unkept = json!({"a": {"m": 0o100644, "s": 3, "t": 1000.0}, "k": false});
        let reading = on(&fs, |fs| {
            let ino = INodeNo(fs.lookup_ino("/w/a"));
            fs.layered_open(layer(fs), ino, "/w/a", libc::O_RDONLY)
        });
        host.answer("getattr", unkept, b"");
        crate::upper::tests::create(&layer(&fs).upper, "a", b"Xbc");
        host.answer("open", json!({"fh": 7}), b"");
        assert_eq!(host.answer("release", json!({}), b"").u64("fh"), Some(7));
        let (reader, _) = reading.join().unwrap().unwrap();
        let mut seen = [0u8; 3];
        local(&fs, reader).read_exact_at(&mut seen, 0).unwrap();
        assert_eq!(&seen, b"Xbc");
        host.idle();
    }

    #[test]
    fn a_path_a_confirmed_marker_covers_needs_no_second_one() {
        let (fs, mut host, _scratch) = layered(1 << 20);
        let making = on(&fs, |fs| {
            fs.layered_make(layer(fs), "/w/d", true, Some(0o755), |at| {
                std::fs::create_dir(at)
            })
        });
        host.answer("getattr", missing(), b"");
        host.answer("dirty", covered(&["/w/d"]), b"");
        making.join().unwrap().unwrap();
        let creating = on(&fs, |fs| {
            fs.layered_create(layer(fs), "/w/d/f", 0o644, libc::O_CREAT | libc::O_RDWR)
        });
        creating.join().unwrap().unwrap();
        host.idle();
    }

    #[test]
    fn a_refused_marker_changes_nothing() {
        let (fs, mut host, _scratch) = layered(1 << 20);
        let creating = on(&fs, |fs| {
            fs.layered_create(layer(fs), "/w/n", 0o644, libc::O_CREAT | libc::O_RDWR)
        });
        host.answer("getattr", missing(), b"");
        host.answer("dirty", json!({"errno": "ESTALE"}), b"");
        assert_eq!(creating.join().unwrap().unwrap_err(), Errno::ESTALE);
        assert!(!layer(&fs).upper.nonempty().unwrap());
        host.idle();
    }

    #[test]
    fn nothing_is_made_or_removed_in_a_folder_the_machine_shut() {
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let (fs, mut host, _scratch) = layered(1 << 20);
        let making = on(&fs, |fs| {
            fs.layered_make(layer(fs), "/w/d", true, Some(0o755), |at| {
                std::fs::create_dir(at)
            })
        });
        host.answer("getattr", missing(), b"");
        host.answer("dirty", covered(&["/w/d"]), b"");
        making.join().unwrap().unwrap();
        crate::upper::tests::create(&layer(&fs).upper, "d/f", b"");
        std::fs::set_permissions(
            layer(&fs).upper.tree("d"),
            std::fs::Permissions::from_mode(0o555),
        )
        .unwrap();
        let flags = libc::O_CREAT | libc::O_RDWR;
        let refused = |err: Result<_, Errno>| err.err() == Some(Errno::EACCES);
        assert!(refused(
            fs.layered_create(layer(&fs), "/w/d/n", 0o644, flags)
                .map(drop)
        ));
        assert!(refused(fs.layered_remove(layer(&fs), "/w/d/f", false)));
        assert!(refused(fs.layered_rename(
            layer(&fs),
            "/w/d/f",
            "/w/d/g",
            false
        )));
        assert!(layer(&fs).upper.tree("d/f").exists());
        host.idle();
    }

    #[test]
    fn a_removed_file_stays_charged_until_its_last_handle_lets_go() {
        let (fs, mut host, _scratch) = layered(1 << 20);
        let creating = on(&fs, |fs| {
            fs.layered_create(layer(fs), "/w/n", 0o644, libc::O_CREAT | libc::O_RDWR)
        });
        host.answer("getattr", missing(), b"");
        host.answer("dirty", covered(&["/w/n"]), b"");
        let (ino, _, fh, _) = creating.join().unwrap().unwrap();
        fs.write_local(layer(&fs), &local(&fs, fh), 0, b"abc")
            .unwrap();
        let removing = on(&fs, |fs| fs.layered_remove(layer(fs), "/w/n", false));
        host.answer("getattr", missing(), b"");
        removing.join().unwrap().unwrap();
        assert_eq!(layer(&fs).upper.quota.used(), (3, 0));
        fs.release_open(ino, fh);
        assert_eq!(layer(&fs).upper.quota.used(), (0, 0));
        host.idle();
    }

    #[test]
    fn a_store_folder_the_machine_may_not_write_takes_no_change() {
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let (fs, mut host, _scratch) = layered(1 << 20);
        let shut = json!({"a": {"m": 0o040555, "t": 1000.0}, "k": true});
        let creating = on(&fs, |fs| {
            fs.layered_create(layer(fs), "/w/ro/n", 0o644, libc::O_CREAT | libc::O_RDWR)
        });
        host.answer("getattr", missing(), b"");
        host.answer("getattr", shut.clone(), b"");
        assert_eq!(creating.join().unwrap().unwrap_err(), Errno::EACCES);
        let creating = on(&fs, |fs| {
            fs.layered_create(
                layer(fs),
                "/w/ro/sub/n",
                0o644,
                libc::O_CREAT | libc::O_RDWR,
            )
        });
        host.answer("getattr", missing(), b"");
        host.answer("getattr", folder(), b"");
        host.answer("dirty", covered(&["/w/ro/sub/n"]), b"");
        creating.join().unwrap().unwrap();
        let mode = |at: &str| {
            std::fs::metadata(layer(&fs).upper.tree(at))
                .unwrap()
                .permissions()
                .mode()
                & 0o777
        };
        assert_eq!((mode("ro"), mode("ro/sub")), (0o555, 0o755));
        let unsearchable = json!({"a": {"m": 0o040600, "t": 1000.0}, "k": true});
        let removing = on(&fs, |fs| fs.layered_remove(layer(fs), "/w/hid/f", false));
        host.answer("getattr", file(3), b"");
        host.answer("getattr", unsearchable, b"");
        assert_eq!(removing.join().unwrap().unwrap_err(), Errno::EACCES);
        assert!(layer(&fs).upper.tree("ro/sub/n").is_file());
        host.idle();
    }

    #[test]
    fn a_removed_file_open_here_still_answers_for_its_attributes() {
        let (fs, mut host, _scratch) = layered(1 << 20);
        let creating = on(&fs, |fs| {
            fs.layered_create(layer(fs), "/w/n", 0o644, libc::O_CREAT | libc::O_RDWR)
        });
        host.answer("getattr", missing(), b"");
        host.answer("dirty", covered(&["/w/n"]), b"");
        let (_, _, fh, _) = creating.join().unwrap().unwrap();
        fs.write_local(layer(&fs), &local(&fs, fh), 0, b"abc")
            .unwrap();
        let removing = on(&fs, |fs| fs.layered_remove(layer(fs), "/w/n", false));
        host.answer("getattr", missing(), b"");
        removing.join().unwrap().unwrap();
        assert_eq!(fs.held("/w/n").unwrap().unwrap().size, 3);
        host.idle();
    }

    #[test]
    fn a_new_file_keeps_the_mode_it_was_asked_for() {
        let (fs, mut host, _scratch) = layered(1 << 20);
        let creating = on(&fs, |fs| {
            fs.layered_create(layer(fs), "/w/n", 0o666, libc::O_CREAT | libc::O_RDWR)
        });
        host.answer("getattr", missing(), b"");
        host.answer("dirty", covered(&["/w/n"]), b"");
        let (_, attrs, _, _) = creating.join().unwrap().unwrap();
        assert_eq!(attrs.mode & 0o7777, 0o666);
        host.idle();
    }

    #[test]
    fn a_new_folder_shows_the_mode_it_was_made_with() {
        let (fs, mut host, _scratch) = layered(1 << 20);
        let making = on(&fs, |fs| {
            fs.layered_make(layer(fs), "/w/d", true, Some(0o555), |at| {
                std::fs::create_dir(at)
            })
        });
        host.answer("getattr", missing(), b"");
        host.answer("dirty", covered(&["/w/d"]), b"");
        assert_eq!(making.join().unwrap().unwrap().mode & 0o7777, 0o555);
    }

    #[test]
    fn a_new_folder_hides_the_store_and_lists_only_its_own() {
        let (fs, mut host, _scratch) = layered(1 << 20);
        let making = on(&fs, |fs| {
            fs.layered_make(layer(fs), "/w/d", true, Some(0o755), |at| {
                std::fs::create_dir(at)
            })
        });
        host.answer("getattr", missing(), b"");
        host.answer("dirty", covered(&["/w/d"]), b"");
        making.join().unwrap().unwrap();
        assert!(fs.merged_rows(layer(&fs), "/w/d").unwrap().is_empty());
        host.idle();
    }

    #[test]
    fn removing_a_store_file_hides_it_from_lookups_and_listings() {
        let (fs, mut host, _scratch) = layered(1 << 20);
        let removing = on(&fs, |fs| fs.layered_remove(layer(fs), "/w/b", false));
        host.answer("getattr", file(1), b"");
        host.answer("dirty", covered(&["/w/b"]), b"");
        removing.join().unwrap().unwrap();
        assert_eq!(fs.merged(layer(&fs), "/w/b").unwrap_err(), Errno::ENOENT);
        let listing = on(&fs, |fs| fs.merged_rows(layer(fs), "/w"));
        host.answer(
            "list",
            json!({"e": [["a", {"m": 0o100644}], ["b", {"m": 0o100644}]], "k": true}),
            b"",
        );
        let names: Vec<String> = listing
            .join()
            .unwrap()
            .unwrap()
            .into_iter()
            .map(|r| r.0)
            .collect();
        assert_eq!(names, vec!["a"]);
    }

    #[test]
    fn renaming_a_store_file_copies_it_to_its_new_name_and_hides_the_old() {
        let (fs, mut host, _scratch) = layered(1 << 20);
        let renaming = on(&fs, |fs| {
            fs.layered_rename(layer(fs), "/w/a", "/w/c", false)
        });
        host.answer("getattr", file(2), b"");
        host.answer("getattr", missing(), b"");
        let marked = host.answer("dirty", covered(&["/w/a", "/w/c"]), b"");
        assert_eq!(marked.head["paths"], json!(["/w/a", "/w/c"]));
        host.answer("open", json!({"fh": 4}), b"");
        host.answer("read", json!({}), b"hi");
        host.answer("release", json!({}), b"");
        renaming.join().unwrap().unwrap();
        assert_eq!(fs.merged(layer(&fs), "/w/a").unwrap_err(), Errno::ENOENT);
        assert_eq!(std::fs::read(layer(&fs).upper.tree("c")).unwrap(), b"hi");
    }

    #[test]
    fn a_rename_onto_a_removed_name_shows_the_moved_file() {
        let (fs, mut host, _scratch) = layered(1 << 20);
        let removing = on(&fs, |fs| fs.layered_remove(layer(fs), "/w/b", false));
        host.answer("getattr", file(1), b"");
        host.answer("dirty", covered(&["/w/b"]), b"");
        removing.join().unwrap().unwrap();
        let creating = on(&fs, |fs| {
            fs.layered_create(layer(fs), "/w/n", 0o644, libc::O_CREAT | libc::O_RDWR)
        });
        host.answer("getattr", missing(), b"");
        host.answer("dirty", covered(&["/w/n"]), b"");
        creating.join().unwrap().unwrap();
        let renaming = on(&fs, |fs| {
            fs.layered_rename(layer(fs), "/w/n", "/w/b", false)
        });
        host.answer("getattr", missing(), b"");
        renaming.join().unwrap().unwrap();
        host.idle();
        assert!(fs.merged(layer(&fs), "/w/b").is_ok());
    }

    #[test]
    fn a_folder_that_holds_the_stores_entries_does_not_move() {
        let (fs, mut host, _scratch) = layered(1 << 20);
        let renaming = on(&fs, |fs| {
            fs.layered_rename(layer(fs), "/w/d", "/w/e", false)
        });
        host.answer("getattr", folder(), b"");
        host.answer("getattr", missing(), b"");
        assert_eq!(renaming.join().unwrap().unwrap_err(), Errno::EXDEV);
        host.idle();
    }

    #[test]
    fn a_folder_made_again_over_the_stores_moves() {
        let (fs, mut host, _scratch) = layered(1 << 20);
        let making = on(&fs, |fs| {
            fs.layered_make(layer(fs), "/w/d", true, Some(0o755), |at| {
                std::fs::create_dir(at)
            })
        });
        host.answer("getattr", missing(), b"");
        host.answer("dirty", covered(&["/w/d"]), b"");
        making.join().unwrap().unwrap();
        let renaming = on(&fs, |fs| {
            fs.layered_rename(layer(fs), "/w/d", "/w/e", false)
        });
        host.answer("getattr", missing(), b"");
        host.answer("getattr", folder(), b"");
        host.answer("dirty", covered(&["/w/e"]), b"");
        renaming.join().unwrap().unwrap();
        assert!(layer(&fs).upper.tree("e").is_dir());
        assert_eq!(fs.merged(layer(&fs), "/w/d").unwrap_err(), Errno::ENOENT);
        host.idle();
    }

    #[test]
    fn a_folder_the_merged_view_still_fills_is_not_removed() {
        let (fs, mut host, _scratch) = layered(1 << 20);
        let removing = on(&fs, |fs| fs.layered_remove(layer(fs), "/w/d", true));
        host.answer("getattr", folder(), b"");
        host.answer(
            "list",
            json!({"e": [["x", {"m": 0o100644}]], "k": true}),
            b"",
        );
        assert_eq!(removing.join().unwrap().unwrap_err(), Errno::ENOTEMPTY);
        host.idle();
    }

    #[test]
    fn a_new_name_the_merged_view_holds_already_marks_nothing() {
        let (fs, mut host, _scratch) = layered(1 << 20);
        let making = on(&fs, |fs| {
            fs.layered_make(layer(fs), "/w/d", true, Some(0o755), |at| {
                std::fs::create_dir(at)
            })
        });
        host.answer("getattr", folder(), b"");
        assert_eq!(making.join().unwrap().unwrap_err(), Errno::EEXIST);
        let creating = on(&fs, |fs| {
            let flags = libc::O_CREAT | libc::O_EXCL | libc::O_RDWR;
            fs.layered_create(layer(fs), "/w/a", 0o644, flags)
        });
        host.answer("getattr", file(3), b"");
        assert_eq!(creating.join().unwrap().unwrap_err(), Errno::EEXIST);
        host.idle();
        assert!(!layer(&fs).upper.nonempty().unwrap());
    }

    #[test]
    fn a_read_only_create_of_a_store_file_opens_it_from_the_store() {
        let (fs, mut host, _scratch) = layered(1 << 20);
        let creating = on(&fs, |fs| {
            fs.layered_create(layer(fs), "/w/a", 0o644, libc::O_CREAT | libc::O_RDONLY)
        });
        let unkept = json!({"a": {"m": 0o100644, "s": 3, "t": 1000.0}, "k": false});
        host.answer("getattr", unkept, b"");
        host.answer("open", json!({"fh": 7}), b"");
        let (_, attrs, fh, _) = creating.join().unwrap().unwrap();
        assert_eq!(attrs.size, 3);
        assert!(fs.st().opens[&fh].local.is_none());
        host.idle();
        assert!(!layer(&fs).upper.nonempty().unwrap());
    }

    #[test]
    fn a_handle_truncates_its_own_file_after_its_name_is_taken() {
        let (fs, mut host, _scratch) = layered(1 << 20);
        let create = |fs: &Arc<MirageFs>| {
            on(fs, |fs| {
                fs.layered_create(layer(fs), "/w/a", 0o644, libc::O_CREAT | libc::O_RDWR)
            })
        };
        let creating = create(&fs);
        host.answer("getattr", missing(), b"");
        host.answer("dirty", covered(&["/w/a"]), b"");
        let (_, _, fh, _) = creating.join().unwrap().unwrap();
        let old = local(&fs, fh);
        fs.write_local(layer(&fs), &old, 0, b"old").unwrap();
        let removing = on(&fs, |fs| fs.layered_remove(layer(fs), "/w/a", false));
        host.answer("getattr", missing(), b"");
        removing.join().unwrap().unwrap();
        let creating = create(&fs);
        host.answer("getattr", missing(), b"");
        let (_, _, fh, _) = creating.join().unwrap().unwrap();
        fs.write_local(layer(&fs), &local(&fs, fh), 0, b"new")
            .unwrap();
        let attrs = fs
            .layered_setattr(layer(&fs), "/w/a", Some(&old), None, Some(0), None, None)
            .unwrap();
        assert_eq!(attrs.size, 0);
        assert_eq!(old.metadata().unwrap().len(), 0);
        assert_eq!(std::fs::read(layer(&fs).upper.tree("a")).unwrap(), b"new");
        host.idle();
    }

    #[test]
    fn a_write_past_the_quota_fails_and_changes_nothing() {
        let (fs, mut host, _scratch) = layered(4);
        let creating = on(&fs, |fs| {
            fs.layered_create(layer(fs), "/w/n", 0o644, libc::O_CREAT | libc::O_RDWR)
        });
        host.answer("getattr", missing(), b"");
        host.answer("dirty", covered(&["/w/n"]), b"");
        let (_, _, fh, _) = creating.join().unwrap().unwrap();
        let file = local(&fs, fh);
        fs.write_local(layer(&fs), &file, 0, b"1234").unwrap();
        let full = fs.write_local(layer(&fs), &file, 4, b"5").unwrap_err();
        assert_eq!(full, Errno::from_i32(libc::ENOSPC));
        assert_eq!(file.metadata().unwrap().len(), 4);
    }

    #[test]
    fn a_file_in_a_store_folder_lands_under_a_copy_of_that_folder() {
        let (fs, mut host, _scratch) = layered(1 << 20);
        let creating = on(&fs, |fs| {
            fs.layered_create(layer(fs), "/w/d/n", 0o644, libc::O_CREAT | libc::O_RDWR)
        });
        host.answer("getattr", missing(), b"");
        host.answer("getattr", folder(), b"");
        host.answer("dirty", covered(&["/w/d/n"]), b"");
        creating.join().unwrap().unwrap();
        assert!(layer(&fs).upper.tree("d/n").is_file());
        let listing = on(&fs, |fs| fs.merged_rows(layer(fs), "/w/d"));
        host.answer(
            "list",
            json!({"e": [["old", {"m": 0o100644}]], "k": true}),
            b"",
        );
        let names: Vec<String> = listing
            .join()
            .unwrap()
            .unwrap()
            .into_iter()
            .map(|r| r.0)
            .collect();
        assert_eq!(names, vec!["old", "n"]);
    }
}
