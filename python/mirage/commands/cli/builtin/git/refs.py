# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import logging
import re
from collections.abc import Iterable, Sequence
from io import BytesIO

from dulwich.objects import ObjectID
from dulwich.refs import (
    DictRefsContainer,
    Ref,
    RefsContainer,
    SymrefLoop,
    read_packed_refs_with_peeled,
)

from mirage.commands.cli.builtin.git.constants import (
    GITDIR_FILE,
    HEAD,
    HEAD_REF,
    WORKTREES,
)
from mirage.commands.cli.builtin.git.errors import BadRefNameUpdateError
from mirage.commands.cli.builtin.git.io import (
    read_file,
    read_names,
    read_optional,
    remove_file,
    write_file,
)
from mirage.commands.cli.builtin.git.types import (
    HeadRef,
    Refspec,
    RepoLocation,
    SymbolicEnd,
)
from mirage.shell.bytes import decode_text, encode_text
from mirage.types import PathSpec
from mirage.utils.fnmatch import fnmatch
from mirage.utils.glob_walk import GLOB_CHARS
from mirage.utils.remnants import entry_name
from mirage.workspace.files import Files

logger = logging.getLogger(__name__)

HEAD_FILE = "HEAD"
PACKED_REFS = "packed-refs"
REFS_DIR = "refs"
SYMREF_PREFIX = "ref: "
BRANCH_PREFIX = "refs/heads/"
TAG_PREFIX = "refs/tags/"
REMOTE_PREFIX = "refs/remotes/"
# The options that name refs rather than one revision, and where the
# ones that name a kind of ref look.
ALL_REFS = "--all"
GLOB_OPTION = "--glob"
EXCLUDE_OPTION = "--exclude"
REF_NAMESPACES = {
    "--branches": BRANCH_PREFIX,
    "--tags": TAG_PREFIX,
    "--remotes": REMOTE_PREFIX,
}
MAX_SYMREF_DEPTH = 5
SAFE_ONE_LEVEL = re.compile(r"[A-Z_]+")
HEX_ID = re.compile(r"[0-9a-f]{40}")


def listed_refs(
    names: Iterable[str], word: str, excludes: Sequence[str]
) -> list[tuple[str, str]] | None:
    """The refs an option that lists them selects, each as the option
    spells it and in full, in the order given; None for any other word.

    A pattern with no glob character means everything under it, and
    ``--exclude`` reads the names the listing itself reads: short under
    a namespace, whole under ``--all`` and ``--glob``.

    Args:
        names (Iterable[str]): every ref's full name.
        word (str): the word as typed.
        excludes (Sequence[str]): the ``--exclude`` patterns before it.
    """
    name, has_value, value = word.partition("=")
    namespace = REF_NAMESPACES.get(name)
    if word == ALL_REFS:
        prefix, pattern = "", f"{REFS_DIR}/*"
    elif namespace is not None:
        prefix, pattern = namespace, namespace + "*"
        if has_value:
            pattern = _implied_glob(namespace + value, value)
    elif name == GLOB_OPTION and has_value:
        full = value if value.startswith("refs/") else "refs/" + value
        prefix, pattern = "", _implied_glob(full, value)
    else:
        return None
    return [
        (ref[len(prefix) :], ref)
        for ref in names
        if fnmatch(ref, pattern)
        and not excluded_ref(ref[len(prefix) :], excludes)
    ]


def excluded_ref(name: str, excludes: Sequence[str]) -> bool:
    """Whether an ``--exclude`` pattern matches a ref's name.

    Args:
        name (str): the name as the listing spells it.
        excludes (Sequence[str]): the patterns.
    """
    return any(fnmatch(name, pattern) for pattern in excludes)


def _implied_glob(full: str, value: str) -> str:
    """The pattern an option's value stands for: everything below it when
    it holds no glob character.

    Args:
        full (str): the value with its namespace before it.
        value (str): the value as typed.
    """
    if any(char in value for char in GLOB_CHARS):
        return full
    return f"{full}*" if full.endswith("/") else f"{full}/*"


async def read_head(vfs: Files, gitdir: PathSpec) -> HeadRef:
    """Resolve ``.git/HEAD`` to a branch name or a detached commit.

    HEAD holds either a symbolic ref (``ref: refs/heads/main``) or a raw
    object id when the checkout is detached. A ref outside ``refs/heads``
    keeps its full name, which is what git shows for a checked-out tag or
    remote-tracking ref.

    Args:
        vfs (Files): the session's files.
        gitdir (PathSpec): absolute virtual path of the ``.git`` directory.
    """
    raw = await read_file(vfs, gitdir.join(HEAD_FILE))
    text = decode_text(raw).strip()
    if not text.startswith(SYMREF_PREFIX):
        return HeadRef(branch=None, ref=None, commit=text or None)
    ref = text[len(SYMREF_PREFIX) :].strip()
    branch = (
        ref[len(BRANCH_PREFIX) :] if ref.startswith(BRANCH_PREFIX) else ref
    )
    return HeadRef(branch=branch, ref=ref, commit=None)


async def _walk_loose_refs(
    vfs: Files, root: PathSpec, prefix: str, refs: dict[Ref, bytes]
) -> None:
    """Collect loose refs under one directory into the ref table.

    Ref names nest arbitrarily (``refs/heads/feat/git-cli``,
    ``refs/remotes/origin/main``), so the walk recurses rather than
    listing one level.

    Args:
        vfs (Files): the session's files.
        root (PathSpec): absolute virtual path of the directory to walk.
        prefix (str): ref-name prefix accumulated so far.
        refs (dict[Ref, bytes]): ref table, updated in place.
    """
    for entry in await read_names(vfs, root):
        name = entry_name(entry)
        if not name:
            continue
        child = root.join(name)
        data = await read_optional(vfs, child)
        if data is None:
            await _walk_loose_refs(vfs, child, f"{prefix}/{name}", refs)
            continue
        value = data.strip()
        if value:
            refs[Ref(encode_text(f"{prefix}/{name}"))] = value


async def write_ref(
    vfs: Files, commondir: PathSpec, ref: str, sha: bytes
) -> None:
    """Point one ref at an object id, as a loose ref file.

    Always written loose, never into ``packed-refs``: git does the same
    for any ref it updates, and a loose file takes precedence over the
    packed copy, so a branch that was packed is correctly overridden
    rather than duplicated.

    Refs live in the common directory, so a branch made from a linked
    worktree is visible to the repository it was cut from, which is what
    makes ``git worktree`` share branches at all.

    A name whose path would leave the ref tree is refused here as git's
    ref transaction refuses it, whatever the caller checked: the name
    is joined onto the git directory, so ``refs/heads/../../config``
    would land on the repository's own configuration. Every verb checks
    its name before it gets here, so this is the last guard, not the
    refusal a user sees.

    Args:
        vfs (Files): the session's files.
        commondir (PathSpec): absolute virtual path of the shared git
            directory.
        ref (str): full ref name, e.g. ``refs/heads/main``.
        sha (bytes): hex object id the ref should name.

    Raises:
        BadRefNameUpdateError: a name ``safe_ref_name`` refuses.
    """
    if not safe_ref_name(ref):
        raise BadRefNameUpdateError(ref)
    await write_file(vfs, commondir.join(ref), sha + b"\n")


def without_packed(data: bytes, ref: str) -> bytes | None:
    """``packed-refs`` with one ref's lines removed, None if it held none.

    A packed ref is two lines rather than one when it is an annotated
    tag: the tag object's own id, then a ``^`` line holding the commit
    it peels to. The peeled line belongs to the ref above it, so
    dropping a ref drops the ``^`` line that follows it and nothing
    else.

    Args:
        data (bytes): the file as it stands.
        ref (str): full ref name to drop.
    """
    wanted = encode_text(ref)
    kept: list[bytes] = []
    dropped = False
    found = False
    for line in data.split(b"\n"):
        if line.startswith(b"^"):
            if not dropped:
                kept.append(line)
            continue
        dropped = False
        if line and not line.startswith(b"#"):
            space = line.find(b" ")
            if space != -1 and line[space + 1 :].strip() == wanted:
                dropped = True
                found = True
                continue
        kept.append(line)
    return b"\n".join(kept) if found else None


async def delete_ref(vfs: Files, commondir: PathSpec, ref: str) -> None:
    """Remove a ref, loose copy and packed copy alike.

    Both are removed because either alone can be what holds the ref,
    and removing only the loose one would report a deletion the next
    read undoes: after ``git pack-refs`` a ref exists nowhere else, and
    a force-updated one exists in both, where dropping the loose file
    would resurrect the older packed value.

    Args:
        vfs (Files): the session's files.
        commondir (PathSpec): absolute virtual path of the shared git
            directory.
        ref (str): full ref name.
    """
    await remove_file(vfs, commondir.join(ref))
    path = commondir.join(PACKED_REFS)
    data = await read_optional(vfs, path)
    if data is None:
        return
    rewritten = without_packed(data, ref)
    if rewritten is not None:
        await write_file(vfs, path, rewritten)


async def set_head(vfs: Files, gitdir: PathSpec, ref: str) -> None:
    """Point HEAD at a branch, symbolically.

    Args:
        vfs (Files): the session's files.
        gitdir (PathSpec): absolute virtual path of this checkout's git
            directory, which owns HEAD.
        ref (str): full ref name to attach to.
    """
    await write_file(
        vfs,
        gitdir.join(HEAD_FILE),
        encode_text(f"{SYMREF_PREFIX}{ref}\n"),
    )


async def detach_head(vfs: Files, gitdir: PathSpec, sha: bytes) -> None:
    """Point HEAD straight at a commit, detaching it from any branch.

    Args:
        vfs (Files): the session's files.
        gitdir (PathSpec): absolute virtual path of this checkout's git
            directory.
        sha (bytes): hex object id to check out.
    """
    await write_file(vfs, gitdir.join(HEAD_FILE), sha + b"\n")


class RefTable(DictRefsContainer):
    """Every ref, where a chain of symbolic refs that circles resolves to
    nothing, which is how git reads one."""

    def follow(self, name: Ref) -> tuple[list[Ref], ObjectID | None]:
        """The refs a name's chain passes through and the id it ends at.

        Args:
            name (Ref): the ref to follow.

        Returns:
            tuple[list[Ref], ObjectID | None]: the chain, and None for an
            id when it ends at nothing or circles.
        """
        try:
            return super().follow(name)
        except SymrefLoop as exc:
            logger.debug("symbolic ref %s circles: %s", name, exc)
            return [name], None


async def load_refs(
    vfs: Files, gitdir: PathSpec, commondir: PathSpec | None = None
) -> DictRefsContainer:
    """Read every ref a repository publishes, packed and loose.

    Both sources are needed and neither is optional: a freshly cloned
    repository keeps ``refs/remotes/origin/main`` only in
    ``packed-refs``, while a branch committed to since the last pack
    exists only as a loose file. Loose wins on a collision, which is
    git's own precedence.

    ``packed-refs`` records an annotated tag twice: the tag object's own
    id, then a ``^`` line holding the commit it points at. The peeled id
    is a lookup shortcut, not a separate ref, so it is read and
    discarded; resolving a tag loads the tag object and follows it. The
    reader that ignores peeled lines rejects the file outright, which is
    most real repositories.

    Refs come from two directories when the two differ. A linked
    worktree shares its branches with the repository it was cut from and
    keeps only its own HEAD and per-checkout refs (``refs/bisect``,
    ``refs/worktree``), so the shared table is read first and the
    worktree's own overrides it, then HEAD last of all.

    Args:
        vfs (Files): the session's files.
        gitdir (PathSpec): absolute virtual path of this checkout's git
            directory, which owns HEAD.
        commondir (PathSpec | None): absolute virtual path of the shared git
            directory, which owns the branches. None means it is the
            same directory, which is every ordinary checkout.
    """
    shared = commondir or gitdir
    refs: dict[Ref, bytes] = {}
    packed = await read_optional(vfs, shared.join(PACKED_REFS))
    if packed is not None:
        for sha, name, _peeled in read_packed_refs_with_peeled(
            BytesIO(packed)
        ):
            refs[name] = sha
    await _walk_loose_refs(vfs, shared.join(REFS_DIR), REFS_DIR, refs)
    if gitdir.virtual != shared.virtual:
        await _walk_loose_refs(vfs, gitdir.join(REFS_DIR), REFS_DIR, refs)
    head = await read_head(vfs, gitdir)
    if head.ref is not None:
        refs[HEAD_REF] = encode_text(f"{SYMREF_PREFIX}{head.ref}")
    elif head.commit is not None:
        refs[HEAD_REF] = head.commit.encode()
    return RefTable(refs)


async def other_heads(
    vfs: Files, location: RepoLocation, table: RefsContainer
) -> list[tuple[str, PathSpec, bytes]]:
    """The HEADs of a repository's other checkouts: git's name for each, its
    git directory and the commit it is at; none for one on a branch with no
    commit yet.

    The main checkout's is first, then the linked worktrees' by name,
    which git takes in the order the file system lists them (2.50.1).

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        table (RefsContainer): every ref, as load_refs reads them.
    """
    checkouts = [("main-worktree", location.commondir)]
    root = location.commondir.join(WORKTREES)
    for name in sorted(entry_name(e) for e in await read_names(vfs, root)):
        linked = root.join(name)
        if await read_optional(vfs, linked.join(GITDIR_FILE)):
            checkouts.append((f"{WORKTREES}/{name}", linked))
    heads = []
    for name, gitdir in checkouts:
        if gitdir.virtual == location.gitdir.virtual:
            continue
        value = await raw_ref(vfs, gitdir, RefTable({}), HEAD_FILE)
        if value is not None and value.startswith(SYMREF_PREFIX):
            branch = value.removeprefix(SYMREF_PREFIX).strip()
            value = await raw_ref(vfs, gitdir, table, branch)
        if value is not None and HEX_ID.fullmatch(value):
            heads.append((f"{name}/{HEAD_FILE}", gitdir, value.encode()))
    return heads


# Every byte git forbids anywhere in a ref name, on top of the control
# characters: the shell metacharacters that would make a name unusable
# as a revision, and the backslash.
FORBIDDEN_IN_REF = frozenset(" ~^:?*[\\")
LOCK_SUFFIX = ".lock"


def blocking_ref(known: set[Ref], ref: str) -> str | None:
    """The existing ref that stops a new one from being written.

    A ref is a path, so two of them cannot coexist when one spells a
    directory the other spells a file: with ``refs/tags/foo`` already
    there, ``refs/tags/foo/bar`` has no directory to live in, and with
    ``refs/tags/foo/bar`` there, ``refs/tags/foo`` has a directory
    standing on its name. git refuses both and names the ref already
    written; a repository can only ever hold one of the two shapes, so
    the two searches cannot both answer.

    Nothing below git's own storage can be relied on to say so. A disk
    mount raises whatever its host filesystem raises, which reaches the
    user as neither git's wording nor git's exit code, and a prefix
    store takes both keys happily and leaves a ref the loose-ref walk
    cannot find.

    Args:
        known (set[Ref]): every ref the repository holds.
        ref (str): the full ref name about to be written.

    Returns:
        str | None: the ref standing in the way, None when none does.
    """
    parts = ref.split("/")
    for depth in range(1, len(parts)):
        above = "/".join(parts[:depth])
        if Ref(encode_text(above)) in known:
            return above
    below = encode_text(f"{ref}/")
    found = sorted(name for name in known if name.startswith(below))
    return decode_text(found[0]) if found else None


def valid_ref_name(name: str) -> bool:
    """Whether a name passes git's ref rules (``git check-ref-format``).

    The rules, in git's own order: no component may start with ``.`` or
    end with ``.lock``; ``..`` may not appear; no control character,
    space or shell metacharacter; no leading, trailing or doubled ``/``;
    no trailing ``.``; and no ``@{``. Empty is refused too. A bare ``@``
    is refused only as a whole ref, and a name here always sits below
    ``refs/``, so it passes. Pinned against git 2.50.1.

    Args:
        name (str): the name below ``refs/heads/`` or ``refs/tags/``.
    """
    if not name or name.startswith("/") or name.endswith("/"):
        return False
    if "//" in name or ".." in name or "@{" in name or name.endswith("."):
        return False
    for ch in name:
        if ord(ch) < 0x20 or ord(ch) == 0x7F or ch in FORBIDDEN_IN_REF:
            return False
    for part in name.split("/"):
        if part.startswith(".") or part.endswith(LOCK_SUFFIX):
            return False
    return True


def valid_branch_name(name: str) -> bool:
    """Whether git takes a name for a new branch.

    git's ref rules, and two more that hold for a branch only: no
    leading ``-``, which would read as an option, and not ``HEAD``,
    which ``refs/heads/HEAD`` would make ambiguous with HEAD itself.
    Pinned against git 2.47.3.

    Args:
        name (str): the name below ``refs/heads/``.
    """
    return not name.startswith("-") and name != HEAD and valid_ref_name(name)


def whole_ref_name(name: str) -> bool:
    """Whether git's ref rules take a whole ref name, one level allowed.

    As ``git check-ref-format --allow-onelevel`` judges it: a bare
    ``@`` is the one name they refuse whole that they take below
    ``refs/``.

    Args:
        name (str): the full ref name.
    """
    return name != "@" and valid_ref_name(name)


async def raw_ref(
    vfs: Files, gitdir: PathSpec, table: RefsContainer, name: str
) -> str | None:
    """A ref's raw value, an object id or ``ref: <target>``, None for none.

    Read from the ref table, or for a one-level name outside it
    (``ORIG_HEAD`` and its kin) from the checkout's git directory, which
    is where git keeps them.

    Args:
        vfs (Files): the session's files.
        gitdir (PathSpec): this checkout's git directory.
        table (RefsContainer): every ref, as load_refs reads them.
        name (str): the full ref name.
    """
    known = table.read_ref(Ref(encode_text(name)))
    if known is not None:
        return decode_text(known)
    if name.startswith(f"{REFS_DIR}/"):
        return None
    data = await read_optional(vfs, gitdir.join(name))
    return None if data is None else decode_text(data).strip()


async def resolve_symbolic(
    vfs: Files,
    gitdir: PathSpec,
    table: DictRefsContainer,
    name: str,
    recurse: bool,
) -> SymbolicEnd | None:
    """Follow a symbolic ref the way git resolves one, without reading
    the object it lands on.

    One hop when ``recurse`` is off, otherwise to the end of the chain,
    which may name a ref that does not exist yet (an unborn branch).
    None where git finds no such ref: a name its rules refuse, or a
    chain more than five deep. Pinned against git 2.47.3.

    Args:
        vfs (Files): the session's files.
        gitdir (PathSpec): this checkout's git directory.
        table (DictRefsContainer): every ref, as load_refs reads them.
        name (str): the full ref name to start from.
        recurse (bool): follow every hop rather than the first.
    """
    if not whole_ref_name(name):
        return None
    current = name
    symbolic = False
    for _ in range(MAX_SYMREF_DEPTH):
        raw = await raw_ref(vfs, gitdir, table, current)
        if raw is None or not raw.startswith(SYMREF_PREFIX):
            return SymbolicEnd(name=current, symbolic=symbolic)
        symbolic = True
        current = raw[len(SYMREF_PREFIX) :].strip()
        if not recurse:
            return SymbolicEnd(name=current, symbolic=symbolic)
        if not whole_ref_name(current):
            return None
    return None


def safe_ref_name(name: str) -> bool:
    """Whether git lets a ref update write a name it has no object
    for.

    Below ``refs/``, a path with no empty, ``.`` or ``..`` component;
    anywhere else, capitals and underscores only, which is HEAD and its
    kin. Pinned against git 2.47.3.

    Args:
        name (str): the full ref name about to be written.
    """
    if name.startswith(f"{REFS_DIR}/"):
        return all(
            part not in ("", ".", "..")
            for part in name[len(REFS_DIR) + 1 :].split("/")
        )
    return SAFE_ONE_LEVEL.fullmatch(name) is not None


def parse_refspec(text: str) -> Refspec:
    """Split a refspec into its source, destination and force flag.

    Args:
        text (str): the refspec as typed or configured.
    """
    force = text.startswith("+")
    src, colon, dst = text[1 if force else 0 :].partition(":")
    return Refspec(src, dst if colon and dst else None, force)


def mapped(spec: Refspec, name: str) -> str | None:
    """The local ref a refspec maps a remote ref to, None when unmatched.

    Args:
        spec (Refspec): the refspec.
        name (str): the remote ref name.
    """
    if "*" not in spec.src:
        return (spec.dst or "") if name == spec.src else None
    head, tail = spec.src.split("*", 1)
    if (
        len(name) < len(head) + len(tail)
        or not name.startswith(head)
        or not name.endswith(tail)
    ):
        return None
    middle = name[len(head) : len(name) - len(tail)]
    if not spec.dst:
        return ""
    before, star, after = spec.dst.partition("*")
    return f"{before}{middle}{after}" if star else spec.dst
