import copy
import json
from functools import partial
from types import SimpleNamespace

import pytest
from chromadb.api.types import maybe_cast_one_to_many, validate_ids

from mirage.types import PathSpec
from mirage.utils.key_prefix import mount_key
from tests.fixtures.vfs_io import StubAccessor

_DEFAULT_GET_INCLUDE = ["metadatas", "documents"]
_DEFAULT_QUERY_INCLUDE = ["metadatas", "documents", "distances"]
_VALID_INCLUDES = (
    "documents",
    "embeddings",
    "metadatas",
    "distances",
    "uris",
    "data",
)


def _validate_include(
    include, *, disallowed: tuple[str, ...] = (), context: str
) -> list[str]:
    if not isinstance(include, list):
        raise ValueError(
            f"Expected include to be a list, got {include} in {context}."
        )
    for item in include:
        if not isinstance(item, str):
            raise ValueError(
                f"Expected include item to be a str, got {item} in {context}."
            )
        if item not in _VALID_INCLUDES:
            raise ValueError(
                f"Expected include item to be one of {', '.join(_VALID_INCLUDES)}, "
                f"got {item} in {context}."
            )
        if item in disallowed:
            raise ValueError(
                f"Include item cannot be one of {', '.join(disallowed)}, "
                f"got {item} in {context}."
            )
    return list(include)


def _validate_n_results(n_results) -> int:
    if not isinstance(n_results, int):
        raise ValueError(
            "Expected requested number of results to be a int, "
            f"got {n_results} in query."
        )
    if n_results <= 0:
        raise TypeError(
            f"Number of requested results {n_results}, "
            "cannot be negative, or zero. in query."
        )
    return n_results


def _slug_filter(where: dict) -> list[str] | None:
    selector = where.get("page_slug")
    if isinstance(selector, dict):
        if "$in" in selector:
            return list(selector["$in"])
        if "$eq" in selector:
            return [selector["$eq"]]
    elif selector is not None:
        return [selector]
    return None


def _slice_records(
    records: list, offset: int | None, limit: int | None
) -> list:
    start = offset or 0
    if limit is not None:
        return records[start : start + limit]
    if start:
        return records[start:]
    return records


class FakeCollection:
    def __init__(self) -> None:
        self.documents: dict[str, str] = {}
        self.chunks: dict[str, list[dict]] = {}
        self.get_calls: list[dict] = []
        self.queries: list[dict] = []

    def _iter_chunk_records(
        self, slugs: list[str] | None = None
    ) -> list[tuple[str, str, dict, list[float] | None, str | None]]:
        records: list[
            tuple[str, str, dict, list[float] | None, str | None]
        ] = []
        items_by_slug = (
            [(slug, self.chunks.get(slug, [])) for slug in slugs]
            if slugs is not None
            else list(self.chunks.items())
        )
        for slug, items in items_by_slug:
            for index, item in enumerate(items):
                record_id = str(item.get("id", f"{slug}:{index}"))
                records.append(
                    (
                        record_id,
                        item["document"],
                        item["metadata"],
                        item.get("embedding"),
                        item.get("uri"),
                    )
                )
        return records

    async def get(self, **kwargs):
        self.get_calls.append(kwargs)
        ids = kwargs.get("ids")
        requested = (
            validate_ids(maybe_cast_one_to_many(ids))
            if ids is not None
            else None
        )
        include = _validate_include(
            kwargs["include"] if "include" in kwargs else _DEFAULT_GET_INCLUDE,
            disallowed=("distances",),
            context="get",
        )
        if "data" in include:
            raise ValueError(
                "You must set a data loader on the collection if loading from URIs."
            )

        where = kwargs.get("where") or {}
        held = (kwargs.get("where_document") or {}).get("$contains")
        slugs = _slug_filter(where)

        if requested is not None:
            chunk_index = {r[0]: r for r in self._iter_chunk_records()}
            records = []
            for record_id in requested:
                if record_id in self.documents:
                    records.append(
                        (record_id, self.documents[record_id], {}, None, None)
                    )
                elif record_id in chunk_index:
                    records.append(chunk_index[record_id])
            if slugs is not None:
                slug_set = set(slugs)
                records = [
                    r for r in records if r[2].get("page_slug") in slug_set
                ]
        else:
            # __path_tree__ lives in self.documents without chunk metadata and
            # is served by explicit ids lookup only.
            records = self._iter_chunk_records(slugs)

        if held is not None:
            records = [r for r in records if held in r[1]]

        records = _slice_records(
            records, kwargs.get("offset"), kwargs.get("limit")
        )
        return {
            "ids": [r[0] for r in records],
            "embeddings": (
                [copy.deepcopy(r[3]) for r in records]
                if "embeddings" in include
                else None
            ),
            "documents": [r[1] for r in records]
            if "documents" in include
            else None,
            "uris": [r[4] for r in records] if "uris" in include else None,
            "data": None,
            "metadatas": (
                [copy.deepcopy(r[2]) for r in records]
                if "metadatas" in include
                else None
            ),
            "included": include,
        }

    async def query(self, **kwargs):
        self.queries.append(kwargs)
        include = _validate_include(
            kwargs["include"]
            if "include" in kwargs
            else _DEFAULT_QUERY_INCLUDE,
            context="query",
        )
        n_results = _validate_n_results(
            kwargs["n_results"] if "n_results" in kwargs else 10
        )
        if "data" in include:
            raise ValueError("FakeCollection does not support 'data' include.")
        rows = [
            (
                "q0",
                "quickstart chunk",
                {"page_slug": "guides/quickstart"},
                0.1,
                None,
                None,
            ),
            (
                "q1",
                "api chunk",
                {"page_slug": "api/reference"},
                0.25,
                None,
                None,
            ),
        ]
        slugs = _slug_filter(kwargs.get("where") or {})
        if slugs is not None:
            slug_set = set(slugs)
            rows = [r for r in rows if r[2].get("page_slug") in slug_set]
        rows = rows[:n_results]
        return {
            "ids": [[r[0] for r in rows]],
            "embeddings": (
                [[copy.deepcopy(r[4]) for r in rows]]
                if "embeddings" in include
                else None
            ),
            "documents": (
                [[r[1] for r in rows]] if "documents" in include else None
            ),
            "uris": [[r[5] for r in rows]] if "uris" in include else None,
            "data": None,
            "metadatas": (
                [[copy.deepcopy(r[2]) for r in rows]]
                if "metadatas" in include
                else None
            ),
            "distances": (
                [[r[3] for r in rows]] if "distances" in include else None
            ),
            "included": include,
        }


def path_tree_document() -> str:
    return json.dumps(
        {
            "guides/quickstart": {
                "size": 12,
                "created_at": "2026-01-01T00:00:00Z",
                "updated_at": "2026-02-01T00:00:00Z",
            },
            "api/reference": {
                "size": None,
                "created_at": None,
                "updated_at": None,
            },
        }
    )


def seeded_collection() -> FakeCollection:
    collection = FakeCollection()
    collection.documents["__path_tree__"] = path_tree_document()
    collection.chunks["guides/quickstart"] = [
        {
            "document": "second",
            "metadata": {
                "page_slug": "guides/quickstart",
                "chunk_index": 2,
            },
        },
        {
            "document": "first",
            "metadata": {
                "page_slug": "guides/quickstart",
                "chunk_index": 1,
            },
        },
    ]
    collection.chunks["api/reference"] = [
        {
            "document": "api",
            "metadata": {
                "page_slug": "api/reference",
                "chunk_index": 0,
            },
        }
    ]
    return collection


async def _get_collection(collection):
    return collection


def accessor_for(collection: FakeCollection) -> StubAccessor:
    return StubAccessor(
        config=SimpleNamespace(
            slug_field="page_slug", chunk_index_field="chunk_index"
        ),
        collection=collection,
        get_collection=partial(_get_collection, collection),
    )


@pytest.fixture
def chroma_collection() -> FakeCollection:
    return seeded_collection()


@pytest.fixture
def chroma_accessor(chroma_collection) -> StubAccessor:
    return accessor_for(chroma_collection)


@pytest.fixture
def quickstart_path() -> PathSpec:
    return PathSpec.from_str_path(
        "/knowledge/guides/quickstart",
        mount_key("/knowledge/guides/quickstart", "/knowledge"),
    )
