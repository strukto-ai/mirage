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

import base64
import binascii
import logging

from mcp import types

from mirage.accessor.mcp import MCPAccessor, answered
from mirage.core.mcp.fs.readdir import parts_of
from mirage.core.mcp.names import uri_of
from mirage.errors.fs import eisdir, enoent
from mirage.types import PathSpec

logger = logging.getLogger(__name__)


def _bytes_of(
    contents: types.TextResourceContents | types.BlobResourceContents,
) -> bytes:
    if isinstance(contents, types.TextResourceContents):
        return contents.text.encode()
    try:
        return base64.b64decode(contents.blob, validate=True)
    except (binascii.Error, ValueError):
        logger.debug("a resource blob is not base64; read as its text")
        return contents.blob.encode()


async def read(
    accessor: MCPAccessor, path: PathSpec, base: tuple[str, ...] = ()
) -> bytes:
    """A resource's bytes, read by the URI its path names: a text as
    UTF-8, a blob decoded, several contents one after another.

    Args:
        accessor (MCPAccessor): the mount's server.
        path (PathSpec): the file.
        base (tuple[str, ...]): the names of the mount's root.

    Raises:
        IsADirectoryError: the path is the root or a top directory.
        FileNotFoundError: the path names no URI, or the server answers
            that it has no such resource.
    """
    parts = parts_of(path, base)
    if len(parts) < 2:
        raise eisdir(path)
    uri = uri_of(parts)
    if uri is None:
        raise enoent(path)
    try:
        result = await accessor.read_resource(uri)
    except Exception as error:
        if not answered(error):
            raise
        logger.debug("the server has no resource %s: %s", uri, error)
        raise enoent(path) from None
    return b"".join(_bytes_of(contents) for contents in result.contents)
