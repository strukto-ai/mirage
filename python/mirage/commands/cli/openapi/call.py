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
import logging
import re

from mirage.accessor.openapi import OpenAPIAccessor
from mirage.commands.cli.operand import flag_object, json_object
from mirage.commands.cli.types import FlagInput
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.openapi.errors import OpenAPIHTTPError
from mirage.core.openapi.request import request_of
from mirage.core.openapi.types import OpenAPIOperation
from mirage.io.types import IOResult
from mirage.types import PathSpec

logger = logging.getLogger(__name__)
# Charsets whose text a single 0x0a byte ends.
UTF8_CHARSETS = frozenset({"utf-8", "utf8", "us-ascii", "ascii"})


def _refuse(message: str, code: int) -> tuple[None, IOResult]:
    return None, IOResult(exit_code=code, stderr=f"{message}\n".encode())


async def call_operation(
    operation: OpenAPIOperation,
    inputs: tuple[FlagInput, ...] | None,
    accessor: OpenAPIAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[bytes | None, IOResult]:
    """Call one operation with the JSON object given as its operand, or
    the object its options describe.

    Args:
        operation (OpenAPIOperation): the operation.
        inputs (tuple[FlagInput, ...] | None): the leaf's options; None
            when it takes one JSON object.
        accessor (OpenAPIAccessor): the install's API.
        paths (list[PathSpec]): unused; an operation takes no path.
        texts (list[str]): at most one JSON object; none with options.
        ctx (Context): the command context.
    """
    try:
        arguments = (
            json_object(texts)
            if inputs is None
            else flag_object(inputs, FlagView(ctx.flags, ctx.spec), texts)
        )
        request = request_of(operation, arguments)
    except ValueError as error:
        return _refuse(f"{operation.name}: {error}", 2)
    try:
        body, content_type = await accessor.send(operation, request)
    except OpenAPIHTTPError as error:
        return _refuse(f"{operation.name}: {error}", 1)
    except Exception as error:
        logger.debug("%s failed", operation.name, exc_info=True)
        return _refuse(
            f"{operation.name}: request failed: {type(error).__name__}: {error}",
            1,
        )
    if body and not body.endswith(b"\n") and _is_text(content_type, body):
        body += b"\n"
    return body, IOResult()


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
