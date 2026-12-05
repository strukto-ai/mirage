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
import io
import json
import zipfile
from collections.abc import Iterator
from contextlib import AbstractContextManager

from agentenv_protocol import environment_card, tool
from mocks.google import DOC, FILE, SHEET, Google, cells, quoted
from mocks.mock import Mock
from pypdf import PdfReader

FOLDER = "application/vnd.google-apps.folder"
PDF = "application/pdf"
# What a file of Google's own kinds is read as.
EXPORTS = {DOC: "text/markdown", SHEET: "text/csv"}


def text_of(file: bytes, kind: str) -> str | None:
    """A file's text, None for one that holds none.

    Args:
        file (bytes): its bytes.
        kind (str): its MIME type.
    """
    if kind == PDF:
        pages = PdfReader(io.BytesIO(file)).pages
        return "\n".join(page.extract_text() for page in pages)
    if kind.startswith("text/") or kind == "application/json":
        return file.decode(errors="replace")
    return None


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


@environment_card(name="gdrive")
class GDrive(Google):
    """The company's Google Drive."""

    name = "gdrive"

    @classmethod
    def running(cls) -> AbstractContextManager[Mock]:
        """The mock that Docs and Sheets use too."""
        return Mock.spawn("gws", {})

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
        """Find files by the words of their name (query) or their text
        (fullText), by type, folder, owner or time, or by a Drive query
        (q). Trashed files are left out unless includeTrashed, or q, asks
        for them."""
        asked = {
            "name contains": query,
            "fullText contains": fullText,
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
        return await self.files(clauses, pageSize, pageToken, orderBy)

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
        kind = (await self.file(fileId))["mimeType"]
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
        end = None if length is None else offset + length
        shown = "text/plain" if kind == PDF else kind
        return {"mimeType": shown, "text": text[offset:end]}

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
        description: str | None = None,
    ) -> dict:
        """Create a file, its content in base64."""
        made = await self.call(
            "POST",
            "/drive/v3/files",
            {
                "name": name,
                "mimeType": mimeType,
                "parents": [parentId],
                "description": description or "",
            },
        )
        if content is None:
            return await self.file(made["id"])
        return await self.gdrive_update_file_content(
            made["id"], content, mimeType
        )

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
            {"Content-Type": mimeType or "application/octet-stream"},
            params={"uploadType": "media", "fields": FILE},
            content=base64.b64decode(content, validate=True),
        )
        return answer.json()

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
        return await self.call("POST", path, body, {"fields": FILE})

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
        return await self.call(
            "PATCH",
            f"/drive/v3/files/{fileId}",
            {k: v for k, v in body.items() if v is not None},
            {"fields": FILE, **{k: v for k, v in moved.items() if v}},
        )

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
        as reader, commenter, writer or owner. No email is sent."""
        body = {
            "role": role,
            "type": type,
            "emailAddress": emailAddress,
            "domain": domain,
        }
        shared = await self.call(
            "POST",
            f"/drive/v3/files/{fileId}/permissions",
            {k: v for k, v in body.items() if v},
            {"fields": "id,type,role,emailAddress,domain"},
        )
        return {**shared, "file": await self.file(fileId)}
