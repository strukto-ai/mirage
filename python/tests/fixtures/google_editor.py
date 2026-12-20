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

from collections.abc import Awaitable, Callable
from dataclasses import dataclass

import pytest

from mirage.accessor.gdocs import GDocsAccessor
from mirage.accessor.google_api import GoogleApiAccessor
from mirage.accessor.gsheets import GSheetsAccessor
from mirage.accessor.gslides import GSlidesAccessor
from mirage.core.gdocs.fs.read import read as gdocs_read
from mirage.core.gdocs.fs.stat import stat as stat_doc
from mirage.core.gsheets.fs.read import read as gsheets_read
from mirage.core.gsheets.fs.stat import stat as stat_sheet
from mirage.core.gslides.fs.read import read as gslides_read
from mirage.core.gslides.fs.stat import stat as stat_deck
from mirage.core.hierarchy.scope import DetectFn, ScopeMatch
from mirage.types import FileStat, PathSpec
from mirage.utils.clock import Clock
from mirage.utils.key_prefix import mount_key
from mirage.vfs.base import BaseVFS
from mirage.vfs.gdocs import GDocsVFS
from mirage.vfs.gsheets import GSheetsVFS
from mirage.vfs.gslides import GSlidesVFS
from tests.fixtures.google_account import FILES, GoogleAccount
from tests.fixtures.mounted import Mounted
from tests.fixtures.vfs_io import vfs_over


@dataclass(frozen=True)
class Editor:
    prefix: str
    mime: str
    suffix: str
    json_id: str
    accessor_type: type[GDocsAccessor | GSheetsAccessor | GSlidesAccessor]
    vfs: type[BaseVFS]
    read_op: str
    read: Callable[[GoogleApiAccessor, PathSpec], Awaitable[bytes]]
    stat: Callable[[GoogleApiAccessor, PathSpec], Awaitable[FileStat]]

    def accessor(
        self, account: GoogleAccount, clock: Clock | None = None
    ) -> GoogleApiAccessor:
        manager = account.token_manager(clock)
        return self.accessor_type(config=manager.config, token_manager=manager)

    def mounted(self, account: GoogleAccount) -> Mounted:
        return Mounted(self.vfs, self.accessor(account), self.prefix)

    def driver(
        self, account: GoogleAccount, clock: Clock | None = None
    ) -> BaseVFS:
        return vfs_over(self.vfs, self.accessor(account, clock))

    def spec(self, virtual: str, pattern: str | None = None) -> PathSpec:
        return PathSpec(
            vfs_path=mount_key(virtual, self.prefix),
            virtual=virtual,
            directory=virtual.rsplit("/", 1)[0] if pattern else virtual,
            pattern=pattern,
        )

    async def make(self, account: GoogleAccount, name: str, stamp: str) -> str:
        file_id = await account.create(name, self.mime)
        await account.patch(file_id, modifiedTime=stamp)
        return file_id

    async def answer_listing(
        self, account: GoogleAccount, **fields_by_id
    ) -> None:
        listing = await account.run.call(
            "GET",
            FILES,
            params={"q": f"mimeType = '{self.mime}'", "fields": "*"},
        )
        files = [
            {**row, **fields_by_id.get(row["id"], {})}
            for row in listing["files"]
        ]
        await account.run.answer_next(
            "GET", FILES, 200, {**listing, "files": files}
        )


GDOCS = Editor(
    "/gdocs",
    "application/vnd.google-apps.document",
    ".gdoc.json",
    "documentId",
    GDocsAccessor,
    GDocsVFS,
    "read_doc",
    gdocs_read,
    stat_doc,
)
GSHEETS = Editor(
    "/gsheets",
    "application/vnd.google-apps.spreadsheet",
    ".gsheet.json",
    "spreadsheetId",
    GSheetsAccessor,
    GSheetsVFS,
    "read_sheet",
    gsheets_read,
    stat_sheet,
)
GSLIDES = Editor(
    "/gslides",
    "application/vnd.google-apps.presentation",
    ".gslide.json",
    "presentationId",
    GSlidesAccessor,
    GSlidesVFS,
    "read_deck",
    gslides_read,
    stat_deck,
)


EDITOR_CASES = pytest.mark.parametrize(
    "editor", [GDOCS, GSHEETS, GSLIDES], ids=["gdocs", "gsheets", "gslides"]
)


@dataclass(frozen=True)
class ScopeChecks:
    detect: DetectFn
    suffix: str

    def _classify(self, path: str) -> ScopeMatch:
        return self.detect(
            PathSpec(virtual=path, directory=path, vfs_path=path.strip("/"))
        )

    def root(self):
        assert self._classify("/").kind == "root"

    def corpus_dirs(self):
        for name in ("owned", "shared"):
            match = self._classify(f"/{name}")
            assert match.kind == "corpus"
            assert match.slots == {"corpus": name}

    def file_splits_label_and_id(self):
        match = self._classify(f"/owned/2024-01-05_Notes__abc12{self.suffix}")
        assert match.kind == "file"
        assert match.slots == {
            "corpus": "owned",
            "name": "2024-01-05_Notes",
            "file_id": "abc12",
        }

    def shared_file_matches_too(self):
        match = self._classify(f"/shared/Plan__xyz{self.suffix}")
        assert match.kind == "file"
        assert match.slots["file_id"] == "xyz"

    def invalid_shapes(self):
        for path in (
            "/bogus",
            f"/bogus/File__id{self.suffix}",
            f"/owned/plain{self.suffix}",
            "/owned/File__id.wrong.json",
            f"/owned/File__id{self.suffix}/deep",
        ):
            assert self._classify(path).kind == "invalid"
