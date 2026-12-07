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

from base64 import b64decode
from urllib.parse import urlparse

import anyio
import httpx
from agentenv_protocol import FilePart


async def content(part: FilePart) -> bytes:
    """The bytes of a file part, which are inline or at a URI: a path on
    this host or an http(s) URL.

    Args:
        part (FilePart): the part agent-env hands over.
    """
    inline = getattr(part.file, "bytes", None)
    if inline is not None:
        return b64decode(inline)
    url = urlparse(part.file.uri)
    if url.scheme not in ("http", "https"):
        return await anyio.Path(url.path).read_bytes()
    async with httpx.AsyncClient() as http:
        response = await http.get(part.file.uri)
    response.raise_for_status()
    return response.content
