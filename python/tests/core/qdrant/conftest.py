import base64
import copy
import uuid
from collections.abc import Sequence
from difflib import SequenceMatcher
from types import SimpleNamespace

import pytest
from qdrant_client import models

from mirage.accessor.responses import ResponseCache
from mirage.core.qdrant.payload import field_value
from mirage.vfs.qdrant.config import QdrantConfig

COLLECTION = "animals"

_ROWS = [
    {"id": 1, "label": "cat", "kind": "big", "name": "a big orange cat"},
    {"id": 2, "label": "cat", "kind": "small", "name": "a small grey cat"},
    {"id": 3, "label": "dog", "kind": "big", "name": "a big brown dog"},
    {"id": 4, "label": "dog", "kind": "small", "name": "a small white dog"},
]


def _points() -> list[SimpleNamespace]:
    points = []
    for row in _ROWS:
        payload = {
            "label": row["label"],
            "kind": row["kind"],
            "name": row["name"],
            "image_bytes": base64.b64encode(
                f"PNG-{row['id']}".encode()
            ).decode(),
        }
        points.append(SimpleNamespace(id=row["id"], payload=payload))
    return points


def filter_holds(point: SimpleNamespace, condition) -> bool:
    """Whether a point satisfies a Qdrant filter the way the server would.

    Typed: a ``match`` compares value and type, so the string ``"1"``
    does not satisfy an integer match, and a ``range`` reads numbers only.
    """
    if condition is None:
        return True
    if isinstance(condition, models.Filter):
        if condition.must and not all(
            filter_holds(point, c) for c in condition.must
        ):
            return False
        if condition.should and not any(
            filter_holds(point, c) for c in condition.should
        ):
            return False
        return True
    value = field_value(point.payload or {}, condition.key)
    if condition.range is not None:
        return (
            isinstance(value, (int, float))
            and not isinstance(value, bool)
            and condition.range.gte <= value <= condition.range.lte
        )
    want = condition.match.value
    return type(value) is type(want) and value == want


def _point_id_key(point_id: int | str | uuid.UUID) -> tuple[int, int | bytes]:
    if isinstance(point_id, int) and not isinstance(point_id, bool):
        return (0, point_id)
    if isinstance(point_id, uuid.UUID):
        return (1, point_id.bytes)
    if isinstance(point_id, str):
        return (1, uuid.UUID(point_id).bytes)
    raise TypeError(f"unsupported Qdrant point id: {type(point_id).__name__}")


_ARRAY_STEP = object()


def _parse_payload_path(key: str) -> list:
    steps: list = []
    for segment in key.split("."):
        wildcards = 0
        while segment.endswith("[]"):
            segment = segment[:-2]
            wildcards += 1
        if segment or wildcards == 0:
            steps.append(segment)
        steps.extend([_ARRAY_STEP] * wildcards)
    return steps


def _include_value(value, paths: list[list]):
    if any(not path for path in paths):
        return copy.deepcopy(value)
    if isinstance(value, dict):
        selected: dict = {}
        for key, item in value.items():
            tails = [
                path[1:]
                for path in paths
                if path[0] is not _ARRAY_STEP and path[0] == key
            ]
            if tails:
                selected[key] = _include_value(item, tails)
        return selected
    if isinstance(value, list):
        tails = [path[1:] for path in paths if path[0] is _ARRAY_STEP]
        if not tails:
            return []
        return [_include_value(item, tails) for item in value]
    return copy.deepcopy(value)


def _include_payload(payload: dict, keys: Sequence[str]) -> dict:
    paths = [_parse_payload_path(key) for key in keys]
    if not paths:
        return {}
    return _include_value(payload, paths)


def _exclude_path(target, steps: list) -> None:
    if not steps:
        return
    step, rest = steps[0], steps[1:]
    if step is _ARRAY_STEP:
        if not isinstance(target, list):
            return
        if not rest:
            target.clear()
            return
        for item in target:
            _exclude_path(item, rest)
        return
    if not isinstance(target, dict) or step not in target:
        return
    if not rest:
        target.pop(step, None)
        return
    _exclude_path(target[step], rest)


def _exclude_payload(payload: dict, keys: Sequence[str]) -> dict:
    projected = copy.deepcopy(payload)
    for key in keys:
        _exclude_path(projected, _parse_payload_path(key))
    return projected


def _project_payload(payload: dict | None, with_payload):
    if with_payload is False or with_payload is None:
        return None
    if with_payload is True:
        return copy.deepcopy(payload) if payload is not None else None
    if isinstance(with_payload, models.PayloadSelectorInclude):
        return (
            _include_payload(payload, with_payload.include)
            if payload is not None
            else None
        )
    if isinstance(with_payload, models.PayloadSelectorExclude):
        return (
            _exclude_payload(payload, with_payload.exclude)
            if payload is not None
            else None
        )
    if isinstance(with_payload, Sequence) and not isinstance(
        with_payload, (str, bytes)
    ):
        return (
            _include_payload(payload, with_payload)
            if payload is not None
            else None
        )
    raise TypeError(
        f"unsupported with_payload selector: {type(with_payload).__name__}"
    )


def _project_vectors(vector, with_vectors):
    if with_vectors is False or with_vectors is None:
        return None
    if with_vectors is True:
        return copy.deepcopy(vector)
    if isinstance(with_vectors, Sequence) and not isinstance(
        with_vectors, (str, bytes)
    ):
        if not isinstance(vector, dict):
            return None
        names = set(with_vectors)
        return {
            name: copy.deepcopy(value)
            for name, value in vector.items()
            if name in names
        }
    raise TypeError(
        f"unsupported with_vectors selector: {type(with_vectors).__name__}"
    )


def project_point(
    point: SimpleNamespace,
    *,
    with_payload=True,
    with_vectors=False,
    score: float | None = None,
) -> SimpleNamespace:
    projected_payload = _project_payload(point.payload, with_payload)
    projected_vector = _project_vectors(
        getattr(point, "vector", None), with_vectors
    )
    fields = {
        "id": point.id,
        "payload": projected_payload,
        "vector": projected_vector,
    }
    if score is not None:
        fields["score"] = score
    return SimpleNamespace(**fields)


def scroll_points(
    points: Sequence[SimpleNamespace],
    *,
    scroll_filter=None,
    limit: int = 10,
    offset=None,
    with_payload=True,
    with_vectors=False,
    holds_fn=filter_holds,
) -> tuple[list[SimpleNamespace], int | str | uuid.UUID | None]:
    matched = sorted(
        (p for p in points if holds_fn(p, scroll_filter)),
        key=lambda p: _point_id_key(p.id),
    )
    if offset is not None:
        floor = _point_id_key(offset)
        matched = [p for p in matched if _point_id_key(p.id) >= floor]
    window = [
        project_point(p, with_payload=with_payload, with_vectors=with_vectors)
        for p in matched[:limit]
    ]
    nxt = matched[limit].id if len(matched) > limit else None
    return window, nxt


class FakeQdrantClient:
    def __init__(self) -> None:
        self.points = _points()

    async def get_collections(self):
        return SimpleNamespace(collections=[SimpleNamespace(name=COLLECTION)])

    async def collection_exists(self, name: str) -> bool:
        return name == COLLECTION

    async def scroll(
        self,
        collection_name,
        scroll_filter=None,
        limit=10,
        offset=None,
        with_payload=True,
        with_vectors=False,
    ):
        return scroll_points(
            self.points,
            scroll_filter=scroll_filter,
            limit=limit,
            offset=offset,
            with_payload=with_payload,
            with_vectors=with_vectors,
        )

    async def retrieve(
        self, collection_name, ids, with_payload=True, with_vectors=False
    ):
        wanted = {_point_id_key(point_id) for point_id in ids}
        return [
            project_point(
                p, with_payload=with_payload, with_vectors=with_vectors
            )
            for p in self.points
            if _point_id_key(p.id) in wanted
        ]

    async def create_payload_index(
        self, collection_name, field_name, field_schema=None
    ):
        pass

    async def query_points(
        self,
        collection_name,
        query=None,
        limit=10,
        with_payload=True,
        with_vectors=False,
        query_filter=None,
    ):
        candidates = [p for p in self.points if filter_holds(p, query_filter)]
        if query is None:
            ordered = sorted(candidates, key=lambda p: _point_id_key(p.id))
            scored = [
                project_point(
                    point,
                    with_payload=with_payload,
                    with_vectors=with_vectors,
                    score=0.0,
                )
                for point in ordered[:limit]
            ]
            return SimpleNamespace(points=scored)
        text = query.text
        ranked = sorted(
            candidates,
            key=lambda p: (
                -SequenceMatcher(
                    None, text, str((p.payload or {}).get("name", ""))
                ).ratio(),
                _point_id_key(p.id),
            ),
        )
        scored = []
        for point in ranked[:limit]:
            ratio = SequenceMatcher(
                None, text, str((point.payload or {}).get("name", ""))
            ).ratio()
            scored.append(
                project_point(
                    point,
                    with_payload=with_payload,
                    with_vectors=with_vectors,
                    score=ratio,
                )
            )
        return SimpleNamespace(points=scored)


class FakeAccessor:
    def __init__(self, config: QdrantConfig, client: FakeQdrantClient) -> None:
        self.config = config
        self._client = client
        self.searches = ResponseCache[tuple[str, str, int], list]()
        self.indexes_ensured: set[str] = set()

    async def client(self):
        return self._client


@pytest.fixture
def qdrant_config() -> QdrantConfig:
    return QdrantConfig(
        group_by=["label", "kind"],
        id_field="id",
        text_field="name",
        blob_field="image_bytes",
        blob_ext="png",
        vector_field="vector",
        cloud_inference=True,
    )


@pytest.fixture
def accessor(qdrant_config) -> FakeAccessor:
    return FakeAccessor(qdrant_config, FakeQdrantClient())


@pytest.fixture
def lineage() -> FakeAccessor:
    client = FakeQdrantClient()
    client.points[0].payload = {
        "page_content": "Refunds are processed within 14 days",
        "metadata": {
            "source": "s3://docs/policies/refund-2026.pdf",
            "page": "004",
        },
    }
    client.points = client.points[:1]
    config = QdrantConfig(
        collection=COLLECTION,
        group_by=["metadata.source"],
        basename_fields=["metadata.source"],
        name_field="metadata.page",
        text_field="page_content",
        cloud_inference=True,
    )
    return FakeAccessor(config, client)


@pytest.fixture
def slashed() -> FakeAccessor:
    """Two labels a lossy ``∕`` decode would merge into one directory."""
    client = FakeQdrantClient()
    client.points[0].payload["label"] = "a/b"
    client.points[1].payload["label"] = "a∕b"
    client.points = client.points[:2]
    return FakeAccessor(
        QdrantConfig(
            collection=COLLECTION, group_by=["label"], text_field="name"
        ),
        client,
    )


@pytest.fixture
def edged() -> FakeAccessor:
    """A blank label and a dot-led one, the two a raw rendering loses."""
    client = FakeQdrantClient()
    client.points[0].payload["label"] = ""
    client.points[1].payload["label"] = ".env"
    client.points = client.points[:2]
    return FakeAccessor(
        QdrantConfig(
            collection=COLLECTION, group_by=["label"], text_field="name"
        ),
        client,
    )


@pytest.fixture
def long_basename() -> FakeAccessor:
    """Two sources whose leaves agree past NAME_MAX and differ at the end."""
    client = FakeQdrantClient()
    client.points[0].payload["source"] = f"s3://docs/{'r' * 300}a.pdf"
    client.points[1].payload["source"] = f"s3://docs/{'r' * 300}b.pdf"
    client.points = client.points[:2]
    return FakeAccessor(
        QdrantConfig(
            collection=COLLECTION,
            group_by=["source"],
            basename_fields=["source"],
            text_field="name",
        ),
        client,
    )


WIDE_CAP = 5
WIDE_POINTS = 600


class WideQdrantClient(FakeQdrantClient):
    """A collection far wider than one scroll page, counting pages."""

    def __init__(self) -> None:
        super().__init__()
        self.points = [
            SimpleNamespace(id=i, payload={"label": "all", "name": f"n{i}"})
            for i in range(1, WIDE_POINTS + 1)
        ]
        self.pages = 0

    async def scroll(self, *args, **kwargs):
        self.pages += 1
        return await super().scroll(*args, **kwargs)


@pytest.fixture
def capped() -> FakeAccessor:
    return FakeAccessor(
        QdrantConfig(
            collection=COLLECTION,
            group_by=["label"],
            id_field="id",
            text_field="name",
            max_rows=WIDE_CAP,
        ),
        WideQdrantClient(),
    )


@pytest.fixture
def basename_capped() -> FakeAccessor:
    client = WideQdrantClient()
    for point in client.points:
        point.payload["source"] = f"s3://docs/other-{point.id}.pdf"
    client.points[-1].payload["source"] = "s3://archive/target-late.pdf"
    return FakeAccessor(
        QdrantConfig(
            collection=COLLECTION,
            group_by=["source"],
            basename_fields=["source"],
            max_rows=WIDE_CAP,
        ),
        client,
    )


@pytest.fixture
def basename_collision_capped() -> FakeAccessor:
    """One basename shared by two sources, the second past the row cap."""
    client = WideQdrantClient()
    for point in client.points:
        point.payload["source"] = "s3://one/report.pdf"
    client.points[-1].payload["source"] = "s3://two/report.pdf"
    return FakeAccessor(
        QdrantConfig(
            collection=COLLECTION,
            group_by=["source"],
            basename_fields=["source"],
            max_rows=WIDE_CAP,
        ),
        client,
    )


@pytest.fixture
def holds():
    return filter_holds
