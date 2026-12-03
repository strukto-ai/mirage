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
import functools
from collections.abc import Mapping
from dataclasses import replace

from mirage.accessor.openapi import OpenAPIAccessor
from mirage.commands.cli.openapi.call import call_operation
from mirage.commands.cli.openapi.constants import (
    HELP_LIMIT,
    NAME,
    READ_METHODS,
    SKIPPED_SHOWN,
)
from mirage.commands.cli.source import (
    command_clash,
    flag_leaf,
    inputs_note,
    json_leaf,
)
from mirage.commands.cli.types import CLI, CLIHandler, FlagInput
from mirage.commands.spec.types import CommandSpec
from mirage.core.openapi.config import OpenAPIConfig
from mirage.core.openapi.errors import OpenAPISpecError
from mirage.core.openapi.spec import build_source, load_document
from mirage.core.openapi.types import OpenAPIOperation, OpenAPISource
from mirage.types import JsonValue


def leaf(
    operation: OpenAPIOperation, flags: bool = False
) -> tuple[CommandSpec, tuple[FlagInput, ...] | None]:
    """One operation's subcommand, taking one JSON object, or with
    ``flags`` one option per argument; and its options, None for the
    JSON object.

    Args:
        operation (OpenAPIOperation): the operation.
        flags (bool): take options instead of one JSON object.

    Raises:
        OpenAPISpecError: an argument has no usable option name.
    """
    if not flags:
        spec = json_leaf(
            operation.name,
            operation.description,
            operation.input_schema,
            "the operation's arguments as one object",
            HELP_LIMIT,
        )
        return spec, None
    try:
        return flag_leaf(
            operation.name,
            operation.description,
            operation.input_schema,
            HELP_LIMIT,
        )
    except ValueError as error:
        raise OpenAPISpecError(
            f"operation {operation.name!r}: {error}"
        ) from None


def build_cli(source: OpenAPISource) -> CLI:
    """The CLI a spec's operations become, one subcommand an operation.

    Args:
        source (OpenAPISource): the spec's title and selected operations.

    Raises:
        OpenAPISpecError: two operations become the same subcommand, an
            argument has no usable option name, or a skipped operation
            would read as an installed one.
    """
    names = {op.name for op in source.operations}
    clash = command_clash(
        [
            (op.operation_id or f"{op.method} {op.path}", op.name)
            for op in source.operations
        ]
        + [(name, name) for name, _ in source.skipped if name in names],
        "operation",
    )
    if clash is not None:
        raise OpenAPISpecError(clash)
    leaves = [leaf(op, source.flags) for op in source.operations]
    return CLI(
        spec=CommandSpec(
            name=NAME,
            description=source.title,
            epilog="\n\n".join(
                part
                for part in (
                    inputs_note(source.flags),
                    _not_installed(source.skipped),
                )
                if part
            ),
            subcommands=tuple(spec for spec, _ in leaves),
        ),
        handlers={
            op.name: CLIHandler(
                fn=functools.partial(call_operation, op, inputs),
                write=op.method not in READ_METHODS,
            )
            for op, (_, inputs) in zip(source.operations, leaves)
        },
        config_model=OpenAPIConfig,
        accessor=OpenAPIAccessor,
        openapi=source,
    )


def _not_installed(skipped: tuple[tuple[str, str], ...]) -> str | None:
    """The root help's list of operations left out and why, the first
    ``SKIPPED_SHOWN`` in the spec's order; None when none was."""
    if not skipped:
        return None
    shown = skipped[:SKIPPED_SHOWN]
    width = max(len(name) for name, _ in shown)
    lines = ["not installed:"]
    lines += [f"  {name.ljust(width)}  {reason}" for name, reason in shown]
    if len(skipped) > SKIPPED_SHOWN:
        lines.append(f"  and {len(skipped) - SKIPPED_SHOWN} more")
    return "\n".join(lines)


async def openapi_cli(
    config: OpenAPIConfig | Mapping[str, JsonValue],
    document: Mapping[str, JsonValue] | None = None,
) -> CLI:
    """Read an API's spec and build its CLI.

    Install it with ``ws.register_cli(name, cli, config)``.

    Args:
        config (OpenAPIConfig | Mapping[str, JsonValue]): the spec,
            base URL, selection and auth.
        document (Mapping[str, JsonValue] | None): the parsed spec; when
            None, ``spec`` must be an http(s) URL and is fetched.

    Raises:
        ValidationError: the config is not an OpenAPIConfig.
        OpenAPISpecError: the spec could not be read or made into a CLI.
    """
    validated = OpenAPIConfig.model_validate(config)
    if document is None:
        if not validated.spec.startswith(("http://", "https://")):
            raise OpenAPISpecError(
                f"spec {validated.spec!r} is not an http(s) URL; pass the "
                "parsed document"
            )
        try:
            async with OpenAPIAccessor(validated) as accessor:
                text = await accessor.fetch_spec()
        except Exception as error:
            reason = str(error) or type(error).__name__
            raise OpenAPISpecError(
                f"cannot read the spec: {reason}"
            ) from error
        document = load_document(text)
    source = build_source(
        document,
        validated.tags,
        validated.operations,
        validated.base_url,
    )
    return build_cli(replace(source, flags=validated.flags))
