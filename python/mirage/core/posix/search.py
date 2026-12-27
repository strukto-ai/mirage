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

import logging

from mirage.core.posix.constants import GREP
from mirage.core.posix.types import RunFn
from mirage.core.posix.utils import join_root
from mirage.types import PathSpec
from mirage.utils.key_prefix import mounted_path
from mirage.utils.quote import single_quote

logger = logging.getLogger(__name__)


async def files_containing(
    run: RunFn,
    root: str,
    text: str,
    under: PathSpec,
    ignore_case: bool,
) -> list[PathSpec] | None:
    """List candidates for ``text``, including files with UTF-16 byte order marks.

    The caller verifies each match after decoding. If the server cannot
    search every file or return NUL-delimited names, fall back to reads.

    Args:
        run (RunFn): runs a line where the files are.
        root (str): the path there the mount is rooted at.
        text (str): the plain text.
        under (PathSpec): the directory walked.
        ignore_case (bool): fold ASCII case, which is all the text needs.
    """
    scope = single_quote(join_root(root, under.mount_path))
    flag = " -i" if ignore_case else ""
    status, out, err = await run(
        f"{GREP}{flag} -e {single_quote(text)} -- {scope}"
    )
    if status not in (0, 1) or err or (out and not out.endswith(b"\0")):
        return None
    base = root.rstrip("/")
    hits: list[PathSpec] = []
    for raw in out.split(b"\0")[:-1]:
        try:
            name = raw.decode()
        except UnicodeDecodeError as exc:
            logger.debug("grep names unread: %s", exc)
            return None
        if not name.startswith(base + "/"):
            return None
        hits.append(mounted_path(under, name[len(base) :]))
    return hits
