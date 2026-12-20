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

from mirage.core.hf_hub.paginate import next_cursor


def test_next_cursor_reads_the_link_header():
    assert (
        next_cursor({"link": '<https://h/next>; rel="next"'})
        == "https://h/next"
    )


def test_next_cursor_is_empty_on_the_last_page():
    assert next_cursor({}) == ""
    assert next_cursor({"link": '<https://h/prev>; rel="prev"'}) == ""
