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

from mirage.policy.types import (
    AdmissionRules,
    CommandNode,
    Outcome,
    RuleLeaf,
    ScopedTree,
)
from mirage.shell.variable import ShellVar, VarAttr

# The profile a session is created from when none is named and the
# workspace defines one of this name.
DEFAULT_PROFILE = "default"

# What a session record written before command trees comes back with:
# its flat rules have no tree to become, so every line is denied until
# the session is recreated.
OLDER_FORMAT = AdmissionRules(
    (
        ScopedTree(
            CommandNode(
                decision=(
                    RuleLeaf(
                        Outcome.DENY,
                        "rules saved in an older format; recreate the session",
                    ),
                )
            )
        ),
    )
)

# What a fork of a session carries over. Written down once because
# `SessionState.fork` builds a copy from it and
# `tests/workspace/session/test_session.py` asserts that every dataclass
# field is either here or in its list of line-scoped fields, so a field
# added later cannot be silently dropped by a hand-written literal the
# way `script_name` was.
INHERITED_FIELDS: tuple[str, ...] = (
    "session_id",
    "versions",
    "cwd",
    "logical_cwd",
    "vars",
    "created_at",
    "ids",
    "functions",
    "readonly_functions",
    "exported_functions",
    "last_exit_code",
    "pipe_status",
    "function_names",
    "call_lines",
    "source_files",
    "shell_options",
    "shopts",
    "aliases",
    "command_hash",
    "umask",
    "mount_modes",
    "visibility",
    "hide_reasons",
    "commands",
    "scripts",
    "profile",
    "command_limits",
    "network",
    "terminal_output",
    "processes",
    "process_id",
    "shell_pid",
    "shell_started_us",
    "process_depth",
    "shell_nesting",
    "reads_input",
    "decisions",
    "generation",
    "last_bg_job_id",
    "positional_args",
    "script_name",
    "exit_trap",
    "exit_trap_inherited",
    "err_trap",
    "return_trap",
    "err_trap_hidden",
    "return_trap_hidden",
    "signal_traps",
    "signal_traps_inherited",
    "entry_ignored",
    "job_ignored",
    "tty",
    "job_output",
    "job_waits",
    "job_table",
    "descriptors",
    "exec_stdout",
    "exec_stdout_append",
    "exec_stdout_input",
    "exec_stderr",
    "exec_stderr_append",
    "exec_stderr_input",
    "exec_stdin",
    "exec_stdin_unreadable",
    "exec_stdin_identity",
    "_getopts_pos",
    "_getopts_optind",
    "errexit_ignored",
    "_parse_seq",
    "_alias_marks",
    "_expand_aliases_marks",
    "_alias_view",
    "_function_sites",
)

# What bash starts these at whatever its environment holds (OPTIND an
# integer), unexported: every new shell seeds them, and a nested shell
# restarts an exported one, which keeps only its export mark.
STARTUP_VALUES: dict[str, ShellVar] = {
    "OPTIND": ShellVar("1", frozenset({VarAttr.INTEGER})),
    "OPTERR": ShellVar("1"),
}

# The max_env a workspace runs under when it names none: the 2 MiB Linux
# gives env and argv at exec, so a doubling `x=$x$x` stops in some 21
# steps.
MAX_ENV = 1 << 21

# Bash's own exit when it cannot allocate, a fatal error.
ENV_EXHAUSTED_STATUS = 2

# The record's keys a session's variables fill, which a flush compares by
# their store's version instead of reading them out again.
VAR_KEYS = frozenset(
    {"env", "arrays", "assocs", "var_attrs", "unassigned", "managed"}
)
