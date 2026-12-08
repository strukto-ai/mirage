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

"""The shared MSYNC1 corpus, kept as text and assembled at test time.

Each case in ``sync_archive/cases.json`` lists the parts its archive is
made of, in order:

- a string is its UTF-8 bytes;
- ``{"frame": text}`` is a record header: a u32 big-endian length, then
  the text as UTF-8. With ``count`` and ``width`` it repeats ``count``
  times, ``{index}`` replaced by the zero-padded index;
- ``{"hex": digits}`` is raw bytes;
- ``{"repeat": digits, "count": n}`` is raw bytes repeated ``n`` times.

Assembly only concatenates, so it never re-encodes JSON, and each case's
``sha256`` pins the exact bytes on every host.
"""

import hashlib
import json
from pathlib import Path

CASES: list[dict] = json.loads(
    (Path(__file__).with_name("sync_archive") / "cases.json").read_bytes()
)


def assemble(parts: list) -> bytes:
    out = bytearray()
    for part in parts:
        if isinstance(part, str):
            out += part.encode()
        elif "hex" in part:
            out += bytes.fromhex(part["hex"])
        elif "repeat" in part:
            out += bytes.fromhex(part["repeat"]) * part["count"]
        else:
            count = part.get("count")
            for index in range(count or 1):
                text = part["frame"]
                if count:
                    text = text.replace(
                        "{index}", str(index).zfill(part["width"])
                    )
                raw = text.encode()
                out += len(raw).to_bytes(4, "big") + raw
    return bytes(out)


def corpus_archive(name: str) -> bytes:
    (case,) = (case for case in CASES if case["name"] == name)
    packed = assemble(case["parts"])
    assert hashlib.sha256(packed).hexdigest() == case["sha256"], name
    return packed
