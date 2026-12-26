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

from typing import Any, NotRequired, TypedDict

from mirage.core.postgres import transport
from mirage.core.postgres.client import PostgresClient
from mirage.vfs.secrets import reveal_secret


class ReferencedColumn(TypedDict):
    schema: str
    table: str
    column: str


class EntityColumn(transport.ColumnInfo):
    primary_key: NotRequired[bool]
    references: NotRequired[ReferencedColumn]


async def build_database_json(client: PostgresClient) -> dict[str, Any]:
    pool = await client.pool()
    async with pool.acquire() as conn:
        schemas = await transport.list_schemas(conn, client.config.schemas)
        tables: list[dict[str, Any]] = []
        views: list[dict[str, Any]] = []
        for s in schemas:
            for t in await transport.list_tables(conn, s):
                tables.append(
                    {
                        "schema": s,
                        "name": t,
                        "row_count_estimate": await transport.estimated_row_count(
                            conn, s, t
                        ),
                        "size_bytes_estimate": await transport.table_size_bytes(
                            conn, s, t
                        ),
                    }
                )
            for v in await transport.list_views(conn, s):
                views.append({"schema": s, "name": v, "kind": "view"})
            for v in await transport.list_matviews(conn, s):
                views.append({"schema": s, "name": v, "kind": "materialized"})
        relationships = await transport.fetch_all_relationships(conn, schemas)
    return {
        "database": _database_name_from_dsn(reveal_secret(client.config.dsn)),
        "schemas": schemas,
        "tables": tables,
        "views": views,
        "relationships": relationships,
    }


async def build_entity_schema_json(
    client: PostgresClient, schema: str, name: str, kind: str
) -> dict[str, Any]:
    pool = await client.pool()
    async with pool.acquire() as conn:
        cols = await transport.fetch_columns(conn, schema, name)
        pk = await transport.fetch_primary_key(conn, schema, name)
        fks = await transport.fetch_foreign_keys(conn, schema, name)
        idx = await transport.fetch_indexes(conn, schema, name)
        rows = await transport.estimated_row_count(conn, schema, name)
        size = await transport.table_size_bytes(conn, schema, name)
    pk_set = set(pk)
    fk_map: dict[str, ReferencedColumn] = {}
    for fk in fks:
        ref = fk["references"]
        for from_col, to_col in zip(fk["columns"], ref["columns"]):
            fk_map[from_col] = {
                "schema": ref["schema"],
                "table": ref["table"],
                "column": to_col,
            }
    annotated: list[EntityColumn] = []
    for column in cols:
        col: EntityColumn = {**column}
        if col["name"] in pk_set:
            col["primary_key"] = True
        if col["name"] in fk_map:
            col["references"] = fk_map[col["name"]]
        annotated.append(col)
    return {
        "schema": schema,
        "name": name,
        "kind": kind,
        "columns": annotated,
        "primary_key": pk,
        "foreign_keys": fks,
        "indexes": idx,
        "row_count_estimate": rows,
        "size_bytes_estimate": size,
    }


def _database_name_from_dsn(dsn: str) -> str:
    return dsn.rstrip("/").rsplit("/", 1)[-1].split("?")[0] or "postgres"
