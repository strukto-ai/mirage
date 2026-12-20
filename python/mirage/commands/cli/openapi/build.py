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
    MAX_PAGES,
    MAX_PAGES_OPTION,
    NAME,
    PAGE_ALL,
    READ_METHODS,
)
from mirage.commands.cli.source import command_clash, flag_leaf, inputs_note
from mirage.commands.cli.types import CLI, CLIHandler, FlagInput
from mirage.commands.spec.constants import flag_kwarg_name
from mirage.commands.spec.types import Argument, CommandSpec
from mirage.core.api.errors import ResponseTooLargeError
from mirage.core.openapi.config import OpenAPIConfig
from mirage.core.openapi.errors import OpenAPIHTTPError, OpenAPISpecError
from mirage.core.openapi.media import body_kind
from mirage.core.openapi.request import requires_cli
from mirage.core.openapi.spec import build_source, load_document
from mirage.core.openapi.types import OpenAPIOperation, OpenAPISource
from mirage.io.errors import MemoryExhausted
from mirage.types import JsonValue


def _no_option_name(operation: OpenAPIOperation) -> str | None:
    """Why an operation's inputs cannot each become an option, or None.

    Args:
        operation (OpenAPIOperation): the operation.
    """
    try:
        _operation_leaf(operation)
    except ValueError as error:
        return str(error)
    return None


def _operation_leaf(
    operation: OpenAPIOperation,
) -> tuple[CommandSpec, tuple[FlagInput, ...]]:
    """An operation's flag leaf: a multipart file field takes a workspace
    path, and a body of any other type says it comes from stdin."""
    description = operation.description
    if body_kind(operation.body) == "raw":
        description = (
            f"{description}\n\nThe request body ({operation.body}) is read "
            "from standard input."
        )
    return flag_leaf(
        operation.name,
        description,
        operation.input_schema,
        HELP_LIMIT,
        frozenset(b.key for b in operation.bindings if b.style == "file"),
    )


def paged(operation: OpenAPIOperation, spec: CommandSpec) -> bool:
    """Whether a leaf reads every page on ``--page-all``: a GET whose own
    options leave ``--page-all`` and ``--max-pages`` free.

    Args:
        operation (OpenAPIOperation): the operation.
        spec (CommandSpec): its leaf, before the paging options.
    """
    taken = {
        flag_kwarg_name(name)
        for argument in spec.arguments
        for name in argument.names
    }
    return (
        operation.method == "GET"
        and not {
            flag_kwarg_name(PAGE_ALL),
            flag_kwarg_name(MAX_PAGES_OPTION),
        }
        & taken
    )


def leaf(
    operation: OpenAPIOperation,
) -> tuple[CommandSpec, tuple[FlagInput, ...], bool]:
    """One operation's subcommand, taking one option per argument, its
    options, and whether it reads every page: a GET also takes
    ``--page-all`` and ``--max-pages``, unless an argument of its own
    already takes either name.

    Args:
        operation (OpenAPIOperation): the operation.

    Raises:
        OpenAPISpecError: an argument has no usable option name.
    """
    try:
        spec, inputs = _operation_leaf(operation)
    except ValueError as error:
        raise OpenAPISpecError(
            f"operation {operation.name!r}: {error}"
        ) from None
    if not paged(operation, spec):
        return spec, inputs, False
    return (
        replace(
            spec,
            arguments=(
                *spec.arguments,
                Argument(
                    PAGE_ALL,
                    action="store_true",
                    help="read every page, each page's JSON on its own line",
                ),
                Argument(
                    MAX_PAGES_OPTION,
                    type="int",
                    metavar="N",
                    help=f"stop after N pages (default: {MAX_PAGES})",
                ),
            ),
        ),
        inputs,
        True,
    )


def _check_names(source: OpenAPISource) -> None:
    clash = command_clash(
        [
            (op.operation_id or f"{op.method} {op.path}", op.name)
            for op in source.operations
        ],
        "operation",
    )
    if clash is not None:
        raise OpenAPISpecError(clash)


def build_cli(source: OpenAPISource, *, shell: bool = True) -> CLI:
    """The CLI a spec's operations become, one subcommand an operation.

    Args:
        source (OpenAPISource): the spec's title and selected operations.
        shell (bool): build all commands, or only those that need files or stdin.

    Raises:
        OpenAPISpecError: two operations become the same subcommand, or
            an argument has no usable option name.
    """
    _check_names(source)
    operations = [op for op in source.operations if shell or requires_cli(op)]
    leaves = [leaf(op) for op in operations]
    return CLI(
        spec=CommandSpec(
            name=NAME,
            description=source.title,
            epilog=inputs_note(),
            subcommands=tuple(spec for spec, _, _ in leaves),
        ),
        handlers={
            op.name: CLIHandler(
                fn=functools.partial(call_operation, op, inputs, pages),
                write=op.method not in READ_METHODS,
                output_schema=op.output_schema,
            )
            for op, (_, inputs, pages) in zip(operations, leaves)
        },
        config_model=OpenAPIConfig,
        accessor=OpenAPIAccessor,
        source=source,
    )


async def discover_source(
    config: OpenAPIConfig | Mapping[str, JsonValue],
    document: Mapping[str, JsonValue] | None = None,
    *,
    shell: bool = True,
) -> OpenAPISource:
    """Read the spec and select operations for the requested interfaces.

    Args:
        config (OpenAPIConfig | Mapping[str, JsonValue]): endpoint, spec,
            operation selection and credentials.
        document (Mapping[str, JsonValue] | None): an already parsed spec.
            When absent, fetch the configured spec URL.
        shell (bool): require command options for every operation. File
            and stdin inputs always require the CLI.

    Raises:
        ValidationError: the configuration is invalid.
        OpenAPISpecError: the spec cannot be read or selected.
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
        except MemoryExhausted:
            raise
        except Exception as error:
            reason = "request failed"
            if isinstance(error, OpenAPIHTTPError):
                reason = f"HTTP {error.status}"
            elif isinstance(error, ResponseTooLargeError):
                reason = "response too large"
            raise OpenAPISpecError(f"cannot read the spec: {reason}") from None
        document = load_document(text)
    source = build_source(
        document,
        validated.tags,
        validated.operations,
        validated.base_url,
        validated.unsupported,
        lambda op: _no_option_name(op) if shell or requires_cli(op) else None,
    )
    _check_names(source)
    return source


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
    return build_cli(await discover_source(config, document))
