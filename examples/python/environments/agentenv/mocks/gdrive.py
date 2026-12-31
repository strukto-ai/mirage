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

import base64
import csv
import hashlib
import io
import json
import secrets
import zipfile
from collections.abc import Iterator
from contextlib import AbstractContextManager
from datetime import datetime, timezone
from urllib.parse import parse_qs

import httpx
from agentenv_protocol import environment_card, tool
from constants import LOAD_SECONDS
from mocks import roster
from mocks.errors import Refused
from mocks.google import DOC, FILE, SHEET, Google, cells, quoted
from mocks.mock import Mock
from mocks.notice import Notices, Share
from mocks.proxy import Headers, Proxied, Proxy
from pypdf import PdfReader
from services import HOSTS, MOCK_PORT, PROXIED_PORT

# The role the mock grants a share that names none.
DEFAULT_ROLE = "reader"
FOLDER = "application/vnd.google-apps.folder"
PDF = "application/pdf"
# What the MIME type of a file of Google's own kinds starts with.
NATIVE = "application/vnd.google-apps."
# What a file of Google's own kinds is read as.
EXPORTS = {DOC: "text/markdown", SHEET: "text/csv"}
# The most characters of text one read answers.
TEXT_CAP = 1_000_000
READ_FOLDER = "Cannot read a folder; use gdrive_list_folder"
NO_PDF = json.dumps(
    {
        "error": {
            "code": 400,
            "message": "The requested conversion is not supported. This "
            f"server cannot render {PDF} for this file.",
        }
    }
)


async def no_pdf(
    method: str, path: str, headers: Headers, query: str = ""
) -> Headers:
    """Let every Drive, Docs and Sheets request on but a PDF export, which
    the benchmark's Drive has none of.

    Args:
        method (str): unused.
        path (str): the request's path.
        headers (Headers): its headers.
        query (str): its query string.

    Raises:
        Refused: it asks for a Google file as a PDF.
    """
    if path.endswith("/export") and PDF in parse_qs(query).get("mimeType", []):
        raise Refused(400, NO_PDF)
    return headers


def text_of(file: bytes, kind: str) -> str | None:
    """A file's text, None for one that holds none: a PDF's pages, each
    trimmed, a blank line apart, as the benchmark's Drive server reads it.

    Args:
        file (bytes): its bytes.
        kind (str): its MIME type.
    """
    if kind == PDF:
        pages = PdfReader(io.BytesIO(file)).pages
        texts = ((page.extract_text() or "").strip() for page in pages)
        return "\n\n".join(text for text in texts if text)
    if kind.startswith("text/") or kind == "application/json":
        return file.decode(errors="replace")
    return None


def indexed(file: bytes, kind: str) -> str:
    """The text a full-text search reads in a file, as the benchmark's
    Drive server indexes it: its readable text, up to the cap, or none.

    Args:
        file (bytes): its bytes, or its export for one of Google's kinds.
        kind (str): its MIME type, or its export's.
    """
    if kind.startswith(NATIVE):
        return file.decode(errors="replace")[:TEXT_CAP]
    return (text_of(file, kind) or "").replace("\x00", "")[:TEXT_CAP]


def instant(value: str) -> datetime:
    """A moment, comparable whatever zone or precision it is written in.

    Args:
        value (str): the moment, in ISO 8601.
    """
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def text_window(text: str, offset: int, length: int | None) -> dict | None:
    """The paging fields of a part of a file's text, None when none was
    asked for and the whole fits under the cap.

    Args:
        text (str): the whole text.
        offset (int): where the part starts, in characters.
        length (int | None): its most characters, None for the cap.
    """
    start = max(0, int(offset))
    want = TEXT_CAP if length is None else min(int(length), TEXT_CAP)
    if not (start or length is not None or len(text) > TEXT_CAP):
        return None
    part = text[start : start + want]
    return {
        "offset": start,
        "length": len(part),
        "totalLength": len(text),
        "truncated": start + len(part) < len(text),
        "text": part,
    }


def permission_id(file_id: str, *parts: str) -> str:
    """A permission's ID as the benchmark's Drive server derives it: from
    the grant's type and grantee, so a person keeps one ID on every file;
    a domain or anyone grant names no one, so its file goes in.

    Args:
        file_id (str): the file.
        *parts (str): the grant's type, then its grantee's address.
    """
    keys = tuple(roster.identity_key(p) or p for p in parts)
    grant = "|".join(keys if len(parts) > 1 else (file_id, *keys))
    return hashlib.sha256(grant.encode()).hexdigest()[:12]


def permissions(file: dict) -> Iterator[dict]:
    """Who a file is open to, its owner first.

    Args:
        file (dict): the file as the benchmark publishes it.
    """
    owner = file["owner_email"]
    yield {"type": "user", "role": "owner", "emailAddress": owner}
    for share in file["shared_roles"] or []:
        yield {
            "type": "user",
            "role": share["role"],
            "emailAddress": share["email"],
        }
    if file["visibility"] in ("domain", "anyone"):
        shared = {"type": file["visibility"], "role": file["visibility_role"]}
        domain = owner.partition("@")[2]
        yield (
            shared
            if shared["type"] == "anyone"
            else shared | {"domain": domain}
        )


def media_type(mime_type: str | None) -> str:
    """The type to send content under: a Google file's is sent as the text it
    is made from.

    Args:
        mime_type (str | None): the type the caller named.
    """
    if (mime_type or "").startswith(NATIVE):
        return "text/plain"
    return mime_type or "application/octet-stream"


@environment_card(name="gdrive")
class GDrive(Proxied, Google):
    """The company's Google Drive."""

    name = "gdrive"
    table = "drive_files"

    def __init__(self, mock: Mock) -> None:
        super().__init__(mock)
        self.names: dict[str, str] = {}
        self.published: dict[str, dict] = {}
        self.texts: dict[str, tuple[str, str]] = {}
        self.lengths: dict[str, int] = {}
        self.root: str | None = None
        self.notices = Notices.opened()

    async def ready(self) -> None:
        """Learn the ID the mock gives the top of My Drive, which the
        benchmark's server lists as no parent at all."""
        if self.root is None:
            found = await self.call(
                "GET", "/drive/v3/files/root", params={"fields": "id"}
            )
            self.root = found["id"]

    async def load(self, data: dict) -> None:
        """Replace the company's Drive, keeping what the benchmark's server
        answers that Drive's API does not hold: each person's name and each
        file's size, link and icon as the data has them.

        Args:
            data (dict): the data as the benchmark publishes it.
        """
        await super().load(data)
        self.names = {
            roster.identity_key(u["email"]): u["display_name"]
            for u in data.get("drive_users", [])
            if u.get("email") and u.get("display_name")
        }
        self.published = {f["id"]: f for f in data.get("drive_files", [])}
        contents = data.get("contents", {})
        self.lengths = {
            f["id"]: len(contents[f["content_path"]])
            for f in data.get("drive_files", [])
            if f.get("content_path") in contents
        }
        self.texts = {
            f["id"]: (
                f["modified_time"],
                indexed(contents[f["content_path"]], f["mime_type"]),
            )
            for f in data.get("drive_files", [])
            if f.get("content_path") in contents
        }

    async def body(self, file: dict) -> str:
        """The text a full-text search reads in a file: as the data had it
        while the file is unchanged, else read from the mock again.

        Args:
            file (dict): the file as Drive's API answers it.
        """
        held = self.texts.get(file["id"])
        if held is not None and instant(held[0]) == instant(
            file["modifiedTime"]
        ):
            return held[1]
        kind = file["mimeType"]
        path = f"/drive/v3/files/{file['id']}"
        if kind in EXPORTS:
            asked, path = {"mimeType": EXPORTS[kind]}, f"{path}/export"
        elif kind == FOLDER:
            return ""
        else:
            asked = {"alt": "media"}
        content = (await self.request("GET", path, params=asked)).content
        text = indexed(content, EXPORTS.get(kind, kind))
        self.texts[file["id"]] = (file["modifiedTime"], text)
        return text

    def shown(self, file: dict) -> dict:
        """A file as the benchmark's Drive server answers it: each person
        by name too, its owner's grant first and a domain or anyone grant
        last, and only what it holds.

        Args:
            file (dict): the file as Drive's API answers it.
        """

        def name(address: str) -> str:
            return (
                self.names.get(roster.identity_key(address) or "") or address
            )

        grants = file.get("permissions") or []
        ordered = (
            [p for p in grants if p.get("role") == "owner"]
            + [
                p
                for p in grants
                if p.get("role") != "owner" and p["type"] in ("user", "group")
            ]
            + [p for p in grants if p["type"] in ("domain", "anyone")]
        )
        shown = []
        for grant in ordered:
            if grant["type"] in ("domain", "anyone"):
                grant_id = permission_id(file["id"], grant["type"])
                shown.append(
                    {
                        "id": grant_id,
                        "type": grant["type"],
                        "role": grant["role"],
                    }
                )
                continue
            address = grant["emailAddress"]
            kind = "owner" if grant["role"] == "owner" else grant["type"]
            shown.append(
                {
                    "id": permission_id(file["id"], kind, address),
                    "type": grant["type"],
                    "emailAddress": address,
                    "role": grant["role"],
                    "displayName": name(address),
                }
            )
        seeded = self.published.get(file["id"])
        native = file["mimeType"].startswith(NATIVE)
        loaded = self.lengths.get(file["id"], 0)
        if seeded and (native or str(file.get("size")) == str(loaded)):
            size = seeded.get("size")
        else:
            size = None if native else file.get("size")
        top = ("root", self.root)
        row = {
            "id": file["id"],
            "name": file["name"],
            "mimeType": file["mimeType"],
            "parents": [p for p in file.get("parents") or [] if p not in top]
            or None,
            "owners": [
                {
                    "emailAddress": o["emailAddress"],
                    "displayName": name(o["emailAddress"]),
                }
                for o in file.get("owners") or []
            ]
            or None,
            "permissions": shown or None,
            "shared": any(g.get("role") != "owner" for g in shown),
            "modifiedTime": self.local(file.get("modifiedTime")),
            "createdTime": self.local(file.get("createdTime")),
            "size": None if size is None else str(size),
            "trashed": True if file.get("trashed") else None,
            "explicitlyTrashed": True
            if file.get("explicitlyTrashed")
            else None,
            "starred": True if file.get("starred") else None,
            "ownedByMe": file.get("ownedByMe"),
            "webViewLink": self.link(file),
            "iconLink": seeded.get("icon_link") if seeded else None,
            "description": file.get("description") or None,
        }
        return {k: v for k, v in row.items() if v is not None}

    def link(self, file: dict) -> str | None:
        """A file's link: the one the benchmark's data gives a file it
        holds, else the mock's.

        Args:
            file (dict): the file as Drive's API answers it.
        """
        seeded = self.published.get(file["id"])
        return (
            seeded.get("web_view_link") if seeded else file.get("webViewLink")
        )

    @classmethod
    def accounts(cls, data: dict) -> Iterator[str]:
        """Everyone Drive lists as a user, then who owns each file and who
        it is shared with, as the benchmark's Drive server rosters them.

        Args:
            data (dict): the data as the benchmark publishes it.
        """
        yield from (user["email"] for user in data.get("drive_users", []))
        yield from super().accounts(data)

    @classmethod
    def running(cls) -> AbstractContextManager[Mock]:
        """The mock that Docs and Sheets use too, behind the proxy ``serve``
        runs at its address."""
        return Mock.spawn(
            "gws",
            {},
            port=PROXIED_PORT,
            host="127.0.0.1",
            via=f"http://127.0.0.1:{MOCK_PORT}",
        )

    def proxy(self, upstream: httpx.AsyncClient) -> Proxy:
        """The mock's address for every caller, and Google's for ``gws``:
        Gmail and Calendar requests go on to the envs that have those.

        Args:
            upstream (httpx.AsyncClient): the mock, at its own address.
        """
        hosts = {"/calendar/": HOSTS["gcal"], "/gmail/": "gmail"}
        elsewhere = {
            path: httpx.AsyncClient(
                base_url=f"http://{host}:{MOCK_PORT}", timeout=LOAD_SECONDS
            )
            for path, host in hosts.items()
        }
        return Proxy(upstream, self.shared, no_pdf, elsewhere)

    async def shared(
        self,
        authorization: str,
        file_id: str,
        permission: dict,
        params: dict[str, str],
    ) -> None:
        """Email the person or group a file was shared with, as Drive
        does unless the share said not to (``sendNotificationEmail``
        false). An ownership transfer sends none here, nor does a share
        with a domain or with anyone, which names no one.

        Args:
            authorization (str): the share's Authorization, its key
                naming who shared.
            file_id (str): the shared file.
            permission (dict): the permission the share asked for, as
                the mock made it.
            params (dict[str, str]): the share's query.
        """
        grantee = permission.get("emailAddress")
        if self.notices is None or not grantee:
            return
        if permission.get("type") not in ("user", "group"):
            return
        if permission.get("role") == "owner":
            return
        if params.get("sendNotificationEmail", "").lower() == "false":
            return
        answer = await self.mock.http.get(
            f"/drive/v3/files/{file_id}",
            params={"fields": "id,name,mimeType,webViewLink"},
            headers={"Authorization": authorization},
        )
        answer.raise_for_status()
        file = answer.json()
        now = await self.clock.now()
        at = datetime.fromisoformat(now) if now else datetime.now(timezone.utc)
        share = Share(
            actor=authorization.removeprefix(self.scheme).partition(":")[2],
            grantee=grantee,
            role=permission.get("role", DEFAULT_ROLE),
            title=file["name"],
            mime_type=file["mimeType"],
            link=self.link(file) or file["webViewLink"],
            note=params.get("emailMessage") or None,
        )
        await self.notices.deliver(
            share, at.astimezone(timezone.utc).replace(microsecond=0)
        )

    @staticmethod
    def parse(file: bytes) -> dict:
        """The company's Drive in the archive it is published as, the
        files' bytes under ``contents`` by their path.

        Args:
            file (bytes): the archive.
        """
        with zipfile.ZipFile(io.BytesIO(file)) as archive:
            contents = {
                name.removeprefix("root/"): archive.read(name)
                for name in archive.namelist()
            }
        data = json.loads(contents.pop("data.json"))
        return {**data, "contents": contents}

    @staticmethod
    def fixture(data: dict) -> dict:
        """The files, where they are and who they are open to.

        Args:
            data (dict): the data as the benchmark publishes it.
        """
        files = data.get("drive_files", [])
        return {
            "drives": [],
            "driveFiles": [
                {
                    "id": file["id"],
                    "name": file["name"],
                    "mimeType": file["mime_type"],
                    "description": file["description"] or "",
                    "createdTime": file["created_time"],
                    "modifiedTime": file["modified_time"],
                    "modifiedBy": file["owner_email"],
                    "starred": file["starred"],
                    "trashed": file["trashed"],
                    "content": base64.b64encode(
                        data["contents"][file["content_path"]]
                        if file["content_path"]
                        else b""
                    ).decode(),
                }
                for file in files
            ],
            "driveParents": [
                {"childId": file["id"], "parentId": parent}
                for file in files
                for parent in file["parents"] or ["root"]
            ],
            "permissions": [
                {"id": f"{file['id']}-{n}", "fileId": file["id"], **permission}
                for file in files
                for n, permission in enumerate(permissions(file))
            ],
            "revisions": [],
            "driveChanges": [],
        }

    @tool()
    async def gdrive_search(
        self,
        query: str = "",
        mimeType: str | None = None,
        parentId: str | None = None,
        fullText: str | None = None,
        modifiedAfter: str | None = None,
        modifiedBefore: str | None = None,
        createdAfter: str | None = None,
        createdBefore: str | None = None,
        ownedByMe: bool | None = None,
        sharedWithMe: bool | None = None,
        ownerEmail: str | None = None,
        mimeTypeNot: str | None = None,
        includeTrashed: bool = False,
        pageSize: int = 25,
        pageToken: str | None = None,
        q: str | None = None,
        orderBy: str | None = None,
    ) -> dict:
        """Find files by the words of their name (query), by a text their
        name, description or content holds (fullText), by type, folder,
        owner or time, or by a Drive query (q). Trashed files are left out
        unless includeTrashed, or q, asks for them."""
        asked = {
            "name contains": query,
            "mimeType =": mimeType,
            "mimeType !=": mimeTypeNot,
            "modifiedTime >=": modifiedAfter,
            "modifiedTime <": modifiedBefore,
            "createdTime >=": createdAfter,
            "createdTime <": createdBefore,
        }
        clauses = [
            f"{left} {quoted(right)}" for left, right in asked.items() if right
        ]
        if parentId:
            clauses.append(f"{quoted(parentId)} in parents")
        if ownerEmail:
            clauses.append(f"{quoted(ownerEmail.strip())} in owners")
        if ownedByMe is not None:
            clauses.append(f"{'' if ownedByMe else 'not '}'me' in owners")
        if sharedWithMe is not None:
            clauses.append(f"sharedWithMe = {str(sharedWithMe).lower()}")
        if q:
            clauses.append(f"({q})")
        elif not includeTrashed:
            clauses.append("trashed = false")
        found = await self.matching(clauses, orderBy)
        if fullText:
            needle = fullText.casefold()
            kept = []
            for file in found:
                named = f"{file['name']}\n{file.get('description') or ''}"
                if (
                    needle in named.casefold()
                    or needle in (await self.body(file)).casefold()
                ):
                    kept.append(file)
            found = kept
        return self.paged(found, pageSize, pageToken)

    @tool()
    async def gdrive_list_folder(
        self,
        folderId: str = "root",
        pageSize: int = 25,
        pageToken: str | None = None,
    ) -> dict:
        """List what is directly in a folder, "root" being the top."""
        inside = [f"{quoted(folderId)} in parents", "trashed = false"]
        return await self.files(inside, pageSize, pageToken)

    @tool()
    async def gdrive_list_recent_files(
        self, limit: int = 25, pageToken: str | None = None
    ) -> dict:
        """List files, the last changed first."""
        return await self.files(["trashed = false"], limit, pageToken)

    @tool()
    async def gdrive_get_file_metadata(self, fileId: str) -> dict:
        """Read what Drive keeps about a file."""
        return await self.file(fileId)

    @tool()
    async def gdrive_get_file_path(self, fileId: str) -> dict:
        """Find the folders a file is in."""
        names, at = [], [fileId]
        while at:
            folder = await self.call(
                "GET",
                f"/drive/v3/files/{at[0]}",
                params={"fields": "name,parents"},
            )
            names.append(folder["name"])
            at = folder.get("parents", [])
        return {"id": fileId, "path": "/" + "/".join(reversed(names))}

    @tool()
    async def gdrive_read_file(
        self,
        fileId: str,
        exportMimeType: str | None = None,
        offset: int = 0,
        length: int | None = None,
    ) -> dict:
        """Read a file's text: a Doc as Markdown, a Sheet's first tab as
        CSV, a PDF's words. offset and length, in characters, read a part
        of it. A file with no text, or one whose own type exportMimeType
        names, is answered in base64."""
        found = await self.file(fileId)
        stored = kind = found["mimeType"]
        if kind == FOLDER:
            return {"error": {"code": 400, "message": READ_FOLDER}}
        path = f"/drive/v3/files/{fileId}"
        if kind in EXPORTS:
            kind = exportMimeType or EXPORTS[kind]
            asked, path = {"mimeType": kind}, f"{path}/export"
        else:
            asked = {"alt": "media"}
        file = (await self.request("GET", path, params=asked)).content
        whole = kind == exportMimeType and "alt" in asked
        text = None if whole else text_of(file, kind)
        if text is None:
            return {"mimeType": kind, "data": base64.b64encode(file).decode()}
        shown = "text/plain" if kind == PDF else kind
        window = text_window(text, offset, length)
        if window is not None:
            return {
                "id": fileId,
                "name": found["name"],
                "mimeType": shown,
                **window,
                "source_mime": stored,
            }
        return {
            "mimeType": shown,
            "text": text,
            "source_mime": stored,
            "id": fileId,
            "name": found["name"],
        }

    @tool()
    async def gdrive_list_sheets(self, spreadsheetId: str) -> dict:
        """List a spreadsheet's tabs, in order."""
        path = f"/v4/spreadsheets/{spreadsheetId}"
        sheets = (await self.call("GET", path))["sheets"]
        return {"sheets": [sheet["properties"] for sheet in sheets]}

    @tool()
    async def gdrive_read_sheet_range(
        self,
        spreadsheetId: str,
        sheetIndex: int = 0,
        offset: int = 0,
        length: int | None = None,
    ) -> dict:
        """Read one tab of a spreadsheet as CSV."""
        tabs = (await self.gdrive_list_sheets(spreadsheetId))["sheets"]
        title = tabs[sheetIndex]["title"].replace("'", "''")
        held = await self.call("GET", cells(spreadsheetId, f"'{title}'"))
        rows = held.get("values", [])
        width = max(map(len, rows), default=0)
        out = io.StringIO()
        csv.writer(out).writerows(r + [""] * (width - len(r)) for r in rows)
        end = None if length is None else offset + length
        return {
            "spreadsheetId": spreadsheetId,
            "sheetIndex": sheetIndex,
            "mimeType": "text/csv",
            "text": out.getvalue()[offset:end],
        }

    @tool()
    async def gdrive_create_file(
        self,
        name: str,
        content: str | None = None,
        mimeType: str = "text/plain",
        parentId: str = "root",
        driveMimeType: str | None = None,
        description: str | None = None,
    ) -> dict:
        """Create a file, its content in base64. driveMimeType makes it a
        Google file, such as a Doc, of that content."""
        about = {
            "name": name,
            "mimeType": driveMimeType or mimeType,
            "parents": [parentId],
            "description": description or "",
        }
        if content is None:
            made = await self.call("POST", "/drive/v3/files", about)
            return await self.file(made["id"])
        mark = secrets.token_hex(16)
        head = (
            f"--{mark}\r\nContent-Type: application/json\r\n\r\n"
            f"{json.dumps(about)}\r\n"
            f"--{mark}\r\nContent-Type: {media_type(mimeType)}\r\n\r\n"
        )
        media = base64.b64decode(content, validate=True)
        answer = await self.request(
            "POST",
            "/upload/drive/v3/files",
            {"Content-Type": f"multipart/related; boundary={mark}"},
            params={"uploadType": "multipart", "fields": FILE},
            content=head.encode() + media + f"\r\n--{mark}--".encode(),
        )
        await self.ready()
        return self.shown(answer.json())

    @tool()
    async def gdrive_create_folder(
        self, name: str, parentId: str = "root"
    ) -> dict:
        """Create a folder."""
        return await self.gdrive_create_file(name, None, FOLDER, parentId)

    @tool()
    async def gdrive_update_file_content(
        self, fileId: str, content: str, mimeType: str | None = None
    ) -> dict:
        """Replace a file's content, given in base64."""
        answer = await self.request(
            "PATCH",
            f"/upload/drive/v3/files/{fileId}",
            {"Content-Type": media_type(mimeType)},
            params={"uploadType": "media", "fields": FILE},
            content=base64.b64decode(content, validate=True),
        )
        await self.ready()
        return self.shown(answer.json())

    @tool()
    async def gdrive_copy_file(
        self,
        fileId: str,
        name: str | None = None,
        parentId: str | None = None,
    ) -> dict:
        """Copy a file. The copy is yours and shared with no one."""
        body = {
            **({"name": name} if name else {}),
            **({"parents": [parentId]} if parentId else {}),
        }
        path = f"/drive/v3/files/{fileId}/copy"
        await self.ready()
        return self.shown(
            await self.call("POST", path, body, {"fields": FILE})
        )

    @tool()
    async def gdrive_update_file_metadata(
        self,
        fileId: str,
        name: str | None = None,
        description: str | None = None,
        starred: bool | None = None,
        trashed: bool | None = None,
        addParents: str | None = None,
        removeParents: str | None = None,
    ) -> dict:
        """Rename, describe, star, trash or restore a file, or move it
        from one folder (removeParents) to another (addParents)."""
        body = {
            "name": name,
            "description": description,
            "starred": starred,
            "trashed": trashed,
        }
        moved = {"addParents": addParents, "removeParents": removeParents}
        answer = await self.call(
            "PATCH",
            f"/drive/v3/files/{fileId}",
            {k: v for k, v in body.items() if v is not None},
            {"fields": FILE, **{k: v for k, v in moved.items() if v}},
        )
        await self.ready()
        return self.shown(answer)

    @tool()
    async def gdrive_move_file(
        self, fileId: str, newParentId: str, oldParentId: str | None = None
    ) -> dict:
        """Move a file to another folder."""
        return await self.gdrive_update_file_metadata(
            fileId, addParents=newParentId, removeParents=oldParentId
        )

    @tool()
    async def gdrive_trash_file(self, fileId: str) -> dict:
        """Move a file to the trash."""
        return await self.gdrive_update_file_metadata(fileId, trashed=True)

    @tool()
    async def gdrive_delete_file(self, fileId: str) -> dict:
        """Delete a file for good."""
        await self.request("DELETE", f"/drive/v3/files/{fileId}")
        return {"id": fileId}

    @tool()
    async def gdrive_share_file(
        self,
        fileId: str,
        emailAddress: str | None = None,
        role: str = "reader",
        type: str = "user",
        domain: str | None = None,
        sendNotificationEmail: bool | None = None,
    ) -> dict:
        """Share a file with a person (emailAddress), a domain or anyone,
        as reader, commenter, writer or owner. A person or group shared
        with gets Drive's email unless sendNotificationEmail is false."""
        if type in ("user", "group") and not emailAddress:
            raise ValueError(f"sharing with a {type} needs emailAddress")
        body = {
            "role": role,
            "type": type,
            "emailAddress": emailAddress,
            "domain": domain,
        }
        params = {"fields": "id,type,role,emailAddress,domain"}
        if sendNotificationEmail is not None:
            params["sendNotificationEmail"] = str(
                sendNotificationEmail
            ).lower()
        shared = await self.call(
            "POST",
            f"/drive/v3/files/{fileId}/permissions",
            {k: v for k, v in body.items() if v},
            params,
        )
        return {**shared, "file": await self.file(fileId)}
