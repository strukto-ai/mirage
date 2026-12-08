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

from agentenv_protocol import environment_card, tool
from mocks.google import DOC, Google, quoted


@environment_card(name="gdocs")
class GDocs(Google):
    """The company's Google Docs."""

    name = "gdocs"
    table = "docs_documents"

    @staticmethod
    def fixture(data: dict) -> dict:
        """The documents' text, each under its Drive file's ID.

        Args:
            data (dict): the data as the benchmark publishes it.
        """
        docs = data.get("docs_documents", [])
        return {
            "docs": [
                {"id": doc["drive_file_id"], "title": doc["title"]}
                for doc in docs
            ],
            "docTabs": [
                {
                    "documentId": doc["drive_file_id"],
                    "tabId": "t.0",
                    "title": "Tab 1",
                    "text": doc["body_text"].rstrip("\n") + "\n",
                }
                for doc in docs
            ],
        }

    @tool()
    async def gdocs_search_documents(
        self,
        query: str = "",
        fullText: str | None = None,
        pageSize: int = 25,
        pageToken: str | None = None,
    ) -> dict:
        """Find documents by the words of their title (query) or their
        text (fullText), the last changed first."""
        asked = {
            "mimeType =": DOC,
            "name contains": query,
            "fullText contains": fullText,
        }
        clauses = [f"{k} {quoted(v)}" for k, v in asked.items() if v]
        page = await self.files(
            [*clauses, "trashed = false"], pageSize, pageToken
        )
        found = [self.entry(file, "documentId") for file in page["files"]]
        return {
            "documents": found,
            "totalResults": page["totalCount"],
            "nextPageToken": page["nextPageToken"],
        }

    @tool()
    async def gdocs_get_document(
        self,
        documentId: str,
        fields: str | None = None,
        includeTabsContent: bool = False,
    ) -> dict:
        """Read a document's structure. fields names the parts to
        answer."""
        params = {
            "includeTabsContent": str(includeTabsContent).lower(),
            **({"fields": fields} if fields else {}),
        }
        path = f"/v1/documents/{documentId}"
        return await self.call("GET", path, params=params)

    @tool()
    async def gdocs_get_document_text(self, documentId: str) -> dict:
        """Read a document as plain text."""
        file = await self.file(documentId)
        document = await self.call("GET", f"/v1/documents/{documentId}")
        text = await self.request(
            "GET",
            f"/drive/v3/files/{documentId}/export",
            params={"mimeType": "text/plain"},
        )
        entry = self.entry(file, "documentId")
        return {
            "documentId": documentId,
            "title": entry["title"],
            "name": file["name"],
            "revisionId": document.get("revisionId"),
            "createdTime": entry["createdTime"],
            "modifiedTime": entry["modifiedTime"],
            "text": text.content.decode(),
        }

    @tool()
    async def gdocs_create_document(
        self, title: str = "Untitled document", bodyText: str = ""
    ) -> dict:
        """Create a document, holding a text if one is given: both, or
        neither when the text is refused."""
        made = await self.call("POST", "/v1/documents", {"title": title})
        if bodyText:
            start = {"text": bodyText, "location": {"index": 1}}
            try:
                await self.gdocs_batch_update(
                    made["documentId"], [{"insertText": start}]
                )
            except ValueError:
                path = f"/drive/v3/files/{made['documentId']}"
                await self.request("DELETE", path)
                raise
        return self.entry(await self.file(made["documentId"]), "documentId")

    @tool()
    async def gdocs_batch_update(
        self,
        documentId: str,
        requests: list[dict],
        writeControl: dict | None = None,
    ) -> dict:
        """Change a document by the Docs API's own requests, in order: all
        of them, or none when one is invalid."""
        body = {
            "requests": requests,
            **({"writeControl": writeControl} if writeControl else {}),
        }
        path = f"/v1/documents/{documentId}:batchUpdate"
        return await self.call("POST", path, body)

    @tool()
    async def gdocs_delete_document(self, documentId: str) -> dict:
        """Delete a document for good."""
        await self.request("DELETE", f"/drive/v3/files/{documentId}")
        return {"documentId": documentId}
