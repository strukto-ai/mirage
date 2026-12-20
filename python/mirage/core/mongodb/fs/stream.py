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

from collections.abc import AsyncGenerator, AsyncIterator
from contextlib import aclosing
from typing import Any

from bson import Timestamp
from bson.json_util import RELAXED_JSON_OPTIONS, dumps

from mirage.accessor.mongodb import MongoDBAccessor
from mirage.core.hierarchy.fs.read import per_kind
from mirage.core.hierarchy.scope import ScopeMatch
from mirage.core.mongodb.client import (
    count_documents,
    find_documents,
    find_snapshot,
    iter_documents,
    iter_inserts,
)
from mirage.core.mongodb.fs.readdir import entity_guard
from mirage.core.mongodb.scope import detect_scope, entity_kind
from mirage.core.mongodb.types import PRIMARY_KEY, EntityKind
from mirage.errors.fs import efbig, enoent
from mirage.types import PathSpec
from mirage.utils.json_canonical import canonicalize_value
from mirage.vfs.mongodb.config import MongoDBConfig


def render_doc(doc: dict[str, Any]) -> str:
    return dumps(canonicalize_value(doc), json_options=RELAXED_JSON_OPTIONS)


def _apply_elision(value: dict[str, Any], paths: set[str]) -> dict[str, Any]:
    grouped: dict[str, set[str]] = {}
    leaves: set[str] = set()
    for p in paths:
        head, _, tail = p.partition(".")
        if tail:
            grouped.setdefault(head, set()).add(tail)
        else:
            leaves.add(head)
    out: dict[str, Any] = {}
    for k, v in value.items():
        if k in leaves:
            continue
        if k in grouped and isinstance(v, dict):
            out[k] = _apply_elision(v, grouped[k])
        else:
            out[k] = v
    return out


def _elision_paths(
    config: MongoDBConfig, database: str, name: str
) -> set[str]:
    key = f"{database}.{name}"
    return set(config.elide_fields.get(key, []))


async def _last_documents(
    accessor: MongoDBAccessor,
    scope: ScopeMatch,
    path: PathSpec,
    n: int,
) -> bytes:
    """The last ``n`` documents of a collection or view, as its
    documents.jsonl renders them.

    Sorts by primary key descending with a limit instead of streaming
    the whole collection. ``max_doc_limit`` is the most documents one
    such read returns: a count past it that the collection could fill
    raises EFBIG.

    Args:
        accessor (MongoDBAccessor): Backend accessor.
        scope (ScopeMatch): the documents file's match.
        path (PathSpec): the file.
        n (int): Number of trailing documents, at least 1.
    """
    database, name = scope.slots["database"], scope.slots["name"]
    docs = await find_documents(
        accessor.client,
        database,
        name,
        sort=[(PRIMARY_KEY, -1)],
        limit=await _doc_limit(accessor, path, database, name, n),
    )
    docs.reverse()
    return _render_lines(accessor, database, name, docs)


async def _doc_limit(
    accessor: MongoDBAccessor,
    path: PathSpec,
    database: str,
    name: str,
    n: int,
) -> int:
    """How many of the last ``n`` documents one read returns: ``n`` up
    to ``max_doc_limit``, and EFBIG for a count past it that the
    collection fills.

    Args:
        accessor (MongoDBAccessor): Backend accessor.
        path (PathSpec): the file, for its EFBIG.
        database (str): the database.
        name (str): the collection or view.
        n (int): Number of trailing documents, at least 1.
    """
    cap = accessor.config.max_doc_limit
    if (
        n > cap
        and await count_documents(accessor.client, database, name) > cap
    ):
        raise efbig(path)
    return min(n, cap)


def _render_lines(
    accessor: MongoDBAccessor,
    database: str,
    name: str,
    docs: list[dict[str, Any]],
) -> bytes:
    """Documents as their documents.jsonl lines, with the mount's
    hidden fields left out.

    Args:
        accessor (MongoDBAccessor): Backend accessor.
        database (str): the database.
        name (str): the collection or view.
        docs (list[dict[str, Any]]): the documents.
    """
    elide = _elision_paths(accessor.config, database, name)
    return b"".join(
        (
            render_doc(_apply_elision(doc, elide) if elide else doc) + "\n"
        ).encode()
        for doc in docs
    )


async def _document_count(
    accessor: MongoDBAccessor,
    scope: ScopeMatch,
    path: PathSpec,
) -> int:
    """How many documents a collection or view holds, one line each in
    its documents.jsonl, by ``count_documents``.

    Args:
        accessor (MongoDBAccessor): Backend accessor.
        scope (ScopeMatch): the documents file's match.
        path (PathSpec): the file.
    """
    return await count_documents(
        accessor.client, scope.slots["database"], scope.slots["name"]
    )


async def read_stream(
    accessor: MongoDBAccessor,
    path: PathSpec,
    batch_size: int = 100,
) -> AsyncGenerator[bytes, None]:
    scope = detect_scope(path)
    if scope.kind != "documents":
        raise enoent(path)
    # The entity guard is what applies the mount's `databases` filter;
    # this stream is the read_stream op, which a caller reaches without
    # a stat first (a redirect, a runtime's open), so it proves the
    # collection itself rather than trusting the names in the path.
    await entity_guard(accessor, scope, path.virtual)
    async with aclosing(
        document_lines(accessor, scope, batch_size=batch_size)
    ) as lines:
        async for line in lines:
            yield line


async def document_lines(
    accessor: MongoDBAccessor,
    scope: ScopeMatch,
    *,
    filter: dict[str, Any] | None = None,
    batch_size: int = 100,
) -> AsyncGenerator[bytes, None]:
    """Stream a guarded collection or view in documents.jsonl order.

    Args:
        accessor (MongoDBAccessor): backend handle.
        scope (ScopeMatch): the documents file checked by entity_guard.
        filter (dict[str, Any] | None): optional MongoDB predicate.
        batch_size (int): number of documents per cursor batch.
    """
    database, name = scope.slots["database"], scope.slots["name"]
    elide = _elision_paths(accessor.config, database, name)
    async with aclosing(
        iter_documents(
            accessor.client,
            database,
            name,
            filter=filter,
            sort=[(PRIMARY_KEY, 1)],
            batch_size=batch_size,
        )
    ) as documents:
        async for doc in documents:
            if elide:
                doc = _apply_elision(doc, elide)
            yield (render_doc(doc) + "\n").encode()


async def _follow_documents(
    accessor: MongoDBAccessor,
    scope: ScopeMatch,
    path: PathSpec,
    n: int,
) -> AsyncIterator[bytes] | None:
    """The last ``n`` documents of a collection, then each one inserted
    after them, one documents.jsonl line each. None for a view, which has
    no change stream, and for a server outside a replica set, which has
    none either.

    The last documents are read at one snapshot and the change stream
    holds each insert after it, so the two meet at one point: no insert
    is lost or printed twice.

    Args:
        accessor (MongoDBAccessor): Backend accessor.
        scope (ScopeMatch): the documents file's match.
        path (PathSpec): the file.
        n (int): Number of trailing documents first, 0 for none.
    """
    if entity_kind(scope) is not EntityKind.COLLECTION:
        return None
    await entity_guard(accessor, scope, path.virtual)
    database, name = scope.slots["database"], scope.slots["name"]
    snapshot = await find_snapshot(
        accessor.client,
        database,
        name,
        sort=[(PRIMARY_KEY, -1)],
        limit=await _doc_limit(accessor, path, database, name, n)
        if n > 0
        else 1,
    )
    if snapshot is None:
        return None
    docs, after = snapshot
    docs = docs[:n]
    docs.reverse()
    return _followed(accessor, database, name, after, docs)


async def _followed(
    accessor: MongoDBAccessor,
    database: str,
    name: str,
    after: Timestamp,
    docs: list[dict[str, Any]],
) -> AsyncIterator[bytes]:
    """``docs``, then each document inserted after ``after``, rendered
    as lines.

    Args:
        accessor (MongoDBAccessor): Backend accessor.
        database (str): the database.
        name (str): the collection.
        after (Timestamp): the cluster time ``docs`` were read at.
        docs (list[dict[str, Any]]): the last documents.
    """
    first = _render_lines(accessor, database, name, docs)
    if first:
        yield first
    async for doc in iter_inserts(accessor.client, database, name, after):
        yield _render_lines(accessor, database, name, [doc])


last_lines = per_kind(
    detect_scope, {"documents": _last_documents}, guard=entity_guard
)
line_count = per_kind(
    detect_scope, {"documents": _document_count}, guard=entity_guard
)
follow = per_kind(detect_scope, {"documents": _follow_documents})
