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

from contextlib import asynccontextmanager
from unittest.mock import AsyncMock, MagicMock

import pytest

from mirage.core.postgres.client import PostgresClient
from mirage.core.postgres.fs.stat import stat
from mirage.types import ContentType, FileType, PathSpec
from mirage.utils.key_prefix import mount_key
from mirage.vfs.postgres.config import PostgresConfig


@asynccontextmanager
async def _fake_acquire():
    yield MagicMock()


def _client() -> PostgresClient:
    a = PostgresClient(PostgresConfig(dsn="postgres://localhost/db"))
    pool = MagicMock()
    pool.acquire = lambda: _fake_acquire()
    a.pool = AsyncMock(return_value=pool)
    return a


@pytest.fixture
def client():
    return _client()


@pytest.fixture(autouse=True)
def _exists(monkeypatch):
    # The guards are captured by make_stat at import, so patch the client
    # functions they read at call time rather than names on the stat module.
    monkeypatch.setattr(
        "mirage.core.postgres.transport.list_schemas",
        AsyncMock(return_value=["public", "analytics"]),
    )
    monkeypatch.setattr(
        "mirage.core.postgres.transport.list_tables",
        AsyncMock(return_value=["users"]),
    )
    monkeypatch.setattr(
        "mirage.core.postgres.transport.list_views",
        AsyncMock(return_value=["daily_revenue"]),
    )
    monkeypatch.setattr(
        "mirage.core.postgres.transport.list_matviews",
        AsyncMock(return_value=[]),
    )


@pytest.mark.asyncio
async def test_stat_root(client):
    result = await stat(
        client, PathSpec(vfs_path="", virtual="/", directory="/")
    )
    assert result.type == FileType.DIRECTORY
    assert result.name == "/"


@pytest.mark.asyncio
async def test_stat_database_json(client):
    result = await stat(
        client,
        PathSpec(
            vfs_path="database.json",
            virtual="/database.json",
            directory="/database.json",
        ),
    )
    assert result.content == ContentType.JSON
    assert result.name == "database.json"


@pytest.mark.asyncio
async def test_stat_schema(client):
    result = await stat(
        client,
        PathSpec(vfs_path="public", virtual="/public", directory="/public"),
    )
    assert result.type == FileType.DIRECTORY
    assert result.extra["schema"] == "public"


@pytest.mark.asyncio
async def test_stat_kind_tables(client):
    result = await stat(
        client,
        PathSpec(
            vfs_path="public/tables",
            virtual="/public/tables",
            directory="/public/tables",
        ),
    )
    assert result.type == FileType.DIRECTORY
    assert result.extra == {"schema": "public", "kind": "tables"}


@pytest.mark.asyncio
async def test_stat_kind_views(client):
    result = await stat(
        client,
        PathSpec(
            vfs_path="analytics/views",
            virtual="/analytics/views",
            directory="/analytics/views",
        ),
    )
    assert result.type == FileType.DIRECTORY
    assert result.extra == {"schema": "analytics", "kind": "views"}


@pytest.mark.asyncio
async def test_stat_entity_table(client):
    result = await stat(
        client,
        PathSpec(
            vfs_path="public/tables/users",
            virtual="/public/tables/users",
            directory="/public/tables/users",
        ),
    )
    assert result.type == FileType.DIRECTORY
    assert result.name == "users"
    assert result.extra == {
        "schema": "public",
        "kind": "tables",
        "name": "users",
    }


@pytest.mark.asyncio
async def test_stat_entity_schema_json(client):
    result = await stat(
        client,
        PathSpec(
            vfs_path="public/tables/users/schema.json",
            virtual="/public/tables/users/schema.json",
            directory="/public/tables/users/schema.json",
        ),
    )
    assert result.content == ContentType.JSON
    assert result.name == "schema.json"
    assert result.extra == {
        "schema": "public",
        "kind": "tables",
        "name": "users",
    }


@pytest.mark.asyncio
async def test_stat_entity_rows_jsonl(client, monkeypatch):
    monkeypatch.setattr(
        "mirage.core.postgres.transport.fetch_columns",
        AsyncMock(
            return_value=[
                {"name": "id", "type": "uuid", "nullable": False},
                {"name": "email", "type": "text", "nullable": False},
            ]
        ),
    )
    monkeypatch.setattr(
        "mirage.core.postgres.transport.estimated_row_count",
        AsyncMock(return_value=42),
    )
    monkeypatch.setattr(
        "mirage.core.postgres.transport.table_size_bytes",
        AsyncMock(return_value=4096),
    )
    result = await stat(
        client,
        PathSpec(
            vfs_path="public/tables/users/rows.jsonl",
            virtual="/public/tables/users/rows.jsonl",
            directory="/public/tables/users/rows.jsonl",
        ),
    )
    assert result.content == ContentType.TEXT
    assert result.name == "rows.jsonl"
    assert result.size is None
    assert result.fingerprint is None
    assert "row_count" not in result.extra
    assert "size_bytes" not in result.extra
    assert result.extra["schema"] == "public"
    assert result.extra["kind"] == "tables"
    assert result.extra["name"] == "users"


@pytest.mark.asyncio
async def test_stat_view_entity_rows(client, monkeypatch):
    monkeypatch.setattr(
        "mirage.core.postgres.transport.fetch_columns",
        AsyncMock(
            return_value=[
                {"name": "team", "type": "text", "nullable": True},
            ]
        ),
    )
    monkeypatch.setattr(
        "mirage.core.postgres.transport.estimated_row_count",
        AsyncMock(return_value=2),
    )
    monkeypatch.setattr(
        "mirage.core.postgres.transport.table_size_bytes",
        AsyncMock(return_value=128),
    )
    result = await stat(
        client,
        PathSpec(
            vfs_path="analytics/views/daily_revenue/rows.jsonl",
            virtual="/analytics/views/daily_revenue/rows.jsonl",
            directory="/analytics/views/daily_revenue/rows.jsonl",
        ),
    )
    assert result.content == ContentType.TEXT
    assert result.extra["kind"] == "views"


@pytest.mark.asyncio
async def test_stat_does_not_fetch_data_or_planner_statistics(
    client, monkeypatch
):
    for name in (
        "fetch_columns",
        "estimated_row_count",
        "table_size_bytes",
        "fetch_rows",
    ):
        monkeypatch.setattr(
            "mirage.core.postgres.transport." + name,
            AsyncMock(side_effect=AssertionError(name)),
        )
    result = await stat(
        client,
        PathSpec(
            vfs_path="public/tables/users/rows.jsonl",
            virtual="/pg/public/tables/users/rows.jsonl",
            directory="/pg/public/tables/users",
        ),
    )
    assert result.size is None
    assert result.fingerprint is None


@pytest.mark.asyncio
async def test_stat_invalid_raises(client):
    with pytest.raises(FileNotFoundError):
        await stat(
            client,
            PathSpec(
                vfs_path="public/tables/users/extra/foo",
                virtual="/public/tables/users/extra/foo",
                directory="/public/tables/users/extra/foo",
            ),
        )


@pytest.mark.asyncio
async def test_stat_missing_schema_raises(client, monkeypatch):
    monkeypatch.setattr(
        "mirage.core.postgres.transport.list_schemas",
        AsyncMock(return_value=[]),
    )
    with pytest.raises(FileNotFoundError):
        await stat(
            client,
            PathSpec(
                vfs_path=mount_key("/pg/__nf_missing__.txt", "/pg"),
                virtual="/pg/__nf_missing__.txt",
                directory="/pg/__nf_missing__.txt",
            ),
        )


@pytest.mark.asyncio
async def test_stat_missing_entity_raises(client, monkeypatch):
    monkeypatch.setattr(
        "mirage.core.postgres.transport.list_tables",
        AsyncMock(return_value=[]),
    )
    with pytest.raises(FileNotFoundError):
        await stat(
            client,
            PathSpec(
                vfs_path="public/tables/nope",
                virtual="/public/tables/nope",
                directory="/public/tables/nope",
            ),
        )
