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

import base64
import functools
import re
from dataclasses import dataclass

from mirage.commands.builtin.generic_bind.files import dispatched_call
from mirage.commands.builtin.utils.tree import depth_first
from mirage.commands.builtin.utils.types import Nested
from mirage.commands.spec import SPECS, parse_command
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.parser import parse_to_kwargs
from mirage.core.api.errors import ApiError
from mirage.errors import FsCondition, classify
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import encode_text
from mirage.types import FileType, PathSpec, word_text
from mirage.view.types import NamespaceLinks
from mirage.workspace.executor.builtins.metadata.xattr import (
    GETFATTR_USAGE,
    attr_error,
    attr_operands,
    attr_usage_refusal,
)
from mirage.workspace.executor.builtins.shared import result
from mirage.workspace.executor.builtins.types import Result
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.planner.types import WalkCall
from mirage.workspace.planner.walk import (
    WalkBudget,
    dispatched_read_tree,
    tree_walk,
)
from mirage.workspace.session import SessionState

_ENCODINGS = ("text", "hex", "base64")
_DEFAULT_MATCH = r"^user\."


def encode_value(value: bytes, encoding: str | None) -> bytes:
    """One value the way getfattr prints it after ``name=``.

    With no ``-e`` the value is text when at most one byte in eight is
    unprintable (a trailing NUL not counted) and base64 otherwise. Text
    escapes NUL, newline and carriage return as octal and ``"`` and
    ``\\`` with a backslash, and passes every other byte through raw;
    a trailing NUL is dropped.

    Args:
        value (bytes): the attribute value.
        encoding (str | None): ``text``, ``hex``, ``base64`` or None.
    """
    body = value[:-1] if value.endswith(b"\0") else value
    if encoding is None:
        unprintable = sum(1 for b in body if not 0x20 <= b <= 0x7E)
        encoding = "text" if len(body) >= unprintable * 8 else "base64"
    if encoding == "hex":
        return b"0x" + encode_text(value.hex())
    if encoding == "base64":
        return b"0s" + base64.b64encode(value)
    out = bytearray(b'"')
    for byte in body:
        if byte in (0, 0x0A, 0x0D):
            out += encode_text(f"\\{byte:03o}")
        elif byte in (0x22, 0x5C):
            out += bytes((0x5C, byte))
        else:
            out.append(byte)
    out += b'"'
    return bytes(out)


def _escaped(name: str) -> bytes:
    """A ``# file:`` name as attr writes it, for ``setfattr --restore`` to
    read back: a backslash, a newline and a carriage return as ``\\ooo``,
    every other byte as it is.

    Args:
        name (str): the name.
    """
    return b"".join(
        b"\\%03o" % byte if byte in b"\\\n\r" else bytes((byte,))
        for byte in encode_text(name)
    )


async def _walk(
    dispatch: DispatchFn,
    walk: tuple[WalkCall, WalkCall],
    links: NamespaceLinks,
    path: PathSpec,
    shown: str,
    logical: bool,
    deref: bool,
    budget: WalkBudget,
    home: str | None = None,
    inside: tuple[str, ...] = (),
) -> Nested[tuple[PathSpec, str]]:
    """A subtree in pre-order, the way nftw hands it to getfattr -R.

    Every entry is reported, links included. A link to a directory is
    descended only when ``deref`` says so: for every entry under ``-L``,
    and for an operand itself unless ``-P``, but never one the walk is
    inside, the loop it would repeat. Under ``--one-file-system`` a mount
    nested below is neither reported nor descended, as nftw skips another
    device.

    Args:
        dispatch (DispatchFn): op dispatcher, which follows a link.
        walk (tuple[WalkCall, WalkCall]): the walk's readdir and lstat,
            answered from a mount's ``read_tree`` where one answers.
        links (NamespaceLinks): the session's link table, which names
            the directory a listing comes from.
        path (PathSpec): the entry to report and maybe descend into.
        shown (str): its spelling in the ``# file:`` header.
        logical (bool): ``-L``, which descends every link below.
        deref (bool): whether this entry, if a link, is descended.
        budget (WalkBudget): the entries the operand's walk may still list.
        home (str | None): the operand's mount root, which every entry
            stays on, or None to cross into any mount.
        inside (tuple[str, ...]): the directories the walk is inside, each
            as the path it resolves to.
    """
    readdir, lstat = walk
    yield path, shown
    try:
        stat = await lstat(path)
        if stat.type == FileType.SYMLINK and deref:
            stat, _ = await dispatch("stat", path)
    except (FileNotFoundError, NotADirectoryError):
        return
    if stat.type != FileType.DIRECTORY:
        return
    here = links.follow(path.virtual)
    if here in inside:
        return
    # A directory a link leads onto another mount is reported, not
    # listed, as nftw stays on the operand's device.
    if (
        home is not None
        and budget.mounts is not None
        and budget.mounts.root_of(here) != home
    ):
        return
    if not budget.opens(here):
        return
    limit = budget.listing_limit(here)
    children = await (
        readdir(path) if limit is None else readdir(path, limit=limit)
    )
    for child in children:
        if not budget.spend(here):
            break
        name = child.rstrip("/").rsplit("/", 1)[-1]
        if (
            home is not None
            and budget.mounts is not None
            and budget.mounts.root_of(f"{here.rstrip('/')}/{name}") != home
        ):
            continue
        yield _walk(
            dispatch,
            walk,
            links,
            PathSpec.from_str_path(child.rstrip("/")),
            f"{shown.rstrip('/')}/{name}",
            logical,
            logical,
            budget,
            home,
            (*inside, here),
        )


@dataclass(frozen=True, slots=True)
class _Wanted:
    """Attribute selection and formatting shared by every path in one call."""

    name: str | None
    matcher: re.Pattern[str] | None
    dump: bool
    only_values: bool
    encoding: str | None
    nofollow: bool


async def handle_getfattr(
    namespace: Namespace,
    dispatch: DispatchFn,
    session: SessionState,
    args: list[str | PathSpec],
) -> Result:
    """getfattr: print the extended attributes of each path.

    Debian's attr 2.5.2, pinned in docker: a ``# file:`` block per path
    that has a matching attribute, names sorted, a blank line after
    each block, ``-d``/``-n`` adding ``="value"``, and the default match
    ``^user\\.`` (``-m -`` matches every name). The attributes are the
    dispatcher's: what was set on the path. ``-h`` reads a link's own
    attributes. ``-R`` stops after ``walk_limit`` entries of a
    mount, as ``ls -R`` does, and exits 1.

    Args:
        namespace (Namespace): addressing authority, for the mount table
            a walk is counted against.
        dispatch (DispatchFn): op dispatcher.
        session (SessionState): session whose cwd resolves operands.
        args (list[str | PathSpec]): the words after the command name.
    """
    spec = SPECS["getfattr"]
    parsed = parse_command(
        spec, [word_text(a) for a in args], session.cwd, "getfattr"
    )
    refused = attr_usage_refusal("getfattr", parsed, GETFATTR_USAGE)
    if refused is not None:
        return refused
    fl = FlagView(parse_to_kwargs(parsed), spec=spec)
    encoding = fl.as_str("encoding")
    targets = attr_operands(parsed, session.cwd)
    if (encoding is not None and encoding not in _ENCODINGS) or not targets:
        return result("getfattr", exit_code=2, stderr=GETFATTR_USAGE)
    pattern = fl.as_str("match")
    if pattern is None:
        pattern = _DEFAULT_MATCH
    try:
        matcher = None if pattern == "-" else re.compile(pattern)
    except re.error:
        return result(
            "getfattr",
            exit_code=1,
            stderr=f'getfattr: invalid regular expression "{pattern}"\n',
        )
    name = fl.as_str("name")
    want = _Wanted(
        name=name,
        matcher=matcher,
        dump=fl.as_bool("dump") or name is not None,
        only_values=fl.as_bool("only_values"),
        encoding=encoding,
        nofollow=fl.as_bool("no_dereference"),
    )
    absolute = fl.as_bool("absolute_names")
    out = bytearray()
    errors: list[str] = []
    failed = False
    warned = False
    links = namespace.session_links(session)
    mounts = links.mounts(True)
    walk = tree_walk(
        dispatched_read_tree(
            dispatch, links.mounts(False), links.follow_parent, True
        ),
        functools.partial(dispatched_call, dispatch, "readdir"),
        functools.partial(dispatched_call, dispatch, "stat", nofollow=True),
    )
    for target in targets:
        typed = target.raw_path
        entries = [(target, typed)]
        budget = WalkBudget(target, mounts)
        if fl.as_bool("recursive"):
            home = (
                mounts.root_of(links.follow(target.virtual))
                if fl.as_bool("one_file_system")
                else None
            )
            below = _walk(
                dispatch,
                walk,
                links,
                target,
                typed,
                fl.as_bool("logical"),
                not fl.as_bool("physical"),
                budget,
                home,
            )
            entries = [entry async for entry in depth_first(below)]
        for path, label in entries:
            header = label
            if not absolute and label.startswith("/"):
                header = label.lstrip("/") or "."
            try:
                block, missing = await _file_block(
                    dispatch, path, label, header, want, errors
                )
            except (OSError, ApiError) as exc:
                errors.append(f"getfattr: {label}: {attr_error(exc)}\n")
                failed = True
                continue
            if block and header != label and not warned:
                errors.append(
                    "getfattr: Removing leading '/' from absolute path names\n"
                )
                warned = True
            out += block
            failed = failed or missing
        errors.extend(f"getfattr: {line}\n" for line in budget.stopped)
        failed = failed or bool(budget.stopped)
    return result(
        "getfattr",
        out=bytes(out) or None,
        exit_code=1 if failed else 0,
        stderr="".join(errors) or None,
    )


async def _file_block(
    dispatch: DispatchFn,
    path: PathSpec,
    label: str,
    header: str,
    want: _Wanted,
    errors: list[str],
) -> tuple[bytes, bool]:
    """One path's output (its ``# file:`` block, or its bare values), and
    whether an attribute it was asked for is not set.

    An attribute that is not set is reported per name and skipped; any
    other failure (the path is missing) is the caller's to report.

    Args:
        dispatch (DispatchFn): op dispatcher.
        path (PathSpec): the path to read.
        label (str): its spelling as typed, which messages name.
        header (str): its spelling in the ``# file:`` header, which
            drops a leading ``/`` unless ``--absolute-names``.
        want (_Wanted): the requested attributes and output format.
        errors (list[str]): message accumulator.
    """
    if want.name is not None:
        names = [want.name]
    else:
        listed, _ = await dispatch("listxattr", path, nofollow=want.nofollow)
        names = [
            n for n in listed if want.matcher is None or want.matcher.search(n)
        ]
    out = bytearray()
    block = bytearray()
    missing = False
    for attr in names:
        if not want.dump and not want.only_values:
            block += encode_text(attr) + b"\n"
            continue
        try:
            value, _ = await dispatch(
                "getxattr", path, name=attr, nofollow=want.nofollow
            )
        except OSError as exc:
            if classify(exc) is not FsCondition.NO_XATTR:
                raise
            errors.append(f"{label}: {attr}: {attr_error(exc)}\n")
            missing = True
            continue
        if want.only_values:
            out += value
        else:
            block += (
                encode_text(attr)
                + b"="
                + encode_value(value, want.encoding)
                + b"\n"
            )
    if block:
        out += b"# file: " + _escaped(header) + b"\n" + block + b"\n"
    return bytes(out), missing
