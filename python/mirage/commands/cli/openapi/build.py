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

from mirage.accessor.openapi import OpenAPIAccessor
from mirage.commands.cli.openapi.call import call_operation
from mirage.commands.cli.openapi.constants import (
    HELP_LIMIT,
    NAME,
    READ_METHODS,
)
from mirage.commands.cli.source import command_clash, json_leaf
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.spec.types import CommandSpec
from mirage.core.openapi.config import OpenAPIConfig
from mirage.core.openapi.errors import OpenAPISpecError
from mirage.core.openapi.spec import build_source, load_document
from mirage.core.openapi.types import OpenAPISource
from mirage.types import JsonValue


def build_cli(source: OpenAPISource) -> CLI:
    """The CLI a spec's operations become, one subcommand an operation.

    Args:
        source (OpenAPISource): the spec's title and selected operations.

    Raises:
        OpenAPISpecError: two operations become the same subcommand.
    """
    clash = command_clash(
        [
            (op.operation_id or f"{op.method} {op.path}", op.name)
            for op in source.operations
        ],
        "operation",
    )
    if clash is not None:
        raise OpenAPISpecError(clash)
    return CLI(
        spec=CommandSpec(
            name=NAME,
            description=source.title,
            subcommands=tuple(
                json_leaf(
                    op.name,
                    op.description,
                    op.input_schema,
                    "the operation's arguments as one object",
                    HELP_LIMIT,
                )
                for op in source.operations
            ),
        ),
        handlers={
            op.name: CLIHandler(
                fn=functools.partial(call_operation, op),
                write=op.method not in READ_METHODS,
            )
            for op in source.operations
        },
        config_model=OpenAPIConfig,
        accessor=OpenAPIAccessor,
        openapi=source,
    )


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
    return build_cli(
        build_source(document, validated.tags, validated.operations)
    )
