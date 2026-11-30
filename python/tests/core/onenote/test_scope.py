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

from mirage.core.onenote.scope import detect_scope
from mirage.types import ContentType


def test_the_root_and_any_run_of_folders():
    assert detect_scope("/").kind == "root"
    assert detect_scope("/Research Desk").kind == "folder"
    assert detect_scope("/Research Desk/Archive/Q4/Close").kind == "folder"


def test_a_page_is_an_html_file_below_a_folder():
    match = detect_scope("/Research Desk/Standards/Naming__0-a!1-02.html")
    assert match.kind == "page"
    assert match.slots["page"] == "Naming"
    assert match.slots["page_id"] == "0-a!1-02"
    assert match.scope is not None
    assert match.scope.filetype is ContentType.TEXT


def test_a_page_id_holding_a_double_underscore_splits_on_the_first():
    match = detect_scope("/Falcon/Open/Open_items__0-falcon__open!1-09.html")
    assert match.slots["page"] == "Open_items"
    assert match.slots["page_id"] == "0-falcon__open!1-09"


def test_an_html_name_without_an_id_is_a_folder():
    assert detect_scope("/Research Desk/notes.html").kind == "folder"


def test_a_hidden_segment_is_invalid():
    assert detect_scope("/Research Desk/.cache").kind == "invalid"
