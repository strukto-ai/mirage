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

from mirage.context.session_context import reset_caller, set_explaining
from mirage.policy.types import DryRun
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace


def _ws() -> Workspace:
    return Workspace({"data": RAMVFS()}, mode=MountMode.WRITE)


async def _run(ws: Workspace, cmd: str) -> tuple[str, str, int]:
    io = await ws.shell(cmd)
    return (await io.stdout_str()), (await io.stderr_str()), io.exit_code


async def _run_deciding(ws: Workspace, cmd: str) -> tuple[str, str, int]:
    token = set_explaining(DryRun.DECIDING)
    try:
        return await _run(ws, cmd)
    finally:
        reset_caller(token)


@pytest.mark.asyncio
async def test_a_deciding_line_changes_only_its_copy():
    ws = _ws()
    await _run(ws, "HELD=1; A=(x y); kept() { :; }")
    out, err, code = await _run_deciding(
        ws,
        "export E=1; readonly R=1; declare D=1; Y=1; let L=1; ((F=1)); "
        "unset HELD 'A[0]'; unset -f kept; eval 'V=1'; "
        'echo "$E$R$D$Y$L$F${G:=1}$V${HELD-h}"; declare -F kept',
    )
    assert (out, err) == ("11111111h\n", "")
    assert code == 1
    out, _, _ = await _run(
        ws,
        'echo "${E-e}${R-r}${D-d}${Y-y}${L-l}${F-f}${G-g}${V-v}$HELD ${A[0]}"'
        "; declare -F kept",
    )
    assert out == "erdylfgv1 x\nkept\n"


@pytest.mark.asyncio
async def test_an_unknown_option_letter_refuses_before_any_operand():
    ws = _ws()
    out, err, code = await _run(ws, "declare -q NAME")
    assert out == ""
    assert err == (
        "bash: line 1: declare: -q: invalid option\n"
        "declare: usage: declare [-aAfFgiIlnrtux] [name[=value] "
        "...] or declare -p [-aAfFilnrtux] [name ...]\n"
    )
    assert code == 2


@pytest.mark.asyncio
async def test_a_shaping_letter_applies_to_later_writes_not_the_held_value():
    ws = _ws()
    out, _, _ = await _run(
        ws, "v=MiXeD; declare -l v; declare -p v; v=ABC; declare -p v"
    )
    assert out == 'declare -l v="MiXeD"\ndeclare -l v="abc"\n'


@pytest.mark.asyncio
async def test_an_unquoted_empty_expansion_is_removed_by_word_splitting():
    # `export $UNSET` is a bare `export` and prints the listing; the
    # quoted form is a real, empty operand and refuses.
    ws = _ws()
    _, _, bare = await _run(ws, "export $NOPE")
    assert bare == 0
    _, err, code = await _run(ws, 'export "$NOPE"')
    assert err == "bash: line 1: export: `': not a valid identifier\n"
    assert code == 1


@pytest.mark.asyncio
async def test_a_staged_array_literal_leaves_the_old_value_intact():
    # Array literals are staged, not stored, so `readonly -a a=(y)` on
    # an already-readonly name fails with the old value intact. GNU
    # treats it as a fatal variable-assignment error, so the rest of
    # that line never runs -- the value is read back on the next one.
    ws = _ws()
    _, err, code = await _run(
        ws, "readonly -a a=(x); readonly -a a=(y); echo REACHED"
    )
    assert err == "bash: line 1: a: readonly variable\n"
    assert code == 1
    out, _, _ = await _run(ws, "declare -p a")
    assert out == 'declare -ar a=([0]="x")\n'


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "out", "err"),
    [
        ('export $(echo a=1 b=2); echo "[$a$b]"', "[12]\n", ""),
        ('declare $(echo a=1 b=2); echo "[$a$b]"', "[12]\n", ""),
        ('typeset $(echo a=1 b=2); echo "[$a$b]"', "[12]\n", ""),
        ('readonly $(echo a=1 b=2); echo "[$a$b]"', "[12]\n", ""),
        (
            'f() { local $(echo a=1 b=2); echo "[$a$b]"; }; f; echo "${a-u}"',
            "[12]\nu\n",
            "",
        ),
        ('declare -x $(echo a=1) b=2; echo "[$a$b]"', "[12]\n", ""),
        ('export "$(echo a=1 b=2)"; echo "[$a][$b]"', "[1 b=2][]\n", ""),
        ('export a$((1+1))=x; echo "[$a2]"', "[x]\n", ""),
        (
            'export $((1+1)); echo "rc=$?"',
            "rc=1\n",
            "bash: line 1: export: `2': not a valid identifier\n",
        ),
        (
            "names='p q'; declare $names; declare -p p q",
            "declare -- p\ndeclare -- q\n",
            "",
        ),
        (
            "A=1 B=2; names='A B'; export $names; export -p | grep -c -E ' (A|B)='",
            "2\n",
            "",
        ),
        ("f='-x -r'; declare $f v=1; declare -p v", 'declare -rx v="1"\n', ""),
        ('set -- p=1 q=2; export "$@"; echo "$p$q"', "12\n", ""),
        ('set -- p=1 q=2; export $*; echo "$p$q"', "12\n", ""),
        ('a=(p=1 q=2); declare "${a[@]}"; echo "[$p$q]"', "[12]\n", ""),
        ('export {p,q}=1; echo "$p$q"', "11\n", ""),
        ('v=; export $v x=1; echo "rc=$? [$x]"', "rc=0 [1]\n", ""),
        ("v=' '; export $v x=1; echo \"rc=$? [$x]\"", "rc=0 [1]\n", ""),
        ('v=\'a b\'; export x=$v y="$v"; echo "[$x][$y]"', "[a b][a b]\n", ""),
        (
            'n="p=1 q=2"; export $n > /dev/null r=3 <<< x; echo "$p$q$r"',
            "123\n",
            "",
        ),
    ],
)
async def test_an_operand_that_is_no_assignment_expands_as_any_word(
    line, out, err
):
    # Pinned against GNU bash 5.2: a substitution, an expansion or a
    # splat among a declaration's operands splits into words like any
    # command's, each one a name or an assignment of its own, while the
    # assignment typed as one keeps its value whole.
    ws = _ws()
    assert await _run(ws, line) == (out, err, 0)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "out"),
    [
        ("export v=*; printf '<%s>\\n' \"$v\"", "<*>\n"),
        ("export 'v'=*; printf '<%s>\\n' \"$v\"", "<1>\n"),
        ("export v'='*; printf '<%s>\\n' \"$v\"", "<1>\n"),
        ("n=v; export $n=*; printf '<%s>\\n' \"$v\"", "<1>\n"),
        ("declare w=*; printf '<%s>\\n' \"$w\"", "<*>\n"),
        ("declare 'w'=*; printf '<%s>\\n' \"$w\"", "<1>\n"),
        ("f() { n=w; local $n=*; printf '<%s>\\n' \"$w\"; }; f", "<1>\n"),
        ("set -f; export 'v'=*; printf '<%s>\\n' \"$v\"", "<*>\n"),
    ],
)
async def test_only_the_operand_that_is_no_assignment_globs(line, out):
    # Pinned against GNU bash 5.2 beside files named `v=1` and `w=1`: the
    # assignment keeps its star, and the same word globs once a quote or
    # an expansion stands in its name.
    ws = _ws()
    await _run(ws, "cd /data; printf x > 'v=1'; printf x > 'w=1'")
    assert await _run(ws, line) == (out, "", 0)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "out", "err"),
    [
        (
            'export x=1 -p; echo "rc=$?"',
            "rc=1\n",
            "bash: line 1: export: `-p': not a valid identifier\n",
        ),
        (
            'export x -n; echo "rc=$?"',
            "rc=1\n",
            "bash: line 1: export: `-n': not a valid identifier\n",
        ),
        (
            'declare x=1 -r; echo "rc=$?"; declare -p x',
            'rc=1\ndeclare -- x="1"\n',
            "bash: line 1: declare: `-r': not a valid identifier\n",
        ),
        (
            'declare -r x=1 -x y=2; echo "rc=$?"; declare -p x y',
            'rc=1\ndeclare -r x="1"\ndeclare -r y="2"\n',
            "bash: line 1: declare: `-x': not a valid identifier\n",
        ),
        (
            'declare x +r; echo "rc=$?"',
            "rc=1\n",
            "bash: line 1: declare: `+r': not a valid identifier\n",
        ),
        (
            "v='-r'; declare x=1 $v; echo \"rc=$?\"; declare -p x",
            'rc=1\ndeclare -- x="1"\n',
            "bash: line 1: declare: `-r': not a valid identifier\n",
        ),
        (
            "v='-x -r'; declare $v x=1; echo \"rc=$?\"; declare -p x",
            'rc=0\ndeclare -rx x="1"\n',
            "",
        ),
    ],
)
async def test_options_end_at_the_first_operand(line, out, err):
    # Pinned against GNU bash 5.2: a declaration reads options up to its
    # first operand, so a dash word after one is a name it refuses,
    # while the operands around it are still declared.
    ws = _ws()
    assert await _run(ws, line) == (out, err, 0)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "out", "err"),
    [
        (
            'unset GLOBIGNORE pkg; export p* "${GLOBIGNORE:=*}"; '
            'echo "rc=$? [${pkg-unset}]"',
            "rc=1 [unset]\n",
            "bash: line 1: export: `p*': not a valid identifier\n"
            "bash: line 1: export: `*': not a valid identifier\n",
        ),
        (
            'unset GLOBIGNORE pkg; export p* x="${GLOBIGNORE:=*}"; '
            'echo "rc=$? [${pkg-unset}][$x]"',
            "rc=1 [unset][*]\n",
            "bash: line 1: export: `p*': not a valid identifier\n",
        ),
        (
            'unset GLOBIGNORE; readonly p* "${GLOBIGNORE:=*}"; echo "rc=$?"',
            "rc=1\n",
            "bash: line 1: readonly: `p*': not a valid identifier\n"
            "bash: line 1: readonly: `*': not a valid identifier\n",
        ),
        (
            'unset GLOBIGNORE; declare a=(p*) "${GLOBIGNORE:=*}"; '
            'echo "rc=$?"; declare -p a',
            'rc=1\ndeclare -a a=([0]="p2" [1]="pkg")\n',
            "bash: line 1: declare: `*': not a valid identifier\n",
        ),
        (
            "i=0; export a=$((i+=1)) $(echo b)=$((i+=1)) c=$((i+=1)); "
            'echo "$a$b$c"',
            "123\n",
            "",
        ),
        ('unset v; export ${v:=x}=1 y=$v; echo "$x $y"', "1 x\n", ""),
    ],
)
async def test_every_operand_expands_before_one_pattern_matches(
    line, out, err
):
    # Pinned against GNU bash 5.2 beside files named `pkg` and `p2`: the
    # words expand in the order typed, and an ordinary operand's pattern
    # is matched only then, so it meets the GLOBIGNORE a later word set.
    # An array literal's items are matched at their own place.
    ws = _ws()
    await _run(ws, "cd /data; printf x > pkg; printf x > p2")
    assert await _run(ws, line) == (out, err, 0)


@pytest.mark.asyncio
async def test_unset_expands_its_words():
    out, err, code = await _run(
        _ws(),
        'A=1 B=2 C=3 D=4 E=5; names="A B"; unset $names; '
        'for n in C; do unset "$n"; done; unset $(echo D) {E,F}; '
        'U=(x y z); i=1; unset "U[$i]" U[0]; none=; unset $none; '
        'echo "rc=$? [$A$B$C$D$E] [${U[@]}]"',
    )
    assert (out, err, code) == ("rc=0 [] [z]\n", "", 0)
