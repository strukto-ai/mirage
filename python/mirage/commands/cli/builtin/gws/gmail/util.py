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

import posixpath

from mirage.commands.cli.builtin.gws.api import preview
from mirage.commands.cli.operand import read_operand
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.types import Context
from mirage.core.gmail.types import GmailAttachment, GmailExtras
from mirage.core.google.client import TokenManager, gmail_base
from mirage.io.types import IOResult
from mirage.utils.filetype import mime_type_for


async def extras_of(fl: FlagView, ctx: Context, to: str = "") -> GmailExtras:
    """Read the recipients and files every sending verb shares.

    Args:
        fl (FlagView): the leaf's flags.
        ctx (Context): the running command, whose mounts hold the files.
        to (str): more To recipients, for a verb that sets its own.
    """
    attachments = []
    for source in fl.as_paths("attach"):
        name = posixpath.basename(source.virtual.rstrip("/"))
        data = await read_operand(ctx.vfs, source, "--attach")
        attachments.append(GmailAttachment(name, mime_type_for(name), data))
    return GmailExtras(
        to=to,
        cc=fl.as_str("cc", ""),
        bcc=fl.as_str("bcc", ""),
        attachments=tuple(attachments),
    )


def preview_message(
    token_manager: TokenManager,
    message_id: str | None = None,
    *,
    forward: bool = False,
) -> tuple[bytes, IOResult]:
    base = gmail_base(token_manager).removesuffix("/gmail/v1")
    body = (
        {"threadId": f"thread-{message_id}"}
        if message_id is not None
        else None
    )
    data, result = preview(
        "POST",
        f"{base}/upload/gmail/v1/users/me/messages/send",
        body,
        multipart=True,
    )
    if forward:
        return data, IOResult(
            stderr=b"Note: original attachments not included in dry-run preview\n"
        )
    return data, result
