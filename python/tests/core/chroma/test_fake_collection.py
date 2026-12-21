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

import pytest
from chromadb.errors import DuplicateIDError

from tests.core.chroma.conftest import seeded_collection


@pytest.mark.asyncio
async def test_get_enforces_include_and_returns_copies():
    collection = seeded_collection()
    collection.chunks["guides/quickstart"][0]["embedding"] = [1.0, 2.0]

    meta_only = await collection.get(
        where={"page_slug": "guides/quickstart"}, include=["metadatas"]
    )
    assert meta_only["ids"] == ["guides/quickstart:0", "guides/quickstart:1"]
    assert meta_only["documents"] is None
    assert meta_only["embeddings"] is None
    assert meta_only["included"] == ["metadatas"]
    assert len(meta_only["metadatas"]) == 2

    meta_only["metadatas"][0]["page_slug"] = "mutated"
    assert (
        collection.chunks["guides/quickstart"][0]["metadata"]["page_slug"]
        == "guides/quickstart"
    )

    empty_include = await collection.get(
        where={"page_slug": "guides/quickstart"}, include=[]
    )
    assert empty_include["ids"] == [
        "guides/quickstart:0",
        "guides/quickstart:1",
    ]
    assert empty_include["documents"] is None
    assert empty_include["metadatas"] is None
    assert empty_include["included"] == []

    with_embed = await collection.get(
        where={"page_slug": "guides/quickstart"}, include=["embeddings"]
    )
    assert with_embed["embeddings"] == [[1.0, 2.0], None]
    assert with_embed["documents"] is None

    tree_meta = await collection.get(
        ids=["__path_tree__"], include=["metadatas"]
    )
    assert tree_meta["ids"] == ["__path_tree__"]
    assert tree_meta["documents"] is None


@pytest.mark.asyncio
async def test_get_limit_zero_returns_empty_across_all_branches():
    collection = seeded_collection()

    for kwargs in (
        {"limit": 0},
        {"ids": ["guides/quickstart:0"], "limit": 0},
        {"where": {"page_slug": "guides/quickstart"}, "limit": 0},
        {"where_document": {"$contains": "first"}, "limit": 0},
    ):
        result = await collection.get(**kwargs)
        assert result["ids"] == []
        assert result["documents"] == []
        assert result["metadatas"] == []
        assert result["embeddings"] is None


@pytest.mark.asyncio
async def test_get_ids_applies_where_and_where_document_filters():
    collection = seeded_collection()

    missed_doc = await collection.get(
        ids="guides/quickstart:1", where_document={"$contains": "absent"}
    )
    assert missed_doc["ids"] == []

    missed_where = await collection.get(
        ids=["guides/quickstart:0", "guides/quickstart:1"],
        where={"page_slug": "api/reference"},
    )
    assert missed_where["ids"] == []

    matched = await collection.get(
        ids=["guides/quickstart:0", "api/reference:0"],
        where={"page_slug": "api/reference"},
        where_document={"$contains": "api"},
    )
    assert matched["ids"] == ["api/reference:0"]
    assert matched["documents"] == ["api"]

    with pytest.raises(ValueError, match="non-empty list"):
        await collection.get(ids=[])

    with pytest.raises(DuplicateIDError):
        await collection.get(
            ids=["guides/quickstart:0", "guides/quickstart:0"]
        )

    with pytest.raises(ValueError, match="str"):
        await collection.get(ids=[123])

    with pytest.raises(ValueError, match="str"):
        await collection.get(ids=("guides/quickstart:0",))

    # Validation order matches real chromadb: ids before include.
    with pytest.raises(DuplicateIDError):
        await collection.get(
            ids=["guides/quickstart:0", "guides/quickstart:0"], include=None
        )


@pytest.mark.asyncio
async def test_get_and_query_validate_include_and_n_results():
    collection = seeded_collection()

    with pytest.raises(ValueError, match="distances"):
        await collection.get(include=["distances"])

    with pytest.raises(ValueError, match="list"):
        await collection.get(include=None)

    with pytest.raises(TypeError, match="cannot be negative, or zero"):
        await collection.query(query_texts=["x"], n_results=0)

    with pytest.raises(TypeError, match="cannot be negative, or zero"):
        await collection.query(query_texts=["x"], n_results=-1)

    with pytest.raises(ValueError, match="int"):
        await collection.query(query_texts=["x"], n_results="2")

    # Validation order matches real chromadb: include before n_results, and
    # fake-only 'data' rejection runs after n_results validation.
    with pytest.raises(ValueError, match="list"):
        await collection.query(query_texts=["x"], include=None, n_results=0)

    with pytest.raises(TypeError, match="cannot be negative, or zero"):
        await collection.query(
            query_texts=["x"], include=["data"], n_results=0
        )

    narrow = await collection.query(
        query_texts=["x"], n_results=1, include=["documents"]
    )
    assert narrow["ids"] == [["q0"]]
    assert narrow["documents"] == [["quickstart chunk"]]
    assert narrow["metadatas"] is None
    assert narrow["distances"] is None
    assert narrow["included"] == ["documents"]

    scoped = await collection.query(
        query_texts=["x"],
        where={"page_slug": {"$in": ["api/reference"]}},
        n_results=1,
    )
    assert scoped["ids"] == [["q1"]]
    assert scoped["documents"] == [["api chunk"]]
    assert scoped["metadatas"] == [[{"page_slug": "api/reference"}]]
    assert scoped["distances"] == [[0.25]]
