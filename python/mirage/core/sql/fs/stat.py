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

from mirage.accessor.sql import SqlAccessor
from mirage.core.sql.inode import inode_stat, subdir_counts, sync_attrs
from mirage.core.sql.path import found, walk
from mirage.types import FileStat, MetadataFields, PathSpec


async def stat(
    accessor: SqlAccessor,
    path: PathSpec,
    metadata_fields: MetadataFields = MetadataFields.ALL,
) -> FileStat:
    w = await walk(accessor, path)
    node = found(w, path)
    subdirs = None
    if metadata_fields & MetadataFields.NLINK:
        counts = await subdir_counts(accessor, [node])
        subdirs = counts.get(node.ino, 0)
    attrs = await sync_attrs(accessor, [node])
    return inode_stat(w.p, node, subdirs, attrs.get(node.ino))
