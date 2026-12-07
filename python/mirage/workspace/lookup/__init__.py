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

from typing import TYPE_CHECKING

from mirage.utils.loader import lazy_exports

if TYPE_CHECKING:
    from mirage.workspace.lookup.constants import (
        JOB_BUILTINS,
        NAMESPACE_COMMANDS,
        SHELL_NAMES,
        SLASH_KEEPS_LAST,
        UNSUPPORTED_BUILTINS,
        end_options_after_program,
        facts_of,
        line_facts,
    )
    from mirage.workspace.lookup.lookup import (
        denies_by_command,
        execs,
        is_tool,
        lookup_all,
        program,
        program_note,
        programs,
        runs_as,
        runtime_refused,
    )
    from mirage.workspace.lookup.types import (
        SHELL_CONSUMERS,
        Consumer,
        WordPolicy,
        word_policy,
    )

_EXPORTS: dict[str, tuple[str, ...]] = {
    "mirage.workspace.lookup.constants": (
        "JOB_BUILTINS",
        "NAMESPACE_COMMANDS",
        "SHELL_NAMES",
        "SLASH_KEEPS_LAST",
        "UNSUPPORTED_BUILTINS",
        "end_options_after_program",
        "facts_of",
        "line_facts",
    ),
    "mirage.workspace.lookup.lookup": (
        "denies_by_command",
        "execs",
        "is_tool",
        "lookup_all",
        "program",
        "program_note",
        "programs",
        "runs_as",
        "runtime_refused",
    ),
    "mirage.workspace.lookup.types": (
        "SHELL_CONSUMERS",
        "Consumer",
        "WordPolicy",
        "word_policy",
    ),
}

__all__ = [
    "end_options_after_program",
    "Consumer",
    "JOB_BUILTINS",
    "NAMESPACE_COMMANDS",
    "facts_of",
    "line_facts",
    "SLASH_KEEPS_LAST",
    "SHELL_CONSUMERS",
    "UNSUPPORTED_BUILTINS",
    "WordPolicy",
    "denies_by_command",
    "execs",
    "SHELL_NAMES",
    "is_tool",
    "lookup_all",
    "program",
    "program_note",
    "programs",
    "runs_as",
    "runtime_refused",
    "word_policy",
]

__getattr__ = lazy_exports(__name__, _EXPORTS)
