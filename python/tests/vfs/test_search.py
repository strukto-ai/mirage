from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from mirage.types import PathSpec, SearchQuery
from mirage.vfs.qdrant import QdrantVFS
from mirage.vfs.search import int_option
from tests.fixtures.vfs_io import vfs_over

PATH = PathSpec(virtual="/data", directory="/", vfs_path="")


@pytest.mark.parametrize("value", [True, "10", None, 1.5])
def test_search_options_reject_non_integer_limits(value):
    with pytest.raises(ValueError, match="integer"):
        int_option(SearchQuery("query", options={"top_k": value}), "top_k", 10)


@pytest.mark.asyncio
async def test_a_ranked_batch_is_one_search(monkeypatch):
    raw = AsyncMock(return_value=[("/data/a", "ranked record")])
    monkeypatch.setattr("mirage.core.vector.search.search_rows_output", raw)
    client = SimpleNamespace(config=SimpleNamespace(search_limit=10))
    vfs = vfs_over(QdrantVFS, client)

    result = await vfs.search_many(
        [PATH, PATH],
        SearchQuery(
            "question",
            options={"top_k": 2, "method": "semantic", "threshold": 0.5},
        ),
    )
    assert result == [("/data/a", "ranked record")]
    raw.assert_awaited_once()
    assert raw.await_args.kwargs["top_k"] == 2
    assert raw.await_args.kwargs["mount_prefix"] == "/data"
