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
import logging
import posixpath
import re
from urllib.parse import urldefrag, urljoin

from mirage.commands.cli.openapi.constants import (
    MAX_PAGES,
    MAX_PAGES_OPTION,
    PAGE_ALL,
)
from mirage.commands.cli.operand import flag_object, read_operand
from mirage.commands.cli.types import FlagInput
from mirage.commands.spec.constants import flag_kwarg_name
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.types import Context
from mirage.core.api.constants import MAX_REPLY
from mirage.core.openapi.client import OpenAPIClient
from mirage.core.openapi.errors import OpenAPIHTTPError
from mirage.core.openapi.media import body_kind
from mirage.core.openapi.paginate import arguments_at, next_page, records_of
from mirage.core.openapi.request import request_of
from mirage.core.openapi.types import (
    OpenAPIAnswer,
    OpenAPIOperation,
    OpenAPIRequest,
)
from mirage.core.render.json import compact_json_text
from mirage.io.types import IOResult, materialize
from mirage.shell.bytes import encode_text
from mirage.types import JsonValue, PathSpec

logger = logging.getLogger(__name__)
# Charsets whose text a single 0x0a byte ends.
UTF8_CHARSETS = frozenset({"utf-8", "utf8", "us-ascii", "ascii"})


def _refuse(message: str, code: int) -> tuple[None, IOResult]:
    return None, IOResult(exit_code=code, stderr=encode_text(f"{message}\n"))


async def _files_of(
    inputs: tuple[FlagInput, ...], flags: FlagView, ctx: Context
) -> dict[str, list[tuple[str, bytes]]]:
    """Each file option's files, read from the workspace, by key."""
    files: dict[str, list[tuple[str, bytes]]] = {}
    for flag in inputs:
        if flag.kind != "file":
            continue
        for path in flags.as_paths(flag_kwarg_name(flag.option)):
            data = await read_operand(ctx.vfs, path, flag.option)
            name = posixpath.basename(path.virtual.rstrip("/"))
            files.setdefault(flag.key, []).append((name, data))
    return files


async def call_operation(
    operation: OpenAPIOperation,
    inputs: tuple[FlagInput, ...],
    paged: bool,
    client: OpenAPIClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[bytes | None, IOResult]:
    """Call one operation with the object its options describe; with
    ``--page-all``, every page, each page's JSON on its own line.

    Args:
        operation (OpenAPIOperation): the operation.
        inputs (tuple[FlagInput, ...]): the leaf's options.
        paged (bool): whether the leaf takes ``--page-all``.
        client (OpenAPIClient): the install's API.
        paths (list[PathSpec]): unused; an operation takes no path.
        texts (list[str]): positional operands, which it refuses.
        ctx (Context): the command context.
    """
    flags = FlagView(ctx.flags, ctx.spec)
    try:
        arguments = flag_object(inputs, flags, texts)
        files = await _files_of(inputs, flags, ctx)
        given = any(
            b.location == "body_whole" and b.key in arguments
            for b in operation.bindings
        )
        piped = body_kind(operation.body) == "raw" and not given
        stdin = (
            await materialize(ctx.stdin)
            if piped and ctx.stdin is not None
            else None
        )
        request = request_of(operation, arguments, files, stdin)
        limit = (
            flags.as_int(flag_kwarg_name(MAX_PAGES_OPTION), MAX_PAGES)
            if paged
            else 1
        )
        if limit < 1:
            raise ValueError(f"{MAX_PAGES_OPTION} must be at least 1")
    except ValueError as error:
        return _refuse(f"{operation.name}: {error}", 2)
    try:
        answer = await client.send(operation, request, ids=ctx.ids)
    except Exception as error:
        return _failed(operation, error)
    if not paged or not flags.as_bool(flag_kwarg_name(PAGE_ALL)):
        content_type = answer.headers.get("content-type", "")
        body = answer.body
        if body and not body.endswith(b"\n") and _is_text(content_type, body):
            body += b"\n"
        return body, IOResult()
    return await _every_page(
        operation, arguments, client, answer, request, limit, ctx
    )


async def _every_page(
    operation: OpenAPIOperation,
    arguments: dict[str, JsonValue],
    client: OpenAPIClient,
    answer: OpenAPIAnswer,
    first: OpenAPIRequest,
    limit: int,
    ctx: Context,
) -> tuple[bytes | None, IOResult]:
    """Print the first page and each one after it, at most ``limit``, as
    one compact JSON line a page; a page that is not JSON, or repeats the
    one before, or a URL followed before, ends the run. A page a URL
    names is sent the first request's header params and moves the
    arguments to where that URL stands; past ``MAX_REPLY`` bytes printed,
    the run stops and exits 1, as one reply that size would."""
    url = client.config.base_url.rstrip("/") + first.path
    out = bytearray()
    seen: bytes | None = None
    followed: set[str] = set()
    for count in range(limit):
        if answer.body == seen:
            break
        seen = answer.body
        parsed = True
        try:
            page: JsonValue = json.loads(answer.body)
        except ValueError:
            logger.debug("%s: a page is not JSON; stopping", operation.name)
            parsed = False
        if parsed and count > 0 and records_of(page) == []:
            break
        out += (
            f"{compact_json_text(page)}\n".encode() if parsed else answer.body
        )
        if len(out) > MAX_REPLY:
            _, result = _refuse(
                f"{operation.name}: the pages passed {MAX_REPLY} bytes; "
                f"lower {MAX_PAGES_OPTION}",
                1,
            )
            return bytes(out), result
        if not parsed:
            break
        following = next_page(operation, arguments, page, answer.headers)
        if following is None or count + 1 == limit:
            break
        try:
            if following.url is not None:
                url = urldefrag(urljoin(url, following.url)).url
                if url in followed:
                    break
                followed.add(url)
                arguments = arguments_at(operation, arguments, url)
                answer = await client.follow(url, first.headers)
            else:
                arguments = following.arguments or {}
                request = request_of(operation, arguments)
                url = client.config.base_url.rstrip("/") + request.path
                answer = await client.send(operation, request, ids=ctx.ids)
        except Exception as error:
            _, result = _failed(operation, error)
            return bytes(out), result
    return bytes(out), IOResult()


def _failed(
    operation: OpenAPIOperation, error: Exception
) -> tuple[None, IOResult]:
    if isinstance(error, OpenAPIHTTPError):
        return _refuse(f"{operation.name}: {error}", 1)
    logger.debug("%s failed", operation.name, exc_info=True)
    return _refuse(
        f"{operation.name}: request failed: {type(error).__name__}: {error}",
        1,
    )


def _is_text(content_type: str, body: bytes) -> bool:
    """Whether an answer is UTF-8 text, which ends with a newline: its
    content type, if any, says text (``text/*``, JSON, XML) and names no
    charset but UTF-8 or ASCII anywhere, so a decoy parameter cannot hide
    another, and its bytes read as UTF-8 with no NUL, which UTF-16 and
    UTF-32 text of ASCII characters carries whatever its header says. Other bytes, a
    file the API returns or text in another encoding, print as they came.

    Args:
        content_type (str): the answer's Content-Type, empty without one.
        body (bytes): the answer.
    """
    base = content_type.split(";")[0].strip().lower()
    if base and not (
        base.startswith("text/")
        or base.endswith(("/json", "+json", "/xml", "+xml"))
    ):
        return False
    charsets = re.findall(r'charset\s*=\s*"?([^";\s]*)', content_type, re.I)
    if any(charset.lower() not in UTF8_CHARSETS for charset in charsets):
        return False
    if b"\x00" in body:
        return False
    try:
        body.decode("utf-8")
    except UnicodeDecodeError:
        logger.debug("the answer is not UTF-8; printed as it came")
        return False
    return True
