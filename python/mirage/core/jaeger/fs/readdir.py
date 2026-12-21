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

from mirage.accessor.jaeger import JaegerAccessor, ServiceListing
from mirage.cache.index.scope import sole_command_started
from mirage.core.hierarchy.fs.readdir import make_readdir
from mirage.core.hierarchy.scope import ScopeMatch
from mirage.core.jaeger.client import (
    fetch_operations,
    fetch_services,
    fetch_traces,
)
from mirage.core.jaeger.scope import (
    OPERATIONS_FILE,
    TOP_LEVEL_DIRS,
    detect_scope,
)
from mirage.core.render.json import json_bytes
from mirage.errors.fs import enoent
from mirage.types import DirListing, FileStat, FileType

_MAX_OPERATION_FILES = 8
_MAX_OPERATION_BYTES = 8 * 1024


async def _services(accessor: JaegerAccessor) -> ServiceListing:
    """Share a service list and the small files sized while walking it.

    Keep only the latest command's list, for at most the listing trust
    window. A direct call or a fresh mount always asks Jaeger.

    Args:
        accessor (JaegerAccessor): the mount's client.
    """

    async def fetch() -> ServiceListing:
        return ServiceListing(await fetch_services(accessor))

    started = sole_command_started()
    if started is None:
        return await fetch()
    if accessor.services_started != started:
        accessor.services.clear()
        accessor.services_started = started
    return await accessor.services.get(started, fetch)


async def assert_service(
    accessor: JaegerAccessor, service: str, virtual: str
) -> ServiceListing:
    """Return the listing that proves this service exists, else raise ENOENT.

    The operations endpoint answers 200 with an empty list for a service
    that was never seen, so an unknown service would otherwise look like
    an empty directory instead of a missing one.

    Args:
        accessor (JaegerAccessor): jaeger accessor.
        service (str): service name to check.
        virtual (str): virtual path named in the ENOENT message.

    Raises:
        FileNotFoundError: the service is unknown.
    """
    listing = await _services(accessor)
    if service not in listing.names:
        raise enoent(virtual)
    return listing


async def service_guard(
    accessor: JaegerAccessor, match: ScopeMatch, virtual: str
) -> None:
    await assert_service(accessor, match.slots["service"], virtual)


def _service_extra(match: ScopeMatch) -> dict[str, str]:
    return {"service": match.slots["service"]}


def _trace_extra(match: ScopeMatch) -> dict[str, str]:
    return {"trace_id": match.slots["trace_id"]}


# What each kind's stat carries in ``extra``, listed or not.
EXTRAS = {
    "service": _service_extra,
    "trace": _trace_extra,
}


async def _list_services(
    accessor: JaegerAccessor, match: ScopeMatch
) -> list[FileStat]:
    listing = await _services(accessor)
    return [
        FileStat(name=service, type=FileType.DIRECTORY)
        for service in listing.names
    ]


async def _list_service(
    accessor: JaegerAccessor, match: ScopeMatch
) -> list[FileStat] | None:
    service = match.slots["service"]
    listing = await _services(accessor)
    if service not in listing.names:
        return None
    # Sizing operations.json already fetched its contents. Keep small
    # bodies with the listing that proved this service exists.
    body = listing.operations.get(service)
    if body is None:
        body = json_bytes(await fetch_operations(accessor, service))
        if (
            len(body) <= _MAX_OPERATION_BYTES
            and len(listing.operations) < _MAX_OPERATION_FILES
        ):
            listing.operations[service] = body
    return [
        FileStat(
            name=OPERATIONS_FILE,
            type=FileType.FILE,
            size=len(body),
        ),
        FileStat(name="traces", type=FileType.DIRECTORY),
    ]


async def _list_traces(
    accessor: JaegerAccessor, match: ScopeMatch
) -> DirListing:
    service = match.slots["service"]
    configured = accessor.config.default_trace_limit
    depth = configured
    if match.limit is not None and match.limit > 0:
        depth = min(configured, match.limit)
    traces = await fetch_traces(
        accessor,
        service,
        limit=depth,
        from_timestamp=accessor.config.default_from_timestamp,
        to_timestamp=accessor.config.default_to_timestamp,
    )
    reduced = depth < configured
    rows: list[FileStat] = []
    for trace_id, trace in traces.items():
        # The search endpoint returns complete trace documents, so the
        # rendered size is free here. Span order may differ from the
        # by-id fetch, but reordering the same spans leaves the byte
        # length equal.
        rows.append(
            FileStat(
                name=f"{trace_id}.json",
                type=FileType.FILE,
                size=len(json_bytes(trace)),
            )
        )
        if reduced and len(rows) == depth:
            break
    # Even a short or empty shallow search can miss traces a deeper one finds.
    return DirListing(entries=rows, partial=reduced, window=True)


readdir = make_readdir(
    detect_scope,
    listers={
        "services": _list_services,
        "service": _list_service,
        "traces": _list_traces,
    },
    static_root=tuple(TOP_LEVEL_DIRS),
    guards={"traces": service_guard},
    extras=EXTRAS,
)
