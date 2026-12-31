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
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any, Literal, cast

from mirage.core.email._parse import parse_rfc822, parse_with_payloads
from mirage.core.email.client import EmailClient
from mirage.core.email.errors import MailboxNotFound
from mirage.core.email.imap import (
    FETCH_ITEMS,
    IMAPClient,
    IMAPResponse,
    extract_body,
    flags_of_line,
    internal_date_of_line,
    parse_folder_line,
    parse_multi_fetch,
    text_lines,
)

logger = logging.getLogger(__name__)

FlagOp = Literal["add", "set", "remove"]


def quote_string(value: str) -> str:
    """Spell a value as an RFC 3501 quoted string.

    The two quoted-specials, ``"`` and ``\\``, are escaped with a
    backslash and nothing else is touched. A mailbox is always sent
    quoted, since the client joins arguments with spaces as given and a
    name holding one (``Sent Items``, ``[Gmail]/Sent Mail``) would
    arrive as two words. A CR or LF has no spelling inside a quoted
    string, so a value holding one is refused here rather than sent,
    where it would end the command line early.

    Args:
        value (str): the text as the caller means it.

    Returns:
        str: the value wrapped in quotes with its specials escaped.

    Raises:
        ValueError: the value holds a line break.
    """
    if "\r" in value or "\n" in value:
        raise ValueError("an IMAP quoted string cannot hold a line break")
    escaped = value.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


async def list_folder_entries(
    client: EmailClient,
) -> list[tuple[str, tuple[str, ...]]]:
    imap = await client.get_imap()
    response = await imap.list('""', "*")
    if response.result != "OK":
        # A refused LIST must not read as "no folders", which would hide
        # every message behind an empty root.
        raise ValueError("IMAP refused the folder list")
    entries: list[tuple[str, tuple[str, ...]]] = []
    for line in response.lines:
        parsed = parse_folder_line(line)
        if parsed is not None:
            entries.append(parsed)
    return entries


def _server_text(response: IMAPResponse) -> str:
    text = " ".join(
        line.decode(errors="replace").strip()
        for line in response.lines
        if line.strip()
    )
    if text.startswith("[") and "]" in text:
        text = text[text.index("]") + 1 :].strip()
    return f"{response.result} {text}".strip()


@asynccontextmanager
async def lock_mailbox(
    client: EmailClient, folder: str
) -> AsyncIterator[IMAPClient]:
    """The connected client with ``folder`` selected, held for the block.

    The connection has one selected mailbox, so a task that selected one
    keeps it until its last command; another waits instead of switching
    the mailbox under it. An unchecked SELECT would leave the session in
    AUTH state, and the next command would then fail with a raw protocol
    complaint ("command SEARCH illegal in state AUTH") that names neither
    the mailbox nor the problem.

    Args:
        client (EmailClient): the account.
        folder (str): the mailbox to select.

    Raises:
        FileNotFoundError: the server refused the mailbox.
    """
    async with client.mailbox_lock:
        imap = await client.get_imap()
        response = await imap.select(quote_string(folder))
        if response.result != "OK":
            raise MailboxNotFound(folder, _server_text(response))
        yield imap


async def list_folders(client: EmailClient) -> list[str]:
    return [name for name, _ in await list_folder_entries(client)]


async def list_message_uids(
    client: EmailClient,
    folder: str,
    search_criteria: str = "ALL",
    max_results: int | None = None,
) -> list[str]:
    async with lock_mailbox(client, folder) as imap:
        response = await imap.search(search_criteria, charset=None)
        if response.result != "OK":
            # A refused SEARCH must not read as "matched nothing": that
            # hides criteria the server cannot answer behind an empty result.
            raise ValueError(f"IMAP rejected the search: {search_criteria}")
        if not response.lines:
            return []
        seq_nums = bytes(response.lines[0]).decode().split()
        if not seq_nums:
            return []
        if max_results is not None:
            seq_nums = seq_nums[-max_results:]
        uids: list[str] = []
        batch_size = 50
        for i in range(0, len(seq_nums), batch_size):
            batch = seq_nums[i : i + batch_size]
            seq_set = ",".join(batch)
            uids.extend(_fetched_uids(await imap.fetch(seq_set, "(UID)")))
    return uids


async def fetch_raw_message(
    client: EmailClient,
    folder: str,
    uid: str,
) -> bytes:
    _check_uid(uid)
    async with lock_mailbox(client, folder) as imap:
        response = await imap.uid("fetch", uid, "(BODY.PEEK[])")
    return extract_body(response)


async def fetch_message(
    client: EmailClient,
    folder: str,
    uid: str,
) -> dict[str, Any]:
    _check_uid(uid)
    async with lock_mailbox(client, folder) as imap:
        # BODY.PEEK[] instead of RFC822: reading a rendered file must not
        # flip \Seen on the mailbox, matching the imapflow client in the TS
        # backend.
        response = await imap.uid("fetch", uid, FETCH_ITEMS)
    raw_bytes = extract_body(response)
    flags = next(
        (
            flags_of_line(line)
            for line in text_lines(response)
            if "FLAGS" in line
        ),
        [],
    )
    msg_dict = parse_rfc822(raw_bytes)
    msg_dict["uid"] = uid
    msg_dict["flags"] = flags
    msg_dict["internal_date"] = _internal_date_of(response)
    msg_dict["raw_size"] = len(raw_bytes)
    return msg_dict


async def fetch_headers(
    client: EmailClient,
    folder: str,
    uids: list[str],
    header_only: bool = False,
) -> list[dict[str, Any]]:
    """Fetch messages by uid, parsed.

    Args:
        client (EmailClient): the account.
        folder (str): the mailbox holding them.
        uids (list[str]): the messages.
        header_only (bool): fetch the header block alone, which names a
            message's file (Subject, Date, INTERNALDATE for a message
            without one) without its body.

    Raises:
        ValueError: a uid holds a CR, LF or NUL.
    """
    if not uids:
        return []
    for uid in uids:
        _check_uid(uid)
    items = (
        "(UID INTERNALDATE BODY.PEEK[HEADER])" if header_only else FETCH_ITEMS
    )
    results: list[dict[str, Any]] = []
    batch_size = 25
    async with lock_mailbox(client, folder) as imap:
        for i in range(0, len(uids), batch_size):
            batch = uids[i : i + batch_size]
            uid_set = ",".join(batch)
            # Full BODY.PEEK[] rather than BODY[HEADER]: attachment names
            # live in the MIME structure, and listings must surface
            # attachment dirs without flipping \Seen (the gmail backend
            # fetches full messages on readdir the same way).
            response = await imap.uid("fetch", uid_set, items)
            results.extend(parse_multi_fetch(response, batch))
    return results


async def fetch_attachment(
    client: EmailClient,
    folder: str,
    uid: str,
    filename: str,
) -> bytes | None:
    _check_uid(uid)
    async with lock_mailbox(client, folder) as imap:
        response = await imap.uid("fetch", uid, "(BODY.PEEK[])")
    raw_bytes = extract_body(response)
    attachments = parse_with_payloads(raw_bytes)
    for att in attachments:
        if att["filename"] == filename:
            return cast(bytes, att["payload"])
    return None


async def mailbox_counts(client: EmailClient, folder: str) -> tuple[int, int]:
    """A mailbox's total and unread message counts.

    Args:
        client (EmailClient): the account.
        folder (str): the mailbox.

    Raises:
        FileNotFoundError: the server refused the mailbox.
    """
    imap = await client.get_imap()
    response = await imap.status(quote_string(folder), "(MESSAGES UNSEEN)")
    if response.result != "OK":
        raise FileNotFoundError(f"no such mailbox {folder!r}")
    values: dict[str, str] = {}
    for line in text_lines(response):
        if "(" in line:
            tokens = line[line.rindex("(") + 1 :].rstrip(") ").split()
            values = dict(zip(tokens[::2], tokens[1::2]))
    return int(values.get("MESSAGES", 0)), int(values.get("UNSEEN", 0))


async def store_flags(
    client: EmailClient,
    folder: str,
    uids: list[str],
    flags: list[str],
    op: FlagOp,
) -> None:
    """Add, set or remove flags on messages.

    Args:
        client (EmailClient): the account.
        folder (str): the mailbox holding them.
        uids (list[str]): the messages.
        flags (list[str]): the IMAP flags, such as ``\\Seen``.
        op (FlagOp): how the flags combine with the ones already set.

    Raises:
        ValueError: a uid is not a number, or the server refused.
    """
    uid_set = _uid_set(uids)
    sign = {"add": "+", "set": "", "remove": "-"}[op]
    async with lock_mailbox(client, folder) as imap:
        response = await imap.uid(
            "store", uid_set, f"{sign}FLAGS.SILENT", f"({' '.join(flags)})"
        )
    if response.result != "OK":
        raise ValueError(f"IMAP refused the flags on {uid_set}")


async def copy_messages(
    client: EmailClient, folder: str, target: str, uids: list[str]
) -> int:
    """Copy messages to another mailbox.

    Args:
        client (EmailClient): the account.
        folder (str): the mailbox holding them.
        target (str): the mailbox receiving them.
        uids (list[str]): the messages.

    Returns:
        int: how many of them the mailbox held.
    """
    uid_set = _uid_set(uids)
    async with lock_mailbox(client, folder) as imap:
        held = _fetched_uids(await imap.uid("fetch", uid_set, "(UID)"))
        if held:
            await _uid_copy(imap, ",".join(held), target)
    return len(held)


async def move_messages(
    client: EmailClient, folder: str, target: str, uids: list[str]
) -> int:
    """Move messages to another mailbox, with MOVE where the server has it.

    Args:
        client (EmailClient): the account.
        folder (str): the mailbox holding them.
        target (str): the mailbox receiving them.
        uids (list[str]): the messages.

    Returns:
        int: how many of them the mailbox held.
    """
    uid_set = _uid_set(uids)
    async with lock_mailbox(client, folder) as imap:
        held = _fetched_uids(await imap.uid("fetch", uid_set, "(UID)"))
        if held:
            spelled = ",".join(held)
            moved = await imap.uid("move", spelled, quote_string(target))
            if moved.result != "OK":
                # A copy that fails raises first, so nothing is removed
                # from the source unless it has landed in the target.
                await _uid_copy(imap, spelled, target)
                await _uid_remove(imap, spelled)
    return len(held)


async def delete_messages(
    client: EmailClient, folder: str, uids: list[str]
) -> bool:
    """Remove messages from a mailbox for good.

    Args:
        client (EmailClient): the account.
        folder (str): the mailbox holding them.
        uids (list[str]): the messages.

    Returns:
        bool: True when they are gone, False when the server has no UID
        EXPUNGE and they are only flagged ``\\Deleted``.
    """
    uid_set = _uid_set(uids)
    async with lock_mailbox(client, folder) as imap:
        return await _uid_remove(imap, uid_set)


async def _uid_copy(imap: IMAPClient, uid_set: str, target: str) -> None:
    response = await imap.uid("copy", uid_set, quote_string(target))
    if response.result != "OK":
        raise MailboxNotFound(target, _server_text(response), "COPY")


async def _uid_remove(imap: IMAPClient, uid_set: str) -> bool:
    stored = await imap.uid("store", uid_set, "+FLAGS.SILENT", "(\\Deleted)")
    if stored.result != "OK":
        raise ValueError(f"IMAP refused to delete {uid_set}")
    # A plain EXPUNGE would also take messages someone else flagged, so
    # without UID EXPUNGE the flag is as far as this goes.
    return (await imap.uid("expunge", uid_set)).result == "OK"


def _uid_set(uids: list[str]) -> str:
    """The message ids spelled as one IMAP sequence set.

    Args:
        uids (list[str]): the message ids as typed.

    Raises:
        ValueError: one is not a nonzero 32-bit number.
    """
    if not uids:
        raise ValueError("Empty UID set")
    for uid in uids:
        if not (uid.isascii() and uid.isdigit() and 0 < int(uid) < 2**32):
            raise ValueError(f"Invalid message UID `{uid}`")
    return ",".join(uids)


def _fetched_uids(response: IMAPResponse) -> list[str]:
    """The uids a ``(UID)`` FETCH answer reports.

    Args:
        response (IMAPResponse): the answer.
    """
    uids: list[str] = []
    for line in text_lines(response):
        if "UID" in line:
            try:
                uid_idx = line.index("UID") + 4
                rest = line[uid_idx:].strip()
                uids.append(rest.split(")")[0].split()[0])
            except (ValueError, IndexError) as exc:
                # tolerant IMAP parse: skip lines that do not match
                logger.debug("no UID value in FETCH line %r: %s", line, exc)
    return uids


def _internal_date_of(response: IMAPResponse) -> str:
    """The INTERNALDATE a FETCH answer reports.

    Args:
        response (IMAPResponse): the answer.
    """
    for line in text_lines(response):
        found = internal_date_of_line(line)
        if found:
            return found
    return ""


def _check_uid(uid: str) -> None:
    """Refuse an id that is not a message UID before any connection.

    Args:
        uid (str): the uid as given.

    Raises:
        ValueError: the uid is not a nonzero 32-bit number.
    """
    _uid_set([uid])
