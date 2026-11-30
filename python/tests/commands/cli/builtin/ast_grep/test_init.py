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

from mirage.commands.cli.builtin.ast_grep import AST_GREP
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace


@pytest.mark.asyncio
@pytest.mark.parametrize("option", ["--match '['", "--type bogus"])
async def test_a_bad_outline_option_is_refused_for_any_file(
    option: str,
) -> None:
    # ast-grep reads --match and --type before any file, so a file it
    # outlines as nothing found (JSON) refuses a bad one as a parsed file
    # (Python) does.
    with Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("ast-grep", AST_GREP)
        await ws.shell(
            "printf '{}\\n' > /data/conf.json && printf 'x = 1\\n' > /data/a.py"
        )
        json = await ws.shell(f"ast-grep outline /data/conf.json {option}")
        python = await ws.shell(f"ast-grep outline /data/a.py {option}")
        assert json.exit_code != 0
        assert (
            await json.stdout_str(),
            await json.stderr_str(),
            json.exit_code,
        ) == (
            await python.stdout_str(),
            await python.stderr_str(),
            python.exit_code,
        )


@pytest.mark.asyncio
async def test_a_missing_path_is_reported_and_the_rest_searched() -> None:
    # ast-grep's walker reports a path that is not there and goes on, so
    # the search's own status stands: 0 with a match elsewhere, 1 with
    # none (outputs from ast-grep 0.51.3).
    with Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("ast-grep", AST_GREP)
        await ws.shell("printf 'def main():\\n    print(42)\\n' > /data/b.py")
        found = await ws.shell(
            "cd /data && ast-grep run -l py -p 'print($A)' b.py gone/"
        )
        assert (
            await found.stdout_str(),
            await found.stderr_str(),
            found.exit_code,
        ) == (
            "b.py:2:    print(42)\n",
            "ERROR: gone/: No such file or directory (os error 2)\n",
            0,
        )
        none = await ws.shell(
            "cd /data && ast-grep run -l py -p 'f()' gone.py"
        )
        assert (
            await none.stdout_str(),
            await none.stderr_str(),
            none.exit_code,
        ) == (
            "",
            "ERROR: gone.py: No such file or directory (os error 2)\n",
            1,
        )


@pytest.mark.asyncio
async def test_debug_query_prints_the_pattern_before_the_search() -> None:
    # A bare --debug-query dumps the pattern, a named format its own view,
    # once and before any file is read, so it prints even when the only
    # path is missing (outputs from ast-grep 0.51.3).
    with Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("ast-grep", AST_GREP)
        await ws.shell("printf 'def main():\\n    print(42)\\n' > /data/b.py")
        bare = await ws.shell(
            "cd /data && ast-grep run -l py -p 'print($A)' --debug-query b.py"
        )
        assert (
            await bare.stdout_str(),
            await bare.stderr_str(),
            bare.exit_code,
        ) == (
            "b.py:2:    print(42)\n",
            "Debug Pattern:\ncall\n  identifier print\n  argument_list\n"
            "    (\n    MetaVar $A\n    )\n\n",
            0,
        )
        sexp = await ws.shell(
            "cd /data && ast-grep run -l py -p 'f()' --debug-query=sexp gone.py"
        )
        assert (
            await sexp.stdout_str(),
            await sexp.stderr_str(),
            sexp.exit_code,
        ) == (
            "",
            "Debug Sexp:\n(module (expression_statement (call function: "
            "(identifier) arguments: (argument_list))))\n"
            "ERROR: gone.py: No such file or directory (os error 2)\n",
            1,
        )


@pytest.mark.asyncio
async def test_debug_query_requires_a_language() -> None:
    # clap requires --lang beside --debug-query, since the dump names no
    # language of its own (ast-grep 0.51.3's refusal, exit 2).
    with Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("ast-grep", AST_GREP)
        await ws.shell("printf 'print(42)\\n' > /data/b.py")
        result = await ws.shell(
            "ast-grep run -p 'print($A)' --debug-query /data/b.py"
        )
        assert (
            await result.stdout_str(),
            await result.stderr_str(),
            result.exit_code,
        ) == (
            "",
            "error: the following required arguments were not provided:\n"
            "  --lang <LANG>\n\nUsage: ast-grep run [OPTIONS] [paths]...\n\n"
            "For more information, try '--help'.\n",
            2,
        )
