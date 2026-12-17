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


import asyncio
import re
from dataclasses import asdict

from mirage.concurrency.limiter import settle
from mirage.connections.constants import CONNECTION_SECRETS
from mirage.connections.errors import InvalidConnection
from mirage.connections.validation import (
    provider_endpoints,
    validate_connection,
    validate_public_connection,
)
from mirage.resources.base import ResourceStore
from mirage.resources.constants import ENTRY_KINDS, NAME, NOUN
from mirage.resources.errors import ResourceError
from mirage.resources.types import (
    Entry,
    EntryInput,
    EntryKind,
    Fields,
    Policy,
    ResourceKind,
    ResourceRecords,
    RevealedEntry,
    Sealer,
    Template,
    TemplateInput,
)
from mirage.utils.ids import uuid7

POLICY: ResourceKind = "policy"
TEMPLATE: ResourceKind = "template"


def check_name(kind: ResourceKind, name: str) -> None:
    if NAME.fullmatch(name) is None:
        raise ResourceError(
            "invalid",
            f"{NOUN[kind]} name must be 1-63 of a-z 0-9 . _ -, "
            "starting with a letter or digit",
        )


def not_found(kind: ResourceKind, name: str) -> ResourceError:
    return ResourceError("not_found", f"no {NOUN[kind]} named {name}")


def malformed(kind: ResourceKind, name: str, field: str) -> ResourceError:
    return ResourceError("invalid", f"{NOUN[kind]} {name} has no {field}")


def string_of(
    kind: ResourceKind, name: str, record: Fields, field: str
) -> str:
    value = record.get(field)
    if not isinstance(value, str):
        raise malformed(kind, name, field)
    return value


def fields_of(
    kind: ResourceKind, name: str, record: Fields, field: str
) -> Fields:
    value = record.get(field)
    if not isinstance(value, dict):
        raise malformed(kind, name, field)
    return value


def template_of(name: str, record: Fields) -> Template:
    description = record.get("description")
    return Template(
        name=name,
        description=description
        if isinstance(description, str) and description
        else None,
        config=fields_of(TEMPLATE, name, record, "config"),
    )


def check_revision(
    kind: EntryKind, current: Fields, expected: str | None, operation: str
) -> None:
    if (
        kind == "connection"
        and expected is not None
        and current.get("revision", "") != expected
    ):
        raise ResourceError(
            "conflict", f"connection changed during {operation}"
        )


def valid_source(pointer: Fields) -> bool:
    """Limit saved references to the daemon's built-in credential sources.

    Args:
        pointer (Fields): a credential already checked as a SecretRef.
    """
    source, key, ref = pointer["from"], pointer["key"], pointer.get("ref", "")
    if not isinstance(key, str) or not key.strip() or not isinstance(ref, str):
        return False
    if source == "env":
        return (
            not ref
            and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key) is not None
        )
    if source == "aws-sm":
        return bool(ref.strip())
    if source == "1password" and ref.startswith("op://"):
        parts = ref[5:].split("/")
        return (
            len(parts) >= 2
            and all(part.strip() for part in parts)
            and (len(parts) == 2 or parts[-1] == key)
        )
    return False


def credential_sources(kind: EntryKind, sealed: Fields) -> dict[str, str]:
    """Expose only the validated source names of a connection's credentials.

    Args:
        kind (EntryKind): the entry kind.
        sealed (Fields): the validated write-only fields.
    """
    if kind != "connection":
        return {}
    return {
        name: str(value["from"])
        for name, value in sealed.items()
        if isinstance(value, dict)
    }


def validate_saved_connection(
    kind: str, fields: Fields, sealed: Fields, *, metadata: bool = False
) -> None:
    """Keep connection credentials sealed and public settings in the record.

    Args:
        kind (str): the provider type.
        fields (Fields): the public settings.
        sealed (Fields): the write-only credentials.
        metadata (bool): allow a missing seal on inventory reads.
    """
    if (
        CONNECTION_SECRETS.intersection(fields)
        or set(sealed) - CONNECTION_SECRETS
    ):
        raise ResourceError("invalid", "invalid sealed connection fields")
    try:
        if metadata and not sealed:
            validate_public_connection(kind, fields)
        else:
            validate_connection(
                kind, {**fields, **sealed}, allow_pointers=True
            )
            for value in sealed.values():
                if isinstance(value, dict) and not valid_source(value):
                    raise InvalidConnection(
                        "invalid credential reference, "
                        "expected env, aws-sm or 1password"
                    )
    except InvalidConnection as exc:
        raise ResourceError("invalid", str(exc)) from exc


class RecordResourceStore(ResourceStore):
    """The store's rules over two small backend parts: plain records and
    a sealer. Calls run one at a time, so an edit's read and write see no
    other call between them."""

    def __init__(
        self, scope: str, records: ResourceRecords, sealer: Sealer
    ) -> None:
        self.scope = scope
        self._records = records
        self._sealer = sealer
        self._lock = asyncio.Lock()

    async def _entry_record(self, kind: EntryKind, name: str) -> Fields:
        check_name(kind, name)
        record = await self._records.read(kind, name)
        if record is None:
            raise not_found(kind, name)
        return record

    async def _opened_entry(
        self, kind: EntryKind, name: str, record: Fields, *, metadata: bool
    ) -> RevealedEntry:
        type = string_of(kind, name, record, "type")
        fields = fields_of(kind, name, record, "fields")
        sealed = await self._sealer.read(kind, name)
        if kind == "connection":
            validate_saved_connection(type, fields, sealed, metadata=metadata)
        return RevealedEntry(
            name=name, type=type, fields=fields, sealed=sealed
        )

    async def _entry_of(self, kind: EntryKind, name: str) -> Entry:
        record = await self._entry_record(kind, name)
        opened = await self._opened_entry(kind, name, record, metadata=True)
        return Entry(
            name=name,
            type=opened.type,
            fields=opened.fields,
            sealed=sorted(opened.sealed),
            credential_sources=credential_sources(kind, opened.sealed),
            revision=(
                string_of(kind, name, record, "revision")
                if kind == "connection" and "revision" in record
                else None
            ),
        )

    async def _sorted_names(self, folder: str) -> list[str]:
        names = await self._records.names(folder)
        return sorted(n for n in names if NAME.fullmatch(n) is not None)

    async def list_entries(self, kind: EntryKind) -> list[Entry]:
        async with self._lock:
            return [
                await self._entry_of(kind, name)
                for name in await self._sorted_names(kind)
            ]

    async def get_entry(self, kind: EntryKind, name: str) -> Entry:
        async with self._lock:
            return await self._entry_of(kind, name)

    async def _save_entry(
        self,
        kind: EntryKind,
        name: str,
        record: Fields,
        sealed: Fields,
        kept: Fields,
    ) -> None:
        """Write an entry's sealed values, then its record; if the record
        cannot be written, put the old sealed values back. Run whole, never
        cancelled halfway.

        Args:
            kind (EntryKind): the entry's kind.
            name (str): its name.
            record (Fields): its plain record.
            sealed (Fields): its new sealed values.
            kept (Fields): its sealed values before the save.
        """
        await self._sealer.write(kind, name, sealed)
        try:
            await self._records.write(kind, name, record)
        except Exception:
            await self._sealer.write(kind, name, kept)
            raise

    async def create_entry(self, kind: EntryKind, input: EntryInput) -> Entry:
        async with self._lock:
            check_name(kind, input.name)
            for other in ENTRY_KINDS:
                if await self._records.read(other, input.name) is not None:
                    raise ResourceError(
                        "conflict", f"{input.name} already exists"
                    )
            return await self._save(kind, input)

    async def update_entry(self, kind: EntryKind, input: EntryInput) -> Entry:
        async with self._lock:
            current = await self._entry_record(kind, input.name)
            check_revision(kind, current, input.expected_revision, "update")
            if kind == "connection" and (
                current.get("type") != input.type
                or current.get("fields") != input.fields
            ):
                raise ResourceError(
                    "invalid", "only connection credentials can change"
                )
            return await self._save(kind, input)

    async def _save(self, kind: EntryKind, input: EntryInput) -> Entry:
        """Save an entry whose name the caller checked, keeping a sealed
        value the input leaves out and removing one it gives as None.

        Args:
            kind (EntryKind): the entry's kind.
            input (EntryInput): the entry to save.
        """
        both = [
            key
            for key, value in input.sealed.items()
            if value is not None and key in input.fields
        ]
        if both:
            raise ResourceError(
                "invalid", f"{both[0]} is given both plain and sealed"
            )
        kept: Fields = {}
        if await self._records.read(kind, input.name) is not None:
            kept = await self._sealer.read(kind, input.name)
        sealed = {k: v for k, v in kept.items() if k not in input.fields}
        for key, value in input.sealed.items():
            if value is None:
                sealed.pop(key, None)
            else:
                sealed[key] = value
        if kind == "connection":
            validate_saved_connection(input.type, input.fields, sealed)
        record: Fields = {
            "name": input.name,
            "type": input.type,
            "fields": input.fields,
        }
        revision = uuid7() if kind == "connection" else None
        if revision is not None:
            record["revision"] = revision
        save = asyncio.ensure_future(
            self._save_entry(kind, input.name, record, sealed, kept)
        )
        try:
            await asyncio.shield(save)
        except asyncio.CancelledError:
            await settle(save)
            raise
        return Entry(
            name=input.name,
            type=input.type,
            fields=input.fields,
            sealed=sorted(sealed),
            credential_sources=credential_sources(kind, sealed),
            revision=revision,
        )

    async def delete_entry(
        self,
        kind: EntryKind,
        name: str,
        *,
        expected_revision: str | None = None,
    ) -> None:
        async with self._lock:
            current = await self._entry_record(kind, name)
            check_revision(kind, current, expected_revision, "deletion")
            delete = asyncio.ensure_future(self._delete_entry(kind, name))
            try:
                await asyncio.shield(delete)
            except asyncio.CancelledError:
                await settle(delete)
                raise

    async def _delete_entry(self, kind: EntryKind, name: str) -> None:
        """Wipe an entry's sealed values, then its record, as one step a
        cancel does not split: a record left without its values would
        still be listed with its credentials gone.

        Args:
            kind (EntryKind): the entry's kind.
            name (str): its name.
        """
        await self._sealer.wipe(kind, name)
        await self._records.remove(kind, name)

    async def connection_target(self, name: str) -> dict[str, str]:
        async with self._lock:
            record = await self._entry_record("connection", name)
            try:
                kind = string_of("connection", name, record, "type")
                urls = provider_endpoints(
                    kind, fields_of("connection", name, record, "fields")
                )
                return {"type": kind, **urls}
            except InvalidConnection as exc:
                raise ResourceError("invalid", str(exc)) from exc

    async def reveal_entry(self, kind: EntryKind, name: str) -> RevealedEntry:
        async with self._lock:
            record = await self._entry_record(kind, name)
            return await self._opened_entry(kind, name, record, metadata=False)

    async def _policy_of(self, name: str) -> Policy:
        check_name(POLICY, name)
        record = await self._records.read(POLICY, name)
        if record is None:
            raise not_found(POLICY, name)
        return Policy(
            name=name, source=string_of(POLICY, name, record, "source")
        )

    async def list_policies(self) -> list[Policy]:
        async with self._lock:
            return [
                await self._policy_of(name)
                for name in await self._sorted_names(POLICY)
            ]

    async def get_policy(self, name: str) -> Policy:
        async with self._lock:
            return await self._policy_of(name)

    async def create_policy(self, policy: Policy) -> Policy:
        async with self._lock:
            check_name(POLICY, policy.name)
            if await self._records.read(POLICY, policy.name) is not None:
                raise ResourceError(
                    "conflict", f"{policy.name} already exists"
                )
            return await self._write_policy(policy)

    async def update_policy(self, policy: Policy) -> Policy:
        async with self._lock:
            await self._policy_of(policy.name)
            return await self._write_policy(policy)

    async def _write_policy(self, policy: Policy) -> Policy:
        await self._records.write(
            POLICY, policy.name, {"name": policy.name, "source": policy.source}
        )
        return Policy(name=policy.name, source=policy.source)

    async def delete_policy(self, name: str) -> None:
        async with self._lock:
            check_name(POLICY, name)
            if not await self._records.remove(POLICY, name):
                raise not_found(POLICY, name)

    async def _live_template(self, name: str) -> Template:
        check_name(TEMPLATE, name)
        record = await self._records.read(TEMPLATE, name)
        if record is None:
            raise not_found(TEMPLATE, name)
        return template_of(name, record)

    async def _templates(self) -> list[Template]:
        return [
            await self._live_template(name)
            for name in await self._sorted_names(TEMPLATE)
        ]

    async def list_templates(self) -> list[Template]:
        async with self._lock:
            return await self._templates()

    async def get_template(self, name: str) -> Template:
        async with self._lock:
            return await self._live_template(name)

    async def _save_template(
        self, template: TemplateInput, replace: bool
    ) -> Template:
        check_name(TEMPLATE, template.name)
        if (
            not replace
            and await self._records.read(TEMPLATE, template.name) is not None
        ):
            raise ResourceError(
                "conflict", f"template {template.name} already exists"
            )
        saved = Template(
            name=template.name,
            description=template.description or None,
            config=template.config,
        )
        await self._records.write(TEMPLATE, saved.name, asdict(saved))
        return saved

    async def create_template(self, template: TemplateInput) -> Template:
        async with self._lock:
            return await self._save_template(template, replace=False)

    async def put_template(self, template: TemplateInput) -> Template:
        async with self._lock:
            return await self._save_template(template, replace=True)

    async def delete_template(self, name: str) -> None:
        async with self._lock:
            check_name(TEMPLATE, name)
            if not await self._records.remove(TEMPLATE, name):
                raise not_found(TEMPLATE, name)
