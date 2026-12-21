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

from types import SimpleNamespace
from uuid import UUID

import pytest
from qdrant_client import models

from tests.core.qdrant.conftest import COLLECTION, FakeQdrantClient


def _seeded_client() -> FakeQdrantClient:
    client = FakeQdrantClient()
    client.points = [
        SimpleNamespace(
            id=30,
            payload={
                "label": "dog",
                "name": "brown dog",
                "meta": {"source": "s3://b", "page": "02"},
            },
            vector={"dense": [0.0, 1.0], "sparse": [2.0]},
        ),
        SimpleNamespace(
            id=10,
            payload={
                "label": "cat",
                "name": "orange cat",
                "meta": {"source": "s3://a", "page": "01"},
            },
            vector={"dense": [1.0, 0.0], "sparse": [3.0]},
        ),
        SimpleNamespace(
            id=20,
            payload={
                "label": "cat",
                "name": "grey cat",
                "meta": {"source": "s3://c", "page": "03"},
            },
            vector={"dense": [0.5, 0.5], "sparse": [4.0]},
        ),
    ]
    return client


@pytest.mark.asyncio
async def test_scroll_enforces_with_payload_and_with_vectors():
    client = _seeded_client()

    no_payload, _ = await client.scroll(
        COLLECTION, with_payload=False, with_vectors=False
    )
    assert [p.id for p in no_payload] == [10, 20, 30]
    assert all(p.payload is None and p.vector is None for p in no_payload)

    projected, _ = await client.scroll(
        COLLECTION, with_payload=["label", "meta.source"], with_vectors=True
    )
    assert projected[0].payload == {
        "label": "cat",
        "meta": {"source": "s3://a"},
    }
    assert projected[0].vector == {"dense": [1.0, 0.0], "sparse": [3.0]}

    included, _ = await client.scroll(
        COLLECTION,
        with_payload=models.PayloadSelectorInclude(include=["meta.page"]),
        with_vectors=["dense"],
    )
    assert included[0].payload == {"meta": {"page": "01"}}
    assert included[0].vector == {"dense": [1.0, 0.0]}

    excluded, _ = await client.scroll(
        COLLECTION,
        with_payload=models.PayloadSelectorExclude(
            exclude=["name", "meta.source", "meta.page"]
        ),
    )
    assert excluded[0].payload == {"label": "cat", "meta": {}}

    with pytest.raises(TypeError):
        await client.scroll(COLLECTION, with_payload={"include": ["label"]})


@pytest.mark.asyncio
async def test_payload_projection_handles_array_paths():
    client = FakeQdrantClient()
    client.points = [
        SimpleNamespace(
            id=1,
            payload={
                "meta": [{"source": "s3://a", "page": 1}, {"page": 2}],
                "other": 9,
            },
        )
    ]

    single, _ = await client.scroll(COLLECTION, with_payload=["meta[].source"])
    assert single[0].payload == {"meta": [{"source": "s3://a"}, {}]}

    both, _ = await client.scroll(
        COLLECTION, with_payload=["meta[].source", "meta[].page"]
    )
    assert both[0].payload == {
        "meta": [{"source": "s3://a", "page": 1}, {"page": 2}]
    }

    missing, _ = await client.scroll(
        COLLECTION, with_payload=["meta[].missing"]
    )
    assert missing[0].payload == {"meta": [{}, {}]}

    excluded, _ = await client.scroll(
        COLLECTION,
        with_payload=models.PayloadSelectorExclude(exclude=["meta[].page"]),
    )
    assert excluded[0].payload == {
        "meta": [{"source": "s3://a"}, {}],
        "other": 9,
    }

    # Mixed arrays, matching object ancestors, and consecutive [][] wildcards.
    client.points = [
        SimpleNamespace(
            id=2,
            payload={
                "meta": [
                    7,
                    {"source": "s3://a", "page": 1},
                    None,
                    [{"source": "s3://b", "page": 2}],
                    {"sub": {"other": 1}},
                ],
                "plain": {"sub": {"other": 1}},
                "other": 9,
            },
        )
    ]

    mixed, _ = await client.scroll(COLLECTION, with_payload=["meta[].source"])
    assert mixed[0].payload == {
        "meta": [7, {"source": "s3://a"}, None, [], {}]
    }

    ancestor, _ = await client.scroll(
        COLLECTION, with_payload=["meta[].sub.missing", "plain.sub.missing"]
    )
    assert ancestor[0].payload == {
        "meta": [7, {}, None, [], {"sub": {}}],
        "plain": {"sub": {}},
    }

    nested_inc, _ = await client.scroll(
        COLLECTION, with_payload=["meta[][].source"]
    )
    assert nested_inc[0].payload == {
        "meta": [7, {}, None, [{"source": "s3://b"}], {}]
    }

    nested_exc, _ = await client.scroll(
        COLLECTION,
        with_payload=models.PayloadSelectorExclude(exclude=["meta[][].page"]),
    )
    assert nested_exc[0].payload == {
        "meta": [
            7,
            {"source": "s3://a", "page": 1},
            None,
            [{"source": "s3://b"}],
            {"sub": {"other": 1}},
        ],
        "plain": {"sub": {"other": 1}},
        "other": 9,
    }


@pytest.mark.asyncio
async def test_retrieve_and_query_points_project_and_never_mutate_store():
    client = _seeded_client()
    uid = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
    client.points.append(
        SimpleNamespace(
            id=uid,
            payload={"label": "fox", "name": "red fox", "meta": {"a": 1}},
            vector={"dense": [0.2, 0.8]},
        )
    )

    retrieved = await client.retrieve(
        COLLECTION,
        ids=[UUID(uid.upper()), 10],
        with_payload=["meta.a", "label"],
        with_vectors=["dense"],
    )
    by_id = {p.id: p for p in retrieved}
    assert by_id[10].payload == {"label": "cat", "meta": {}}
    assert by_id[10].vector == {"dense": [1.0, 0.0]}
    assert by_id[uid].payload == {"label": "fox", "meta": {"a": 1}}

    by_upper_str = await client.retrieve(
        COLLECTION, ids=[uid.upper()], with_payload=["label"]
    )
    assert [p.id for p in by_upper_str] == [uid]
    assert by_upper_str[0].payload == {"label": "fox"}

    by_id[10].payload["label"] = "mutated"
    by_id[10].vector["dense"][0] = 99.0
    assert client.points[1].payload["label"] == "cat"
    assert client.points[1].vector["dense"][0] == 1.0

    queried = await client.query_points(
        COLLECTION,
        query=models.Document(text="orange cat", model="m"),
        limit=1,
        with_payload=False,
        with_vectors=True,
    )
    assert len(queried.points) == 1
    assert queried.points[0].id == 10
    assert queried.points[0].payload is None
    assert queried.points[0].vector == {"dense": [1.0, 0.0], "sparse": [3.0]}

    # Queryless query_points orders by point ID ascending.
    queryless = await client.query_points(COLLECTION, limit=2)
    assert [p.id for p in queryless.points] == [10, 20]


@pytest.mark.asyncio
async def test_scroll_uses_inclusive_point_id_cursors_across_int_and_uuid():
    client = _seeded_client()
    uid_b = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
    uid_a = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
    client.points.extend(
        [
            SimpleNamespace(id=uid_b, payload={"label": "u2"}),
            SimpleNamespace(id=uid_a.upper(), payload={"label": "u1"}),
        ]
    )

    page1, cursor1 = await client.scroll(COLLECTION, limit=2)
    assert [p.id for p in page1] == [10, 20]
    assert cursor1 == 30

    # Delete cursor target between pages: inclusive cursor resumes cleanly.
    client.points = [p for p in client.points if p.id != 30]
    page2, cursor2 = await client.scroll(COLLECTION, limit=1, offset=cursor1)
    assert [p.id for p in page2] == [uid_a.upper()]
    assert cursor2 == uid_b

    # Case-insensitive UUID offsets match differently-cased stored UUID IDs.
    resumed_a, cursor_a = await client.scroll(
        COLLECTION, limit=1, offset=uid_a.lower()
    )
    assert [p.id for p in resumed_a] == [uid_a.upper()]
    assert cursor_a == uid_b

    page3, cursor3 = await client.scroll(
        COLLECTION, limit=2, offset=cursor2.upper()
    )
    assert [p.id for p in page3] == [uid_b]
    assert cursor3 is None

    with pytest.raises(ValueError):
        await client.scroll(COLLECTION, offset="not-a-uuid")
