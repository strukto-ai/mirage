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

from functools import partial
from typing import Any

from mirage.core.api.client import ReadMode, SessionPool, api_request
from mirage.core.api.errors import ApiError
from mirage.core.api.responses import CommandAnswers
from mirage.core.trello.config import TrelloConfig
from mirage.secrets.summary import mask_values
from mirage.vfs.secrets import reveal_secret


class TrelloAPIError(ApiError):
    """A Trello call that failed."""


class HttpTrelloTransport:
    def __init__(self, config: TrelloConfig, pool: SessionPool) -> None:
        self.config = config
        self.pool = pool
        self.answers = CommandAnswers()

    async def call(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
    ) -> dict[str, Any] | list[Any]:
        url = f"{self.config.base_url}{path}"
        key = reveal_secret(self.config.api_key)
        token = reveal_secret(self.config.api_token)
        merged = {
            "key": key,
            "token": token,
            **(params or {}),
        }

        # The endpoint rides in the message the way TypeScript's
        # TrelloApiError carries it: an agent reading the failure needs to
        # know which call 404'd, not just that one did.
        async def send(read: ReadMode) -> Any:
            return await api_request(
                method,
                url,
                error_of=lambda resp, text: TrelloAPIError(
                    f"Trello API error ({path}): HTTP {resp.status}: "
                    f"{mask_values(text, (key, token))}",
                    status=resp.status,
                ),
                params=merged,
                read=read,
                session=self.pool,
            )

        data: dict[str, Any] | list[Any] = (
            await self.answers.ask([path, params], send)
            if method == "GET"
            else await self.answers.change(partial(send, "json"))
        )
        return data


def _as_object(value: Any, detail: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise TrelloAPIError(detail)
    return value


async def list_workspaces(
    transport: HttpTrelloTransport,
) -> list[dict[str, Any]]:
    result = await transport.call("GET", "/members/me/organizations")
    return result if isinstance(result, list) else []


async def list_workspace_boards(
    transport: HttpTrelloTransport, workspace_id: str
) -> list[dict[str, Any]]:
    result = await transport.call(
        "GET",
        f"/organizations/{workspace_id}/boards",
        params={"filter": "open"},
    )
    return result if isinstance(result, list) else []


async def get_board(
    transport: HttpTrelloTransport, board_id: str
) -> dict[str, Any]:
    result = await transport.call("GET", f"/boards/{board_id}")
    return _as_object(result, f"unexpected response for board {board_id}")


async def list_board_lists(
    transport: HttpTrelloTransport, board_id: str
) -> list[dict[str, Any]]:
    result = await transport.call(
        "GET", f"/boards/{board_id}/lists", params={"filter": "open"}
    )
    return result if isinstance(result, list) else []


async def get_list(
    transport: HttpTrelloTransport, list_id: str
) -> dict[str, Any]:
    result = await transport.call("GET", f"/lists/{list_id}")
    return _as_object(result, f"unexpected response for list {list_id}")


async def list_board_members(
    transport: HttpTrelloTransport, board_id: str
) -> list[dict[str, Any]]:
    result = await transport.call("GET", f"/boards/{board_id}/members")
    return result if isinstance(result, list) else []


async def list_board_labels(
    transport: HttpTrelloTransport, board_id: str
) -> list[dict[str, Any]]:
    result = await transport.call("GET", f"/boards/{board_id}/labels")
    return result if isinstance(result, list) else []


async def list_list_cards(
    transport: HttpTrelloTransport, list_id: str
) -> list[dict[str, Any]]:
    result = await transport.call(
        "GET",
        f"/lists/{list_id}/cards",
        params={
            "members": "true",
            "member_fields": "id,username,fullName",
        },
    )
    return result if isinstance(result, list) else []


async def get_card(
    transport: HttpTrelloTransport, card_id: str
) -> dict[str, Any]:
    result = await transport.call(
        "GET",
        f"/cards/{card_id}",
        params={
            "members": "true",
            "member_fields": "id,username,fullName",
        },
    )
    return _as_object(result, f"unexpected response for card {card_id}")


async def list_card_comments(
    transport: HttpTrelloTransport, card_id: str
) -> list[dict[str, Any]]:
    result = await transport.call(
        "GET",
        f"/cards/{card_id}/actions",
        params={"filter": "commentCard"},
    )
    return result if isinstance(result, list) else []


async def card_create(
    transport: HttpTrelloTransport,
    *,
    list_id: str,
    name: str,
    desc: str | None = None,
) -> dict[str, Any]:
    params: dict[str, str] = {"idList": list_id, "name": name}
    if desc:
        params["desc"] = desc
    result = await transport.call("POST", "/cards", params=params)
    created = _as_object(result, "unexpected response from card create")
    card_id = created.get("id")
    if not isinstance(card_id, str):
        raise TrelloAPIError("card create returned no id")
    return await get_card(transport, card_id)


async def card_update(
    transport: HttpTrelloTransport,
    *,
    card_id: str,
    name: str | None = None,
    desc: str | None = None,
    closed: bool | None = None,
    due: str | None = None,
    due_complete: bool | None = None,
) -> dict[str, Any]:
    params: dict[str, str] = {}
    if name is not None:
        params["name"] = name
    if desc is not None:
        params["desc"] = desc
    if closed is not None:
        params["closed"] = str(closed).lower()
    if due is not None:
        params["due"] = due
    if due_complete is not None:
        params["dueComplete"] = str(due_complete).lower()
    if not params:
        raise ValueError("no updates provided")
    await transport.call("PUT", f"/cards/{card_id}", params=params)
    return await get_card(transport, card_id)


async def card_move(
    transport: HttpTrelloTransport, *, card_id: str, list_id: str
) -> dict[str, Any]:
    await transport.call(
        "PUT", f"/cards/{card_id}", params={"idList": list_id}
    )
    return await get_card(transport, card_id)


async def card_assign(
    transport: HttpTrelloTransport,
    *,
    card_id: str,
    member_id: str,
) -> dict[str, Any]:
    await transport.call(
        "POST",
        f"/cards/{card_id}/idMembers",
        params={"value": member_id},
    )
    return await get_card(transport, card_id)


async def comment_create(
    transport: HttpTrelloTransport, *, card_id: str, text: str
) -> dict[str, Any]:
    result = await transport.call(
        "POST",
        f"/cards/{card_id}/actions/comments",
        params={"text": text},
    )
    return _as_object(result, "unexpected response from comment create")


async def comment_update(
    transport: HttpTrelloTransport,
    *,
    card_id: str,
    comment_id: str,
    text: str,
) -> dict[str, Any]:
    result = await transport.call(
        "PUT",
        f"/cards/{card_id}/actions/{comment_id}/comments",
        params={"text": text},
    )
    return _as_object(result, "unexpected response from comment update")


async def card_add_label(
    transport: HttpTrelloTransport,
    *,
    card_id: str,
    label_id: str,
) -> dict[str, Any]:
    await transport.call(
        "POST",
        f"/cards/{card_id}/idLabels",
        params={"value": label_id},
    )
    return await get_card(transport, card_id)


async def card_remove_label(
    transport: HttpTrelloTransport,
    *,
    card_id: str,
    label_id: str,
) -> dict[str, Any]:
    await transport.call("DELETE", f"/cards/{card_id}/idLabels/{label_id}")
    return await get_card(transport, card_id)
