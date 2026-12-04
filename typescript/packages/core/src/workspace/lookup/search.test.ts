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
import { captured, on, ScriptedMachine } from '../../../tests/fixtures/machine.ts'
import { FakeFiles } from '../../../tests/fixtures/machine_files.ts'
import { stderrStr, stdoutStr } from '../../../tests/workspace/fixtures/workspace_fixture.ts'
import type { ByteSource } from '../../io/types.ts'
import type { Action, CommandContext } from '../../policy/types.ts'
import type { OutputFn, RunAnswer, RunResult } from '../../runtime/types.ts'
import { FileStat, FileType, MountMode, type PathSpec, WritePolicy } from '../../types.ts'
import { MachineVFS } from '../../vfs/machine/machine.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Mount } from '../mount/spec.ts'
import { SessionState } from '../session/session.ts'
import { Workspace } from '../workspace/workspace.ts'
import { searchPath } from './search.ts'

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

  // RAM says at once which of PATH's directories hold nothing under a name,
  // but not for a mount whose commands stage what they write.
  it.each([
    [WritePolicy.UNCONDITIONAL, ['/data/bin/tool']],
    [WritePolicy.STAGED, ['/data/none/tool', '/data/bin/tool']],
  ])('asks a RAM directory without the name nothing when writes are %s', async (write, asked) => {
    const ws = new Workspace(
      { '/data': new Mount(new RAMVFS(), { write }) },
      { mode: MountMode.EXEC },
    )
    await ws.shell(SETUP)
    const stats: (string | PathSpec)[] = []
    const stat = (path: string | PathSpec): Promise<FileStat | null> => {
      stats.push(path)
      return Promise.resolve(
        path === '/data/bin/tool'
          ? new FileStat({ name: 'tool', type: FileType.FILE, mode: 0o755 })
          : null,
      )
    }
    const found = await searchPath(
      'tool',
      new SessionState({ sessionId: 's' }),
      ws.registry,
      stat,
      null,
      '/data/none:/data/bin',
    )
    expect(found.map((file) => file.path)).toEqual(['/data/bin/tool'])
    expect(stats).toEqual(asked)
    await ws.close()
  })
})

const DEC = new TextDecoder()
const ENC = new TextEncoder()

/** An answer from `files` that stats each file as executable. */
function executable(files: FakeFiles): (line: string, data: Uint8Array | null) => RunAnswer {
  return (line, data) => {
    const done = files.answer(line, data)
    return { ...done, stdout: ENC.encode(DEC.decode(done.stdout).replaceAll('f 644', 'f 755')) }
  }
}

/** A machine that counts its connects and records each argv. */
class Spy extends ScriptedMachine {
  connects = 0
  readonly argvs: string[][] = []

  constructor(files: FakeFiles) {
    super('dev', executable(files))
  }

  override connect(): Promise<void> {
    this.connects += 1
    return Promise.resolve()
  }

  protected override execArgv(
    argv: readonly string[],
    stdin: ByteSource | null,
    env: Record<string, string>,
    cwd: string,
    output: OutputFn,
    errors: OutputFn,
  ): Promise<RunResult> {
    this.argvs.push([...argv])
    return super.execArgv(argv, stdin, env, cwd, output, errors)
  }
}

const NO_CAT_OR_PYTEST = {
  preCommand: (ctx: CommandContext): Action | null =>
    ctx.command === 'cat' || ctx.command === 'pytest' ? { kind: 'deny', reason: 'refused' } : null,
}

/** A workspace whose root is a machine holding its own grep and pytest in
 * /usr/local/bin, and `files`, with a store at /workspace the machine never
 * saw. */
async function onMachine(
  refuse = false,
  files: Record<string, string> = {},
  captures: readonly string[] | null = null,
): Promise<[Workspace, Spy]> {
  const held = new Spy(
    new FakeFiles({ '/usr/local/bin/grep': 'x', '/usr/local/bin/pytest': 'x', ...files }),
  )
  const dev = captures === null ? held : captured(held, captures)
  const ws = new Workspace(
    { '/': new MachineVFS({ root: '/' }), '/workspace': new RAMVFS() },
    { mode: MountMode.WRITE, ...on(dev) },
  )
  if (refuse) ws.policies.add(NO_CAT_OR_PYTEST)
  await ws.shell(
    'cd /workspace && echo hi > setup.py && echo foo > file' +
      " && mkdir bin && printf 'echo mine\\n' > bin/grep && chmod +x bin/grep",
  )
  return [ws, dev]
}

async function runIn(ws: Workspace, line: string): Promise<[string, string, number]> {
  const io = await ws.shell(line, { cwd: '/workspace' })
  return [stdoutStr(io), stderrStr(io), io.exitCode]
}

// Mirrors python/tests/workspace/lookup/test_search.py.
describe('command search beside a machine', () => {
  // A bare name never looks on a machine's mount for its file: the machine
  // searches its own PATH for what it runs, and Mirage's own programs live in
  // /usr/bin, so the commands Mirage runs, and the builtins that look them
  // up, leave the machine asleep, a grep of the machine's own in
  // /usr/local/bin notwithstanding.
  it.each([
    ['cat setup.py', 'hi\n'],
    ['grep foo file', 'foo\n'],
    ['which cat', '/usr/bin/cat\n'],
    ['type cat', 'cat is /usr/bin/cat\n'],
    ['type echo', 'echo is a shell builtin\n'],
    ['command -v cat', '/usr/bin/cat\n'],
    ['command -p cat setup.py', 'hi\n'],
    ['hash cat', ''],
    ['env cat setup.py', 'hi\n'],
    ['echo setup.py | xargs cat', 'hi\n'],
    ['timeout 5 cat setup.py', 'hi\n'],
    ['find . -name setup.py -exec cat {} \\;', 'hi\n'],
    ['nice cat setup.py', 'hi\n'],
  ])('never wakes the machine for %s', async (line, out) => {
    const [ws, dev] = await onMachine()
    expect(await runIn(ws, line)).toEqual([out, '', 0])
    expect([dev.connects, dev.argvs]).toEqual([0, []])
    await ws.close()
  })

  it.each(['cat setup.py', 'pytest tests/'])(
    'never wakes the machine for a refused %s',
    async (line) => {
      const [ws, dev] = await onMachine(true)
      const [out, err, code] = await runIn(ws, line)
      expect([out, code]).toEqual(['', 126])
      expect(err.endsWith('Permission denied\n')).toBe(true)
      expect([dev.connects, dev.argvs]).toEqual([0, []])
      await ws.close()
    },
  )

  // A program only the machine runs is left to the machine's own search: it
  // connects to run it, and stats nothing on the way.
  it.each(['pytest tests/', 'pip list', 'make'])(
    'runs %s on the machine without searching it',
    async (line) => {
      const [ws, dev] = await onMachine()
      expect(await runIn(ws, line)).toEqual(['ran\n', '', 0])
      expect(dev.connects).toBe(1)
      expect(dev.argvs.filter((argv) => argv.join(' ').includes('-maxdepth 0'))).toEqual([])
      const words = line.split(' ')
      expect(dev.argvs.at(-1)?.slice(-words.length)).toEqual(words)
      await ws.close()
    },
  )

  it('still runs a workspace program on PATH beside a machine', async () => {
    const [ws, dev] = await onMachine()
    expect(await runIn(ws, 'PATH=/workspace/bin:$PATH grep foo file')).toEqual(['mine\n', '', 0])
    expect(await runIn(ws, 'PATH=/empty grep foo file')).toEqual([
      '',
      'bash: line 1: grep: command not found\n',
      127,
    ])
    expect([dev.connects, dev.argvs]).toEqual([0, []])
    await ws.close()
  })

  // A program named by its path is the machine's to run, as before.
  it('runs a machine program named by its path on the machine', async () => {
    const [ws, dev] = await onMachine()
    expect(await runIn(ws, '/usr/local/bin/grep foo file')).toEqual(['ran\n', '', 0])
    expect(dev.argvs.at(-1)?.slice(-3)).toEqual(['/usr/local/bin/grep', 'foo', 'file'])
    await ws.close()
  })

  // A file on PATH that may not run does not stop the machine that takes
  // the name: the machine runs it, searching its own PATH.
  it('leaves a name to the machine past a file on PATH that may not run', async () => {
    const [ws, dev] = await onMachine()
    await runIn(ws, 'mkdir off && echo x > off/pytest')
    expect(await runIn(ws, 'PATH=/workspace/off:$PATH pytest -q')).toEqual(['ran\n', '', 0])
    expect(dev.argvs.at(-1)?.slice(-2)).toEqual(['pytest', '-q'])
    await ws.close()
  })

  // A name a machine takes by name is the machine's to search for on its own
  // PATH: a PATH without /usr/bin, where Mirage's python3 is not, still runs
  // it there.
  it('leaves a name a machine takes to its own PATH search', async () => {
    const [ws, dev] = await onMachine(false, { '/tmp/venv/bin/python3': 'x' }, [
      '@python',
      '@external',
    ])
    expect(await runIn(ws, 'PATH=/tmp/venv/bin python3 -V')).toEqual(['ran\n', '', 0])
    expect(dev.argvs.at(-1)?.slice(-2)).toEqual(['python3', '-V'])
    expect(dev.argvs.filter((argv) => argv.join(' ').includes('-maxdepth 0'))).toEqual([])
    await ws.close()
  })

  // A folder under /usr/bin that the view leaves to the machine's disk is the
  // machine's own: it is not searched, and Mirage's grep runs.
  it('never wakes the machine for its folder under /usr/bin', async () => {
    const [ws, dev] = await onMachine(false, { '/usr/bin/vendor/grep': 'x' })
    expect(await runIn(ws, 'PATH=/usr/bin/vendor:/usr/bin grep foo file')).toEqual(['foo\n', '', 0])
    expect([dev.connects, dev.argvs]).toEqual([0, []])
    await ws.close()
  })

  // A relative file the user puts in the shell's table is read where it lies,
  // on a machine too.
  it('keeps a relative file hash names on a machine', async () => {
    const [ws] = await onMachine(false, { '/tmp/d/tool': 'x' })
    const io = await ws.shell('hash -p ./tool t; hash -t t; t', { cwd: '/tmp/d' })
    expect([stdoutStr(io), io.exitCode]).toEqual(['./tool\nran\n', 0])
    await ws.close()
  })

  // A link of Mirage's own on PATH to a file on the machine is the user's
  // pick: the file it leads to runs, as on main.
  it('still runs a machine file a link on PATH leads to', async () => {
    const [ws, dev] = await onMachine(false, { '/opt/tools/hello.sh': 'x' })
    await runIn(ws, 'ln -s /opt/tools/hello.sh bin/hello')
    expect(await runIn(ws, 'PATH=/workspace/bin:$PATH hello')).toEqual(['ran\n', '', 0])
    expect(dev.argvs.at(-1)?.slice(-1)).toEqual(['x'])
    await ws.close()
  })
})
