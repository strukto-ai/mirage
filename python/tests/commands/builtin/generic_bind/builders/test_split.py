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

from mirage import MountMode, Workspace
from tests.fixtures.fault_ram import FaultRAM


def test_split_d(env):
    env.create_file("f.txt", b"a\nb\nc\nd\n")
    env.run("split -d -l 2 /data/f.txt /data/part")
    result = env.run("cat /data/part00")
    assert "a" in result


def test_split_b(env):
    env.create_file("f.txt", b"hello world this is a test\n")
    env.run("split -b 10 /data/f.txt /data/chunk")
    result = env.run("cat /data/chunkaa")
    assert len(result) > 0


def test_split_a(env):
    env.create_file("f.txt", b"a\nb\nc\nd\n")
    env.run("split -d -a 3 -l 2 /data/f.txt /data/p")
    result = env.run("ls /data")
    assert "p000" in result


def test_split_n(env):
    env.create_file("f.txt", b"abcdefghij")
    env.run("split -n 2 /data/f.txt /data/chunk")
    r1 = env.run("cat /data/chunkaa")
    r2 = env.run("cat /data/chunkab")
    assert len(r1) > 0 and len(r2) > 0


def test_split_separator_and_additional_suffix(env):
    env.create_file("f.txt", b"a,b,c,d,")
    env.run("split -t, -l 2 --additional-suffix=.part /data/f.txt /data/p")
    assert env.run("cat /data/paa.part") == "a,b,"
    assert env.run("cat /data/pab.part") == "c,d,"


GNU_SPLIT_REFUSALS = [
    (
        [
            ("write", "/d/xaa", "EACCES"),
            ("create", "/d/xaa", "EACCES"),
        ],
        "mkdir d; printf 'a\\nb\\n' > f; cd d; split -l1 ../f; echo rc=$?",
        "rc=1\n",
        "split: xaa: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; split f; echo rc=$?; ls",
        "rc=1\nf\n",
        "split: cannot open 'f' for reading: Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_SPLIT_REFUSALS
)
async def test_split_refusals_answer_as_gnu_does(
    faults, line, stdout, stderr, status
):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim) run as an unprivileged
    # user, each line in a fresh directory after a chmod that makes its
    # refusals; here the mount refuses the same calls instead.
    ws = Workspace({"/data": FaultRAM(faults)}, mode=MountMode.WRITE)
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
