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

from mirage.core.machine.utils import leaf, number_word
from tests.fixtures.machine_files import spec


def test_leaf_names_the_last_part_and_the_root():
    assert leaf(spec("/d/x.txt")) == "x.txt"
    assert leaf(spec("")) == "/"


def test_number_word_writes_a_number():
    assert number_word(0) == "0"
    assert number_word(4096) == "4096"
    assert number_word(-3) == "-3"


@pytest.mark.parametrize("value", ["5", "5; touch /tmp/owned", None])
def test_number_word_refuses_what_is_not_a_number(value):
    with pytest.raises(TypeError):
        number_word(value)
