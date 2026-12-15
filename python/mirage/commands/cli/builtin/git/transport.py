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
import base64
import hashlib
import logging
import re
import stat
import struct
import zlib
from collections import deque
from collections.abc import AsyncGenerator, Callable, Iterator, Mapping
from contextlib import aclosing
from dataclasses import dataclass, field
from urllib.parse import unquote, urlsplit, urlunsplit

from dulwich.objects import Blob, Commit, ObjectID, Tag, Tree
from dulwich.repo import BaseRepo

from mirage.commands.builtin.errors import HttpConnectError
from mirage.commands.builtin.utils.http import http_request
from mirage.commands.cli.builtin.git.constants import GITLINK
from mirage.commands.cli.builtin.git.discover import discover
from mirage.commands.cli.builtin.git.errors import (
    GitError,
    MissingRepositoryError,
)
from mirage.commands.cli.builtin.git.io import (
    stat_of,
)
from mirage.commands.cli.builtin.git.refs import SYMREF_PREFIX, read_head
from mirage.commands.cli.builtin.git.repo import open_repo
from mirage.commands.cli.builtin.git.util import require_vfs
from mirage.commands.config import Context
from mirage.io.cooperative import chunks
from mirage.io.stream import close_quietly
from mirage.io.types import ByteSource, materialize
from mirage.types import PathSpec

logger = logging.getLogger(__name__)

FLUSH = b"0000"
SERVICE = "git-upload-pack"
# What mirage asks an upload-pack for: no progress chatter, packs carried on
# the side band so an error can interrupt them, offset deltas, and the
# annotated tags that point into what is sent. Never thin-pack: a thin pack
# names bases outside itself, which a stored pack cannot hold.
CAPABILITIES = (
    "side-band-64k ofs-delta include-tag no-progress agent=git/mirage"
)
USER_AGENT = "git/mirage"
PACK_BAND, ERROR_BAND = 1, 3
REMOTE_HELPER = re.compile(r"^([A-Za-z][A-Za-z0-9+.-]*)://")
SCP_LIKE = re.compile(r"^[^/:]+:")
# The places git tries for a local repository path, in the order it
# prefers them.
REPO_SUFFIXES = ("/.git", "", ".git/.git", ".git")
SYMREF_HEAD = "symref=HEAD:"
PEELED = "^{}"
SHALLOW_LINE = b"shallow "
UNSHALLOW_LINE = b"unshallow "


@dataclass(frozen=True, slots=True)
class Advertisement:
    """What a remote publishes before anything is fetched.

    Args:
        refs (dict[str, str]): every ref name and the object id it holds,
            ``HEAD`` included when the remote has one.
        peeled (dict[str, str]): the commit each annotated tag peels to.
        head (str | None): the ref HEAD points at, None when it is
            detached or the remote does not say.
        symrefs (dict[str, str]): every symbolic ref and its target, for
            a remote that says.
        supports_filter (bool): the remote accepts an object filter in
            an upload-pack request.
    """

    refs: dict[str, str] = field(default_factory=dict)
    peeled: dict[str, str] = field(default_factory=dict)
    head: str | None = None
    symrefs: dict[str, str] = field(default_factory=dict)
    supports_filter: bool = False


def _nothing() -> AsyncGenerator[bytes, None]:
    """A pack with nothing in it, as a fetch that needs nothing gets."""
    return chunks(b"")


@dataclass(frozen=True, slots=True)
class Fetched:
    """What one fetch brought back.

    Args:
        pack (AsyncGenerator[bytes, None]): the packfile as it arrives,
            nothing for none.
        shallow (tuple[str, ...]): the commits whose parents were left
            out, which a shallow repository lists in ``.git/shallow``.
        unshallow (tuple[str, ...]): previous cuts this fetch crossed.
    """

    pack: AsyncGenerator[bytes, None] = field(default_factory=_nothing)
    shallow: tuple[str, ...] = ()
    unshallow: tuple[str, ...] = ()


def pkt_line(data: bytes) -> bytes:
    """One pkt-line: four hex digits of length, then the payload.

    Args:
        data (bytes): the payload.
    """
    return b"%04x" % (len(data) + 4) + data


def pkt_lines(data: bytes) -> Iterator[bytes | None]:
    """Split a pkt-line stream, yielding None for each flush.

    Args:
        data (bytes): the stream.
    """
    at = 0
    while at < len(data):
        head = data[at : at + 4]
        try:
            size = int(head, 16)
        except ValueError:
            raise GitError(
                "protocol error: bad line length character: "
                f"{head.decode('latin-1')}"
            ) from None
        if size == 0:
            yield None
            at += 4
            continue
        yield data[at + 4 : at + size]
        at += size


async def pkt_stream(body: ByteSource) -> AsyncGenerator[bytes | None, None]:
    """Split a pkt-line stream as it arrives, yielding None for each
    flush; only the line being read is held.

    Args:
        body (ByteSource): the stream.
    """
    held = b""
    async with aclosing(chunks(body)) as source:
        async for chunk in source:
            held += chunk
            at = 0
            while len(held) - at >= 4:
                head = held[at : at + 4]
                try:
                    size = int(head, 16)
                except ValueError:
                    raise GitError(
                        "protocol error: bad line length character: "
                        f"{head.decode('latin-1')}"
                    ) from None
                if size == 0:
                    yield None
                    at += 4
                    continue
                if len(held) - at < size:
                    break
                yield held[at + 4 : at + size]
                at += size
            held = held[at:]
    if held:
        raise GitError("the remote end hung up unexpectedly")


async def _pack_chunks(
    repo: BaseRepo, oids: list[ObjectID]
) -> AsyncGenerator[bytes, None]:
    """A pack of ``oids`` as git's pack-objects writes one without
    deltas: each object read and compressed in turn, so only one is
    held, then the checksum of every byte before it.

    Args:
        repo (BaseRepo): the repository sending objects.
        oids (list[ObjectID]): the objects to send.
    """
    total = hashlib.sha1()
    header = b"PACK" + struct.pack(">II", 2, len(oids))
    total.update(header)
    yield header
    for oid in oids:
        kind, raw = await asyncio.to_thread(repo.object_store.get_raw, oid)
        size = len(raw)
        head = bytearray([(kind << 4) | (size & 15)])
        size >>= 4
        while size:
            head[-1] |= 0x80
            head.append(size & 0x7F)
            size >>= 7
        entry = bytes(head) + zlib.compress(raw)
        total.update(entry)
        yield entry
    yield total.digest()


def parse_advertisement(lines: Iterator[bytes | None]) -> Advertisement:
    """Read a protocol v0 ref advertisement.

    Args:
        lines (Iterator[bytes | None]): its pkt-lines, flushes as None.
    """
    refs: dict[str, str] = {}
    peeled: dict[str, str] = {}
    supports_filter = False
    head = None
    for line in lines:
        if line is None:
            continue
        text = line.rstrip(b"\n")
        if b"\0" in text:
            text, caps = text.split(b"\0", 1)
            for cap in caps.decode().split():
                if cap.startswith(SYMREF_HEAD):
                    head = cap[len(SYMREF_HEAD) :]
                if cap == "filter":
                    supports_filter = True
        oid, _, name = text.decode().partition(" ")
        if name == "capabilities^{}":
            continue
        if name.endswith(PEELED):
            peeled[name[: -len(PEELED)]] = oid
        else:
            refs[name] = oid
    return Advertisement(refs, peeled, head, supports_filter=supports_filter)


def display_url(url: str) -> str:
    """A remote's URL as git prints it: no credentials, no ``.git``.

    Args:
        url (str): the URL or path as configured.
    """
    parts = urlsplit(url)
    if parts.scheme and parts.netloc and "@" in parts.netloc:
        url = urlunsplit(parts._replace(netloc=parts.netloc.rsplit("@")[-1]))
    url = url.rstrip("/")
    return url[:-4] if url.endswith(".git") and len(url) > 4 else url


def missing_objects(
    repo: BaseRepo,
    wants: list[str],
    has: Callable[[ObjectID], bool],
    depth: int | None = None,
    previous: tuple[str, ...] = (),
) -> tuple[list[ObjectID], list[bytes], list[bytes]]:
    """Every object reachable from ``wants`` that the other side lacks.

    Commits the receiver holds end the walk unless a depth was given.
    With a depth, walk even those commits to find where the new cut falls
    and which old cuts to lift. Count breadth first from one at each want,
    a tag's target at the tag's own step. A commit the sender itself holds
    shallow is always cut there. Skip trees the receiver holds and never
    follow gitlinks.

    Args:
        repo (BaseRepo): the repository sending objects.
        wants (list[str]): the object ids asked for.
        has (Callable[[bytes], bool]): whether the receiver holds an id.
        depth (int | None): ``--depth``, None for the whole history.
        previous (tuple[str, ...]): the receiver's shallow commits.

    Returns:
        tuple[list[ObjectID], list[bytes], list[bytes]]: the ids to send,
        the commits cut shallow, and the previous cuts lifted.
    """
    sending: list[ObjectID] = []
    boundary: list[bytes] = []
    shallow: list[bytes] = []
    unshallow: list[bytes] = []
    cuts = {oid.encode() for oid in previous}
    seen: set[bytes] = set()
    queue = deque((want.encode(), 1) for want in wants)
    take = queue.pop if depth is None else queue.popleft
    now = queue.append if depth is None else queue.appendleft
    grafts = repo.get_shallow()
    trees: list[bytes] = []
    held: set[bytes] = set()
    while queue:
        oid, level = take()
        if oid in seen:
            continue
        seen.add(oid)
        known = has(ObjectID(oid))
        if known:
            boundary.append(oid)
            if depth is None:
                continue
        try:
            obj = repo.object_store[ObjectID(oid)]
        except KeyError as exc:
            raise GitError(
                f"remote error: upload-pack: not our ref {oid.decode()}"
            ) from exc
        # Direct tree wants need the same walk as a commit's tree. An
        # explicit blob can also occur in that walk and is sent just once.
        if isinstance(obj, Tree):
            if not known:
                trees.append(oid)
            continue
        if not known:
            sending.append(ObjectID(oid))
        if isinstance(obj, Blob):
            held.add(oid)
        elif isinstance(obj, Tag):
            now((obj.object[1], level))
        elif isinstance(obj, Commit):
            if not known:
                trees.append(obj.tree)
            if oid in grafts or (depth is not None and level >= depth):
                shallow.append(oid)
            else:
                if oid in cuts:
                    unshallow.append(oid)
                queue.extend((parent, level + 1) for parent in obj.parents)
    if not trees:
        return sending, shallow, unshallow
    for oid in boundary:
        obj = repo.object_store[ObjectID(oid)]
        if isinstance(obj, Commit):
            _walk_tree(repo, obj.tree, held, None)
    for tree in trees:
        _walk_tree(repo, tree, held, sending)
    return sending, shallow, unshallow


def _walk_tree(
    repo: BaseRepo,
    tree: bytes,
    held: set[bytes],
    sending: list[ObjectID] | None,
) -> None:
    """Visit a tree once, collecting what is new into ``sending``.

    A tree's entries say which are trees, so only trees are read; a
    blob is sent by id, read once its pack is written.

    Args:
        repo (BaseRepo): the repository holding the tree.
        tree (bytes): the tree id.
        held (set[bytes]): ids already visited or already held.
        sending (list[ObjectID] | None): where new ids go, None to only
            mark the tree as held.
    """
    stack = [tree]
    while stack:
        oid = stack.pop()
        if oid in held:
            continue
        held.add(oid)
        if sending is not None:
            sending.append(ObjectID(oid))
        obj = repo.object_store[ObjectID(oid)]
        if not isinstance(obj, Tree):
            continue
        for _, mode, sha in obj.iteritems():
            if mode == GITLINK or sha in held:
                continue
            if stat.S_ISDIR(mode):
                stack.append(sha)
                continue
            held.add(sha)
            if sending is not None:
                sending.append(ObjectID(sha))


class LocalTransport:
    """A repository inside the workspace, read through the dispatcher.

    Args:
        repo (BaseRepo): the source repository, opened.
        head (str | None): the ref its HEAD points at.
    """

    def __init__(self, repo: BaseRepo, head: str | None) -> None:
        self._repo = repo
        self._head = head

    async def advertise(self) -> Advertisement:
        """The source's refs, as upload-pack would advertise them."""
        return await asyncio.to_thread(self._advertised)

    def _advertised(self) -> Advertisement:
        store = self._repo.object_store
        refs: dict[str, str] = {}
        peeled: dict[str, str] = {}
        symrefs: dict[str, str] = {}
        for name in sorted(self._repo.refs.allkeys()):
            try:
                oid = self._repo.refs[name]
            except KeyError as exc:
                logger.debug("ref %r names no commit yet: %s", name, exc)
                continue
            if name != b"HEAD" and not name.startswith(b"refs/"):
                continue
            refs[name.decode()] = oid.decode()
            raw = self._repo.refs.read_ref(name) or b""
            text = raw.decode()
            if text.startswith(SYMREF_PREFIX):
                symrefs[name.decode()] = text[len(SYMREF_PREFIX) :]
            obj = store[oid]
            while isinstance(obj, Tag):
                obj = store[obj.object[1]]
            if obj.id != oid:
                peeled[name.decode()] = obj.id.decode()
        return Advertisement(refs, peeled, self._head, symrefs)

    async def fetch_pack(
        self,
        wants: list[str],
        haves: list[str],
        has: Callable[[ObjectID], bool],
        depth: int | None = None,
        shallow: tuple[str, ...] = (),
    ) -> Fetched:
        """A pack of everything reachable from ``wants`` the receiver
        lacks, as it is written.

        Args:
            wants (list[str]): the object ids asked for.
            haves (list[str]): the receiver's ref tips; unused here,
                where ``has`` answers directly.
            has (Callable[[bytes], bool]): whether the receiver holds
                an id.
            depth (int | None): how many commits deep to fetch, None
                for all of them.
            shallow (tuple[str, ...]): the receiver's shallow commits.
        """
        objects, cut, lifted = await asyncio.to_thread(
            missing_objects, self._repo, wants, has, depth, shallow
        )
        return Fetched(
            _pack_chunks(self._repo, objects) if objects else _nothing(),
            tuple(oid.decode() for oid in cut),
            tuple(oid.decode() for oid in lifted),
        )


class HttpTransport:
    """A remote reached over git's smart HTTP protocol, version 0.

    The credentials a URL carried belong to its origin: when the first
    request is redirected to another one they are dropped, as git reads
    credentials again from the URL it was sent to. Configured headers go
    with every request, which is what git does with ``http.extraHeader``.

    Args:
        url (str): the repository URL, credentials stripped.
        headers (dict[str, str]): extra headers for every request.
        credentials (dict[str, str]): the Authorization header the URL's
            userinfo spelled, empty for none.
    """

    def __init__(
        self, url: str, headers: dict[str, str], credentials: dict[str, str]
    ) -> None:
        self._url = url.rstrip("/")
        self._headers = {"User-Agent": USER_AGENT, **headers}
        self._credentials = credentials
        self._configured = "Authorization" in headers
        self._supports_filter = False
        self._blob_filter = False

    async def _request(
        self,
        url: str,
        method: str,
        headers: dict[str, str],
        body: bytes | None,
    ) -> ByteSource:
        try:
            resp = await http_request(
                url,
                method,
                {**self._headers, **self._credentials, **headers},
                body,
                None,
                follow_redirects=True,
                stream=True,
            )
        except HttpConnectError as exc:
            raise GitError(f"unable to access '{self._url}/': {exc}") from exc
        try:
            if resp.status in (401, 403):
                if self._configured or self._credentials:
                    raise GitError(f"Authentication failed for '{self._url}/'")
                host = urlunsplit(
                    urlsplit(self._url)._replace(path="", query="")
                )
                raise GitError(
                    f"could not read Username for '{host}': "
                    "terminal prompts disabled"
                )
            if resp.status == 404:
                raise GitError(f"repository '{self._url}/' not found")
            if resp.is_error:
                raise GitError(
                    f"unable to access '{self._url}/': The requested "
                    f"URL returned error: {resp.status}"
                )
        except GitError:
            await close_quietly(resp.body)
            raise
        if method == "GET":
            moved = resp.url.split("/info/refs", 1)[0]
            before, after = urlsplit(self._url), urlsplit(moved)
            if (after.scheme, after.netloc.lower()) != (
                before.scheme,
                before.netloc.lower(),
            ):
                self._credentials = {}
            self._url = moved
        return resp.body

    async def advertise(self) -> Advertisement:
        """GET ``info/refs`` for upload-pack and read what it lists."""
        self._supports_filter = False
        body = await materialize(
            await self._request(
                f"{self._url}/info/refs?service={SERVICE}", "GET", {}, None
            )
        )
        lines = pkt_lines(body)
        first = next(lines, None)
        if (
            first is None
            or first.rstrip(b"\n") != f"# service={SERVICE}".encode()
        ):
            raise GitError(
                f"repository '{self._url}/' is not a smart HTTP git server"
            )
        adv = parse_advertisement(lines)
        self._supports_filter = adv.supports_filter
        return adv

    def enable_blob_filter(self) -> None:
        """Request trees and commits only. The caller must fetch any
        needed blobs separately.
        """
        if not self._supports_filter:
            raise GitError("remote does not advertise filter support")
        self._blob_filter = True

    async def fetch_pack(
        self,
        wants: list[str],
        haves: list[str],
        has: Callable[[ObjectID], bool],
        depth: int | None = None,
        shallow: tuple[str, ...] = (),
    ) -> Fetched:
        """POST the wants and haves to upload-pack; return the pack as it
        arrives.

        A shallow receiver names its shallow commits, so the server does
        not count what lies past them as held, and a depth sends
        ``deepen``; both ask for the ``shallow`` capability, and the
        server names each commit it cut in a ``shallow`` line ahead of
        the pack, which is read before this returns.

        Args:
            wants (list[str]): the object ids asked for.
            haves (list[str]): the receiver's ref tips, so the server
                leaves out what they reach.
            has (Callable[[bytes], bool]): unused here, where the server
                works out what to leave out from ``haves``.
            depth (int | None): how many commits deep to fetch, None
                for all of them.
            shallow (tuple[str, ...]): the receiver's shallow commits.
        """
        if not wants:
            return Fetched()
        caps = (
            CAPABILITIES
            if depth is None and not shallow
            else f"{CAPABILITIES} shallow"
        )
        if self._blob_filter:
            if not self._supports_filter:
                raise GitError("remote does not advertise filter support")
            caps += " filter"
        body = [pkt_line(f"want {wants[0]} {caps}\n".encode())]
        body += [pkt_line(f"want {want}\n".encode()) for want in wants[1:]]
        body += [pkt_line(f"shallow {oid}\n".encode()) for oid in shallow]
        if depth is not None:
            body.append(pkt_line(f"deepen {depth}\n".encode()))
        if self._blob_filter:
            body.append(pkt_line(b"filter blob:none\n"))
        body.append(FLUSH)
        body += [pkt_line(f"have {have}\n".encode()) for have in haves]
        body.append(pkt_line(b"done\n"))
        reply = await self._request(
            f"{self._url}/{SERVICE}",
            "POST",
            {
                "Content-Type": f"application/x-{SERVICE}-request",
                "Accept": f"application/x-{SERVICE}-result",
            },
            b"".join(body),
        )
        lines = pkt_stream(reply)
        cut: list[str] = []
        lifted: list[str] = []

        async def payload() -> bytes | None:
            async for line in lines:
                if line is None or line.startswith((b"NAK", b"ACK ")):
                    continue
                if line.startswith(b"ERR "):
                    raise GitError(
                        "remote error: "
                        + line[4:].decode("utf-8", "replace").strip()
                    )
                if line.startswith(SHALLOW_LINE):
                    cut.append(line[len(SHALLOW_LINE) :].strip().decode())
                    continue
                if line.startswith(UNSHALLOW_LINE):
                    lifted.append(line[len(UNSHALLOW_LINE) :].strip().decode())
                    continue
                band, data = line[0], line[1:]
                if band == PACK_BAND:
                    return data
                if band == ERROR_BAND:
                    raise GitError(
                        "remote error: "
                        + data.decode("utf-8", "replace").strip()
                    )
            return None

        try:
            head = await payload()
        except BaseException:
            await lines.aclose()
            raise
        if head is None:
            await lines.aclose()
            return Fetched(shallow=tuple(cut), unshallow=tuple(lifted))

        async def pack() -> AsyncGenerator[bytes, None]:
            try:
                more: bytes | None = head
                while more is not None:
                    yield more
                    more = await payload()
            finally:
                await lines.aclose()

        return Fetched(pack(), tuple(cut), tuple(lifted))


def _credentials(url: str) -> tuple[str, dict[str, str]]:
    """Split userinfo out of a URL into a basic Authorization header.

    Args:
        url (str): the URL as configured.
    """
    parts = urlsplit(url)
    if "@" not in parts.netloc:
        return url, {}
    userinfo, host = parts.netloc.rsplit("@", 1)
    token = base64.b64encode(unquote(userinfo).encode()).decode()
    return urlunsplit(parts._replace(netloc=host)), {
        "Authorization": f"Basic {token}"
    }


def extra_headers(values: list[bytes]) -> dict[str, str]:
    """``http.extraHeader`` values as a header table, later ones winning.

    Args:
        values (list[bytes]): the configured values, in config order.
    """
    headers = {}
    for value in values:
        name, _, text = value.decode("utf-8", "replace").partition(":")
        if name.strip() and text.strip():
            headers[name.strip()] = text.strip()
    return headers


async def open_transport(
    ctx: Context,
    url: str,
    start: PathSpec,
    headers: dict[str, str],
    credentials: Mapping[str, str] | None = None,
) -> LocalTransport | HttpTransport:
    """The transport a remote URL or workspace path names.

    ``https://`` and ``http://`` speak smart HTTP; a path, or a
    ``file://`` URL, is a repository inside the workspace reached through
    the dispatcher. Anything else names a remote helper mirage does not
    have, which git words the same way.

    Args:
        ctx (Context): the line's context, whose files hold a workspace
            repository.
        url (str): the remote as typed or configured.
        start (PathSpec): the directory a relative path resolves against.
        headers (dict[str, str]): extra HTTP headers from config.
        credentials (Mapping[str, str] | None): an Authorization for the
            URL's origin when it carries no userinfo, dropped with it on a
            redirect elsewhere.
    """
    scheme = REMOTE_HELPER.match(url)
    if scheme is not None and scheme.group(1) in ("http", "https"):
        bare, auth = _credentials(url)
        return HttpTransport(bare, headers, auth or dict(credentials or {}))
    if scheme is not None and scheme.group(1) != "file":
        raise GitError(f"Unable to find remote helper for '{scheme.group(1)}'")
    if scheme is None and SCP_LIKE.match(url):
        raise GitError("Unable to find remote helper for 'ssh'")
    vfs = require_vfs(ctx)
    path = urlsplit(url).path if scheme is not None else url
    scope = PathSpec.from_str_path(unquote(path), cwd=start)
    for suffix in REPO_SUFFIXES:
        candidate = PathSpec.from_str_path(
            (scope.dotted or scope.virtual).rstrip("/") + suffix, cwd="/"
        )
        info = await stat_of(vfs, candidate)
        if info is None:
            continue
        try:
            location = await discover(
                vfs,
                candidate.parent,
                candidate,
            )
        except GitError as exc:
            logger.debug("no repository at %s: %s", candidate.virtual, exc)
            continue
        head = await read_head(vfs, location.gitdir)
        return LocalTransport(await open_repo(vfs, location), head.ref)
    raise MissingRepositoryError(url)


def is_local(url: str) -> bool:
    """Whether a remote names a path rather than a URL.

    Args:
        url (str): the remote as typed.
    """
    return REMOTE_HELPER.match(url) is None and SCP_LIKE.match(url) is None


# How C's atoi and strtol(..., 0) read a number, which is how git reads
# ``--depth``: atoi for the positive check, strtol for the value.
ATOI = re.compile(r"\s*([+-]?\d+)")
STRTOL = re.compile(r"\s*\+?(0[xX][0-9a-fA-F]+|0[0-7]*|[1-9]\d*)")


def check_depth(text: str) -> None:
    """Refuse a ``--depth`` git refuses, cloning or fetching.

    Args:
        text (str): the value as typed.

    Raises:
        GitError: a value C's atoi reads below one.
    """
    found = ATOI.match(text)
    if found is None or int(found.group(1)) < 1:
        raise GitError(f"depth {text} is not a positive number")


def transport_depth(text: str) -> int:
    """``--depth`` as the transport reads it, C's strtol in base 0.

    Args:
        text (str): the value as typed, already past ``check_depth``,
            so it is never negative.

    Raises:
        GitError: a value strtol does not read whole.
    """
    found = STRTOL.fullmatch(text)
    if found is None:
        raise GitError(f"transport: invalid depth option '{text}'")
    digits = found.group(1)
    base = 16 if digits[:2] in ("0x", "0X") else 8 if digits[0] == "0" else 10
    return int(digits, base)
