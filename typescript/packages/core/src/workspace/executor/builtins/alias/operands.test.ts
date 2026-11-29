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

import { describe, expect, it } from 'vitest'

import { getParts, splitEnvPrefix } from '../../../../shell/helpers.ts'
import { parse } from '../../../../shell/parse/parse.ts'
import type { TSNodeLike } from '../../../../shell/types.ts'
import { MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace.ts'
import { assignmentWords } from './operands.ts'

// Mirrors python/tests/workspace/executor/builtins/alias/test_operands.py.

function read(line: string): boolean[] {
  const [, parts] = splitEnvPrefix(getParts(parse(line).children[0] as TSNodeLike))
  return assignmentWords(parts)
}

describe('assignmentWords', () => {
  // bash reads an assignment at parse time: the command word typed as
  // `alias`, and a word opening with a bare name and its `=`. A quote, an
  // escape or an expansion in either makes the word an ordinary one. A
  // subscript runs to the bracket that closes it, over a nested pair and
  // over whatever is quoted or expanded inside (bash 5.2).
  it.each<[string, boolean[]]>([
    ['alias k=*', [false, true]],
    ['alias k+=*', [false, true]],
    ['alias _k9=a*.txt', [false, true]],
    ['alias k[1]=*', [false, true]],
    ['alias k=$v', [false, true]],
    ["alias k='a b'*", [false, true]],
    ['alias -p k=* *', [false, false, true, false]],
    ['alias k[a[1]]=$v', [false, true]],
    ["alias k[']']=$v", [false, true]],
    ['alias k["]"]=$v', [false, true]],
    ['alias k[\\]]=$v', [false, true]],
    ['alias k[]=$v', [false, true]],
    ['alias k[$(echo ])]=$v', [false, true]],
    ['alias k[${n:-]}]=$v', [false, true]],
    ['alias k[a"]"b]=$v', [false, true]],
    ['alias k[a\\ b]=$v', [false, true]],
    ['alias k[1]+=$v', [false, true]],
    ['alias k[a[1]=$v', [false, false]],
    ['alias k[[a]=$v', [false, false]],
    ['alias k[a]]=$v', [false, false]],
    ['alias k[a][b]=$v', [false, false]],
    ['alias k[1]x=$v', [false, false]],
    ['alias k[1=$v', [false, false]],
    ['x=1 alias k=*', [false, true]],
    ['alias ll-a=*', [false, false]],
    ['alias 9k=*', [false, false]],
    ['alias =*', [false, false]],
    ['alias k*', [false, false]],
    ["alias 'k'=*", [false, false]],
    ["alias k'='*", [false, false]],
    ['alias "k"=*', [false, false]],
    ['alias k\\=*', [false, false]],
    ['alias $n=*', [false, false]],
    ['alias ${n:-k}=*', [false, false]],
    ['\\alias k=*', [false, false]],
    ["'alias' k=*", [false, false]],
    ['"alias" k=*', [false, false]],
    ['$a k=*', [false, false]],
    ['command alias k=*', [false, false, false]],
    ['builtin alias k=*', [false, false, false]],
    ['echo k=*', [false, false]],
    ['unalias k=*', [false, false]],
  ])('reads %s off the words as typed', (line, assignments) => {
    expect(read(line)).toEqual(assignments)
  })

  // Pinned against GNU bash 5.2 beside files named `k=1`, `k1=1` and
  // `ll-a=1`: the definition typed bare keeps its star, and the same word
  // globs once a quote, an escape, an expansion or a wrapper stands in the
  // command word or in the name.
  it.each([
    ['alias k=*; alias k', "alias k='*'\n"],
    ['alias k+=*; alias', "alias k+='*'\n"],
    ['alias k[1]=*; alias', "alias k[1]='*'\n"],
    ['alias kk=k* k=*; alias kk k', "alias kk='k*'\nalias k='*'\n"],
    ['alias k=a*.txt; alias k', "alias k='a*.txt'\n"],
    ['k=1 alias k=*; alias k', "alias k='*'\n"],
    ["eval 'alias k=*'; alias k", "alias k='*'\n"],
    ['alias ll-a=*; alias', "alias ll-a='1'\n"],
    ["alias 'k'=*; alias k", "alias k='1'\n"],
    ["alias k'='*; alias k", "alias k='1'\n"],
    ['alias k\\=*; alias k', "alias k='1'\n"],
    ['n=k; alias $n=*; alias k', "alias k='1'\n"],
    ['\\alias k=*; alias k', "alias k='1'\n"],
    ["'alias' k=*; alias k", "alias k='1'\n"],
    ['a=alias; $a k=*; alias k', "alias k='1'\n"],
    ['command alias k=*; alias k', "alias k='1'\n"],
    ['builtin alias k=*; alias k', "alias k='1'\n"],
    ["printf '<%s>\\n' k=*", '<k=1>\n'],
  ])('only an assignment word keeps its glob: %s', async (line, expected) => {
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell(
        "mkdir -p /w; cd /w; printf x > 'k=1'; printf x > 'k1=1'; " +
          "printf x > 'll-a=1'; printf x > 'a b.txt'",
      )
      const io = await ws.shell(line)
      expect(io.stdoutText).toBe(expected)
      expect(io.exitCode).toBe(0)
    } finally {
      await ws.close()
    }
  })

  // Pinned against GNU bash 5.2: the assignment word does not split, a
  // splat joins in it as in any assignment, and the same value splits once
  // the word is an ordinary one, the words a brace expansion makes included.
  it.each([
    ["v='a b'; alias k=$v; alias k", "alias k='a b'\n", ''],
    ["v='a   b'; alias k=$v; alias k", "alias k='a   b'\n", ''],
    ['v=; alias k=$v; alias k', "alias k=''\n", ''],
    ["v='*'; alias k=$v; alias k", "alias k='*'\n", ''],
    ["v='a b'; alias k+=$v; alias", "alias k+='a b'\n", ''],
    ["alias k=$(echo 'a b'); alias k", "alias k='a b'\n", ''],
    ['set -- a b; alias k=$*; alias k', "alias k='a b'\n", ''],
    ['set -- \'a b\' c; alias k="$@"; alias k', "alias k='a b c'\n", ''],
    ['IFS=,; set -- a b; alias k=$*; alias k', "alias k='a,b'\n", ''],
    ['HOME=/h; alias k=a:~/x; alias k', "alias k='a:/h/x'\n", ''],
    ["v='a b'; alias 'k'=$v; alias k", "alias k='a'\n", 'bash: line 1: alias: b: not found\n'],
    ["v='a b'; \\alias k=$v; alias k", "alias k='a'\n", 'bash: line 1: alias: b: not found\n'],
    ["v='a b'; alias k={$v,c}; alias k", "alias k='c'\n", 'bash: line 1: alias: b: not found\n'],
    ["v='a b'; alias k[a[1]]=$v; alias", "alias k[a[1]]='a b'\n", ''],
    ["v='a b'; alias k[']']=$v; alias", "alias k[]]='a b'\n", ''],
    ["v='a b'; alias k[$(echo ])]=$v; alias", "alias k[]]='a b'\n", ''],
    [
      "v='a b'; alias k[a[1]=$v; alias",
      "alias k[a[1]='a'\n",
      'bash: line 1: alias: b: not found\n',
    ],
    [
      "v='a b'; alias k[a][b]=$v; alias",
      "alias k[a][b]='a'\n",
      'bash: line 1: alias: b: not found\n',
    ],
    ["v='a b'; alias k[$v]=$v; alias", '', "bash: line 1: alias: `k[a b]': invalid alias name\n"],
  ])('an assignment word stays one word: %s', async (line, out, err) => {
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const io = await ws.shell(line)
      expect([io.stdoutText, io.stderrText]).toEqual([out, err])
      expect(io.exitCode).toBe(0)
    } finally {
      await ws.close()
    }
  })

  // Pinned against GNU bash 5.2: nullglob drops the unmatched ordinary
  // word, leaving a bare `alias` that lists, and failglob fails the line on
  // it, while the assignment word is never matched at all.
  it.each([
    ["shopt -s nullglob; alias k=zz*; alias 'k'=zz*", "alias k='zz*'\n", '', 0],
    [
      "shopt -s failglob; alias k=zz*; alias k; alias 'k'=zz*; echo no",
      "alias k='zz*'\n",
      'bash: line 1: no match: k=zz*\n',
      1,
    ],
    ["set -f; alias 'k'=*; alias k", "alias k='*'\n", '', 0],
  ])('a glob option reaches only the ordinary word: %s', async (line, out, err, code) => {
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell("mkdir -p /w; cd /w; printf x > 'k=1'")
      const io = await ws.shell(line)
      expect([io.stdoutText, io.stderrText, io.exitCode]).toEqual([out, err, code])
    } finally {
      await ws.close()
    }
  })
})
