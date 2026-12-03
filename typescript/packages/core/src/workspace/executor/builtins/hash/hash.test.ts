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
import { failed, ok, ScriptedMachine } from '../../../../../tests/fixtures/machine.ts'
import { stderrStr, stdoutStr } from '../../../../../tests/workspace/fixtures/workspace_fixture.ts'
import type { RunAnswer } from '../../../../runtime/types.ts'
import { MountMode } from '../../../../types.ts'
import { MachineVFS } from '../../../../vfs/machine/machine.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace.ts'

async function run(line: string): Promise<[string, string, number]> {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.EXEC })
  const io = await ws.shell(
    "mkdir -p /data/bin && printf 'echo t\\n' > /data/bin/t && chmod +x /data/bin/t" +
      ` && hash -r && PATH=/data/bin:$PATH && ${line}`,
  )
  const answer: [string, string, number] = [stdoutStr(io), stderrStr(io), io.exitCode]
  await ws.close()
  return answer
}

// Pinned against bash 5.2.37. Mirrors
// python/tests/workspace/executor/builtins/hash/test_hash.py.
describe('hash', () => {
  // `-l` quotes a pathname or name the shell would split or expand, so each
  // line reads back as the entry it lists, and a fresh `hash NAME` that finds
  // nothing forgets the entry it held.
  it('quotes its words under -l and forgets on a failed rehash', async () => {
    expect(
      await run("hash -p '/x y/$z' 'c$d'; hash -l; hash -p /data/bin/t zz; hash zz; hash -t zz"),
    ).toEqual([
      "builtin hash -p '/x y/$z' 'c$d'\n",
      'bash: line 1: hash: zz: not found\n'.repeat(2),
      1,
    ])
  })

  // `hash NAME` searches and remembers with no hits yet, and a fresh `hash`
  // of a remembered name starts its count again; a name nothing on PATH runs
  // is refused, while a builtin or function is passed over quietly.
  it('remembers names with no hits yet', async () => {
    expect(await run('t >/dev/null; hash t; hash nosuch; hash cd; hash')).toEqual([
      'hits\tcommand\n   0\t/data/bin/t\n',
      'bash: line 1: hash: nosuch: not found\n',
      0,
    ])
  })

  // With nothing remembered the table says so on stdout; `-r` forgets
  // everything and prints nothing, `-l` prints nothing for an empty table.
  it('says an empty table is empty and forgets with -r', async () => {
    expect(await run('hash; t >/dev/null; hash -r; hash -l; hash')).toEqual([
      'hash: hash table empty\nhash: hash table empty\n',
      '',
      0,
    ])
  })

  // `-t` prints where each name is remembered (with the name, for several),
  // counting a hit, and refuses one not remembered; `-d` forgets.
  it('prints with -t and forgets with -d', async () => {
    expect(
      await run('hash t grep; hash -t t; hash -t t grep nosuch; hash -d t; hash -t t'),
    ).toEqual([
      '/data/bin/t\nt\t/data/bin/t\ngrep\t/usr/bin/grep\n',
      'bash: line 1: hash: nosuch: not found\nbash: line 1: hash: t: not found\n',
      1,
    ])
  })

  // `-p` remembers a name at any pathname but a directory, unchecked
  // otherwise, and `-l` lists the table as commands that rebuild it.
  it('remembers a pathname with -p and rebuilds the table with -l', async () => {
    expect(await run('hash -p /x/y zz; hash -p /data/bin dd; hash -l; type zz; zz')).toEqual([
      'builtin hash -p /x/y zz\nzz is hashed (/x/y)\n',
      'bash: line 1: hash: /data/bin: Is a directory\n' +
        'bash: line 1: /x/y: No such file or directory\n',
      127,
    ])
  })

  // A bad option and a missing argument are refused with bash's usage line
  // (exit 2); -t and -d with no name are refused without it (exit 1).
  it.each([
    [
      'hash -x',
      'bash: line 1: hash: -x: invalid option\nhash: usage: hash [-lr] [-p pathname] [-dt] [name ...]\n',
      2,
    ],
    [
      'hash -p',
      'bash: line 1: hash: -p: option requires an argument\nhash: usage: hash [-lr] [-p pathname] [-dt] [name ...]\n',
      2,
    ],
    ['hash -t', 'bash: line 1: hash: -t: option requires an argument\n', 1],
  ])('refuses %s', async (line, said, code) => {
    expect(await run(line)).toEqual(['', said, code])
  })
})

function findsTool(line: string): RunAnswer {
  return line.includes('command -v tool') ? ok('/usr/local/bin/tool\n') : failed('', 1)
}

async function on(ws: Workspace, line: string): Promise<[string, string, number]> {
  const io = await ws.shell(line)
  return [stdoutStr(io), stderrStr(io), io.exitCode]
}

// A program only a machine runs is the machine's to find on its own PATH:
// hash asks that machine, leaves the name out of its table, and refuses one
// the machine lacks. Mirage's own names never reach the machine. Mirrors
// python's test_hash.py.
describe('hash beside a machine', () => {
  it('finds a machine program where the machine does', async () => {
    const dev = new ScriptedMachine('dev', findsTool)
    const ws = new Workspace(
      { '/': new MachineVFS({ root: '/' }), '/data': new RAMVFS() },
      { mode: MountMode.WRITE, machines: { dev } },
    )
    expect(await on(ws, 'hash cat; hash')).toEqual(['hits\tcommand\n   0\t/usr/bin/cat\n', '', 0])
    expect(dev.lines).toEqual([])
    expect(await on(ws, 'hash -r; hash tool; hash')).toEqual(['hash: hash table empty\n', '', 0])
    expect(await on(ws, 'hash nosuch')).toEqual(['', 'bash: line 1: hash: nosuch: not found\n', 1])
    expect(dev.lines.filter((line) => line.includes('find'))).toEqual([])
    await ws.close()
  })
})
