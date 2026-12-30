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

# Why the gate refuses, under a rule, a command that runs lines it cannot
# see into: a sourced file, a script, a bash option mirage does not read.

from mirage.policy.match import Outcome
from mirage.shell.types import NodeType

UNREADABLE_LINES = "runs lines the gate cannot read"

# Variables a whole line's shell expands or sources on its own.
HOOK_VARS = frozenset({"PS4", "BASH_ENV", "BASH_CMDS", "BASH_ALIASES"})

# A comparison's right side is a pattern the run renders in its matcher's
# dialect (quoted segments escaped, `=~`'s quotes kept apart), never the
# word a reader of the line holds.
PATTERN_OPS = frozenset({"=", "==", "!=", "=~"})

# How the explanation tree names a parse node that shapes a line; a node
# not here (a redirected or negated statement) is read through.
SHAPES = {
    NodeType.LIST: "list",
    NodeType.PIPELINE: "pipeline",
    NodeType.SUBSHELL: "subshell",
    NodeType.COMPOUND_STATEMENT: "group",
    NodeType.IF_STATEMENT: "group",
    NodeType.FOR_STATEMENT: "group",
    NodeType.WHILE_STATEMENT: "group",
    NodeType.CASE_STATEMENT: "group",
    NodeType.FUNCTION_DEFINITION: "group",
}

# How strict an outcome is, for a line's summary: the strictest part of
# the line speaks for it.
STRICTNESS = {Outcome.ALLOW: 0, Outcome.ASK: 1, Outcome.DENY: 2}

# Nodes a list of statements holds that run nothing.
INERT = frozenset({"comment", "heredoc_body"})

# The nodes the shell may open a redirect for that no command owns
# (``opened_by``): a bare redirect, the statements a redirect binds to
# whole, and an assignment.
OPENERS = frozenset(
    {
        NodeType.REDIRECTED_STATEMENT,
        NodeType.COMPOUND_STATEMENT,
        NodeType.SUBSHELL,
        NodeType.IF_STATEMENT,
        NodeType.WHILE_STATEMENT,
        NodeType.FOR_STATEMENT,
        NodeType.C_STYLE_FOR_STATEMENT,
        NodeType.CASE_STATEMENT,
        NodeType.VARIABLE_ASSIGNMENT,
        NodeType.VARIABLE_ASSIGNMENTS,
        NodeType.DECLARATION_COMMAND,
        NodeType.UNSET_COMMAND,
    }
)

# The redirects a redirected statement carries after its body.
REDIRECT_TYPES = frozenset(
    {
        NodeType.FILE_REDIRECT,
        NodeType.HEREDOC_REDIRECT,
        NodeType.HERESTRING_REDIRECT,
    }
)

# Commands that move the shell's cwd where the walk cannot follow: a line
# run in this shell, and the directory stack.
CWD_MOVERS = frozenset({"eval", ".", "source", "pushd", "popd"})

# Words after which a function the line defined may no longer be one, or
# that run text in this shell the walk does not read as the line's:
# ``unset``, a line run in this shell, a trap's action.
FUNCTION_DROPPERS = frozenset({"unset", "eval", ".", "source", "trap"})

# The nodes a word is spelled with, quoted or not.
WORD_TYPES = frozenset(
    {
        NodeType.WORD,
        NodeType.CONCATENATION,
        NodeType.STRING,
        NodeType.RAW_STRING,
        NodeType.ANSI_C_STRING,
        NodeType.TRANSLATED_STRING,
    }
)

# How many other places a line may stand in before the walk calls its cwd
# lost: each relative ``cd`` doubles them.
PLACES_LIMIT = 8


HOME_VAR = frozenset({"HOME"})
# Builtins that store into the variables they name, with their options
# that take a value.
STORES = {
    "read": "adinNptu",
    "mapfile": "dnOsuCc",
    "readarray": "dnOsuCc",
    "getopts": "",
}
# The declarations whose `-n` makes a nameref (`export -n` unexports).
NAMEREFS = frozenset({"declare", "typeset", "local"})
DECLARES = NAMEREFS | {"export", "readonly"}
