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

import asyncio
import base64
import logging
import re
import ssl
from dataclasses import dataclass
from typing import Any

from mirage.core.email._parse import parse_rfc822

logger = logging.getLogger(__name__)

# A line that announces a literal: the octet count in braces at its end.
_LITERAL = re.compile(rb"\{(\d+)\}\r?\n\Z")

# The longest response line read in one piece; a message body arrives as a
# literal, read by its count, so only text lines are held to this.
_LINE_LIMIT = 1 << 20

# How much of a literal is read at a time, each piece under the deadline.
_LITERAL_CHUNK = 1 << 16

# An answer's lines, named once: the client's own `list` method shadows the
# builtin inside the class body.
_Lines = list[bytes | bytearray]


@dataclass(frozen=True, slots=True)
class IMAPResponse:
    """One command's answer.

    Args:
        result (str): the tagged status, ``OK``, ``NO`` or ``BAD``.
        lines (list[bytes | bytearray]): the untagged lines in order,
            each without its ``* `` and, for a command that answers in
            its own name (``LIST``, ``SEARCH``), without that name; a
            literal's octets as a bytearray of their own between the text
            before and after it; the tagged line's text last.
    """

    result: str
    lines: _Lines


def _quoted(value: str) -> str:
    """Spell a value as an IMAP quoted string.

    Args:
        value (str): the text, which may not hold a line break.

    Raises:
        ValueError: the value holds a CR or LF, which a quoted string
            cannot carry.
    """
    if "\r" in value or "\n" in value:
        raise ValueError("an IMAP quoted string cannot hold a line break")
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'


def check_line(value: str) -> None:
    """Refuse text that would end an IMAP command line early.

    Args:
        value (str): a command's verb or argument, as sent.

    Raises:
        ValueError: the value holds a CR, LF or NUL.
    """
    if any(c in value for c in "\r\n\0"):
        raise ValueError("an IMAP command cannot hold a line break or NUL")


class _Protocol(asyncio.StreamReaderProtocol):
    """asyncio's stream protocol, noting when the server ends the
    connection: the stream reader reports its end only once every byte
    before it is read, so a ``* BYE`` the server sent while the client
    was idle would hide it."""

    ended = False

    def eof_received(self) -> bool | None:
        self.ended = True
        return super().eof_received()

    def connection_lost(self, exc: Exception | None) -> None:
        self.ended = True
        super().connection_lost(exc)


class IMAPClient:
    """An IMAP4rev1 client over asyncio streams: one command at a time,
    synchronising literals, and the commands the email backend sends.

    Written for mirage rather than taken from a library: the asyncio IMAP
    client on PyPI is GPL-3.0, which an Apache-2.0 package cannot ship,
    while node's imapflow is MIT. The answer keeps the shape the email
    parsers read (``IMAPResponse``).

    A command the caller abandons (a timeout, a cancellation), or one the
    server stops answering for its timeout, closes the connection:
    the server may still be mid-answer or waiting for a literal, so
    nothing more can be sent on it.

    Args:
        reader (asyncio.StreamReader): the connection's read side.
        writer (asyncio.StreamWriter): its write side.
        protocol (_Protocol): the protocol that notes the server's end.
        timeout (float): seconds the server may go quiet inside a command
            before it is abandoned, so a hung server ends a request instead
            of holding it.
    """

    def __init__(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
        protocol: _Protocol,
        timeout: float,
    ) -> None:
        self._timeout = timeout
        self._reader = reader
        self._writer = writer
        self._protocol = protocol
        self._tag = 0
        self._lock = asyncio.Lock()

    @classmethod
    async def connect(
        cls, host: str, port: int, use_ssl: bool, timeout: float
    ) -> "IMAPClient":
        """Open a connection and read the server's greeting.

        Args:
            host (str): the server.
            port (int): its port.
            use_ssl (bool): speak TLS from the start (IMAPS).
            timeout (float): seconds to connect, and that the server may
                go quiet inside a command.

        Raises:
            ConnectionError: the server greeted with anything but OK.
        """
        loop = asyncio.get_running_loop()
        reader = asyncio.StreamReader(limit=_LINE_LIMIT, loop=loop)
        protocol = _Protocol(reader, loop=loop)
        transport, _ = await asyncio.wait_for(
            loop.create_connection(
                lambda: protocol,
                host,
                port,
                ssl=ssl.create_default_context() if use_ssl else None,
            ),
            timeout,
        )
        writer = asyncio.StreamWriter(transport, protocol, reader, loop)
        client = cls(reader, writer, protocol, timeout)
        try:
            greeting = await client._readline()
        except BaseException:
            writer.close()
            raise
        if not greeting.startswith(b"* OK"):
            writer.close()
            raise ConnectionError(
                f"IMAP server {host} refused the connection: "
                f"{greeting.decode(errors='replace').strip()}"
            )
        return client

    @property
    def alive(self) -> bool:
        """Whether the connection can still carry a command: the server
        has not closed or reset it and the client has not closed it."""
        return not self._protocol.ended and not self._writer.is_closing()

    async def login(self, user: str, password: str) -> IMAPResponse:
        """Authenticate with LOGIN.

        Args:
            user (str): the account name.
            password (str): its password.
        """
        return await self._command("LOGIN", _quoted(user), _quoted(password))

    async def xoauth2(self, user: str, token: str) -> IMAPResponse:
        """Authenticate with SASL XOAUTH2, an OAuth 2.0 bearer token.

        The client response goes after the server's continuation, so a
        server without SASL-IR takes it too. A refused token comes back
        as a second continuation carrying the server's error, which the
        client answers with an empty line before the server's ``NO``.

        Args:
            user (str): the account name.
            token (str): its access token.

        Raises:
            ValueError: a field holds a ^A, CR or LF, which would end the
                field or the command line early.
        """
        if any(c in user + token for c in "\x01\r\n"):
            raise ValueError(
                "an XOAUTH2 field cannot hold a ^A or a line break"
            )
        blob = f"user={user}\x01auth=Bearer {token}\x01\x01".encode()
        async with self._lock:
            self._tag += 1
            tag = f"M{self._tag:04d}"
            lines: _Lines = []
            try:
                self._writer.write(f"{tag} AUTHENTICATE XOAUTH2\r\n".encode())
                await self._writer.drain()
                answer = base64.b64encode(blob) + b"\r\n"
                while True:
                    raw = await self._readline()
                    if raw.startswith(b"+"):
                        self._writer.write(answer)
                        await self._writer.drain()
                        answer = b"\r\n"
                        continue
                    done = await self._take(raw, tag, "AUTHENTICATE", lines)
                    if done is not None:
                        return done
            except BaseException:
                self._writer.close()
                raise

    async def list(self, reference: str, pattern: str) -> IMAPResponse:
        """LIST mailboxes.

        Args:
            reference (str): the reference name, already spelled.
            pattern (str): the mailbox pattern, already spelled.
        """
        return await self._command("LIST", reference, pattern)

    async def select(self, mailbox: str) -> IMAPResponse:
        """SELECT a mailbox.

        Args:
            mailbox (str): the mailbox, already spelled (quoted).
        """
        return await self._command("SELECT", mailbox)

    async def search(
        self, criteria: str, charset: str | None = None
    ) -> IMAPResponse:
        """SEARCH the selected mailbox.

        Keys holding a non-ASCII character are sent as UTF-8 under
        ``CHARSET UTF-8`` unless another charset is named, since a
        server reads an unmarked key as US-ASCII.

        Args:
            criteria (str): the search keys, already spelled.
            charset (str | None): the CHARSET the keys are in; None
                names one only for non-ASCII keys.
        """
        if charset is None and not criteria.isascii():
            charset = "UTF-8"
        if charset is None:
            return await self._command("SEARCH", criteria)
        return await self._command("SEARCH", "CHARSET", charset, criteria)

    async def fetch(self, sequence: str, items: str) -> IMAPResponse:
        """FETCH by message sequence number.

        Args:
            sequence (str): the sequence set.
            items (str): the data items, parenthesized.
        """
        return await self._command("FETCH", sequence, items)

    async def uid(self, command: str, *args: str) -> IMAPResponse:
        """Run a command by UID (``UID FETCH``, ``UID STORE``, ...).

        Args:
            command (str): the command the UIDs address.
            *args (str): its arguments, already spelled.
        """
        return await self._command("UID", command.upper(), *args)

    async def status(self, mailbox: str, items: str) -> IMAPResponse:
        """STATUS a mailbox.

        Args:
            mailbox (str): the mailbox, already spelled (quoted).
            items (str): the status items, already spelled.
        """
        return await self._command("STATUS", mailbox, items)

    async def append(
        self, message: bytes, mailbox: str, flags: str | None = None
    ) -> IMAPResponse:
        """APPEND a message to a mailbox.

        Args:
            message (bytes): the RFC 5322 message.
            mailbox (str): the mailbox, already spelled (quoted).
            flags (str | None): the flags to set, space-separated; None
                sets none.
        """
        args = [mailbox] if flags is None else [mailbox, f"({flags})"]
        return await self._command("APPEND", *args, literal=message)

    async def logout(self) -> IMAPResponse:
        """LOGOUT and close the connection."""
        try:
            return await self._command("LOGOUT")
        finally:
            await self.close()

    async def close(self) -> None:
        """Close the connection without a LOGOUT."""
        self._writer.close()
        try:
            await self._writer.wait_closed()
        except OSError as exc:
            logger.debug("IMAP connection closed uncleanly: %r", exc)

    async def _command(
        self, verb: str, *args: str, literal: bytes | None = None
    ) -> IMAPResponse:
        """Send one command and read its answer.

        A literal goes last, after the server's continuation, as a
        synchronising literal does; a refusal before the continuation
        is the answer and the literal is never sent. Lines are read
        until the command's tagged status.

        Args:
            verb (str): the command.
            *args (str): its arguments, already spelled.
            literal (bytes | None): octets sent as a final literal.

        Raises:
            ValueError: an argument holds a CR, LF or NUL, which would end
                the command line early and start another.
        """
        for arg in (verb, *args):
            check_line(arg)
        async with self._lock:
            self._tag += 1
            tag = f"M{self._tag:04d}"
            name = args[0] if verb == "UID" and args else verb
            line = " ".join((tag, verb, *args)).encode()
            lines: _Lines = []
            try:
                if literal is not None:
                    self._writer.write(line + b" {%d}\r\n" % len(literal))
                    await self._writer.drain()
                    while not (raw := await self._readline()).startswith(b"+"):
                        refused = await self._take(raw, tag, name, lines)
                        if refused is not None:
                            return refused
                    self._writer.write(literal + b"\r\n")
                else:
                    self._writer.write(line + b"\r\n")
                await self._writer.drain()
                while True:
                    raw = await self._readline()
                    done = await self._take(raw, tag, name, lines)
                    if done is not None:
                        return done
            except BaseException:
                self._writer.close()
                raise

    async def _take(
        self,
        raw: bytes,
        tag: str,
        name: str,
        lines: _Lines,
    ) -> IMAPResponse | None:
        """File one response line, and its literals, into the answer.

        An untagged line belongs to the command when it carries the
        command's name, first (``* SEARCH 1 2``, which loses the name) or
        after a number (``* 1 FETCH ...``). Anything else is an update the
        server volunteered (``* 23 EXISTS``), read and set aside.

        Args:
            raw (bytes): the line as read.
            tag (str): the command's tag.
            name (str): the name its untagged answers carry.
            lines (list[bytes | bytearray]): the answer so far.

        Returns:
            IMAPResponse | None: the answer once ``raw`` is the tagged
            status, else None.
        """
        prefix = tag.encode() + b" "
        if raw.startswith(prefix):
            status, _, text = (
                raw[len(prefix) :].rstrip(b"\r\n").partition(b" ")
            )
            lines.append(text)
            return IMAPResponse(status.decode().upper(), lines)
        if not raw.startswith(b"* "):
            return None
        text = raw[2:]
        first, space, rest = text.rstrip(b"\r\n").partition(b" ")
        named = name.encode().upper()
        ours = named in (first.upper(), rest.partition(b" ")[0].upper())
        if first.upper() == named:
            text = text[len(first) + len(space) :]
        pieces: _Lines = []
        while (found := _LITERAL.search(text)) is not None:
            pieces.append(text[: found.start()] + b"{" + found[1] + b"}")
            pieces.append(await self._read_octets(int(found[1])))
            text = await self._readline()
        pieces.append(text.rstrip(b"\r\n"))
        if ours:
            lines.extend(pieces)
        return None

    async def _read_octets(self, count: int) -> bytearray:
        """A literal's octets, each piece under the reply deadline.

        Args:
            count (int): how many.

        Raises:
            ConnectionError: the server closed the connection first.
        """
        data = bytearray()
        while len(data) < count:
            piece = await asyncio.wait_for(
                self._reader.read(min(count - len(data), _LITERAL_CHUNK)),
                self._timeout,
            )
            if not piece:
                raise ConnectionError("the IMAP server closed the connection")
            data += piece
        return data

    async def _readline(self) -> bytes:
        """One response line, CRLF included.

        Raises:
            ConnectionError: the server closed the connection.
            TimeoutError: the server sent nothing for its timeout.
        """
        raw = await asyncio.wait_for(self._reader.readline(), self._timeout)
        if not raw:
            raise ConnectionError("the IMAP server closed the connection")
        return raw


# Metadata is asked for ahead of the body: a server may answer the items
# in the order they were requested, and anything after BODY[] lands on
# the line *behind* the literal, where the parsers below never look.
FETCH_ITEMS = "(UID FLAGS INTERNALDATE BODY.PEEK[])"


def read_quoted(text: str) -> tuple[str, str]:
    """Read one RFC 3501 quoted string off the front of ``text``.

    Args:
        text (str): a fragment whose first character is the opening
            quote.

    Returns:
        tuple[str, str]: the unescaped contents, and whatever follows
            the closing quote with leading spaces dropped.
    """
    chars: list[str] = []
    index = 1
    while index < len(text):
        char = text[index]
        if char == "\\" and index + 1 < len(text):
            chars.append(text[index + 1])
            index += 2
            continue
        if char == '"':
            return "".join(chars), text[index + 1 :].lstrip()
        chars.append(char)
        index += 1
    return "".join(chars), ""


def parse_folder_line(
    line: bytes | bytearray,
) -> tuple[str, tuple[str, ...]] | None:
    """Read one LIST response line as a name and its attributes.

    The grammar is ``(attrs) delimiter mailbox``, and the mailbox is an
    astring: a quoted string on most servers but a bare atom whenever
    the name needs no quoting, which is legal and which some servers
    emit. Splitting on quotes reads the delimiter as the name for the
    atom form, so the three tokens are walked in order instead.

    Args:
        line (bytes | bytearray): one line of the LIST response.

    Returns:
        tuple[str, tuple[str, ...]] | None: the mailbox name and its
            attributes, or None for a line that is not a mailbox (the
            trailing "LIST completed" among them).
    """
    text = bytes(line).decode(errors="replace").strip()
    # An untagged LIST line always opens with its attribute list, which
    # is what tells it apart from the completion line.
    if not text.startswith("("):
        return None
    end = text.find(")")
    if end == -1:
        return None
    attributes = tuple(text[1:end].split())
    rest = text[end + 1 :].lstrip()
    if rest.startswith('"'):
        _, rest = read_quoted(rest)
    elif rest[:3].upper() == "NIL":
        rest = rest[3:].lstrip()
    if not rest:
        return None
    name = read_quoted(rest)[0] if rest.startswith('"') else rest.split()[0]
    return (name, attributes) if name else None


def text_lines(response: IMAPResponse) -> list[str]:
    """An answer's text lines, decoded, its literals left out: a message
    whose own text names FLAGS or INTERNALDATE must not be read as the
    mailbox's.

    Args:
        response (IMAPResponse): the answer.
    """
    return [
        item.decode(errors="replace")
        for item in response.lines
        if not isinstance(item, bytearray)
    ]


def extract_body(response: IMAPResponse) -> bytes:
    """The message a FETCH answer carries: its literal.

    Args:
        response (IMAPResponse): the answer to a BODY.PEEK[] fetch.
    """
    for item in response.lines:
        if isinstance(item, bytearray):
            return bytes(item)
    return b""


def parse_multi_fetch(
    response: IMAPResponse, uids: list[str]
) -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []
    current_uid = None
    current_flags: list[str] = []
    current_internal = ""

    for item in response.lines:
        if isinstance(item, bytearray):
            # Full parse (not headers_only): listings need the MIME
            # structure to surface attachment dirs.
            msg_dict = parse_rfc822(bytes(item))
            msg_dict["uid"] = current_uid or (
                uids[len(results)] if len(results) < len(uids) else ""
            )
            msg_dict["flags"] = current_flags
            msg_dict["internal_date"] = current_internal
            msg_dict["raw_size"] = len(item)
            results.append(msg_dict)
            current_uid = None
            current_flags = []
            current_internal = ""
            continue
        line = item.decode(errors="replace")
        if "FETCH" in line and "UID" in line:
            try:
                uid_idx = line.index("UID") + 4
                uid_end = (
                    line.index(" ", uid_idx)
                    if " " in line[uid_idx:]
                    else len(line)
                )
                current_uid = line[uid_idx:uid_end].strip(")")
            except (ValueError, IndexError) as exc:
                # tolerant IMAP parse: skip lines that do not match the shape
                logger.debug("no UID value in FETCH line %r: %s", line, exc)
            if "FLAGS" in line:
                current_flags = flags_of_line(line)
            current_internal = internal_date_of_line(line)

    return results


def internal_date_of_line(line: str) -> str:
    match = re.search(r'INTERNALDATE "([^"]*)"', line)
    return match.group(1) if match else ""


def flags_of_line(line: str) -> list[str]:
    try:
        start = line.index("(", line.index("FLAGS")) + 1
        end = line.index(")", start)
        return line[start:end].split()
    except ValueError:
        return []
