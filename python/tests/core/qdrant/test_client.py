import asyncio

from mirage.core.qdrant.client import QdrantServiceClient
from mirage.vfs.qdrant.config import QdrantConfig


class _Client:
    def __init__(self, **kwargs) -> None:
        self.kwargs = kwargs
        self.closed = False

    async def close(self) -> None:
        self.closed = True


def test_each_loop_opens_its_own_client_and_close_releases_it(monkeypatch):
    # Keyed by the loop object, not id(loop): a second asyncio.run must
    # not reach the client the first run's closed loop opened.
    monkeypatch.setattr("mirage.core.qdrant.client.AsyncQdrantClient", _Client)
    client = QdrantServiceClient(QdrantConfig(url="http://qdrant:6333"))

    async def twice() -> _Client:
        sdk = await client.driver()
        assert await client.driver() is sdk
        return sdk

    first = asyncio.run(twice())
    second = asyncio.run(twice())
    assert second is not first and first.closed
    assert second.kwargs["url"] == "http://qdrant:6333"
    asked: list[str] = []

    async def search() -> list:
        asked.append("q")
        return []

    asyncio.run(client.searches.get(("c", "q", 1), search))
    client.indexes_ensured.add("c")
    asyncio.run(client.close())
    asyncio.run(client.searches.get(("c", "q", 1), search))
    assert second.closed
    assert asked == ["q", "q"] and client.indexes_ensured == set()
