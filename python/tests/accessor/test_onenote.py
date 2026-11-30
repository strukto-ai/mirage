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

import pytest
from pydantic import ValidationError

from mirage.accessor.onenote import OneNoteAccessor, OneNoteConfig


def test_a_blank_user_id_reads_the_signed_in_account():
    assert OneNoteConfig(access_token="t", user_id="  ").user_id is None
    assert OneNoteConfig(access_token="t", user_id=" ann ").user_id == "ann"


def test_an_unknown_field_is_refused():
    with pytest.raises(ValidationError):
        OneNoteConfig(access_token="t", max_messages=5)


def test_the_accessor_keeps_its_config():
    config = OneNoteConfig(access_token="t", timeout=7)
    assert OneNoteAccessor(config).config is config
