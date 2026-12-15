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

import asyncssh

from mirage.accessor.ssh import SSHAccessor
from mirage.core.posix.search import (
    files_containing as posix_files_containing,
)
from mirage.types import PathSpec

logger = logging.getLogger(__name__)


async def files_containing(
    accessor: SSHAccessor,
    text: str,
    under: list[PathSpec],
    ignore_case: bool,
) -> list[PathSpec] | None:
    """List candidates for ``text``, including files with UTF-16 byte order marks.

    The caller verifies each match after decoding. If the server cannot
    search every file or return NUL-delimited names, fall back to reads.

    Args:
        accessor (SSHAccessor): the mount's connection.
        text (str): the plain text.
        under (list[PathSpec]): the directories walked.
        ignore_case (bool): fold ASCII case, which is all the text needs.
    """
    try:
        return await posix_files_containing(
            accessor.run, accessor.config.root, text, under, ignore_case
        )
    except (asyncssh.Error, OSError) as exc:
        logger.debug("ssh search left to the scan: %s", exc)
        return None
