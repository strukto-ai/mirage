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

from datetime import date
from typing import Any

from mirage.accessor.outlook import OutlookAccessor
from mirage.core.msgraph.client import (
    graph_get,
    graph_get_bytes,
    graph_list,
    id_segment,
)
from mirage.core.msgraph.config import graph_api
from mirage.core.render.json import compact_json_bytes

OutlookMessage = dict[str, Any]

# The message fields a file holds, in the order it renders them: what a
# message says once it is delivered. Its read state, flag and categories
# change afterwards, so a listing's kept text could not answer a search
# over them, and they are left out.
FIELDS = (
    "id",
    "subject",
    "from",
    "toRecipients",
    "ccRecipients",
    "bccRecipients",
    "replyTo",
    "receivedDateTime",
    "sentDateTime",
    "importance",
    "isDraft",
    "hasAttachments",
    "conversationId",
    "internetMessageId",
    "bodyPreview",
    "body",
)
SELECT = ",".join(FIELDS)
ATTACHMENT_FIELDS = "id,name,contentType,size,isInline"
FILE_ATTACHMENT = "#microsoft.graph.fileAttachment"

# An id that stays the message's when it moves folders, so its file name
# does, and the body as plain text, which is what grep and an agent read.
HEADERS = {"Prefer": 'IdType="ImmutableId", outlook.body-content-type="text"'}

EPOCH_DAY = "1970-01-01"

# The most items Graph answers in one page of a message collection.
MAX_PAGE = 1000


def mailbox(accessor: OutlookAccessor) -> str:
    """The Graph URL of the mailbox the mount reads.

    Args:
        accessor (OutlookAccessor): the mailbox.
    """
    root = graph_api(accessor.config)
    user = accessor.config.user_id
    return f"{root}/users/{id_segment(user)}" if user else f"{root}/me"


def render(message: OutlookMessage) -> bytes:
    """A message as its .outlook.json bytes: Graph's own fields, in
    ``FIELDS`` order, so a listing and a read render alike.

    Args:
        message (dict[str, Any]): the message Graph answered.
    """
    return compact_json_bytes({k: message[k] for k in FIELDS if k in message})


def received_at(message: OutlookMessage) -> str | None:
    """When a message was received, as Graph stamps it, None for a message
    with no stamp.

    Args:
        message (dict[str, Any]): the message Graph answered.
    """
    received = message.get("receivedDateTime")
    return received if isinstance(received, str) else None


def received_day(message: OutlookMessage) -> str:
    """The UTC day a message was received, ``yyyy-mm-dd``.

    Args:
        message (dict[str, Any]): the message Graph answered.
    """
    received = message.get("receivedDateTime")
    return received[:10] if isinstance(received, str) else EPOCH_DAY


def span_filter(start: date, end: date) -> str:
    """A ``$filter`` for the messages received in a half-open range of UTC
    days.

    Args:
        start (date): first day, inclusive.
        end (date): last day, exclusive.
    """
    return (
        f"receivedDateTime ge {start.isoformat()}T00:00:00Z"
        f" and receivedDateTime lt {end.isoformat()}T00:00:00Z"
    )


async def list_messages(
    accessor: OutlookAccessor,
    folder_id: str,
    limit: int,
    span: tuple[date, date] | None = None,
) -> list[OutlookMessage]:
    """A folder's most recent messages, at most ``limit``, each with its
    attachments' names; within ``span`` when one is given.

    Args:
        accessor (OutlookAccessor): the mailbox.
        folder_id (str): the folder's id.
        limit (int): the most messages answered.
        span (tuple[date, date] | None): the received days asked for.
    """
    params: dict[str, Any] = {
        "$select": SELECT,
        "$expand": f"attachments($select={ATTACHMENT_FIELDS})",
        "$orderby": "receivedDateTime desc",
        "$top": min(limit, MAX_PAGE),
    }
    if span is not None:
        params["$filter"] = span_filter(*span)
    url = f"{mailbox(accessor)}/mailFolders/{id_segment(folder_id)}/messages"
    found = await graph_list(
        accessor, url, params, limit=limit, headers=HEADERS
    )
    return found[:limit]


async def get_message(
    accessor: OutlookAccessor, message_id: str
) -> OutlookMessage:
    """One message, its fields as a listing selects them.

    Args:
        accessor (OutlookAccessor): the mailbox.
        message_id (str): the message's id.
    """
    url = f"{mailbox(accessor)}/messages/{id_segment(message_id)}"
    return await graph_get(accessor, url, {"$select": SELECT}, HEADERS)


async def list_attachments(
    accessor: OutlookAccessor, message_id: str
) -> list[dict[str, Any]]:
    """A message's attachments, names and ids only.

    Args:
        accessor (OutlookAccessor): the mailbox.
        message_id (str): the message's id.
    """
    url = f"{mailbox(accessor)}/messages/{id_segment(message_id)}/attachments"
    return await graph_list(
        accessor, url, {"$select": ATTACHMENT_FIELDS}, headers=HEADERS
    )


async def attachment_bytes(
    accessor: OutlookAccessor, message_id: str, attachment_id: str
) -> bytes:
    """An attachment's content.

    Args:
        accessor (OutlookAccessor): the mailbox.
        message_id (str): the message's id.
        attachment_id (str): the attachment's id.
    """
    url = (
        f"{mailbox(accessor)}/messages/{id_segment(message_id)}"
        f"/attachments/{id_segment(attachment_id)}/$value"
    )
    return await graph_get_bytes(accessor, url, headers=HEADERS)
