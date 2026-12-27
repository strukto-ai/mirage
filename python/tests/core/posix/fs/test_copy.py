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

from mirage.core.posix.fs.copy import copy_tree_command


def test_copy_tree_command_quotes_both_names_and_says_it_is_done():
    assert copy_tree_command("/srv/a b", "/srv/it's") == (
        "env LC_ALL=C cp -RL -- '/srv/a b' '/srv/it'\\''s' && echo copied"
    )
