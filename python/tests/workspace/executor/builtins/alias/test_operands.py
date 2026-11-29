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

from mirage import RAMVFS, MountMode, Workspace
from mirage.rs.shell import parse_shell
from mirage.shell.helpers import get_parts, split_env_prefix
from mirage.workspace.executor.builtins.alias.operands import (
    assignment_words,
)


def _read(line: str) -> list[bool]:
    _, parts = split_env_prefix(
        get_parts(parse_shell(line).root_node.children[0])
    )
    return assignment_words(parts)


@pytest.mark.parametrize(
    ("line", "assignments"),
    [
        ("alias k=*", [False, True]),
        ("alias k+=*", [False, True]),
        ("alias _k9=a*.txt", [False, True]),
        ("alias k[1]=*", [False, True]),
        ("alias k=$v", [False, True]),
        ("alias k='a b'*", [False, True]),
        ("alias -p k=* *", [False, False, True, False]),
        ("alias k[a[1]]=$v", [False, True]),
        ("alias k[']']=$v", [False, True]),
        ('alias k["]"]=$v', [False, True]),
        ("alias k[\\]]=$v", [False, True]),
        ("alias k[]=$v", [False, True]),
        ("alias k[$(echo ])]=$v", [False, True]),
        ("alias k[${n:-]}]=$v", [False, True]),
        ('alias k[a"]"b]=$v', [False, True]),
        ("alias k[a\\ b]=$v", [False, True]),
        ("alias k[1]+=$v", [False, True]),
        ("alias k[a[1]=$v", [False, False]),
        ("alias k[[a]=$v", [False, False]),
        ("alias k[a]]=$v", [False, False]),
        ("alias k[a][b]=$v", [False, False]),
        ("alias k[1]x=$v", [False, False]),
        ("alias k[1=$v", [False, False]),
        ("x=1 alias k=*", [False, True]),
        ("alias ll-a=*", [False, False]),
        ("alias 9k=*", [False, False]),
        ("alias =*", [False, False]),
        ("alias k*", [False, False]),
        ("alias 'k'=*", [False, False]),
        ("alias k'='*", [False, False]),
        ('alias "k"=*', [False, False]),
        ("alias k\\=*", [False, False]),
        ("alias $n=*", [False, False]),
        ("alias ${n:-k}=*", [False, False]),
        ("\\alias k=*", [False, False]),
        ("'alias' k=*", [False, False]),
        ('"alias" k=*', [False, False]),
        ("$a k=*", [False, False]),
        ("command alias k=*", [False, False, False]),
        ("builtin alias k=*", [False, False, False]),
        ("echo k=*", [False, False]),
        ("unalias k=*", [False, False]),
    ],
)
def test_assignment_words_are_read_off_the_words_as_typed(line, assignments):
    # bash reads an assignment at parse time: the command word typed as
    # `alias`, and a word opening with a bare name and its `=`. A quote,
    # an escape or an expansion in either makes the word an ordinary one.
    # A subscript runs to the bracket that closes it, over a nested pair
    # and over whatever is quoted or expanded inside (bash 5.2).
    assert _read(line) == assignments


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "expected"),
    [
        ("alias k=*; alias k", "alias k='*'\n"),
        ("alias k+=*; alias", "alias k+='*'\n"),
        ("alias k[1]=*; alias", "alias k[1]='*'\n"),
        ("alias kk=k* k=*; alias kk k", "alias kk='k*'\nalias k='*'\n"),
        ("alias k=a*.txt; alias k", "alias k='a*.txt'\n"),
        ("k=1 alias k=*; alias k", "alias k='*'\n"),
        ("eval 'alias k=*'; alias k", "alias k='*'\n"),
        ("alias ll-a=*; alias", "alias ll-a='1'\n"),
        ("alias 'k'=*; alias k", "alias k='1'\n"),
        ("alias k'='*; alias k", "alias k='1'\n"),
        ("alias k\\=*; alias k", "alias k='1'\n"),
        ("n=k; alias $n=*; alias k", "alias k='1'\n"),
        ("\\alias k=*; alias k", "alias k='1'\n"),
        ("'alias' k=*; alias k", "alias k='1'\n"),
        ("a=alias; $a k=*; alias k", "alias k='1'\n"),
        ("command alias k=*; alias k", "alias k='1'\n"),
        ("builtin alias k=*; alias k", "alias k='1'\n"),
        ("printf '<%s>\\n' k=*", "<k=1>\n"),
    ],
)
async def test_only_an_assignment_word_keeps_its_glob(line, expected):
    # Pinned against GNU bash 5.2 beside files named `k=1`, `k1=1` and
    # `ll-a=1`: the definition typed bare keeps its star, and the same
    # word globs once a quote, an escape, an expansion or a wrapper
    # stands in the command word or in the name.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell(
        "mkdir -p /w; cd /w; printf x > 'k=1'; printf x > 'k1=1'; "
        "printf x > 'll-a=1'; printf x > 'a b.txt'"
    )
    io = await ws.shell(line)
    assert await io.stdout_str() == expected
    assert io.exit_code == 0
    await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "out", "err"),
    [
        ("v='a b'; alias k=$v; alias k", "alias k='a b'\n", ""),
        ("v='a   b'; alias k=$v; alias k", "alias k='a   b'\n", ""),
        ("v=; alias k=$v; alias k", "alias k=''\n", ""),
        ("v='*'; alias k=$v; alias k", "alias k='*'\n", ""),
        ("v='a b'; alias k+=$v; alias", "alias k+='a b'\n", ""),
        ("alias k=$(echo 'a b'); alias k", "alias k='a b'\n", ""),
        ("set -- a b; alias k=$*; alias k", "alias k='a b'\n", ""),
        ("set -- 'a b' c; alias k=\"$@\"; alias k", "alias k='a b c'\n", ""),
        ("IFS=,; set -- a b; alias k=$*; alias k", "alias k='a,b'\n", ""),
        ("HOME=/h; alias k=a:~/x; alias k", "alias k='a:/h/x'\n", ""),
        (
            "v='a b'; alias 'k'=$v; alias k",
            "alias k='a'\n",
            "bash: line 1: alias: b: not found\n",
        ),
        (
            "v='a b'; \\alias k=$v; alias k",
            "alias k='a'\n",
            "bash: line 1: alias: b: not found\n",
        ),
        (
            "v='a b'; alias k={$v,c}; alias k",
            "alias k='c'\n",
            "bash: line 1: alias: b: not found\n",
        ),
        ("v='a b'; alias k[a[1]]=$v; alias", "alias k[a[1]]='a b'\n", ""),
        ("v='a b'; alias k[']']=$v; alias", "alias k[]]='a b'\n", ""),
        ("v='a b'; alias k[$(echo ])]=$v; alias", "alias k[]]='a b'\n", ""),
        (
            "v='a b'; alias k[a[1]=$v; alias",
            "alias k[a[1]='a'\n",
            "bash: line 1: alias: b: not found\n",
        ),
        (
            "v='a b'; alias k[a][b]=$v; alias",
            "alias k[a][b]='a'\n",
            "bash: line 1: alias: b: not found\n",
        ),
        (
            "v='a b'; alias k[$v]=$v; alias",
            "",
            "bash: line 1: alias: `k[a b]': invalid alias name\n",
        ),
    ],
)
async def test_an_assignment_word_stays_one_word(line, out, err):
    # Pinned against GNU bash 5.2: the assignment word does not split, a
    # splat joins in it as in any assignment, and the same value splits
    # once the word is an ordinary one, the words a brace expansion
    # makes included.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    io = await ws.shell(line)
    assert (await io.stdout_str(), await io.stderr_str()) == (out, err)
    assert io.exit_code == 0
    await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "out", "err", "code"),
    [
        (
            "shopt -s nullglob; alias k=zz*; alias 'k'=zz*",
            "alias k='zz*'\n",
            "",
            0,
        ),
        (
            "shopt -s failglob; alias k=zz*; alias k; alias 'k'=zz*; echo no",
            "alias k='zz*'\n",
            "bash: line 1: no match: k=zz*\n",
            1,
        ),
        ("set -f; alias 'k'=*; alias k", "alias k='*'\n", "", 0),
    ],
)
async def test_a_glob_option_reaches_only_the_ordinary_word(
    line, out, err, code
):
    # Pinned against GNU bash 5.2: nullglob drops the unmatched ordinary
    # word, leaving a bare `alias` that lists, and failglob fails the
    # line on it, while the assignment word is never matched at all.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("mkdir -p /w; cd /w; printf x > 'k=1'")
    io = await ws.shell(line)
    assert (await io.stdout_str(), await io.stderr_str(), io.exit_code) == (
        out,
        err,
        code,
    )
    await ws.close()
