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

from collections.abc import Callable, Mapping
from functools import partial

from mirage.commands.builtin.generic.checksum import (
    ChecksumFlags,
    checksum_generic,
    parse_cksum,
    parse_flags,
    parse_sum,
)
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import (
    command_files,
    dir_aware_stat,
    dir_aware_stream,
    resolve_or_empty,
)
from mirage.commands.spec.types import FlagValue
from mirage.commands.types import CommandFn, Context
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec

NAMES = (
    "b2sum",
    "cksum",
    "md5sum",
    "sha1sum",
    "sha224sum",
    "sha256sum",
    "sha384sum",
    "sha512sum",
    "sum",
)


def _parser(
    command: str,
) -> Callable[[Mapping[str, FlagValue]], ChecksumFlags | IOResult]:
    if command == "cksum":
        return parse_cksum
    if command == "sum":
        return parse_sum
    return partial(parse_flags, name=command)


def _checksum(command: str) -> CommandFn:
    parse = _parser(command)

    async def checksum(
        client: BackendClient,
        paths: list[PathSpec],
        texts: list[str],
        ctx: Context,
    ) -> tuple[ByteSource | None, IOResult]:
        parsed = parse(ctx.flags)
        if isinstance(parsed, IOResult):
            return None, parsed
        files = command_files(ctx, paths, consume_all=not parsed.check)
        resolved = await resolve_or_empty(files, paths)
        if not files.answers("checksum"):
            await files.read_many(resolved)
        return await checksum_generic(
            parsed,
            resolved,
            ctx,
            dir_aware_stat(files, ctx),
            dir_aware_stream(files, ctx),
            stored=(files.checksum if files.answers("checksum") else None),
            read=files.read,
            reads_window=files.reads_window,
        )

    return checksum


BUILDERS: tuple[GenericCommand, ...] = tuple(
    GenericCommand(name, _checksum(name), read=True) for name in NAMES
)
