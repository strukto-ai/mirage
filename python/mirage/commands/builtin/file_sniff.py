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

from mirage.rs.stream import open_stream
from mirage.shell.bytes import byte_view, decode_text
from mirage.types import FileType


def format_file_result(
    path: str,
    result: FileType | str,
    brief: bool,
    mime: bool,
) -> str:
    """Render one ``file`` output line for an answer known without
    reading the file.

    Args:
        path (str): operand as typed, omitted under -b.
        result (FileType | str): a directory, ``empty``, or a ready
            description such as a link's.
        brief (bool): -b, drop the filename column.
        mime (bool): -i, the MIME spelling a directory and an empty file
            have; any other answer is said the same either way.
    """
    key = result.value if isinstance(result, FileType) else str(result)
    desc = (
        decode_text(
            open_stream(
                "file", {"kind": byte_view(key), "mime": True}
            ).finish()
        )
        if mime
        else key
    )
    if brief:
        return desc
    return f"{path}: {desc}"


def describe_file(
    header: bytes, size: int | None, tail: bytes | None, mime: bool
) -> str:
    """What ``file`` says of a regular file from its first bytes.

    Args:
        header (bytes): the file's first bytes, as many as
            ``FILE_HEADER_BYTES``.
        size (int | None): the file's length, when known.
        tail (bytes | None): its last bytes, for a file longer than
            ``header``.
        mime (bool): -i, the MIME type and charset instead.
    """
    stream = open_stream(
        "file",
        {
            "mime": mime,
            "size": size,
            "tail": None if tail is None else byte_view(tail),
        },
    )
    stream.feed(header)
    return decode_text(stream.finish())
