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

import re

from mirage.core.history.constants import HISTORY_PREFIX
from mirage.shell.constants import BIN_PREFIX

# Mirage's own views of its programs and its history: paths, as they are
# on any machine, and no filesystem for ``df`` or ``mount`` to list.
UNLISTED_MOUNTS = frozenset({BIN_PREFIX + "/", HISTORY_PREFIX + "/"})

IDENTIFIER_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
# A number as bash's builtins read one: strtoimax's leading whitespace
# and sign, then the trailing blanks bash skips itself.
COUNT_WORD_RE = re.compile(r"[ \t\n\v\f\r]*[+-]?[0-9]+[ \t]*")

# An assignment target with an optional subscript (`name` or `name[sub]`).
# A subscript must be non-empty: bash rejects `a[]` as an invalid
# identifier, while `a[ ]` is a valid arithmetic 0.
TARGET_RE = re.compile(r"([A-Za-z_][A-Za-z0-9_]*)(?:\[(.+)\])?\Z")

# The largest PID operand kill and ps read as a number: the bound both hosts
# hold exactly (bash's own is intmax_t).
MAX_PID_OPERAND = 2**53 - 1

# The sizes the reference find and xargs (findutils 4.10) report with
# --show-limits on Linux with an 8 MiB stack: exec takes 2 MiB of
# arguments and environment, 2 KiB of which xargs and find leave unused,
# and a command line holds 128 KiB unless xargs -s says otherwise.
EXEC_BYTES = 2097152
UNUSED_BYTES = 2048
STANDARD_WIDTH = 131072

AMBIGUOUS_SPEC = "ambiguous job spec"

# The header of the column that says which machine a row is about.
MACHINE_HEADER = "MACHINE"
