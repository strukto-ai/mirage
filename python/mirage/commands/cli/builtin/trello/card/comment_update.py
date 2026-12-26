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

from mirage.commands.cli.builtin.trello.scope import require_card
from mirage.commands.cli.builtin.trello.util import (
    required_flag,
    resolve_text_input,
)
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.render.json import compact_json_bytes
from mirage.core.trello.client import TrelloClient
from mirage.core.trello.normalize import normalize_comment
from mirage.core.trello.transport import comment_update as update_comment
from mirage.io.types import ByteSource, IOResult
from mirage.types import PathSpec


async def comment_update(
    client: TrelloClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    fl = FlagView(ctx.flags, ctx.spec)
    card_id = required_flag(fl, "card_id")
    comment_id = required_flag(fl, "comment_id")
    text = await resolve_text_input(
        ctx,
        fl,
        value="text",
        file="text_file",
        error_message="comment text is required",
    )
    await require_card(client, card_id)
    updated = await update_comment(
        client.transport, card_id=card_id, comment_id=comment_id, text=text
    )
    payload = normalize_comment(updated, card_id=card_id)
    return compact_json_bytes(payload), IOResult()
