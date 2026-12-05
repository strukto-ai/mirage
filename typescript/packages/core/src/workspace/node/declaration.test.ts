// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

// export/local/declare/readonly, pinned against bash 5.2.37. Mirrors
// python/tests/workspace/node/test_declaration.py.

import { describe, expect, it } from 'vitest'
import { setExplaining } from '../../context/session_context.ts'
import { DryRun } from '../../policy/types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { MountMode } from '../../types.ts'
import { stderrStr, stdoutStr } from '../../../tests/workspace/fixtures/workspace_fixture.ts'
import { Workspace } from '../workspace/workspace.ts'

function makeWs(): Workspace {
  return new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
}

describe('unsetWords', () => {
  it('expands its words', async () => {
    const io = await makeWs().shell(
      'A=1 B=2 C=3 D=4 E=5; names="A B"; unset $names; ' +
        'for n in C; do unset "$n"; done; unset $(echo D) {E,F}; ' +
        'U=(x y z); i=1; unset "U[$i]" U[0]; none=; unset $none; ' +
        'echo "rc=$? [$A$B$C$D$E] [${U[@]}]"',
    )
    expect([stdoutStr(io), stderrStr(io), io.exitCode]).toEqual(['rc=0 [] [z]\n', '', 0])
  })
})

describe('executeDeclaration', () => {
  it('changes only its copy on a deciding line', async () => {
    const ws = makeWs()
    await ws.shell('HELD=1; A=(x y); kept() { :; }')
    const io = await setExplaining(DryRun.DECIDING, () =>
      ws.shell(
        "export E=1; readonly R=1; declare D=1; Y=1; let L=1; ((F=1)); unset HELD 'A[0]'; " +
          'unset -f kept; eval \'V=1\'; echo "$E$R$D$Y$L$F${G:=1}$V${HELD-h}"; declare -F kept',
      ),
    )
    expect(stdoutStr(io)).toBe('11111111h\n')
    expect(stderrStr(io)).toBe('')
    expect(io.exitCode).toBe(1)
    expect(
      stdoutStr(
        await ws.shell(
          'echo "${E-e}${R-r}${D-d}${Y-y}${L-l}${F-f}${G-g}${V-v}$HELD ${A[0]}"; declare -F kept',
        ),
      ),
    ).toBe('erdylfgv1 x\nkept\n')
  })

  it('refuses an unknown option letter before any operand', async () => {
    const ws = makeWs()
    const io = await ws.shell('declare -q NAME')
    expect(stdoutStr(io)).toBe('')
    expect(stderrStr(io)).toBe(
      'bash: line 1: declare: -q: invalid option\n' +
        'declare: usage: declare [-aAfFgiIlnrtux] [name[=value] ...] ' +
        'or declare -p [-aAfFilnrtux] [name ...]\n',
    )
    expect(io.exitCode).toBe(2)
  })

  it('applies a shaping letter to later writes, not the held value', async () => {
    const ws = makeWs()
    const io = await ws.shell('v=MiXeD; declare -l v; declare -p v; v=ABC; declare -p v')
    expect(stdoutStr(io)).toBe('declare -l v="MiXeD"\ndeclare -l v="abc"\n')
  })

  it('drops an unquoted empty expansion by word splitting', async () => {
    // `export $UNSET` is a bare `export` and prints the listing; the
    // quoted form is a real, empty operand and refuses.
    const ws = makeWs()
    expect((await ws.shell('export $NOPE')).exitCode).toBe(0)
    const io = await ws.shell('export "$NOPE"')
    expect(stderrStr(io)).toBe("bash: line 1: export: `': not a valid identifier\n")
    expect(io.exitCode).toBe(1)
  })

  it('leaves the old value intact when a staged array literal refuses', async () => {
    // Array literals are staged, not stored, so `readonly -a a=(y)` on
    // an already-readonly name fails with the old value intact. GNU
    // treats it as a fatal variable-assignment error, so the rest of
    // that line never runs -- the value is read back on the next one.
    const ws = makeWs()
    const io = await ws.shell('readonly -a a=(x); readonly -a a=(y); echo REACHED')
    expect(stderrStr(io)).toBe('bash: line 1: a: readonly variable\n')
    expect(io.exitCode).toBe(1)
    expect(stdoutStr(await ws.shell('declare -p a'))).toBe('declare -ar a=([0]="x")\n')
  })

  // Pinned against GNU bash 5.2: a substitution, an expansion or a splat
  // among a declaration's operands splits into words like any command's,
  // each one a name or an assignment of its own, while the assignment typed
  // as one keeps its value whole.
  it.each([
    ['export $(echo a=1 b=2); echo "[$a$b]"', '[12]\n', ''],
    ['declare $(echo a=1 b=2); echo "[$a$b]"', '[12]\n', ''],
    ['typeset $(echo a=1 b=2); echo "[$a$b]"', '[12]\n', ''],
    ['readonly $(echo a=1 b=2); echo "[$a$b]"', '[12]\n', ''],
    ['f() { local $(echo a=1 b=2); echo "[$a$b]"; }; f; echo "${a-u}"', '[12]\nu\n', ''],
    ['declare -x $(echo a=1) b=2; echo "[$a$b]"', '[12]\n', ''],
    ['export "$(echo a=1 b=2)"; echo "[$a][$b]"', '[1 b=2][]\n', ''],
    ['export a$((1+1))=x; echo "[$a2]"', '[x]\n', ''],
    [
      'export $((1+1)); echo "rc=$?"',
      'rc=1\n',
      "bash: line 1: export: `2': not a valid identifier\n",
    ],
    ["names='p q'; declare $names; declare -p p q", 'declare -- p\ndeclare -- q\n', ''],
    ["A=1 B=2; names='A B'; export $names; export -p | grep -c -E ' (A|B)='", '2\n', ''],
    ["f='-x -r'; declare $f v=1; declare -p v", 'declare -rx v="1"\n', ''],
    ['set -- p=1 q=2; export "$@"; echo "$p$q"', '12\n', ''],
    ['set -- p=1 q=2; export $*; echo "$p$q"', '12\n', ''],
    ['a=(p=1 q=2); declare "${a[@]}"; echo "[$p$q]"', '[12]\n', ''],
    ['export {p,q}=1; echo "$p$q"', '11\n', ''],
    ['v=; export $v x=1; echo "rc=$? [$x]"', 'rc=0 [1]\n', ''],
    ['v=\' \'; export $v x=1; echo "rc=$? [$x]"', 'rc=0 [1]\n', ''],
    ['v=\'a b\'; export x=$v y="$v"; echo "[$x][$y]"', '[a b][a b]\n', ''],
    ['n="p=1 q=2"; export $n > /dev/null r=3 <<< x; echo "$p$q$r"', '123\n', ''],
  ])('expands an operand that is no assignment as any word: %s', async (line, out, err) => {
    const ws = makeWs()
    const io = await ws.shell(line)
    expect([stdoutStr(io), stderrStr(io), io.exitCode]).toEqual([out, err, 0])
  })

  // Pinned against GNU bash 5.2: a declaration reads options up to its
  // first operand, so a dash word after one is a name it refuses, while the
  // operands around it are still declared.
  it.each([
    [
      'export x=1 -p; echo "rc=$?"',
      'rc=1\n',
      "bash: line 1: export: `-p': not a valid identifier\n",
    ],
    ['export x -n; echo "rc=$?"', 'rc=1\n', "bash: line 1: export: `-n': not a valid identifier\n"],
    [
      'declare x=1 -r; echo "rc=$?"; declare -p x',
      'rc=1\ndeclare -- x="1"\n',
      "bash: line 1: declare: `-r': not a valid identifier\n",
    ],
    [
      'declare -r x=1 -x y=2; echo "rc=$?"; declare -p x y',
      'rc=1\ndeclare -r x="1"\ndeclare -r y="2"\n',
      "bash: line 1: declare: `-x': not a valid identifier\n",
    ],
    [
      'declare x +r; echo "rc=$?"',
      'rc=1\n',
      "bash: line 1: declare: `+r': not a valid identifier\n",
    ],
    [
      'v=\'-r\'; declare x=1 $v; echo "rc=$?"; declare -p x',
      'rc=1\ndeclare -- x="1"\n',
      "bash: line 1: declare: `-r': not a valid identifier\n",
    ],
    ['v=\'-x -r\'; declare $v x=1; echo "rc=$?"; declare -p x', 'rc=0\ndeclare -rx x="1"\n', ''],
  ])('ends options at the first operand: %s', async (line, out, err) => {
    const ws = makeWs()
    const io = await ws.shell(line)
    expect([stdoutStr(io), stderrStr(io), io.exitCode]).toEqual([out, err, 0])
  })

  // Pinned against GNU bash 5.2 beside files named `v=1` and `w=1`: the
  // assignment keeps its star, and the same word globs once a quote or an
  // expansion stands in its name.
  it.each([
    ['export v=*; printf \'<%s>\\n\' "$v"', '<*>\n'],
    ["export 'v'=*; printf '<%s>\\n' \"$v\"", '<1>\n'],
    ["export v'='*; printf '<%s>\\n' \"$v\"", '<1>\n'],
    ['n=v; export $n=*; printf \'<%s>\\n\' "$v"', '<1>\n'],
    ['declare w=*; printf \'<%s>\\n\' "$w"', '<*>\n'],
    ["declare 'w'=*; printf '<%s>\\n' \"$w\"", '<1>\n'],
    ['f() { n=w; local $n=*; printf \'<%s>\\n\' "$w"; }; f', '<1>\n'],
    ["set -f; export 'v'=*; printf '<%s>\\n' \"$v\"", '<*>\n'],
  ])('globs only the operand that is no assignment: %s', async (line, out) => {
    const ws = makeWs()
    await ws.shell("cd /data; printf x > 'v=1'; printf x > 'w=1'")
    const io = await ws.shell(line)
    expect([stdoutStr(io), stderrStr(io), io.exitCode]).toEqual([out, '', 0])
  })

  // Pinned against GNU bash 5.2 beside files named `pkg` and `p2`: the words
  // expand in the order typed, and an ordinary operand's pattern is matched
  // only then, so it meets the GLOBIGNORE a later word set. An array
  // literal's items are matched at their own place.
  it.each([
    [
      'unset GLOBIGNORE pkg; export p* "${GLOBIGNORE:=*}"; echo "rc=$? [${pkg-unset}]"',
      'rc=1 [unset]\n',
      "bash: line 1: export: `p*': not a valid identifier\n" +
        "bash: line 1: export: `*': not a valid identifier\n",
    ],
    [
      'unset GLOBIGNORE pkg; export p* x="${GLOBIGNORE:=*}"; echo "rc=$? [${pkg-unset}][$x]"',
      'rc=1 [unset][*]\n',
      "bash: line 1: export: `p*': not a valid identifier\n",
    ],
    [
      'unset GLOBIGNORE; readonly p* "${GLOBIGNORE:=*}"; echo "rc=$?"',
      'rc=1\n',
      "bash: line 1: readonly: `p*': not a valid identifier\n" +
        "bash: line 1: readonly: `*': not a valid identifier\n",
    ],
    [
      'unset GLOBIGNORE; declare a=(p*) "${GLOBIGNORE:=*}"; echo "rc=$?"; declare -p a',
      'rc=1\ndeclare -a a=([0]="p2" [1]="pkg")\n',
      "bash: line 1: declare: `*': not a valid identifier\n",
    ],
    ['i=0; export a=$((i+=1)) $(echo b)=$((i+=1)) c=$((i+=1)); echo "$a$b$c"', '123\n', ''],
    ['unset v; export ${v:=x}=1 y=$v; echo "$x $y"', '1 x\n', ''],
  ])('expands every operand before one pattern matches: %s', async (line, out, err) => {
    const ws = makeWs()
    await ws.shell('cd /data; printf x > pkg; printf x > p2')
    const io = await ws.shell(line)
    expect([stdoutStr(io), stderrStr(io), io.exitCode]).toEqual([out, err, 0])
  })
})
