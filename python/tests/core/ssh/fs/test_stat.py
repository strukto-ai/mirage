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

import asyncssh
import pytest

from mirage.core.ssh.fs.stat import attrs_to_file_stat
from mirage.types import FileType
from mirage.utils.dates import wall_ns


@pytest.mark.parametrize(
    ("wire", "mode", "kind"),
    [
        (asyncssh.FILEXFER_TYPE_FIFO, 0o640, FileType.FIFO),
        (asyncssh.FILEXFER_TYPE_CHAR_DEVICE, 0o666, FileType.CHAR_DEVICE),
        (asyncssh.FILEXFER_TYPE_UNKNOWN, 0o060660, FileType.BLOCK_DEVICE),
        (asyncssh.FILEXFER_TYPE_SOCKET, 0o755, FileType.SOCKET),
    ],
)
def test_special_entries_keep_their_kind(wire, mode, kind):
    row = attrs_to_file_stat(
        "entry", asyncssh.SFTPAttrs(type=wire, permissions=mode), wall_ns()
    )
    assert row.type == kind
    assert row.content is None
