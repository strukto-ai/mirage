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

from collections.abc import AsyncIterator, Mapping

from mirage.core.hf_buckets.client import HfBucketsClient
from mirage.core.hf_buckets.fs.read import is_missing
from mirage.core.hf_buckets.hub import read_token, resolve_url
from mirage.core.hf_hub.constants import REFUSED_STATUSES
from mirage.core.hf_hub.errors import HfHubError
from mirage.core.hf_hub.lookup import refusals_denied
from mirage.core.hf_hub.transport import hub_stream
from mirage.errors.fs import eisdir, enoent
from mirage.observe.context import record_stream
from mirage.types import PathSpec


async def read_stream(
    client: HfBucketsClient,
    path: PathSpec,
    chunk_size: int = 8192,
) -> AsyncIterator[bytes]:
    """Stream a bucket file from the Hub, stamped with its ETag.

    Args:
        client (HfBucketsClient): bucket client.
        path (PathSpec): the file to read.
        chunk_size (int): bytes per yielded chunk.

    Yields:
        bytes: the next chunk of content.
    """
    rel = path.mount_path
    if not rel.strip("/"):
        raise eisdir(path)
    rec = record_stream("read", path.virtual, client.VFS_NAME)

    def stamp(headers: Mapping[str, str]) -> None:
        if rec is not None:
            rec.fingerprint = read_token(headers.get("etag", ""))

    try:
        with refusals_denied(path, REFUSED_STATUSES):
            async for chunk in hub_stream(
                client.account,
                resolve_url(client, rel),
                chunk_size,
                on_response=stamp,
            ):
                if rec is not None:
                    rec.bytes += len(chunk)
                yield chunk
    except HfHubError as exc:
        if is_missing(exc):
            raise enoent(path) from exc
        raise
    if rec is not None:
        rec.complete = True
