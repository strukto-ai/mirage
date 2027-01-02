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

from mirage.core.s3.types import S3Provider
from mirage.types import VFSName
from mirage.vfs.r2.config import R2Config
from mirage.vfs.s3_alias import S3AliasVFS


class R2VFS(S3AliasVFS):
    name: str = VFSName.R2
    provider = S3Provider(
        conditional_parts=True, equal_parts=True, md5_etag=True
    )

    def __init__(self, config: R2Config) -> None:
        super().__init__(config)
