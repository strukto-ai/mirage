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

from mirage.commands.builtin.general.getconf import (
    GETCONF_VARIABLES,
    PATH_VARIABLES,
    live_value,
    variable,
)
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace


def test_every_pathconf_variable_is_a_table_row():
    assert PATH_VARIABLES <= {name for name, _ in GETCONF_VARIABLES}


def test_a_name_without_its_posix_prefix_finds_the_first_row():
    assert variable("VERSION") == ("_POSIX_VERSION", "200809")
    assert variable("LINK_MAX") == ("LINK_MAX", "127")
    assert variable("NO_SUCH_VAR") is None


def test_the_listing_follows_the_posix_tables():
    names = [name for name, _ in GETCONF_VARIABLES]
    assert names[:3] == ["FILESIZEBITS", "LINK_MAX", "MAX_CANON"]
    assert names.index("ARG_MAX") < names.index("PATH")
    assert names.index("PATH") < names.index("CHAR_BIT")
    assert names[-1] == "UIO_MAXIOV"


def test_a_name_with_its_own_row_finds_it_before_a_posix_one():
    assert variable("ARG_MAX") == ("ARG_MAX", "2097152")
    assert variable("SSIZE_MAX") == ("SSIZE_MAX", "32767")


async def memory_values() -> tuple[str | None, str | None, str | None]:
    return (
        live_value("_PHYS_PAGES", None),
        live_value("_AVPHYS_PAGES", None),
        live_value("PAGESIZE", "4096"),
    )


@pytest.mark.asyncio
async def test_the_memory_variables_are_the_workspaces_max_memory():
    budget = MemoryBudget(1 << 20, lambda: 8192)
    assert await run_with_memory(budget, memory_values()) == (
        "256",
        "254",
        "4096",
    )
    assert await memory_values() == (None, None, "4096")


GNU_GETCONF = [
    (
        "getconf PATH_MAX /",
        "4096\n",
        "",
        0,
    ),
    (
        "getconf NAME_MAX /data",
        "255\n",
        "",
        0,
    ),
    (
        "getconf PATH_MAX nope; echo rc=$?",
        "4096\nrc=0\n",
        "",
        0,
    ),
    (
        "getconf PATH_MAX; echo rc=$?",
        "rc=2\n",
        "Usage: getconf [-v specification] variable_name [pathname]\n"
        "       getconf -a [pathname]\n",
        0,
    ),
    (
        "getconf ARG_MAX x; echo rc=$?",
        "rc=2\n",
        "Usage: getconf [-v specification] variable_name [pathname]\n"
        "       getconf -a [pathname]\n",
        0,
    ),
    (
        "getconf BOGUS; echo rc=$?",
        "rc=2\n",
        "getconf: Unrecognized variable `BOGUS'\n",
        0,
    ),
    (
        "getconf LONG_BIT",
        "64\n",
        "",
        0,
    ),
    (
        "getconf CHAR_BIT",
        "8\n",
        "",
        0,
    ),
    (
        "getconf INT_MAX",
        "2147483647\n",
        "",
        0,
    ),
    (
        "getconf _POSIX_VERSION",
        "200809\n",
        "",
        0,
    ),
    (
        "getconf POSIX_VERSION",
        "",
        "getconf: Unrecognized variable `POSIX_VERSION'\n",
        2,
    ),
    (
        "getconf PAGE_SIZE",
        "4096\n",
        "",
        0,
    ),
    (
        "getconf PAGESIZE",
        "4096\n",
        "",
        0,
    ),
    (
        "getconf -a > /dev/null; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "getconf -a / > /dev/null; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "getconf -a nope > /dev/null; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "getconf -a x y; echo rc=$?",
        "rc=2\n",
        "Usage: getconf [-v specification] variable_name [pathname]\n"
        "       getconf -a [pathname]\n",
        0,
    ),
    (
        "getconf _NPROCESSORS_CONF > /dev/null; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "getconf -v x ARG_MAX; echo rc=$?",
        "2097152\nrc=0\n",
        "",
        0,
    ),
    (
        "getconf ARG_MAX ARG_MAX ARG_MAX; echo rc=$?",
        "rc=2\n",
        "Usage: getconf [-v specification] variable_name [pathname]\n"
        "       getconf -a [pathname]\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_GETCONF)
async def test_getconf_answers_as_glibc_does(line, stdout, stderr, status):
    # Outputs from glibc 2.41's getconf (debian:stable-slim), each line in a
    # fresh directory.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        io = await ws.shell(line)
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == (stdout, stderr, status)
    finally:
        await ws.close()
