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

// Pinned against bash 5.2.37. Mirrors python/tests/workspace/lookup/test_search.py.

import { describe, expect, it } from 'vitest'
import { stderrStr, stdoutStr } from '../../../tests/workspace/fixtures/workspace_fixture.ts'
import { MountMode } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Workspace } from '../workspace/workspace.ts'

// A script that may run in /data/bin, and one without an execute bit in
// /data/off, both named `tool`.
const SETUP =
  'mkdir -p /data/bin /data/off /data/dir/tool' +
  ` && printf 'echo "tool:$0 $*"\\n' > /data/bin/tool` +
  ' && chmod +x /data/bin/tool' +
  " && printf 'echo off\\n' > /data/off/tool"

async function run(line: string): Promise<[string, string, number]> {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.EXEC })
  await ws.shell(SETUP)
  const io = await ws.shell(line)
  const answer: [string, string, number] = [stdoutStr(io), stderrStr(io), io.exitCode]
  await ws.close()
  return answer
}

describe('command search on PATH', () => {
  // bash runs the file its search found as if its path were typed: $0 is the
  // path, and the words are globbed as any program's are.
  it('runs a file on PATH by name as its path', async () => {
    expect(await run('cd /data && touch a.x b.x && PATH=/data/bin:$PATH tool *.x')).toEqual([
      'tool:/data/bin/tool a.x b.x\n',
      '',
      0,
    ])
  })

  // An executable file wins over an earlier one without an execute bit, and a
  // directory of the name is passed over; with no executable one, the first
  // found is refused as the loader refuses it.
  it('runs the first file that may run', async () => {
    expect(await run('PATH=/data/off:/data/dir:/data/bin tool')).toEqual([
      'tool:/data/bin/tool \n',
      '',
      0,
    ])
    expect(await run('PATH=/data/off tool')).toEqual([
      '',
      'bash: line 1: /data/off/tool: Permission denied\n',
      126,
    ])
  })

  // An empty entry, or PATH unset, is the working directory: the file runs as
  // the bare name, and a name it does not hold is no such file.
  it('searches the working directory for an empty or unset PATH', async () => {
    expect(await run('cd /data/bin && PATH= tool')).toEqual(['tool:tool \n', '', 0])
    expect(await run('(unset PATH; cd /data/bin; tool; nosuch)')).toEqual([
      'tool:tool \n',
      'bash: line 1: nosuch: No such file or directory\n',
      127,
    ])
  })

  // Mirage's own programs live in /usr/bin, which PATH reaches as it reaches
  // any directory: a PATH without it finds no grep.
  it("finds none of Mirage's programs on a PATH that misses /usr/bin", async () => {
    expect(await run('PATH=/data/bin grep x /dev/null')).toEqual([
      '',
      'bash: line 1: grep: command not found\n',
      127,
    ])
  })

  // The shell remembers where it found a name and counts each run there; any
  // assignment to PATH, the same value included, forgets it all.
  it('remembers where it found a name until PATH changes', async () => {
    expect(
      await run(
        'PATH=/data/bin:$PATH; tool >/dev/null; tool >/dev/null; hash; type tool; PATH=$PATH; hash',
      ),
    ).toEqual([
      'hits\tcommand\n   2\t/data/bin/tool\ntool is hashed (/data/bin/tool)\nhash: hash table empty\n',
      '',
      0,
    ])
  })

  // A remembered file runs from where it was found, gone or not, and a prefix
  // that sets PATH searches that PATH and remembers nothing.
  it('runs a remembered file from there and keeps no prefix', async () => {
    expect(
      await run(
        '(PATH=/data/bin:$PATH; tool >/dev/null; rm /data/bin/tool; tool); PATH=/data/off:/data/dir/tool tool; hash',
      ),
    ).toEqual([
      'hash: hash table empty\n',
      'bash: line 1: /data/bin/tool: No such file or directory\n' +
        'bash: line 1: /data/off/tool: Permission denied\n',
      0,
    ])
  })

  // A program that execs a name searches the PATH its environment exports,
  // which a session's own PATH is not until `export PATH`.
  it('searches the exported PATH for a program that execs', async () => {
    expect(await run('PATH=/data/bin:$PATH; env tool a; export PATH; env tool b')).toEqual([
      'tool:/data/bin/tool b\n',
      "env: 'tool': No such file or directory\n",
      0,
    ])
  })

  // A file found without an execute bit is each program's own refusal, in
  // execvp's words, and 126.
  it.each([
    ['echo a | PATH=/data/off:$PATH xargs tool', 'xargs: tool: '],
    ['PATH=/data/off:$PATH timeout 5 tool', "timeout: failed to run command 'tool': "],
    ['PATH=/data/off:$PATH nice tool', "nice: 'tool': "],
    ['PATH=/data/off:$PATH env tool', "env: 'tool': "],
  ])('refuses a file without an execute bit: %s', async (line, said) => {
    expect(await run(line)).toEqual(['', `${said}Permission denied\n`, 126])
  })

  // exec runs the file the shell's search found by its path, and the loader's
  // refusal of one without an execute bit is bash's two lines.
  it('execs the file found and refuses one without an execute bit', async () => {
    expect(await run('(PATH=/data/bin:$PATH; exec tool e)')).toEqual([
      'tool:/data/bin/tool e\n',
      '',
      0,
    ])
    expect(await run('(PATH=/data/off:$PATH; exec tool)')).toEqual([
      '',
      'bash: line 1: /data/off/tool: Permission denied\n' +
        'bash: line 1: exec: /data/off/tool: cannot execute: Permission denied\n',
      126,
    ])
  })
})
