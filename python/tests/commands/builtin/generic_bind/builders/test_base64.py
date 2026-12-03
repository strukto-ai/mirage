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

from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace


def test_base64_w(env):
    data = b"hello world this is a longer string for wrapping"
    result = env.run("base64 -w 20", stdin=data)
    lines = result.strip().split("\n")
    assert all(len(line) <= 20 for line in lines[:-1])


def test_base64_D(env):
    data = b"aGVsbG8=\n"
    result = env.run("base64 -D", stdin=data)
    assert result == "hello"


def test_base64_wrap_and_ignore_garbage(env):
    assert env.run("base64 -w 4", stdin=b"abcdef") == "YWJj\nZGVm\n"
    assert (
        env.run("base64 --decode --ignore-garbage", stdin=b"YWJj$\n") == "abc"
    )


BASE32_ROWS = [
    (
        "printf 'hello' | base32",
        "NBSWY3DP\n",
        "",
        0,
    ),
    (
        (
            "printf 'hello world, this is base32 and a longer line to wrap past seven"
            "ty six columns ok' | base32"
        ),
        (
            "NBSWY3DPEB3W64TMMQWCA5DINFZSA2LTEBRGC43FGMZCAYLOMQQGCIDMN5XGOZLSEBWGS3TF"
            "EB2G\n"
            "6IDXOJQXAIDQMFZXIIDTMV3GK3TUPEQHG2LYEBRW63DVNVXHGIDPNM======\n"
        ),
        "",
        0,
    ),
    (
        "printf 'hi' | base32 -w 4",
        "NBUQ\n====\n",
        "",
        0,
    ),
    (
        "printf 'hi' | base32 -w 0; echo",
        "NBUQ====\n",
        "",
        0,
    ),
    (
        "printf '' | base32 | od -c",
        "0000000\n",
        "",
        0,
    ),
    (
        "printf '\\0\\1\\2\\3\\4\\5\\6\\7\\10\\11\\377' | base32",
        "AAAQEAYEAUDAOCAJ74======\n",
        "",
        0,
    ),
    (
        "printf 'NBSWY3DP' | base32 -d; echo \" rc=$?\"",
        "hello rc=0\n",
        "",
        0,
    ),
    (
        "printf 'NBSWY3DPEE======' | base32 -d; echo \" rc=$?\"",
        "hello! rc=0\n",
        "",
        0,
    ),
    (
        "printf 'NBSWY3DPEE' | base32 -d; echo \" rc=$?\"",
        "hello! rc=0\n",
        "",
        0,
    ),
    (
        "printf 'NBSWY3DP\\nEE======\\n' | base32 -d; echo \" rc=$?\"",
        "hello! rc=0\n",
        "",
        0,
    ),
    (
        "printf 'NBSWY3DPEE======NBSWY3DP' | base32 -d; echo \" rc=$?\"",
        "hello!hello rc=0\n",
        "",
        0,
    ),
    (
        "printf 'NBSW*Y3DP' | base32 -d; echo \" rc=$?\"",
        "he rc=1\n",
        "base32: invalid input\n",
        0,
    ),
    (
        "printf 'NBSW*Y3DP' | base32 -di; echo \" rc=$?\"",
        "hello rc=0\n",
        "",
        0,
    ),
    (
        "printf 'nbswy3dp' | base32 -d; echo \" rc=$?\"",
        " rc=1\n",
        "base32: invalid input\n",
        0,
    ),
    (
        "printf 'NBSWY3D' | base32 -d; echo \" rc=$?\"",
        "hell rc=1\n",
        "base32: invalid input\n",
        0,
    ),
    (
        "printf 'NBSWY3' | base32 -d; echo \" rc=$?\"",
        "hel rc=1\n",
        "base32: invalid input\n",
        0,
    ),
    (
        "printf 'NBSWY' | base32 -d; echo \" rc=$?\"",
        "hel rc=0\n",
        "",
        0,
    ),
    (
        "printf 'NBSW' | base32 -d; echo \" rc=$?\"",
        "he rc=1\n",
        "base32: invalid input\n",
        0,
    ),
    (
        "printf 'NBS' | base32 -d; echo \" rc=$?\"",
        "h rc=1\n",
        "base32: invalid input\n",
        0,
    ),
    (
        "printf 'NB' | base32 -d; echo \" rc=$?\"",
        "h rc=1\n",
        "base32: invalid input\n",
        0,
    ),
    (
        "printf 'N' | base32 -d; echo \" rc=$?\"",
        " rc=1\n",
        "base32: invalid input\n",
        0,
    ),
    (
        "printf 'NBSWY3DPE=======' | base32 -d; echo \" rc=$?\"",
        "hello rc=1\n",
        "base32: invalid input\n",
        0,
    ),
    (
        "printf 'NBSWY===' | base32 -d | od -c; echo \" rc=$?\"",
        "0000000   h   e   l\n0000003\n rc=0\n",
        "",
        0,
    ),
    (
        "printf 'NBSWY3DPEF======' | base32 -d | od -c",
        "0000000   h   e   l   l   o   !\n0000006\n",
        "base32: invalid input\n",
        0,
    ),
    (
        "printf 'NBSWY3DPEE====' | base32 -d; echo \" rc=$?\"",
        "hello rc=1\n",
        "base32: invalid input\n",
        0,
    ),
    (
        "printf 'NBSWY3DPEE=' | base32 -d; echo \" rc=$?\"",
        "hello rc=1\n",
        "base32: invalid input\n",
        0,
    ),
    (
        "printf 'NB======' | base32 -d | od -c",
        "0000000   h\n0000001\n",
        "base32: invalid input\n",
        0,
    ),
    (
        "printf 'NBSW====' | base32 -d | od -c",
        "0000000   h   e\n0000002\n",
        "base32: invalid input\n",
        0,
    ),
    (
        "printf 'NBSWY3==' | base32 -d | od -c",
        "0000000   h   e   l\n0000003\n",
        "base32: invalid input\n",
        0,
    ),
    (
        "printf 'NBSWY3D=' | base32 -d | od -c",
        "0000000   h   e   l   l\n0000004\n",
        "base32: invalid input\n",
        0,
    ),
    (
        "printf 'NBSWY3DPEE======\\n\\nNB' | base32 -d | od -c",
        "0000000   h   e   l   l   o   !   h\n0000007\n",
        "base32: invalid input\n",
        0,
    ),
    (
        "printf 'NBSWY3DP=' | base32 -d; echo \" rc=$?\"",
        "hello rc=1\n",
        "base32: invalid input\n",
        0,
    ),
    (
        "printf '=' | base32 -d; echo \" rc=$?\"",
        " rc=1\n",
        "base32: invalid input\n",
        0,
    ),
    (
        "printf 'NBSWY3DPEE===*==' | base32 -di; echo \" rc=$?\"",
        "hello rc=1\n",
        "base32: invalid input\n",
        0,
    ),
    (
        "printf 'NB SW Y3 DP' | base32 -d; echo \" rc=$?\"",
        "h rc=1\n",
        "base32: invalid input\n",
        0,
    ),
    (
        "printf 'NB SW Y3 DP' | base32 -di; echo \" rc=$?\"",
        "hello rc=0\n",
        "",
        0,
    ),
    (
        "printf 'NBSWY3DP\\r\\n' | base32 -d; echo \" rc=$?\"",
        "hello rc=1\n",
        "base32: invalid input\n",
        0,
    ),
    (
        "base32 -w -1 </dev/null; echo rc=$?",
        "rc=1\n",
        "base32: invalid wrap size: '-1'\n",
        0,
    ),
    (
        "base32 -w x </dev/null; echo rc=$?",
        "rc=1\n",
        "base32: invalid wrap size: 'x'\n",
        0,
    ),
    (
        "base32 -w 99999999999999999999999 </dev/null; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "base32 a b; echo rc=$?",
        "rc=1\n",
        "base32: extra operand 'b'\nTry 'base32 --help' for more information.\n",
        0,
    ),
    (
        "base32 missing; echo rc=$?",
        "rc=1\n",
        "base32: missing: No such file or directory\n",
        0,
    ),
    (
        "printf 'hi' > f; base32 f; base32 - < f",
        "NBUQ====\nNBUQ====\n",
        "",
        0,
    ),
    (
        "base32 -Z; echo rc=$?",
        "rc=1\n",
        "base32: invalid option -- 'Z'\nTry 'base32 --help' for more information.\n",
        0,
    ),
    (
        "base32 -D </dev/null; echo rc=$?",
        "rc=1\n",
        "base32: invalid option -- 'D'\nTry 'base32 --help' for more information.\n",
        0,
    ),
    (
        "printf 'NBSWY3DP' > f; base32 -d f; echo",
        "hello\n",
        "",
        0,
    ),
    (
        "printf 'NBSW*Y3DP' | base32 --decode --ignore-garbage; echo",
        "hello\n",
        "",
        0,
    ),
    (
        "printf 'NBSWY3DP' | base32 --decode --wrap=3; echo",
        "hello\n",
        "",
        0,
    ),
    (
        "printf 'hello' | base32 --wrap=5",
        "NBSWY\n3DP\n",
        "",
        0,
    ),
    (
        "printf 'hello' | base32 -w5 -w0; echo",
        "NBSWY3DP\n",
        "",
        0,
    ),
    (
        "seq 1 2000 | base32 | base32 -d | tail -1",
        "2000\n",
        "",
        0,
    ),
    (
        "seq 1 2000 | base32 | md5sum",
        "116b828188910fe5b84ea4da507ec363  -\n",
        "",
        0,
    ),
]

# Where GNU's line says only "read error", base32 names the operand that
# failed, as base64 does (FAILURE_WORDING in mirage.errors.render).
BASE32_NAMED_ROWS = [
    (
        "mkdir d; base32 d; echo rc=$?",
        "rc=1\n",
        "base32: d: Is a directory\n",
        0,
    ),
    (
        "mkdir d; base32 -d < d; echo rc=$?",
        "rc=1\n",
        "base32: -: Is a directory\n",
        0,
    ),
    (
        "base32 <&-; echo rc=$?",
        "rc=1\n",
        "base32: -: Bad file descriptor\n",
        0,
    ),
]


async def _shell(line):
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /d")
        io = await ws.shell(line)
        return await io.stdout_str(), await io.stderr_str(), io.exit_code
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), BASE32_ROWS)
async def test_base32_encodes_and_decodes_as_gnu_does(
    line, stdout, stderr, status
):
    # Outputs from GNU coreutils 9.7 base32 (debian:stable-slim), each line
    # in a fresh directory.
    assert await _shell(line) == (stdout, stderr, status)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr", "status"), BASE32_NAMED_ROWS
)
async def test_base32_names_the_operand_it_cannot_read(
    line, stdout, stderr, status
):
    assert await _shell(line) == (stdout, stderr, status)
