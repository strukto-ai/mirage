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

import hashlib
import logging
from collections.abc import AsyncIterator
from contextlib import aclosing

from mirage.core.github.client import GitHubRepository
from mirage.core.github.constants import BLOB_TEXT
from mirage.core.github.repo import graphql_data
from mirage.core.github.transport import (
    fetch_blob,
    raw_url,
    stream_blob,
    stream_raw,
)
from mirage.errors.fs import eisdir, enoent
from mirage.observe.context import record, record_stream, start_op
from mirage.types import FileStat, FileType, PathSpec, VFSName

logger = logging.getLogger(__name__)


async def read(
    client: GitHubRepository,
    path_spec: PathSpec,
    entry: FileStat | None = None,
) -> bytes:
    """Read a file's blob and record the sha it was fetched by.

    The sha comes from the file's row, as its folder's listing names it.
    The blob endpoint is content-addressed, so the recorded sha names
    exactly the bytes returned however old the listing is. That is also
    the documented limit of ``read: fresh`` here: a file read for the
    first time comes from the listing, and the next read's probe corrects
    it. An anonymous account on github.com downloads the file instead
    (``_raw_source``), at a commit whose tree names that same sha.

    Args:
        client (GitHubRepository): backend handle.
        path_spec (PathSpec): the file to read.
        entry (FileStat | None): the file's row.

    Returns:
        bytes: the blob's content.

    Raises:
        IsADirectoryError: the path is a directory.
        FileNotFoundError: nothing exists at the path.
    """
    sha = _blob_sha(path_spec, entry)
    timer = start_op()
    url = _raw_source(client, path_spec, sha)
    if url is None:
        data = await fetch_blob(
            client.account.transport, client.owner, client.repo, sha
        )
    else:
        async with aclosing(
            stream_raw(client.account.transport, url)
        ) as source:
            data = b"".join([chunk async for chunk in source])
    record(
        "read",
        path_spec.virtual,
        VFSName.GITHUB,
        len(data),
        timer,
        fingerprint=sha,
    )
    return data


async def batch_read(
    client: GitHubRepository,
    paths: list[PathSpec],
    limit: int,
    entries: list[FileStat | None],
) -> dict[str, bytes]:
    """Several files' blobs in one GraphQL query.

    Each distinct sha is requested once, even for copies at other paths.
    GraphQL hands a blob over as text, so a file is kept only when that
    text, encoded as UTF-8, hashes to the sha the way git hashes a blob,
    which proves the bytes are the ones a read returns. A binary,
    truncated or non-UTF-8 blob, a file past ``limit`` bytes, and a path
    with no file row are left out for their own read. Each file kept is
    recorded as ``read`` records it. An anonymous account asks nothing and
    leaves every file to its own read, since GraphQL refuses a call with no
    credential.

    Args:
        client (GitHubRepository): backend handle.
        paths (list[PathSpec]): the files.
        limit (int): the most bytes worth reading for one file.
        entries (list[FileStat | None]): what is at each path, as its
            folder's listing names it.
    """
    if client.account.anonymous:
        return {}
    files: list[tuple[str, str]] = []
    asked: dict[str, int] = {}
    for path, entry in zip(paths, entries, strict=True):
        if (
            entry is None
            or entry.type is FileType.DIRECTORY
            or (entry.size or 0) > limit
        ):
            continue
        sha = str(entry.extra["sha"])
        asked.setdefault(sha, len(files))
        files.append((path.virtual, sha))
    if not asked:
        return {}
    declared = "".join(f", $f{i}: GitObjectID!" for i in asked.values())
    fields = " ".join(
        f"f{i}: object(oid: $f{i}) {{ {BLOB_TEXT} }}" for i in asked.values()
    )
    timer = start_op()
    data = await graphql_data(
        client.account,
        f"query($owner: String!, $repo: String!{declared}) "
        f"{{ repository(owner: $owner, name: $repo) {{ {fields} }} }}",
        {
            "owner": client.owner,
            "repo": client.repo,
            **{f"f{i}": sha for sha, i in asked.items()},
        },
    )
    blobs = data.get("repository") or {}
    verified: dict[str, bytes] = {}
    for sha, i in asked.items():
        blob = blobs.get(f"f{i}")
        if not isinstance(blob, dict) or blob.get("isTruncated"):
            continue
        text = blob.get("text")
        if not isinstance(text, str):
            continue
        try:
            body = text.encode()
        except UnicodeEncodeError as exc:
            logger.debug("%s left to its own read: %s", files[i][0], exc)
            continue
        header = f"blob {len(body)}\0".encode()
        if len(body) > limit or hashlib.sha1(header + body).hexdigest() != sha:
            continue
        verified[sha] = body
    answers: dict[str, bytes] = {}
    for virtual, sha in files:
        if sha not in verified:
            continue
        body = verified[sha]
        record(
            "read", virtual, VFSName.GITHUB, len(body), timer, fingerprint=sha
        )
        answers[virtual] = body
    return answers


async def read_stream(
    client: GitHubRepository,
    path_spec: PathSpec,
    entry: FileStat | None = None,
) -> AsyncIterator[bytes]:
    """Stream a file's blob as it downloads, recorded by its sha.

    The blob comes as GitHub's raw media type, the bytes themselves rather
    than base64 inside JSON; an anonymous account on github.com downloads
    the file instead, as :func:`read` does. The sha is the row's, as
    :func:`read` takes it, and recorded up front: the blob endpoint is
    content-addressed, and a download names a commit whose tree holds that
    blob, so it names the bytes however far the stream is read.

    Args:
        client (GitHubRepository): backend handle.
        path_spec (PathSpec): the file to read.
        entry (FileStat | None): the file's row.

    Raises:
        IsADirectoryError: the path is a directory.
        FileNotFoundError: nothing exists at the path.
    """
    sha = _blob_sha(path_spec, entry)
    rec = record_stream(
        "read", path_spec.virtual, VFSName.GITHUB, fingerprint=sha
    )
    url = _raw_source(client, path_spec, sha)
    async with aclosing(
        stream_blob(client.account.transport, client.owner, client.repo, sha)
        if url is None
        else stream_raw(client.account.transport, url)
    ) as source:
        async for chunk in source:
            if rec is not None:
                rec.bytes += len(chunk)
            yield chunk
    if rec is not None:
        rec.complete = True


def _raw_source(
    client: GitHubRepository, path_spec: PathSpec, sha: str
) -> str | None:
    """The URL that downloads the blob ``sha`` at ``path_spec``, or None
    when it is asked by sha.

    An anonymous account on github.com downloads files, since each blob
    request spends one of the 60 an hour the REST API allows it. The
    download names the commit the client's tree was listed at, and only
    when that tree holds this very blob at the path, so the bytes are the
    ones ``sha`` names; a row from an older listing, or a tree that names
    no commit, is asked by sha.

    Args:
        client (GitHubRepository): backend handle.
        path_spec (PathSpec): the file.
        sha (str): the blob sha the file's row names.
    """
    base = client.account.raw_base
    rel = path_spec.mount_path.strip("/")
    row = client.tree.get(rel)
    if base is None or client.head is None or row is None or row.sha != sha:
        return None
    return raw_url(base, client.owner, client.repo, client.head, rel)


def _blob_sha(path_spec: PathSpec, entry: FileStat | None) -> str:
    """The blob sha of the file at ``path_spec``, off its row.

    Args:
        path_spec (PathSpec): the file.
        entry (FileStat | None): the file's row.

    Raises:
        IsADirectoryError: the path is a directory.
        FileNotFoundError: nothing exists at the path.
    """
    if not path_spec.mount_path.strip("/"):
        raise eisdir(path_spec.virtual)
    if entry is None:
        raise enoent(path_spec.virtual)
    if entry.type is FileType.DIRECTORY:
        raise eisdir(path_spec.virtual)
    return str(entry.extra["sha"])
