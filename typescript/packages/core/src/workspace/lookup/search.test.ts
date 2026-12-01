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

// Pinned against bash 5.2.37. Mirrors python/tests/workspace/lookup/test_search.py.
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

  // A PATH empty or unset searches the working directory: the file runs as
  // the bare name, remembered nowhere and named in full by type, and a name
  // it does not hold is no such file. An empty entry in a longer PATH is the
  // working directory too, spelled `./tool` and remembered so.
  it('searches the working directory for an empty or unset PATH', async () => {
    expect(await run('cd /data/bin && PATH= tool')).toEqual(['tool:tool \n', '', 0])
    expect(await run('(unset PATH; cd /data/bin; tool; nosuch)')).toEqual([
      'tool:tool \n',
      'bash: line 1: nosuch: No such file or directory\n',
      127,
    ])
    expect(await run('(cd /data/bin; PATH=; tool; hash; type tool)')).toEqual([
      'tool:tool \nhash: hash table empty\ntool is /data/bin/tool\n',
      '',
      0,
    ])
    expect(await run('(cd /data/bin; PATH=:/usr/bin; tool; hash -t tool)')).toEqual([
      'tool:./tool \n./tool\n',
      '',
      0,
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
  // A program named by its path runs as itself: PATH is not searched for it
  // again, so neither a PATH without /usr/bin nor a script of its name on
  // PATH stands in, and `exec -c` empties the environment the same way.
  it('does not search again for a program named by its path', async () => {
    const fake =
      "mkdir -p /data/fake && printf 'echo fake\\n' > /data/fake/grep && chmod +x /data/fake/grep; "
    expect(await run(`${fake}(export PATH=/nowhere; /usr/bin/grep -c x /dev/null)`)).toEqual([
      '0\n',
      '',
      1,
    ])
    expect(
      await run(`${fake}(export PATH=/data/fake:/usr/bin; /usr/bin/grep -c x /dev/null)`),
    ).toEqual(['0\n', '', 1])
    expect(await run('(export PATH=/data/off; exec -c /data/bin/tool c)')).toEqual([
      'tool:/data/bin/tool c\n',
      '',
      0,
    ])
  })

  // `command -p` searches the standard PATH alone: a tool only the session's
  // PATH holds is not found.
  it("does not fall back to the session's PATH for command -p", async () => {
    expect(await run('(PATH=/data/bin:/usr/bin; command -p tool)')).toEqual([
      '',
      'bash: line 1: tool: command not found\n',
      127,
    ])
  })

  // A name remembered at another name's program runs that program, and the
  // shell's `exec` reads the table as a command does.
  it('runs a remembered program or file under its name', async () => {
    expect(await run("(hash -p /usr/bin/printf p; p '%s\\n' ok)")).toEqual(['ok\n', '', 0])
    expect(await run('(hash -p /data/bin/tool saved; exec saved a)')).toEqual([
      'tool:/data/bin/tool a\n',
      '',
      0,
    ])
  })

  // A file found past an entry for the working directory gives way to one the
  // working directory holds, each look-up counted; one found through such an
  // entry (`./tool`) is read from there each time, and once gone the name is
  // searched for and remembered afresh.
  it('looks at entries for the working directory again', async () => {
    const here =
      "mkdir -p /data/here && printf 'echo here:$0\\n' > /data/here/tool && chmod +x /data/here/tool; "
    expect(
      await run(
        `${here}(PATH=.:/data/bin:/usr/bin; cd /data; tool; cd /data/here; tool; type tool; hash)`,
      ),
    ).toEqual([
      'tool:/data/bin/tool \nhere:./tool\ntool is hashed (./tool)\n' +
        'hits\tcommand\n   3\t/data/bin/tool\n',
      '',
      0,
    ])
    expect(
      await run(`${here}(PATH=.:/data/bin:/usr/bin; cd /data/here; tool; cd /data; tool; hash)`),
    ).toEqual(['here:./tool\ntool:/data/bin/tool \nhits\tcommand\n   1\t/data/bin/tool\n', '', 0])
  })

  // A name remembered at a relative path runs from the working directory while
  // one runs there, else as remembered.
  it('runs a name remembered at a relative path', async () => {
    expect(await run('(cd /data; hash -p bin/tool t; t; cd /; t)')).toEqual([
      'tool:./bin/tool \n',
      'bash: line 1: bin/tool: No such file or directory\n',
      127,
    ])
  })

  // A script PATH finds gets its words as typed, never the handoff (`--`) an
  // interpreter of its name would get.
  it("gives a script under an interpreter's name its words", async () => {
    const py = 'printf \'echo "py:$*"\\n\' > /data/bin/python3 && chmod +x /data/bin/python3; '
    expect(await run(`${py}PATH=/data/bin:$PATH python3 -c code arg`)).toEqual([
      'py:-c code arg\n',
      '',
      0,
    ])
  })

  // Under `set +h` the shell remembers nothing and `hash` refuses every use, a
  // bad option included; `set -h` turns it back on.
  it('remembers nothing under set +h', async () => {
    expect(
      await run(
        '(PATH=/data/bin:/usr/bin; set +h; tool >/dev/null; type tool; hash;' +
          ' echo rc=$?; hash -q; echo rc=$?; set -h; hash)',
      ),
    ).toEqual([
      'tool is /data/bin/tool\nrc=1\nrc=1\nhash: hash table empty\n',
      'bash: line 1: hash: hashing disabled\n'.repeat(2),
      0,
    ])
  })

  // `type -at` says `file` once for each file PATH holds.
  it('says file for each one under type -at', async () => {
    const two =
      "mkdir -p /data/b2 && printf 'echo two\\n' > /data/b2/tool && chmod +x /data/b2/tool; "
    expect(
      await run(`${two}(PATH=/data/bin:/data/b2:/usr/bin; type -at tool; type -t tool)`),
    ).toEqual(['file\nfile\nfile\n', '', 0])
  })

  // Every program that execs a name follows the session's links on PATH, as a
  // command does: a link at /apps reaches the mounted /data/bin.
  it('follows links on PATH for a program that execs', async () => {
    expect(
      await run(
        'ln -s /data/bin /apps; (export PATH=/apps:/usr/bin; echo x | xargs tool;' +
          ' timeout 5 tool t; nice tool n; find /data/bin -name tool -exec tool f \\;;' +
          ' exec tool z)',
      ),
    ).toEqual([
      'tool:/apps/tool x\ntool:/apps/tool t\ntool:/apps/tool n\n' +
        'tool:/apps/tool f\ntool:/apps/tool z\n',
      '',
      0,
    ])
  })
  // GNU find refuses -execdir while the PATH it hands its commands holds the
  // working directory or a relative entry, before it walks, and exits 1.
  it('refuses find -execdir on a PATH with a relative entry', async () => {
    expect(await run('(export PATH=bin:/usr/bin; find /data/bin -execdir echo {} \\;)')).toEqual([
      '',
      "find: The relative path 'bin' is included in the PATH environment variable, which is insecure in combination with the -execdir action of find.  Please remove that entry from $PATH\n",
      1,
    ])
    expect(await run('(export PATH=/usr/bin:; find /data/bin -execdir echo {} \\;)')).toEqual([
      '',
      'find: The current directory is included in the PATH environment variable, which is insecure in combination with the -execdir action of find.  Please remove the current directory from your $PATH (that is, remove ".", doubled colons, or leading or trailing colons)\n',
      1,
    ])
  })
  // The refusal comes before any walk, so a find that crosses into a mount
  // below its start point (each mount's own find, under -prune) is refused
  // the same way.
  it('refuses find -execdir across mounts on a PATH with a relative entry', async () => {
    const ws = new Workspace(
      { '/data': new RAMVFS(), '/data/inner': new RAMVFS() },
      { mode: MountMode.EXEC },
    )
    await ws.shell('touch /data/a /data/inner/b')
    const io = await ws.shell(
      '(export PATH=bin:/usr/bin; find /data -path /data/x -prune -o -execdir echo {} \\;)',
    )
    expect([stdoutStr(io), io.exitCode]).toEqual(['', 1])
    expect(stderrStr(io).startsWith("find: The relative path 'bin' is included")).toBe(true)
    await ws.close()
  })
})
