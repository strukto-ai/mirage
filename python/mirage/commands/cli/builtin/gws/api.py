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
import json as json_lib
from collections.abc import Collection
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import quote, urlencode

from mirage.commands.cli.builtin.gws.download import (
    download,
    output_path,
)
from mirage.commands.cli.builtin.gws.format import (
    output_format,
    render,
    validation_error,
)
from mirage.commands.cli.builtin.gws.methods import (
    GWS_METHODS,
    SERVICE_BASES,
    GwsMethod,
    gws_method_description,
)
from mirage.commands.cli.types import CLIHandler
from mirage.commands.errors import UsageError
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import Argument, CommandSpec, FlagValue
from mirage.commands.types import Context
from mirage.core.google.api_client import GoogleApiClient
from mirage.core.google.client import (
    TokenManager,
    drive_base,
    google_get,
    google_patch,
    google_request,
)
from mirage.core.google.config import GoogleConfig
from mirage.core.google.errors import GoogleApiError
from mirage.io.memory import check_memory
from mirage.io.types import ByteSource, IOResult
from mirage.policy.types import FlagFact
from mirage.rs.stream import open_stream
from mirage.shell.bytes import encode_text, lossy_text
from mirage.types import PathSpec

_PARAMS_HELP = (
    'JSON object of path and query parameters, e.g. \'{"fileId":"abc"}\''
)
_JSON_HELP = "JSON request body, the API resource for this method"
_PAGE_ALL_HELP = "Follow nextPageToken, printing one JSON line per page"
_PAGE_LIMIT_HELP = "Maximum pages to fetch with --page-all (default: 10)"
_PAGE_DELAY_HELP = "Delay between pages in milliseconds (default: 100)"

DRY_RUN = Argument(
    "--dry-run",
    action="store_true",
    help="Preview the request without sending it",
)
API_OPTIONS: tuple[Argument, ...] = (
    Argument("--params", metavar="JSON", help=_PARAMS_HELP),
    Argument("--json", help=_JSON_HELP),
    Argument("--page-all", action="store_true", help=_PAGE_ALL_HELP),
    Argument("--page-limit", metavar="N", help=_PAGE_LIMIT_HELP),
    Argument("--page-delay", metavar="MS", help=_PAGE_DELAY_HELP),
    DRY_RUN,
    Argument(
        "-o",
        "--output",
        metavar="PATH",
        help="Output file path for binary responses",
    ),
    Argument("--format", help="Response format (json, table, yaml, csv)"),
)


def _takes_body(method: GwsMethod) -> bool:
    return method.http not in ("GET", "DELETE") and method.method not in (
        "trash",
        "untrash",
    )


def json_flag_error(value: str) -> str:
    stream = open_stream("json_validate", {})
    stream.feed(lossy_text(value).encode())
    return stream.finish().decode()


def _parse_json_flag(value: FlagValue | None, flag: str) -> dict[str, Any]:
    if value is None:
        return {}
    if not isinstance(value, str):
        raise UsageError(f"{flag} must be a JSON string")
    if message := json_flag_error(value):
        label = "--params JSON" if flag == "--params" else "--json body"
        raise UsageError(f"Invalid {label}: {message}")
    parsed = json_lib.loads(value)
    if not isinstance(parsed, dict):
        if flag == "--json":
            raise UsageError(
                "Request body failed schema validation:\n- $: Expected object"
            )
        raise UsageError("Invalid --params JSON: expected a map")
    return parsed


def fill_path(
    template: str, params: dict[str, Any], *, preview: bool = False
) -> tuple[str, dict[str, Any]]:
    """Substitute ``{placeholder}`` segments from params.

    A ``{+placeholder}`` takes a resource name, which is several segments
    (``people/me``), so its slashes stay.

    Args:
        template (str): method path with ``{name}`` placeholders.
        params (dict): the --params object; consumed keys are removed.
        preview (bool): show the CLI's percent encoding for a dry run.

    Returns:
        tuple[str, dict]: (filled path, leftover query parameters).
    """
    query = dict(params)
    path = template
    while "{" in path:
        start = path.index("{")
        end = path.index("}", start)
        token = path[start + 1 : end]
        name = token.removeprefix("+")
        if name not in query:
            raise UsageError(
                f"Required path parameter {name} is missing. Provide it via --params"
            )
        value = str(query.pop(name))
        if token != name and ".." in value.split("/"):
            raise UsageError(
                "Resource name must not contain path traversal ('..') "
                f"segments: {value}"
            )
        # Percent-encode the value: a Discovery path parameter is one
        # segment, and several real ids carry characters that change what
        # the URL means. A Google holiday calendar id
        # ("en.usa#holiday@group.v.calendar.google.com") is the sharp case,
        # since "#" opens a fragment and the request would reach
        # /calendars/en.usa instead.
        encoded = quote(lossy_text(value), safe="" if token == name else "/")
        if preview:
            for ch in "-_.~":
                encoded = encoded.replace(ch, f"%{ord(ch):02X}")
        path = path[:start] + encoded + path[end + 1 :]
    return path, query


def _query_str(query: dict[str, Any]) -> dict[str, str]:
    out: dict[str, str] = {}
    for k, v in query.items():
        if isinstance(v, bool):
            out[k] = "true" if v else "false"
        elif not isinstance(v, list):
            out[k] = str(v)
    return out


def _repeated(query: dict[str, Any]) -> list[tuple[str, str]]:
    """The query pairs of every array value: a repeated parameter is sent
    once for each of its values.

    Args:
        query (dict): the leftover --params, after the path took its own.
    """
    return [
        pair
        for k, v in query.items()
        if isinstance(v, list)
        for item in v
        for pair in _query_str({k: item}).items()
    ]


def scope_request(
    method: GwsMethod,
    config: GoogleConfig,
    body: dict[str, Any],
    params: dict[str, Any],
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Default a create's parents to the installation's folder scope.

    A folder-scoped install is pointed at one folder, which is the same
    folder a gdrive mount sharing the config exposes. A create with no
    parents would land in My Drive's root instead, outside the mount, so
    the agent's own `ls` would never show what it just made. An explicit
    parents array always wins, and "explicit" means the key is present,
    not that it holds anything: ``"parents": []`` is a caller saying
    where the file goes just as much as ``"parents": ["root"]`` is, and
    reading it as absent would silently relocate their file.

    The injected parent brings ``supportsAllDrives`` with it, because a
    folder scope may name a Shared Drive folder and Drive rejects a
    create into one from a client that has not declared itself shared
    drive aware. Only the injected case adds it: a caller who typed
    their own parents is making a passthrough call and owns its query,
    the same way the official CLI leaves it to them.

    Args:
        method (GwsMethod): the Discovery method being wrapped.
        config (GoogleConfig): the installation's config.
        body (dict): the parsed --json request body.
        params (dict): the parsed --params object.

    Returns:
        tuple[dict, dict]: the (body, params) to send.
    """
    if method.placement != "parents" or not config.folder_id:
        return body, params
    if "parents" in body:
        return body, params
    scoped = {**body, "parents": [config.folder_id]}
    # params last: an explicitly typed supportsAllDrives still wins.
    return scoped, {"supportsAllDrives": True, **params}


async def place_in_scope(
    method: GwsMethod, token_manager: TokenManager, result: dict[str, Any]
) -> None:
    """Move a newly created editor file into the folder scope.

    The Docs, Sheets and Slides create methods have no parents field at
    all, so a new file always lands in My Drive's root; placing it takes a
    second Drive call. Doing it here is what lets `gws sheets spreadsheets
    create` put the file where the mount is, instead of leaving the caller
    to know that placement was even a question.

    ``supportsAllDrives`` rides along for the same reason every other
    Drive helper in the repo sends it: without it a scope naming a
    Shared Drive folder fails the move, and the create has already
    happened, so the file would be stranded in My Drive.

    Args:
        method (GwsMethod): the Discovery method being wrapped.
        token_manager (TokenManager): the installation's OAuth handle.
        result (dict): the create response, carrying the new file's id.
    """
    folder_id = token_manager.config.folder_id
    file_id = result.get(method.id_field)
    if not folder_id or not isinstance(file_id, str):
        return
    await google_patch(
        token_manager,
        f"{drive_base(token_manager)}/files/{file_id}",
        {},
        params={
            "addParents": folder_id,
            "removeParents": "root",
            "supportsAllDrives": "true",
        },
    )


def preview(
    method: str,
    url: str,
    body: dict[str, Any] | None = None,
    query: list[tuple[str, str]] | None = None,
    fmt: str = "json",
    *,
    multipart: bool = False,
) -> tuple[bytes, IOResult]:
    return render(
        {
            "body": body,
            "dry_run": True,
            "is_multipart_upload": multipart,
            "method": method,
            "query_params": sorted(query or [], key=lambda item: item[0]),
            "url": url,
        },
        fmt,
    ), IOResult()


async def run_gws_method(
    method: GwsMethod,
    client: GoogleApiClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    fl = FlagView(ctx.flags, ctx.spec)
    fmt, diagnostics = output_format(fl.as_str("format", "json"))
    try:
        data, io = await _execute_method(method, client, ctx, fl, fmt)
    except GoogleApiError as exc:
        error = {"code": exc.status, "message": str(exc), "reason": exc.reason}
        data, io = (
            render({"error": error}),
            IOResult(exit_code=1, stderr=encode_text(f"error[api]: {exc}\n")),
        )
    if diagnostics.stderr is not None:
        io = await diagnostics.merge(io)
    return data, io


async def _execute_method(
    method: GwsMethod,
    client: GoogleApiClient,
    ctx: Context,
    fl: FlagView,
    fmt: str,
) -> tuple[ByteSource | None, IOResult]:
    json_arg = fl.as_str("json") if _takes_body(method) else None
    try:
        params = _parse_json_flag(fl.as_str("params"), "--params")
        body = _parse_json_flag(json_arg, "--json")
    except UsageError as exc:
        return validation_error(str(exc))
    dry_run = fl.as_bool("dry_run")
    if method.needs_body and json_arg is None and not dry_run:
        raise UsageError("--json is required")
    body, params = scope_request(method, client.config, body, params)
    token_manager = client.token_manager
    transfer = method.raw_bytes or (
        method.http == "GET" and params.get("alt") == "media"
    )
    try:
        path, query = fill_path(method.path, params, preview=dry_run)
        output = output_path(ctx, fl.as_str("output"))
        page_limit = _page_number(fl, "page_limit", 10)
        page_delay = _page_number(fl, "page_delay", 100)
    except UsageError as exc:
        return validation_error(str(exc))
    if method.raw_bytes and "mimeType" not in params:
        return validation_error(
            "Required parameter 'mimeType' is missing. Provide it via --params"
        )
    base = SERVICE_BASES[method.service](token_manager)
    url = _with_query(base + path, _repeated(query))
    query_params = _query_str(query)
    if dry_run:
        return preview(
            method.http,
            base + path,
            body if body or json_arg is not None else None,
            _repeated(query) + list(query_params.items()),
            fmt,
        )
    if transfer:
        return await download(
            ctx,
            token_manager,
            _with_query(url, list(query_params.items())),
            output,
            fmt,
        )
    if method.http == "GET":
        return await _paginate(
            token_manager,
            url,
            query_params,
            fl.as_bool("page_all"),
            page_limit,
            page_delay,
            fmt,
        )
    deleting = method.http == "DELETE"
    result = await google_request(
        token_manager,
        method.http,
        url,
        params=query_params,
        json_body=None if deleting else body,
        read="none" if deleting else "json",
    )
    if deleting or result is None:
        return None, IOResult()
    if method.placement == "relocate" and isinstance(result, dict):
        await place_in_scope(method, token_manager, result)
    return render(result, fmt), IOResult()


def _page_number(fl: FlagView, name: str, default: int) -> int:
    raw = fl.as_str(name)
    if raw is None:
        return default
    digits = raw.removeprefix("+").lstrip("0") or "0"
    if not (
        raw.removeprefix("+").isascii() and raw.removeprefix("+").isdigit()
    ):
        reason = "invalid digit found in string"
    elif len(digits) > 20 or int(digits) > 2**64 - 1:
        reason = "number too large to fit in target type"
    else:
        return int(digits)
    flag = "--page-limit <N>" if name == "page_limit" else "--page-delay <MS>"
    raise UsageError(
        f"error: invalid value '{raw}' for '{flag}': {reason}\n\n"
        "For more information, try '--help'.\n"
    )


async def _paginate(
    token_manager: TokenManager,
    url: str,
    query: dict[str, str],
    page_all: bool,
    page_limit: int,
    page_delay: int,
    fmt: str,
) -> tuple[bytes, IOResult]:
    """Fetch one page or follow tokens up to the requested page limit."""
    pages: list[bytes] = []
    token: str | None = None
    fetched = 0
    held = 0
    followed = {query["pageToken"]} if query.get("pageToken") else set()
    io = IOResult()
    while True:
        # A fresh dict per page: the callers keep the mapping they are
        # handed, so a mutated one would let a later token leak backwards.
        params = dict(query)
        if token is not None:
            params["pageToken"] = token
        result = await google_get(token_manager, url, params=params)
        pages.append(render(result, fmt, paged=page_all, first=fetched == 0))
        held += len(pages[-1])
        check_memory(held)
        fetched += 1
        if not page_all or fetched >= page_limit:
            break
        nxt = result.get("nextPageToken") if isinstance(result, dict) else None
        # Google always sends a string token; anything else is not one, and
        # stringifying it would send a request that can only 400.
        if not isinstance(nxt, (str, int, float)) or not nxt:
            break
        token = str(nxt)
        if token in followed:
            io = IOResult(
                exit_code=1,
                stderr=encode_text(f"gws: next page repeats {token}\n"),
            )
            break
        followed.add(token)
        if page_delay:
            await token_manager.clock.sleep(page_delay / 1000)
    return b"".join(pages), io


def _with_query(url: str, query: list[tuple[str, str]]) -> str:
    if not query:
        return url
    sep = "&" if "?" in url else "?"
    return url + sep + urlencode([(k, lossy_text(v)) for k, v in query])


def method_leaf(method: GwsMethod) -> CommandSpec:
    """Build the CLI leaf for one Discovery passthrough method.

    Args:
        method (GwsMethod): the Discovery method being wrapped.
    """
    return CommandSpec(
        name=method.method,
        description=gws_method_description(method),
        arguments=tuple(
            option
            for option in API_OPTIONS
            if _takes_body(method) or "--json" not in option.names
        ),
        allow_abbrev=False,
    )


@dataclass(slots=True)
class _GroupNode:
    methods: list[GwsMethod] = field(default_factory=list)
    children: dict[str, "_GroupNode"] = field(default_factory=dict)


def _build_group(name: str, node: _GroupNode) -> CommandSpec:
    leaves = tuple(method_leaf(m) for m in node.methods)
    groups = tuple(
        _build_group(child, sub) for child, sub in node.children.items()
    )
    return CommandSpec(
        name=name,
        description=f"Google API {name} methods",
        subcommands=leaves + groups,
    )


def api_groups(service: str) -> tuple[CommandSpec, ...]:
    """Build one service's passthrough subtree from the method table.

    Multi-word Discovery resources ("users messages attachments") become
    nested groups, so `gws gmail users messages get` walks like any other
    tree path.

    Args:
        service (str): "drive", "docs", "sheets", "slides" or "gmail".
    """
    root = _GroupNode()
    for m in GWS_METHODS:
        if m.service != service:
            continue
        node = root
        for word in m.resource.split():
            if word not in node.children:
                node.children[word] = _GroupNode()
            node = node.children[word]
        node.methods.append(m)
    return tuple(
        _build_group(name, sub) for name, sub in root.children.items()
    )


def _downloads(method: GwsMethod, flags: Collection[FlagFact]) -> bool:
    """Whether a GET can save a file, before the command is admitted."""
    if any(flag.name == "--dry-run" for flag in flags):
        return False
    if method.raw_bytes:
        return True
    for flag in flags:
        if flag.name == "--params" and flag.values:
            try:
                params = _parse_json_flag(flag.values[-1], "--params")
            except UsageError:
                return False
            return params.get("alt") == "media"
    return False


def api_handlers() -> dict[str, CLIHandler]:
    """Bind Discovery methods by their canonical paths below gws."""
    return {
        f"{method.service} {method.resource} {method.method}": CLIHandler(
            fn=functools.partial(run_gws_method, method),
            write=method.http != "GET",
            write_if=functools.partial(_downloads, method)
            if method.http == "GET"
            else None,
        )
        for method in GWS_METHODS
    }
