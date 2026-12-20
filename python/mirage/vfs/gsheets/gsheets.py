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

from collections.abc import Mapping
from types import MappingProxyType

from mirage.accessor.gsheets import GSheetsAccessor
from mirage.core.gsheets.constants import MIME
from mirage.core.gsheets.fs.read import read as _read
from mirage.core.gsheets.fs.readdir import readdir
from mirage.core.gsheets.fs.rename import rename
from mirage.core.gsheets.fs.stat import stat
from mirage.core.gsheets.fs.unlink import unlink
from mirage.types import PathSpec, VFSName
from mirage.utils.generated.google_vocabulary import SHEETS_WORDS
from mirage.utils.ranges import slice_window
from mirage.vfs.google_app import GoogleApp, GoogleAppVFS
from mirage.vfs.gsheets.config import GSheetsConfig
from mirage.vfs.gsheets.sheet_entry import make_filename

VFS_MD = """\
```text
{prefix}
  owned/     # sheets you created
    <YYYY-MM-DD>_<title>__<spreadsheet-id>.gsheet.json
  shared/    # sheets others shared with you
    <YYYY-MM-DD>_<title>__<spreadsheet-id>.gsheet.json
```

- `<YYYY-MM-DD>` is the file's `modifiedTime`, so a date glob such as
  `2026-05-*` narrows the query; `<title>` turns spaces and characters
  outside `[A-Za-z0-9_.-]` into `_`, at most 100 characters.
- `shared/` holds sheets others shared; sheets owned and shared out stay
  in `owned/`.
- A file is the Sheets API `spreadsheets.get` response with cell data.
  Tab names: `.sheets[].properties.title`; first tab's cells:
  `.sheets[0].data[0].rowData[]?.values[]?.formattedValue`.
- On a `write` path, `rm` a file to delete it from Drive, or `mv` it to a
  new `<title>` with the same folder, date and id to rename it."""


APP: GoogleApp[GSheetsAccessor] = GoogleApp(
    mime=MIME,
    vocabulary=SHEETS_WORDS,
    make_filename=make_filename,
    readdir=readdir,
    stat=stat,
    unlink=unlink,
    rename=rename,
)


class GSheetsVFS(GoogleAppVFS[GSheetsAccessor, GSheetsConfig]):
    name: str = VFSName.GSHEETS
    vfs_md: str = VFS_MD
    app = APP
    renderers: Mapping[str, str] = MappingProxyType(
        {".gsheet.json": "read_sheet"}
    )

    def __init__(self, config: GSheetsConfig) -> None:
        super().__init__(config, GSheetsAccessor)

    async def read_sheet(
        self,
        path: PathSpec,
        offset: int = 0,
        size: int | None = None,
    ) -> bytes:
        """Render a spreadsheet as the JSON its ``.gsheet.json`` file holds.

        Args:
            path (PathSpec): the file.
            offset (int): the window's first byte.
            size (int | None): the window's length, None through the end.
        """
        data = await _read(self.accessor, path)
        return slice_window(data, offset, size)
