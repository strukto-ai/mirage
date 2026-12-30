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

from mirage.commands.builtin.generic.cp.cp import cp_generic
from mirage.commands.builtin.generic.cp.types import CpFlags
from mirage.errors.fs import eacces
from mirage.io.types import IOResult
from mirage.utils.errors import MirageAbortError
from tests.fixtures.copy_strategies import make_primitive, spec


async def _symbolic_copy_with_stat_failure(
    failure: Exception, links: dict[str, str]
) -> IOResult:
    files = {"/src/a-good": b"", "/src/z-bad": b""}
    dirs = {"/src"}
    stat, strategy = make_primitive(
        files,
        dirs,
        stat_fails={"/src/z-bad": failure},
    )

    async def dispatch(op, path, **kwargs):
        if op == "mkdir":
            dirs.add(path.virtual)
        elif op == "symlink":
            links[path.virtual] = kwargs["target"]
        else:
            pytest.fail(f"unexpected op: {op}")
        return None, IOResult()

    _, io = await cp_generic(
        [spec("/src"), spec("/out")],
        stat=stat,
        strategy=strategy,
        flags=CpFlags(recursive=True, link="symbolic"),
        readdir=strategy.readdir,
        dispatch=dispatch,
    )
    return io


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure,message",
    [
        (eacces("/src/z-bad"), "Permission denied"),
        (ValueError("malformed metadata"), "malformed metadata"),
    ],
)
async def test_recursive_symbolic_copy_continues_after_child_stat_failure(
    failure, message
):
    links = {}
    io = await _symbolic_copy_with_stat_failure(failure, links)
    assert io.exit_code == 1
    assert io.stderr == f"cp: cannot stat '/src/z-bad': {message}\n".encode()
    assert links == {"/out/a-good": "/src/a-good"}


@pytest.mark.asyncio
async def test_recursive_symbolic_copy_stops_linking_on_abort():
    links = {}
    with pytest.raises(MirageAbortError):
        await _symbolic_copy_with_stat_failure(MirageAbortError(), links)
    assert links == {}
