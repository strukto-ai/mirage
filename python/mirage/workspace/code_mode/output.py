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

import codecs

_MAX_BYTES = 1024 * 1024
_DEFAULT_TOKENS = 10_000


class CellOutput:
    """Drain even when the model is away. Bound the retained UTF-8 prefix
    independently of the budget on the next observation.
    """

    def __init__(self) -> None:
        self._data = bytearray()
        self.size = 0
        self._decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self.warnings: list[str] = []

    def append(self, data: bytes) -> None:
        if self.size == len(self._data):
            self._data.extend(data[: _MAX_BYTES - self.size])
        self.size += len(data)

    def take(
        self,
        max_tokens: int | None,
        *,
        final: bool,
        boundary: int | None = None,
    ) -> str:
        tokens = _DEFAULT_TOKENS if max_tokens is None else max_tokens
        end = self.size if boundary is None else min(self.size, boundary)
        length = min(len(self._data), end, tokens * 4)
        lost = end - length
        text = self._decoder.decode(
            self._data[:length], final=final and not lost
        )
        del self._data[:end]
        self.size -= end
        if lost:
            lost += len(self._decoder.getstate()[0])
            self._decoder.reset()
            text += f"\n[Code Mode output truncated, {lost} bytes omitted]\n"
        for warning in self.warnings:
            if warning not in text:
                text += (
                    ("\n" if text and not text.endswith("\n") else "")
                    + warning
                    + "\n"
                )
        self.warnings.clear()
        return text
