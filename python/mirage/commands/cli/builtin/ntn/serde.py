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
from mirage.shell.bytes import lossy_text


def serde_message(text: str) -> str | None:
    """serde_json's own parse error, or None for a valid document.

    Args:
        text (str): the candidate JSON document.
    """
    stream = open_stream("json_validate", {})
    stream.feed(lossy_text(text).encode())
    return stream.finish().decode() or None
