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

from mirage.utils.path import gnu_dirname
from mirage.workspace.files import Files


async def ensure_parents(vfs: Files, path: str) -> None:
    """Create the directories a new file needs, parents first.

    Args:
        vfs (Files): ``ws.vfs`` to create them through.
        path (str): Virtual path of the file about to be written.
    """
    parent = gnu_dirname(path)
    if parent in ("/", "", "."):
        return
    if await vfs.exists(parent):
        return
    await ensure_parents(vfs, parent)
    try:
        await vfs.mkdir(parent)
    except OSError:
        if not await vfs.exists(parent):
            raise
