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

from mirage.accessor.history import HistoryAccessor
from mirage.core.history.fs.read import view_events
from mirage.core.history.render import render_bash_history
from mirage.types import FileStat, FileType, PathSpec
from mirage.utils.dates import ms_to_rfc3339
from mirage.utils.filetype import content_type_for_path


async def stat(
    accessor: HistoryAccessor,
    path: PathSpec,
) -> FileStat:
    """Stat the rendered histfile.

    Args:
        accessor (HistoryAccessor): Accessor holding the recorder.
        path (PathSpec): Virtual path; only the view file resolves.

    Returns:
        FileStat: File entry sized to the current rendering, dated by
        its last command.
    """
    events = await view_events(accessor, path)
    stamps = [e["timestamp"] for e in events if "timestamp" in e]
    return FileStat(
        name=".bash_history",
        size=len(render_bash_history(events).encode()),
        modified=ms_to_rfc3339(max(stamps)) if stamps else accessor.made.iso(),
        type=FileType.FILE,
        content=content_type_for_path(".bash_history"),
        nlink=1,
    )
