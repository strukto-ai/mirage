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


from mirage.types import VFSName
from mirage.vfs.s3.config import S3Config


def s3_storage_location(config: S3Config) -> str:
    """Identify the object namespace shared by S3-compatible mounts.

    The endpoint and bucket identify a store across provider aliases.
    A path-like prefix lets copy and move recognize the same object
    through nested mounts.

    Args:
        config (S3Config): the mount's S3 configuration.
    """
    prefix = (config.key_prefix or "").strip("/")
    base = f"{VFSName.S3}:{config.endpoint_url or 'aws'}:{config.bucket}"
    return f"{base}/{prefix}" if prefix else base
