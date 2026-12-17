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

import json
from typing import Any

from pydantic import BaseModel

from mirage.config import WorkspaceConfig
from mirage.connections.config import resolve_connections
from mirage.connections.errors import InvalidConnection
from mirage.connections.types import Connection
from mirage.resources.base import ResourceStore
from mirage.resources.constants import ENTRY_KINDS, NAME, STRUKTO
from mirage.resources.errors import ResourceError
from mirage.resources.types import Fields, RevealedEntry
from mirage.secrets.config import SecretSource
from mirage.secrets.errors import SecretsError
from mirage.secrets.sources import is_config_pointer
from mirage.secrets.types import ResolvedSecret
from mirage.server.schemas import check_config
from mirage.types import JsonValue


class StruktoSourceConfig(BaseModel):
    """The ``strukto`` secrets source's config: the fields of each saved
    entry a workspace's config names, the sealed ones opened.

    Args:
        entries (dict[str, dict[str, str]]): the fields of each entry, by
            the entry's name.
    """

    entries: dict[str, dict[str, str]]


async def fetch_strukto(
    config: StruktoSourceConfig, ref: str
) -> ResolvedSecret:
    """The fields of the saved entry ``ref``, as a workspace was handed
    them.

    Args:
        config (StruktoSourceConfig): the entries the workspace names.
        ref (str): the entry's name.

    Raises:
        SecretsError: the workspace was handed no entry of that name.
    """
    fields = config.entries.get(ref)
    if fields is None:
        raise SecretsError(f"no saved entry named {ref!r}")
    return ResolvedSecret(fields=fields)


def _flat(value: JsonValue) -> str:
    """A saved value as a secret's field holds it: a string as it is,
    anything else as JSON.

    Args:
        value (JsonValue): the saved value.
    """
    if isinstance(value, str):
        return value
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def _inline(value: Any, plain: dict[str, Fields]) -> Any:
    """``value`` with each ``{from: strukto, ref, key}`` that names a plain
    field replaced by the field's value, its type kept.

    Args:
        value (Any): a config, or a part of one.
        plain (dict[str, Fields]): the plain fields of each named entry.
    """
    if isinstance(value, list):
        return [_inline(item, plain) for item in value]
    if not isinstance(value, dict):
        return value
    if is_config_pointer(value):
        fields = plain.get(value.get("ref", ""), {})
        if value["from"] == STRUKTO and value["key"] in fields:
            return fields[value["key"]]
        return value
    return {k: _inline(v, plain) for k, v in value.items()}


async def with_entries(
    store: ResourceStore, written: dict[str, Any], refs: list[str]
) -> WorkspaceConfig:
    """The config to build, with the saved entries its ``{from: strukto,
    ref, key}`` pointers name filled in. A pointer at a plain field becomes
    the field's value, so a list stays a list; one at a sealed field, and a
    managed ``env`` entry at any field, reads it from the ``strukto``
    source, declared here with each entry's fields and the sealed ones
    opened, as mirage reads any secret's.

    Args:
        store (ResourceStore): where the entries are saved.
        written (dict[str, Any]): the config as written.
        refs (list[str]): the entries its pointers name.

    Raises:
        ResourceError: a name is not saved as a VFS, tool or machine, or
            a saved value is one its field cannot take.
    """
    inlined, sources = await open_entries(store, written, refs)
    try:
        config = check_config(inlined)
    except ValueError as e:
        raise ResourceError("invalid", str(e)) from e
    declared = {**(config.secrets or {}), **sources}
    return config.model_copy(update={"secrets": declared})


async def open_connections(
    store: ResourceStore, refs: list[str], targets: dict[str, dict[str, str]]
) -> dict[str, Connection]:
    """Check every destination before fetching credentials from host sources.

    Workspace declarations must never override a saved credential's source.

    Args:
        store (ResourceStore): where the credentials are saved.
        refs (list[str]): connection names on tool and mount blocks.
        targets (dict[str, dict[str, str]]): provider and URLs seen during admission.
    """
    declared: dict[str, dict[str, Any]] = {}
    for name in refs:
        try:
            entry = await store.reveal_entry("connection", name)
        except ResourceError as exc:
            if exc.code != "not_found":
                raise
            raise ResourceError(
                "invalid", f"unknown connection {name!r}"
            ) from exc
        approved = targets.get(name)
        if approved and any(
            (entry.type if key == "type" else entry.fields.get(key)) != value
            for key, value in approved.items()
        ):
            raise ResourceError(
                "invalid", "connection destination changed during admission"
            )
        declared[name] = {**entry.fields, **entry.sealed, "type": entry.type}
    try:
        return await resolve_connections(declared, None, None)
    except (SecretsError, InvalidConnection):
        raise ResourceError(
            "invalid", "cannot resolve saved connection credentials"
        ) from None


async def _saved_entry(store: ResourceStore, ref: str) -> RevealedEntry:
    """Open only the entry named by a field pointer.

    Args:
        store (ResourceStore): where the entries are saved.
        ref (str): the exact saved name.
    """
    if NAME.fullmatch(ref):
        # Preserve the last matching kind if files were created by hand.
        for kind in reversed(ENTRY_KINDS):
            if kind == "connection":
                continue
            try:
                return await store.reveal_entry(kind, ref)
            except ResourceError as exc:
                if exc.code != "not_found":
                    raise
    raise ResourceError(
        "invalid", f"{ref} is not saved as a VFS, tool or machine"
    )


async def open_entries(
    store: ResourceStore, written: dict[str, Any], refs: list[str]
) -> tuple[dict[str, Any], dict[str, SecretSource]]:
    """Inline plain fields and keep sealed fields in a separate secret source.

    Args:
        store (ResourceStore): where the entries are saved.
        written (dict[str, Any]): a config or a live registration.
        refs (list[str]): the entries its pointers name.
    """
    plain: dict[str, Fields] = {}
    opened: dict[str, dict[str, str]] = {}
    for ref in refs:
        entry = await _saved_entry(store, ref)
        plain[ref] = entry.fields
        every = {**entry.fields, **entry.sealed}
        opened[ref] = {k: _flat(v) for k, v in every.items()}
    return _inline(written, plain), {
        STRUKTO: SecretSource(source=STRUKTO, config={"entries": opened}),
    }
