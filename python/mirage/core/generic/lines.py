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

NEWLINE = b"\n"


def leading_lines(data: bytes, n: int, whole: bool) -> bytes | None:
    """The first ``n`` lines of ``data``, newlines kept, or None if
    ``data`` ends before them.

    Args:
        data (bytes): the start of a file.
        n (int): how many lines.
        whole (bool): ``data`` is the whole file, so a last line without
            a newline still counts.
    """
    end = 0
    for _ in range(n):
        found = data.find(NEWLINE, end)
        if found < 0:
            return data if whole else None
        end = found + 1
    return data[:end]


def trailing_lines(data: bytes, n: int, whole: bool) -> bytes | None:
    """The last ``n`` lines of ``data``, newlines kept, or None if they
    start before ``data``. A last line without a newline counts.

    Args:
        data (bytes): the end of a file.
        n (int): how many lines.
        whole (bool): ``data`` is the whole file.
    """
    if n == 0:
        return b""
    start = len(data) - 1 if data.endswith(NEWLINE) else len(data)
    for _ in range(n):
        found = data.rfind(NEWLINE, 0, start)
        if found < 0:
            return data if whole else None
        start = found
    return data[start + 1 :]
