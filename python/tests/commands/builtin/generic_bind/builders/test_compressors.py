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

from mirage.commands.builtin.generic_bind.builders.compressors import BUILDERS
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import FlagValue
from mirage.types import LineFacts, PathSpec


def test_each_program_is_bound():
    assert {b.name for b in BUILDERS} == {
        "xz",
        "unxz",
        "xzcat",
        "lzma",
        "unlzma",
        "lzcat",
        "bzip2",
        "bunzip2",
        "bzcat",
    }


@pytest.mark.parametrize(
    "name,flags,writes",
    [
        ("xz", {"list": True}, False),
        ("xz", {"compress": True, "list": True}, False),
        ("xz", {"list": True, "compress": True}, True),
        ("unxz", {"test": True}, False),
        ("xz", {"list": True, "stdout": True}, False),
        ("bzip2", {"test": True}, False),
        ("bzip2", {}, True),
    ],
)
def test_a_line_writes_unless_the_mode_typed_last_only_reads(
    name: str, flags: dict[str, FlagValue], writes: bool
):
    builder = next(b for b in BUILDERS if b.name == name)
    assert not isinstance(builder.facts, LineFacts)
    fl = FlagView(flags, spec=SPECS[name])
    operands = [PathSpec.from_str_path("/d/f.xz")]
    assert builder.facts(fl, operands).writes is writes
