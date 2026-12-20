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

from mirage.accessor.gdocs import GDocsAccessor
from mirage.core.gdocs.constants import MIME
from mirage.core.gdocs.fs.read import read as _read
from mirage.core.gdocs.fs.readdir import readdir
from mirage.core.gdocs.fs.rename import rename
from mirage.core.gdocs.fs.stat import stat
from mirage.core.gdocs.fs.unlink import unlink
from mirage.types import PathSpec, VFSName
from mirage.utils.generated.google_vocabulary import DOCS_WORDS
from mirage.utils.ranges import slice_window
from mirage.vfs.gdocs.config import GDocsConfig
from mirage.vfs.gdocs.doc_entry import make_filename
from mirage.vfs.google_app import GoogleApp, GoogleAppVFS

VFS_MD = """\
```text
{prefix}
  owned/     # docs you created
    <YYYY-MM-DD>_<title>__<doc-id>.gdoc.json
  shared/    # docs others shared with you
    <YYYY-MM-DD>_<title>__<doc-id>.gdoc.json
```

- `<YYYY-MM-DD>` is the file's `modifiedTime`, so a date glob such as
  `2026-05-*` narrows the query; `<title>` turns spaces and characters
  outside `[A-Za-z0-9_.-]` into `_`, at most 100 characters.
- `shared/` holds docs others shared; docs owned and shared out stay
  in `owned/`.
- A file is the Docs API `documents.get` response with every tab under
  `.tabs[].documentTab`, nested through `.childTabs`; there is no
  top-level `.body`. All text: `[.. | .textRun? // empty | .content] | add`.
- On a `write` path, `rm` a file to delete it from Drive, or `mv` it to a
  new `<title>` with the same folder, date and id to rename it."""


APP: GoogleApp[GDocsAccessor] = GoogleApp(
    mime=MIME,
    vocabulary=DOCS_WORDS,
    make_filename=make_filename,
    readdir=readdir,
    stat=stat,
    unlink=unlink,
    rename=rename,
)


class GDocsVFS(GoogleAppVFS[GDocsAccessor, GDocsConfig]):
    name: str = VFSName.GDOCS
    vfs_md: str = VFS_MD
    app = APP
    renderers: Mapping[str, str] = MappingProxyType({".gdoc.json": "read_doc"})

    def __init__(self, config: GDocsConfig) -> None:
        super().__init__(config, GDocsAccessor)

    async def read_doc(
        self,
        path: PathSpec,
        offset: int = 0,
        size: int | None = None,
    ) -> bytes:
        """Render a document as the JSON its ``.gdoc.json`` file holds.

        Args:
            path (PathSpec): the file.
            offset (int): the window's first byte.
            size (int | None): the window's length, None through the end.
        """
        data = await _read(self.accessor, path)
        return slice_window(data, offset, size)
