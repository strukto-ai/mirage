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

from collections.abc import Iterable
from typing import Final

from mirage.errors import FsCondition


def sdk_install_hint(
    name: str, needs: str | None = None, otherwise: str | None = None
) -> str:
    """The message a runtime gives when its pip extra is missing.

    Args:
        name (str): the runtime, which is also its pip extra.
        needs (str | None): what it is missing; None for its SDK.
        otherwise (str | None): what the user can do instead.
    """
    missing = needs if needs is not None else f"the {name} SDK"
    said = (
        f"the {name} runtime needs {missing}; "
        f"install with: pip install mirage-ai[{name}]"
    )
    return said if otherwise is None else f"{said}, or {otherwise}"


# Capture unresolved program names without taking over the workspace shell.
EXTERNAL_COMMANDS: Final = "@external"

# The provider of a machine whose programs run natively on the host Mirage
# runs on; every such machine is that one host.
HOST: Final = "host"

# The provider of the machine that is Mirage's own process.
IN_PROCESS: Final = "in_process"

# The provider of a runtime on a remote server, whose file and environment
# calls come back to Mirage's process.
REMOTE: Final = "remote"

# The providers whose runs have no machine of their own to show: their
# programs reach nothing but the workspace, as Mirage's own process does.
WORKSPACE_PROVIDERS: Final = (IN_PROCESS, REMOTE)

# The machines a script CLI may run on: those whose runtime Mirage hands
# the script to.
SCRIPT_MACHINES: Final = (IN_PROCESS, HOST)

# Capture the whole line, Mirage's own commands included (a line executor).
WHOLE_LINE: Final = "@line"

# The interpreter names Mirage owns, one set per language tier: the
# class-default captures of every engine that runs the language.
PYTHON_COMMANDS: Final = ("python3", "python")
JS_COMMANDS: Final = ("node", "js")
LANGUAGE_COMMANDS: Final = {"python": PYTHON_COMMANDS, "js": JS_COMMANDS}

# Capture both names of a tier at once. A group names interpreters only:
# a tool such as pip or npx reaches a sandbox through EXTERNAL_COMMANDS.
PYTHON_GROUP: Final = "@python"
JS_GROUP: Final = "@js"
CAPTURE_GROUPS: Final = {PYTHON_GROUP: PYTHON_COMMANDS, JS_GROUP: JS_COMMANDS}


def expand_captures(captures: Iterable[str]) -> tuple[str, ...]:
    """A runtime's captures with each group spelled as its names.

    Args:
        captures (Iterable[str]): program names and groups, as a config
            entry or a constructor lists them.
    """
    return tuple(
        dict.fromkeys(
            name
            for capture in captures
            for name in CAPTURE_GROUPS.get(capture, (capture,))
        )
    )


# The most requests one runtime file adapter keeps in flight: classifying
# an entry is a request of its own on a mount that keeps no listing
# index, so an unbounded listing puts a whole directory's worth on the
# wire.
LISTING_ENTRY_CONCURRENCY: Final = 16

# What a stat or a listing may answer "not there" with. A directory is
# an answer to both rather than an absence, and a backend that refused
# the op has not said the path is gone: folding a permission or a
# transport failure into "no" reports it as an absence the guest cannot
# tell from a real one, so nothing else belongs here.
ABSENT_PATH: Final = (FileNotFoundError, NotADirectoryError)

# What a hard link is refused with, wherever one can be spelled
# (preview1's `path_link`, the process patch's `os.link`): a hard link
# is a second name for one inode, and nothing above a mount holds that.
HARD_LINK_REFUSAL: Final = FsCondition.EPERM

# How long, in seconds, one policy program (a profile's ``policy:`` or
# the ``route_policy``) may run before the action it judges is refused or
# the route it decides fails. One bound for every stage.
SCRIPT_EVAL_TIMEOUT = 10.0

# The config fields that hold a runtime's credential: a saved runtime keeps
# them sealed, as a mount keeps a SecretStr field.
SECRET_CONFIG_FIELDS: Final = frozenset({"api_key", "private_key", "token"})

# The code mode a program's functions answer as when the workspace names
# none: Codex's.
CODE_MODE: Final = "codex"

PAYLOAD_ARGV0 = "-c"
STDIN_ARGV0 = "-"
