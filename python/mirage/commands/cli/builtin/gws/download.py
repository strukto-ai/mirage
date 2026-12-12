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
from collections.abc import AsyncIterator
from contextlib import aclosing

from mirage.commands.builtin.utils.paths import followed_target
from mirage.commands.cli.builtin.gws.format import render
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.core.google.client import TokenManager, google_get_stream
from mirage.errors.classify import classify
from mirage.errors.posix import posix_errno, posix_phrase
from mirage.io.types import CommandOutput, IOResult, materialize
from mirage.types import PathSpec
from mirage.workspace.files import reader_of

_EXTENSIONS = (
    ("pdf", "pdf"),
    ("png", "png"),
    ("jpeg", "jpg"),
    ("jpg", "jpg"),
    ("gif", "gif"),
    ("csv", "csv"),
    ("zip", "zip"),
    ("xml", "xml"),
    ("html", "html"),
    ("plain", "txt"),
    ("octet-stream", "bin"),
    ("spreadsheet", "xlsx"),
    ("xlsx", "xlsx"),
    ("document", "docx"),
    ("docx", "docx"),
    ("presentation", "pptx"),
    ("pptx", "pptx"),
    ("script", "json"),
)


def _extension(mime: str) -> str:
    return next((ext for part, ext in _EXTENSIONS if part in mime), "bin")


def validation_error(message: str) -> CommandOutput:
    return render(
        {
            "error": {
                "code": 400,
                "message": message,
                "reason": "validationError",
            }
        }
    ), IOResult(exit_code=3, stderr=f"error[validation]: {message}\n".encode())


def output_path(
    ctx: Context, output: str | None
) -> tuple[PathSpec, str] | None:
    """Keep the original spelling and its checked destination together."""
    if output is None:
        return None
    if any(ord(c) < 32 or 127 <= ord(c) <= 159 for c in output):
        raise UsageError("--output contains invalid control characters")
    path = PathSpec.from_str_path(output, cwd=ctx.cwd)
    if ctx.vfs is None:
        return path, path.virtual
    follow = reader_of(ctx.vfs).follow
    cwd = followed_target(ctx.cwd, follow)
    resolved = followed_target(path, follow)
    if resolved != cwd and not resolved.startswith(cwd.rstrip("/") + "/"):
        raise UsageError(
            f"--output '{output}' resolves to '{resolved}' "
            "which is outside the current directory"
        )
    return path, resolved


async def download(
    ctx: Context,
    tm: TokenManager,
    url: str,
    output: tuple[PathSpec, str] | None,
    fmt: str,
) -> CommandOutput:
    """Save a non-JSON response in the calling session's filesystem."""
    if ctx.vfs is None:
        raise ValueError("gws download needs a workspace")
    # An automatic name is known only after the response. Pin its directory now.
    target, expected = output or (
        None,
        followed_target(ctx.cwd, reader_of(ctx.vfs).follow),
    )
    headers: dict[str, str] = {}
    source = google_get_stream(tm, url, on_response=headers.update)
    async with aclosing(source):
        first = await anext(source, None)
        mime = headers.get("content-type", "")
        size = 0

        async def counted() -> AsyncIterator[bytes]:
            nonlocal size
            if first is not None:
                size += len(first)
                yield first
            async for chunk in source:
                size += len(chunk)
                yield chunk

        if not mime or "application/json" in mime or "text/json" in mime:
            raw = await materialize(counted())
            if not raw:
                return None, IOResult()
            try:
                parsed = json.loads(raw)
            except json.JSONDecodeError:
                return raw + b"\n", IOResult()
            return render(parsed, fmt), IOResult()
        if target is None:
            name = f"download.{_extension(mime)}"
            target = PathSpec.from_str_path(name, cwd=ctx.cwd)
            expected = PathSpec.from_str_path(expected).child(name)
        else:
            name = expected
        try:
            await ctx.vfs.dispatch(
                "write", target, data=counted(), expected_target=expected
            )
        except OSError as exc:
            condition = classify(exc)
            if condition is None:
                raise
            message = (
                f"Failed to create output file: {posix_phrase(condition)} "
                f"(os error {posix_errno(condition)})"
            )
            error = {
                "code": 500,
                "message": message,
                "reason": "internalError",
            }
            return render({"error": error}), IOResult(
                exit_code=5, stderr=b"error: Failed to create output file\n"
            )
        return render(
            {
                "bytes": size,
                "mimeType": mime,
                "saved_file": name,
                "status": "success",
            },
            fmt,
        ), IOResult()
