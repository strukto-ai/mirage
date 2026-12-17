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

import json

from mirage.types import PathSpec


def cwd_preamble(cwd: PathSpec) -> str:
    """Prepare the guest cwd before evaluating user source.

    Args:
        cwd (PathSpec): the requested virtual working directory.
    """
    path = json.dumps(cwd.virtual)
    message = json.dumps(f"quickjs: cannot change directory to {cwd.virtual}")
    return f"if (os.chdir({path}) !== 0) throw new Error({message});\n"


def module_source(source: str) -> str:
    """The source that compiles a module on its own and runs it, so its
    errors name its own lines and columns rather than the preamble's.
    What it throws or rejects with reaches qjs's own reporter.

    Args:
        source (str): the module.
    """
    return (
        f"await std.evalScript(std.evalScript({json.dumps(source)}, "
        "{ compile_only: true, compile_module: true, "
        "backtrace_barrier: true }), { eval_module: true });"
    )


def printed_source(source: str) -> str:
    """The source that evaluates a script and prints its result, as
    ``node -p`` does: the value of its last expression, awaited, and
    nothing for ``undefined``. The script may use ``await``, and what it
    throws ends the run as an uncaught error does.

    Args:
        source (str): the script.
    """
    return (
        f"std.evalScript({json.dumps(source)}, "
        "{ backtrace_barrier: true, async: true })"
        ".then((ran) => ran.value)"
        ".then((value) => { if (value !== undefined) console.log(value) })"
        ".catch((error) => { "
        "std.err.puts(`${error}\\n${(error && error.stack) || ''}\\n`); "
        "std.exit(1) });"
    )
