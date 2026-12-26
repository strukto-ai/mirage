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

from typing import Any
from urllib.parse import parse_qsl

from mirage.accessor.slack import SlackAccessor
from mirage.commands.cli.operand import json_object
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.commands.spec.flag_view import FlagView
from mirage.core.render.json import compact_json_text
from mirage.core.slack.client import SlackApiError, slack_get, slack_post
from mirage.io.types import IOResult
from mirage.shell.bytes import encode_text
from mirage.types import JsonValue, PathSpec


def parameters(
    texts: list[str], fl: FlagView
) -> tuple[dict[str, JsonValue], bool]:
    raw = fl.as_str("json")
    data = fl.as_str("data")
    if raw is not None and data is not None:
        raise UsageError(
            "if any flags in the group [json data] are set none of the "
            "others can be; [data json] were all set"
        )
    if data is not None:
        return dict(parse_qsl(data, keep_blank_values=True)), False
    if raw is None and len(texts) == 1 and texts[0].startswith(("{", "[")):
        raw = texts[0]
    if raw is not None:
        try:
            return json_object([raw]), True
        except ValueError as exc:
            raise UsageError("expected a JSON object") from exc
    fields: dict[str, JsonValue] = {}
    for text in texts:
        key, sep, value = text.partition("=")
        if not sep:
            raise UsageError(
                f"invalid parameter {compact_json_text(text)}: must be in "
                "key=value format (invalid_arguments)"
            )
        fields[key] = value
    return fields, False


async def api(
    method: str,
    accessor: SlackAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[bytes | None, IOResult]:
    try:
        fl = FlagView(ctx.flags, ctx.spec)
        fields, as_json = parameters(texts, fl)
        if "token" in fields:
            raise UsageError("token is managed by the workspace")
        verb = fl.as_str("method", "POST").upper()
        if verb not in ("GET", "POST"):
            raise UsageError("expected GET or POST for --method")
        if verb == "GET" and as_json:
            raise UsageError("GET does not accept a JSON body")
    except UsageError as exc:
        return b"", IOResult(
            stderr=encode_text(accessor.mask(f"{exc}\n")), exit_code=1
        )
    payload: dict[str, Any] | None
    result = IOResult()
    try:
        if verb == "GET":
            payload = await slack_get(accessor, method, fields)
        else:
            payload = await slack_post(
                accessor, method, fields, form=not as_json
            )
    except SlackApiError as exc:
        payload = exc.payload
        reason = exc.slack_error or f"HTTP {exc.status}"
        message = (
            f"The following error was returned by the {method} Slack API method\n\n"
            f"{reason}\n"
        )
        result = IOResult(
            stderr=encode_text(accessor.mask(message)), exit_code=1
        )
    if payload is None:
        return None, result
    return accessor.mask(compact_json_text(payload)).encode(), result
