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

import asyncio
import re
from collections.abc import AsyncIterator

from dulwich.objects import Commit, ObjectID, ShaFile, Tag, Tree
from dulwich.repo import BaseRepo

from mirage.commands.builtin.utils.stream import read_stdin_async
from mirage.commands.cli.builtin.git.constants import (
    GITLINK,
    OBJECT_TYPES,
    TREE,
)
from mirage.commands.cli.builtin.git.errors import (
    AmbiguousArgumentError,
    GitError,
    IncompatibleOptionsError,
    PathNotInIndexError,
    PathNotInRevisionError,
    UsageError,
)
from mirage.commands.cli.builtin.git.render import quote_path
from mirage.commands.cli.builtin.git.repo import config_bool
from mirage.commands.cli.builtin.git.revparse import resolve_object
from mirage.commands.cli.builtin.git.seen import (
    guarded,
    located,
    place_named,
    rooted,
    shown_items,
    shown_raw,
)
from mirage.commands.cli.builtin.git.session import opened
from mirage.commands.cli.builtin.git.util import (
    check_switches,
    require_vfs,
    verb_usage,
)
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.shell.bytes import decode_text, encode_text
from mirage.types import PathSpec

# The query modes, each named by the switch that selects it.
QUERIES = ("t", "s", "e", "p")
BATCH_FORMAT = "%(objectname) %(objecttype) %(objectsize)"
FORMAT_ATOM = re.compile(r"%\(([^)]*)\)")
BATCH_ATOMS = frozenset({"objectname", "objecttype", "objectsize", "rest"})
HEX_ID = re.compile(r"[0-9a-f]{40}")


def named_object(repo: BaseRepo, name: str) -> ShaFile:
    """The object a name stands for, in cat-file's words when it stands
    for none.

    Args:
        repo (BaseRepo): the opened repository.
        name (str): the object name as typed.
    """
    try:
        return resolve_object(repo, name)
    except (PathNotInIndexError, PathNotInRevisionError) as exc:
        raise GitError(exc.plain) from exc
    except AmbiguousArgumentError as exc:
        raise GitError(f"Not a valid object name {name}") from exc


def peeled(repo: BaseRepo, obj: ShaFile, want: str) -> ShaFile | None:
    """An object peeled down to a type, as ``git cat-file <type>``
    peels it: a tag to what it points at and a commit to its tree; None
    when the chain never reaches the type.

    Args:
        repo (BaseRepo): the opened repository.
        obj (ShaFile): the object the name stood for.
        want (str): the type asked for.
    """
    while obj.type_name.decode() != want:
        if isinstance(obj, Tag):
            obj = repo[obj.object[1]]
            # A tag can point past every commit at a tree or a blob,
            # which is there only where the session is shown it.
            if located(repo, obj) is None:
                return None
        elif isinstance(obj, Commit) and want == "tree":
            rooted(repo, obj.tree)
            obj = repo[obj.tree]
        else:
            return None
    return obj


def typed_bytes(repo: BaseRepo, name: str, want: str) -> bytes | None:
    """The stored bytes of what a name stands for, peeled to a type, as
    the session is shown them; None when the chain never reaches the
    type. Off the event loop, since peeling may look for where the
    session sees a target.

    Args:
        repo (BaseRepo): the opened repository.
        name (str): the object name as typed.
        want (str): the type asked for.
    """
    obj = peeled(repo, named_object(repo, name), want)
    if obj is None:
        return None
    return shown_raw(repo, obj, name)


def pretty(repo: BaseRepo, obj: ShaFile, name: str, fully: bool) -> bytes:
    """``-p``: a tree as ls-tree lists it, the entries the session sees
    at the place the name gave it, any other object as stored.

    Args:
        repo (BaseRepo): the opened repository.
        obj (ShaFile): the object.
        name (str): the object name as typed.
        fully (bool): the value of ``core.quotepath``.
    """
    if not isinstance(obj, Tree):
        return obj.as_raw_string()
    kinds = {TREE: b"tree", GITLINK: b"commit"}
    return b"".join(
        b"%06o %s %s\t%s\n"
        % (
            mode,
            kinds.get(mode, b"blob"),
            sha,
            encode_text(quote_path(decode_text(entry), False, fully)),
        )
        for entry, mode, sha in shown_items(
            repo, obj, place_named(repo, name, obj.id)
        )
    )


def _query(
    repo: BaseRepo, mode: str, name: str, fully: bool
) -> tuple[bytes, int]:
    """One query mode's answer for one name, and its exit status.

    Args:
        repo (BaseRepo): the opened repository.
        mode (str): one of ``QUERIES``.
        name (str): the object name as typed.
        fully (bool): the value of ``core.quotepath``.
    """
    if mode == "e" and HEX_ID.fullmatch(name):
        if not guarded(repo):
            return b"", 0 if ObjectID(
                encode_text(name)
            ) in repo.object_store else 1
        # The session could be hiding what the id names, so only an
        # object it is shown exists; any other is as silent as none.
        try:
            named_object(repo, name)
        except GitError:
            return b"", 1
        return b"", 0
    obj = named_object(repo, name)
    if mode == "t":
        return obj.type_name + b"\n", 0
    if mode == "s":
        raw = shown_raw(repo, obj, name)
        return b"%d\n" % len(raw), 0
    if mode == "e":
        return b"", 0
    return pretty(repo, obj, name, fully), 0


def _batch_head(
    repo: BaseRepo, line: str, template: str
) -> tuple[bytes, ObjectID | None, str]:
    """One ``--batch``/``--batch-check`` format line, the id it names
    and the name; ``<name> missing`` and None for a name that stands for
    nothing. With ``%(rest)`` in the format the name ends at the first
    blank and the rest of the line is ``%(rest)``.

    Args:
        repo (BaseRepo): the opened repository.
        line (str): one line of input.
        template (str): the format.
    """
    name, rest = line, ""
    if "%(rest)" in template:
        name, _, rest = line.partition(" ")
    try:
        obj = resolve_object(repo, name)
    except GitError:
        return encode_text(f"{name} missing\n"), None, name
    atoms = {
        "objectname": obj.id.decode(),
        "objecttype": obj.type_name.decode(),
        "objectsize": str(len(shown_raw(repo, obj, name))),
        "rest": rest,
    }
    head = FORMAT_ATOM.sub(lambda m: atoms[m.group(1)], template)
    return encode_text(f"{head}\n"), obj.id, name


async def _batch_lines(
    repo: BaseRepo,
    heads: list[tuple[bytes, ObjectID | None, str]],
    contents: bool,
) -> AsyncIterator[bytes]:
    """The batch answers in order, each object's bytes read only when its
    turn comes, so a long ``--batch`` never holds every object at once; a
    record goes out whole or not at all.

    Args:
        repo (BaseRepo): the opened repository.
        heads (list[tuple[bytes, ObjectID | None, str]]): each line's
            format answer, the id it names and the name.
        contents (bool): ``--batch``, which prints the bytes too.
    """
    for head, sha, name in heads:
        if not contents or sha is None:
            yield head
            continue
        obj = await asyncio.to_thread(repo.__getitem__, sha)
        raw = await asyncio.to_thread(shown_raw, repo, obj, name)
        yield head + raw + b"\n"


async def cat_file(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """``git cat-file``: an object's type, size, existence or content, for one
    name, a ``<type> <object>`` pair or each stdin line under ``--batch``.
    Pinned against git 2.50.1.

    Args:
        client (BackendClient): git reaches no service.
        paths (list[PathSpec]): the path operands; git declares none.
        texts (list[str]): the operands.
        ctx (Context): the line's context.
    """
    fl = FlagView(ctx.flags)
    check_switches(ctx, texts)
    modes = fl.typed_order(*QUERIES)
    if len(modes) > 1:
        raise IncompatibleOptionsError(f"-{modes[1]}", f"-{modes[0]}")
    batch = fl.typed_order("batch", "batch_check")
    if batch:
        if texts:
            raise UsageError(
                "",
                "fatal: batch modes take no arguments\n\n" + verb_usage(ctx),
            )
        value = fl.raw(batch[-1])
        template = value if isinstance(value, str) else BATCH_FORMAT
        for found in FORMAT_ATOM.finditer(template):
            if found.group(1) not in BATCH_ATOMS:
                raise GitError(f"bad cat-file format: {found.group(0)}")
        repo, _ = await opened(ctx, fl)
        text = decode_text(await read_stdin_async(ctx.stdin) or b"")
        lines = text.split("\n")
        if lines[-1] == "":
            lines.pop()
        heads = [
            await asyncio.to_thread(_batch_head, repo, line, template)
            for line in lines
        ]
        contents = batch[-1] == "batch"
        return _batch_lines(repo, heads, contents), IOResult()
    if not modes and not texts:
        raise UsageError("", verb_usage(ctx))
    if modes:
        if not texts:
            raise UsageError(
                "",
                f"fatal: <object> required with '-{modes[0]}'\n\n"
                + verb_usage(ctx),
            )
        if len(texts) > 1:
            raise UsageError(
                "", "fatal: too many arguments\n\n" + verb_usage(ctx)
            )
        repo, location = await opened(ctx, fl)
        fully = await config_bool(
            require_vfs(ctx), location, b"core", b"quotepath", True
        )
        out, code = await asyncio.to_thread(
            _query, repo, modes[0], texts[0], fully
        )
        return out or None, IOResult(exit_code=code)
    if len(texts) != 2:
        raise UsageError(
            "",
            "fatal: only two arguments allowed in <type> <object> mode, "
            f"not {len(texts)}\n\n" + verb_usage(ctx),
        )
    kind, name = texts
    if kind not in OBJECT_TYPES:
        raise GitError(f'invalid object type "{kind}"')
    repo, _ = await opened(ctx, fl)
    raw = await asyncio.to_thread(typed_bytes, repo, name, kind)
    if raw is None:
        raise GitError(f"git cat-file {name}: bad file")
    return raw, IOResult()
