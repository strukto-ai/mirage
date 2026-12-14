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

from mirage.runtime.stored import StoredValues


def test_a_stored_value_comes_back_as_a_copy_and_a_missing_one_as_none():
    stored = StoredValues()
    rows = [{"id": 1}]
    stored.store("rows", rows)
    rows.append({"id": 2})
    loaded = stored.load("rows")
    assert loaded == [{"id": 1}]
    assert isinstance(loaded, list)
    loaded.clear()
    assert stored.load("rows") == [{"id": 1}]
    assert stored.load("none") is None
    assert stored.has("rows") and not stored.has("none")


def test_a_key_must_be_a_string_and_a_value_one_json_carries():
    stored = StoredValues()
    with pytest.raises(TypeError, match="^store key must be a string$"):
        stored.store(1, "x")
    with pytest.raises(TypeError, match="^load key must be a string$"):
        stored.load(None)
    with pytest.raises(TypeError, match="Only plain serializable objects"):
        stored.store("nan", float("nan"))


def test_a_key_that_is_not_a_string_is_refused_at_any_depth():
    stored = StoredValues()
    for value in ({1: "a"}, {"rows": [{None: 1}]}, {"a": {(1, 2): "b"}}):
        with pytest.raises(TypeError, match="Only plain serializable objects"):
            stored.store("k", value)
    assert not stored.has("k")


def test_the_bytes_counted_are_those_json_stringify_writes():
    stored = StoredValues(room=12)
    stored.store("a", [1, 2, 3, 4])
    with pytest.raises(ValueError, match="would pass 12 bytes"):
        stored.store("a", [1, 2, 3, 4, 5])
    stored.store("a", {"k": 1.0})
    assert stored.load("a") == {"k": 1}
    stored.store("a", "\ud800")
    assert stored.load("a") == "\ud800"


def test_the_keys_and_values_hold_no_more_than_their_room():
    stored = StoredValues(room=18)
    stored.store("a", "12345678")
    with pytest.raises(ValueError, match="would pass 18 bytes"):
        stored.store("b", "x")
    stored.store("a", "123")
    stored.store("b", "1234")
    assert (stored.load("a"), stored.load("b")) == ("123", "1234")


def test_a_key_counts_as_json_stringify_writes_it():
    stored = StoredValues(room=10)
    stored.store("kkkkkkk", 0)
    with pytest.raises(ValueError, match="would pass 10 bytes"):
        stored.store("k", 0)
    stored.store("kkkkkkk", 1)
    assert stored.load("kkkkkkk") == 1
    escaped = StoredValues(room=9)
    escaped.store("\ud800", 0)
    assert escaped.load("\ud800") == 0
