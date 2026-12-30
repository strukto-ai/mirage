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

from mirage.commands.builtin.utils.constants import STDIN_OPERAND
from mirage.types import PathSpec
from mirage.workspace.mount.command_line import named_by, stdin_operands


@pytest.mark.parametrize(
    ("name", "leading"), [("cat", 3), ("split", 1), ("ls", 0)]
)
def test_a_dash_names_standard_input_only_where_the_command_reads_it(
    name, leading
):
    assert stdin_operands(name, 3) == leading


def test_a_lines_options_name_their_files_but_not_standard_input():
    named = PathSpec.from_str_path("/data/patterns")
    flags = {"file": [named, STDIN_OPERAND], "output": named, "count": "3"}
    assert named_by(flags) == [named, named]
