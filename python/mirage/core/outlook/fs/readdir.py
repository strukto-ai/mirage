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

from datetime import date, timedelta
from typing import Any

from mirage.accessor.outlook import OutlookAccessor
from mirage.core.hierarchy.fs.readdir import Listed, make_readdir
from mirage.core.hierarchy.fs.stat import entry_stat
from mirage.core.hierarchy.scope import ScopeMatch
from mirage.core.outlook.folders import folder_rows, list_folders
from mirage.core.outlook.messages import (
    FILE_ATTACHMENT,
    OutlookMessage,
    list_attachments,
    list_messages,
    received_at,
    received_day,
    render,
)
from mirage.core.outlook.scope import detect_scope
from mirage.types import ContentType, DirListing, FileStat, FileType
from mirage.utils.glob_walk import glob_span, has_glob_span
from mirage.utils.sanitize import (
    NAME_MAX_BYTES,
    byte_length,
    path_safe_name,
    sanitize_label,
    truncate_bytes,
)

TITLE_MAX = 80
MSG_SUFFIX = ".outlook.json"

ATTACHMENT = entry_stat("attachment_id")


def message_filename(subject: str, message_id: str) -> str:
    """Name a message file, its subject cut to what the id and suffix
    leave of NAME_MAX.

    Args:
        subject (str): the message's subject.
        message_id (str): the Graph message id the name embeds.
    """
    fixed = len("__") + byte_length(message_id) + len(MSG_SUFFIX)
    trimmed = sanitize_label(
        subject,
        fallback="No_Subject",
        max_len=TITLE_MAX,
        max_bytes=NAME_MAX_BYTES - fixed,
    )
    return f"{trimmed}__{message_id}{MSG_SUFFIX}"


def attachment_dir_name(subject: str, message_id: str) -> str:
    return message_filename(subject, message_id).removesuffix(MSG_SUFFIX)


def _numbered(name: str, position: int, times: int) -> str:
    """``name`` with ``__<position>`` ``times`` over before its extension,
    its stem cut to what the rest leaves of NAME_MAX.

    Args:
        name (str): the attachment's name.
        position (int): the attachment's position in its message.
        times (int): how many times the suffix repeats.
    """
    stem, dot, ext = name.rpartition(".")
    tail = f".{ext}" if dot and stem else ""
    suffix = f"__{position}" * times
    if not tail or byte_length(suffix + tail) >= NAME_MAX_BYTES:
        stem, tail = name, ""
    room = max(NAME_MAX_BYTES - byte_length(suffix + tail), 0)
    return f"{truncate_bytes(stem, room)}{suffix}{tail}"


def attachment_rows(
    attachments: list[dict[str, Any]], received: str | None = None
) -> list[FileStat]:
    """A message's file attachments as listed rows, named as Outlook names
    them; a name already taken takes the attachment's position, again
    until the name is free, its stem cut to keep the name within NAME_MAX.

    Graph's attachment ``size`` counts the attachment item, not its
    content, so a row carries no size. A row is dated when its message
    was received, as the message's own row is.

    Args:
        attachments (list[dict[str, Any]]): the message's attachments.
        received (str | None): the message's ``receivedDateTime``.
    """
    rows: list[FileStat] = []
    taken: set[str] = set()
    for position, att in enumerate(attachments, 1):
        if att.get("@odata.type") != FILE_ATTACHMENT:
            continue
        base = name = path_safe_name(str(att.get("name") or ""))
        times = 0
        while name in taken:
            times += 1
            name = _numbered(base, position, times)
        taken.add(name)
        rows.append(ATTACHMENT(name, str(att["id"]), modified=received))
    return rows


def _day_children(
    messages: list[OutlookMessage], keep_text: bool
) -> tuple[list[FileStat], dict[str, list[FileStat]]]:
    """One day directory's children, plus its attachment-dir seeds.

    Args:
        messages (list[dict[str, Any]]): the day's messages.
        keep_text (bool): whether each message's row keeps its rendered
            text, lowercased, for grep (a ``walk_limit`` of 0 or more).
    """
    children: list[FileStat] = []
    seeds: dict[str, list[FileStat]] = {}
    for message in messages:
        message_id = str(message["id"])
        subject = str(message.get("subject") or "No Subject")
        received = received_at(message)
        rendered = render(message)
        extra: dict[str, Any] = {"message_id": message_id}
        if keep_text:
            extra["text"] = rendered.decode().lower()
        children.append(
            FileStat(
                name=message_filename(subject, message_id),
                type=FileType.FILE,
                content=ContentType.JSON,
                size=len(rendered),
                modified=received,
                extra=extra,
            )
        )
        rows = attachment_rows(message.get("attachments") or [], received)
        if rows:
            att_dir = attachment_dir_name(subject, message_id)
            children.append(
                FileStat(
                    name=att_dir,
                    type=FileType.DIRECTORY,
                    modified=received,
                    extra={"message_id": message_id, "received": received},
                )
            )
            seeds[att_dir] = rows
    return children, seeds


def day_span(day: str) -> tuple[date, date] | None:
    """The one-day span a ``yyyy-mm-dd`` names, None for one that names no
    day or whose next day is past year 9999.

    Args:
        day (str): the day directory's name.
    """
    try:
        start = date.fromisoformat(day)
        return start, start + timedelta(days=1)
    except (ValueError, OverflowError):
        return None


def _by_day(messages: list[OutlookMessage]) -> dict[str, list[OutlookMessage]]:
    groups: dict[str, list[OutlookMessage]] = {}
    for message in messages:
        groups.setdefault(received_day(message), []).append(message)
    return groups


async def _list_root(accessor: OutlookAccessor, match: ScopeMatch) -> Listed:
    return folder_rows(await list_folders(accessor), nested=False)


async def _list_folder(
    accessor: OutlookAccessor, match: ScopeMatch, own: FileStat
) -> Listed:
    # The bare listing is a window, the most recent max_messages, so the
    # day dirs it mints are whichever days those fell on; a glob pushes
    # its span into the query instead, the only way to an older day. The
    # oldest day of a full window may hold more than the window reached,
    # so it is listed but not seeded.
    folder_id = str(own.extra["folder_id"])
    entries: list[FileStat] = []
    if int(own.extra.get("child_folders") or 0) > 0:
        entries.extend(
            folder_rows(await list_folders(accessor, folder_id), nested=True)
        )
    span = glob_span(match.pattern)
    limit = accessor.config.max_messages
    messages = await list_messages(accessor, folder_id, limit, span)
    groups = _by_day(messages)
    days = sorted(groups, reverse=True)
    full = len(messages) >= limit
    seeds: dict[str, list[FileStat]] = {}
    for day in days:
        entries.append(
            FileStat(
                name=day,
                type=FileType.DIRECTORY,
                extra={"folder_id": folder_id},
            )
        )
        if full and day == days[-1]:
            continue
        children, att_seeds = _day_children(groups[day], accessor.capped())
        seeds[day] = children
        for att_dir, rows in att_seeds.items():
            seeds[f"{day}/{att_dir}"] = rows
    return DirListing(
        entries=entries, seeds=seeds, partial=span is not None, window=True
    )


async def _list_day(
    accessor: OutlookAccessor, match: ScopeMatch, own: FileStat
) -> Listed:
    # The day's row carries its folder: one the folder's recent window
    # minted, or one stat makes for any well-formed day under a real
    # folder, since a date filter answers for any day.
    span = day_span(match.slots["day"])
    if span is None:
        return []
    messages = await list_messages(
        accessor,
        str(own.extra["folder_id"]),
        accessor.config.max_messages,
        span,
    )
    children, seeds = _day_children(
        [m for m in messages if received_day(m) == match.slots["day"]],
        accessor.capped(),
    )
    return DirListing(entries=children, seeds=seeds, window=True)


async def _list_attachment_dir(
    accessor: OutlookAccessor, match: ScopeMatch, own: FileStat
) -> Listed:
    return attachment_rows(
        await list_attachments(accessor, str(own.extra["message_id"])),
        own.extra.get("received"),
    )


readdir = make_readdir(
    detect_scope,
    listers={"root": _list_root},
    entry_listers={
        "folder": _list_folder,
        "day": _list_day,
        "attachment_dir": _list_attachment_dir,
    },
    pattern_kinds={"folder": has_glob_span},
)
