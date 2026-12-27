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

from types import SimpleNamespace
from unittest.mock import patch

import pytest

from mirage.core.gdocs.write import append_text


@pytest.mark.asyncio
async def test_append_text_posts_to_the_end_of_the_first_tab():
    manager = SimpleNamespace(config=SimpleNamespace(api_base=""))
    with patch(
        "mirage.core.gdocs.write.google_post",
        return_value={"documentId": "d1"},
    ) as post:
        assert await append_text(manager, "d1", "hello") == {
            "documentId": "d1"
        }
    post.assert_awaited_once_with(
        manager,
        "https://docs.googleapis.com/v1/documents/d1:batchUpdate",
        {
            "requests": [
                {
                    "insertText": {
                        "text": "hello",
                        "endOfSegmentLocation": {"segmentId": ""},
                    }
                }
            ]
        },
    )
