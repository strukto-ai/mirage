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

import { afterEach, describe, expect, it } from 'vitest'
import { stderrStr, stdoutStr } from '../../tests/workspace/fixtures/workspace_fixture.ts'
import { CLI, CLIHandler } from '../commands/cli/types.ts'
import type { Command, CommandFn } from '../commands/types.ts'
import { specOf } from '../commands/spec/builtins.ts'
import { Argument, CommandSpec } from '../commands/spec/types.ts'
import { setCurrentSession } from '../context/session_context.ts'
import { IOResult } from '../io/types.ts'
import { SessionProfile } from '../policy/profile.ts'
import { FileType, MountMode, type FileStat } from '../types.ts'
import { RAMVFS } from '../vfs/ram/ram.ts'
import { RAMNamespaceStore } from './mount/namespace/ram.ts'
import { Workspace } from './workspace/workspace.ts'
import { command } from '../commands/registry.ts'

const ENC = new TextEncoder()

interface GrantsWorkspace {
  ws: Workspace
  a: RAMVFS
  b: RAMVFS
  root: RAMVFS | null
}

const open: Workspace[] = []

function makeGrantsWorkspace(
  options: { rootMount?: boolean; modes?: Record<string, MountMode> } = {},
): GrantsWorkspace {
  const a = new RAMVFS()
  const b = new RAMVFS()
  a.store.files.set('/x.txt', ENC.encode('hi\n'))
  b.store.files.set('/secret.txt', ENC.encode('SECRET\n'))
  const mounts: Record<string, RAMVFS> = { '/a': a, '/b': b }
  let root: RAMVFS | null = null
  if (options.rootMount === true) {
    root = new RAMVFS()
    root.store.files.set('/root.txt', ENC.encode('top\n'))
    mounts['/'] = root
  }
  const modes = options.modes ?? {}
  const specs = Object.fromEntries(
    Object.entries(mounts).map(([prefix, r]) => [
      prefix,
      modes[prefix] !== undefined ? ([r, modes[prefix]] as const) : r,
    ]),
  )
  const ws = new Workspace(specs, {
    mode: MountMode.WRITE,
  })
  open.push(ws)
  return { ws, a, b, root }
}

afterEach(async () => {
  for (const ws of open.splice(0)) await ws.close()
})

describe('per-session mount grants', () => {
  it('read grant blocks command writes but allows reads', async () => {
    const { ws, a } = makeGrantsWorkspace()
    ws.createSession('agent', { mounts: { '/a': MountMode.READ } })

    const ok = await ws.shell('cat /a/x.txt', { sessionId: 'agent' })
    expect(ok.exitCode).toBe(0)
    expect(stdoutStr(ok)).toContain('hi')

    const denied = await ws.shell('rm /a/x.txt', { sessionId: 'agent' })
    expect(denied.exitCode).not.toBe(0)
    expect(stderrStr(denied)).toBe("rm: cannot remove '/a/x.txt': Read-only file system\n")
    expect(a.store.files.has('/x.txt')).toBe(true)
  })

  it('read grant blocks redirect writes', async () => {
    const { ws, a } = makeGrantsWorkspace()
    ws.createSession('agent', { mounts: { '/a': MountMode.READ } })

    const denied = await ws.shell('echo leaked > /a/y.txt', { sessionId: 'agent' })
    expect(denied.exitCode).not.toBe(0)
    expect(stderrStr(denied)).toBe('bash: line 1: /a/y.txt: Read-only file system\n')
    expect(a.store.files.has('/y.txt')).toBe(false)
  })

  // A hidden mount takes a shell-attributed line like a READ-granted
  // one, on `>` and `>>` alike, and the rest of the line keeps running.
  // The mount does not exist for the session, so a create under it
  // answers ENOENT as every read does, rather than an EACCES that would
  // let the session map the hide by probing writes.
  it.each(['echo leaked > /b/y.txt; echo next', 'echo leaked >> /b/y.txt; echo next'])(
    'shell-attributes %s for a hidden mount',
    async (line) => {
      const { ws, b } = makeGrantsWorkspace()
      ws.createSession('agent', { profile: { paths: { hide: ['/b'] } } })

      const denied = await ws.shell(line, { sessionId: 'agent' })
      expect(denied.exitCode).toBe(0)
      expect(stdoutStr(denied)).toBe('next\n')
      expect(stderrStr(denied)).toBe('bash: line 1: /b/y.txt: No such file or directory\n')
      expect(b.store.files.has('/y.txt')).toBe(false)
    },
  )

  it('write grant allows writes', async () => {
    const { ws, a } = makeGrantsWorkspace()
    ws.createSession('agent', { mounts: { '/a': MountMode.WRITE } })

    const io = await ws.shell('echo new > /a/y.txt', { sessionId: 'agent' })
    expect(io.exitCode).toBe(0)
    expect(a.store.files.has('/y.txt')).toBe(true)
  })

  it('grant cannot widen a READ mount', async () => {
    const { ws } = makeGrantsWorkspace({ modes: { '/a': MountMode.READ } })
    ws.createSession('agent', { mounts: { '/a': MountMode.WRITE } })

    const denied = await ws.shell('echo up > /a/y.txt', { sessionId: 'agent' })
    expect(denied.exitCode).not.toBe(0)
    expect(stderrStr(denied)).toBe('bash: line 1: /a/y.txt: Read-only file system\n')
  })

  // A list used to mean "only these mounts are reachable"; a mount a profile
  // does not name now keeps its own mode, so the list would quietly drop
  // the confinement it used to carry.
  it('refuses a bare list of mounts', () => {
    const { ws } = makeGrantsWorkspace()
    expect(() =>
      ws.createSession('agent', { mounts: ['/a'] as unknown as Record<string, unknown> }),
    ).toThrow('mounts must be a mapping of prefix to its settings')
  })

  it('a mount the profile does not name stays reachable', async () => {
    // The behavior change worth pinning: naming one mount is not an
    // allowlist over the rest.
    const { ws } = makeGrantsWorkspace()
    ws.createSession('agent', { mounts: { '/a': MountMode.READ } })

    const io = await ws.shell('cat /b/secret.txt', { sessionId: 'agent' })
    expect(io.exitCode).toBe(0)
    expect(stdoutStr(io)).toContain('SECRET')
  })

  it('a hidden mount reads as absent', async () => {
    // A profile narrows the mounts it names and never decides whether one
    // exists, so keeping a session away from a mount is a hide, and a
    // hide answers ENOENT: naming the mount in a refusal would confirm
    // to the agent exactly what it was not meant to know is there.
    const { ws } = makeGrantsWorkspace()
    ws.createSession('agent', { profile: { paths: { hide: ['/b'] } } })

    const denied = await ws.shell('cat /b/secret.txt', { sessionId: 'agent' })
    expect(denied.exitCode).not.toBe(0)
    expect(stderrStr(denied)).toBe('cat: /b/secret.txt: No such file or directory\n')
    expect(stdoutStr(denied)).not.toContain('SECRET')

    const hiddenListing = await ws.shell('ls /b', { sessionId: 'agent' })
    expect(hiddenListing.exitCode).toBe(2)
    expect(stderrStr(hiddenListing)).toBe("ls: cannot access '/b': No such file or directory\n")

    const listed = await ws.shell('ls /', { sessionId: 'agent' })
    expect(stdoutStr(listed).split(/\s+/)).not.toContain('b')
  })

  it.each(['flat', 'tree'])('never invokes a %s handler bound to a hidden mount', async (shape) => {
    const { ws } = makeGrantsWorkspace()
    const calls: string[] = []
    const leaf = new CommandSpec({
      arguments: [new Argument('paths', { type: 'path', nargs: '*' })],
    })
    for (const prefix of ['/a', '/b']) {
      const run: CommandFn = () => {
        calls.push(prefix)
        return [null, new IOResult()]
      }
      ws.mount(prefix).registerCommands(
        shape === 'flat'
          ? command({ name: 'remote', vfs: null, spec: leaf, fn: run })
          : [
              new CLI({
                spec: new CommandSpec({
                  name: 'remote',
                  subcommands: [new CommandSpec({ name: 'get', arguments: leaf.arguments })],
                }),
                handlers: { get: new CLIHandler({ fn: run }) },
              }),
            ],
      )
    }
    ws.createSession('agent', { profile: { paths: { hide: ['/b'] } } })
    const prog = shape === 'flat' ? 'remote' : 'remote get'
    const visible = await ws.shell(prog, { sessionId: 'agent' })
    expect(visible.exitCode).toBe(0)
    expect(calls).toEqual(['/a'])
    calls.length = 0
    const session = ws.getSession('agent')
    for (const operand of ['/b/secret.txt', '']) {
      session.cwd = shape === 'tree' || operand === '' ? '/b' : '/'
      const refused = await ws.shell(`${prog} ${operand}`, { sessionId: 'agent' })
      if (shape === 'flat' && operand !== '') {
        const gone = await ws.shell(`${prog} /nowhere/secret.txt`, { sessionId: 'agent' })
        expect([refused.exitCode, stderrStr(refused)]).toEqual([
          gone.exitCode,
          stderrStr(gone).replace('/nowhere/', '/b/'),
        ])
        continue
      }
      expect(refused.exitCode).toBe(127)
      expect(stderrStr(refused)).toBe(`bash: line 1: ${prog}: command not found\n`)
      expect(calls).toEqual([])
    }
  })

  it.each([
    'cat /b/f',
    'cat /b/f /a/f',
    'cat /a/f /b/f',
    'cat /b/f.log',
    'cat --help /b/f',
    'ls /b',
    'ls --bogus /b',
    'ls /b /a',
    'stat -c %n /b/f',
    'wc -l /b/f /a/f',
    'rm -f /b/f',
    'find /b /a',
    'cp /b/f /a/g',
    'meter /b/f',
    'meter read /b/f',
    'man meter',
    'xargs cat <<< /b/f',
  ])('a hidden mount reads the same whatever it registers: %s', async (line) => {
    const called: string[] = []
    const own = (name: string, filetype: string | null = null): Command[] =>
      command({
        name,
        vfs: 'ram',
        filetype,
        spec: new CommandSpec({
          arguments: [new Argument('-n'), new Argument('paths', { type: 'path', nargs: '*' })],
        }),
        fn: () => {
          called.push(name)
          return [ENC.encode('own\n'), new IOResult()]
        },
      })
    const answer = async (...commands: Command[]): Promise<unknown> => {
      const { ws, a, b } = makeGrantsWorkspace()
      for (const vfs of [a, b]) vfs.store.files.set('/f', ENC.encode('x\n'))
      ws.mount('/b').registerCommands(commands)
      ws.createSession('agent', { profile: { paths: { hide: ['/b'] } } })
      const io = await ws.shell(line, { sessionId: 'agent' })
      return [io.exitCode, stdoutStr(io), stderrStr(io)]
    }
    const names = ['ls', 'stat', 'wc', 'rm', 'find', 'cp', 'meter', 'meter read']
    const owned = names.flatMap((name) => own(name))
    // The second answers for a file type alone.
    for (const cat of [own('cat'), own('cat', '.log')])
      expect(await answer(...owned, ...cat)).toEqual(await answer())
    expect(called).toEqual([])
  })

  it.each([
    ['wc /b/h', [1, '', 'wc: /b/h: No such file or directory\n']],
    ['wc /b/f /b/h', [1, '', 'wc: /b/h: No such file or directory\n']],
    ['wc /b/k/x', [1, '', 'wc: /b/k/x: No such file or directory\n']],
    ['wc /b/l', [1, '', 'wc: /b/l: No such file or directory\n']],
    ['cd /b; meter h', [1, '', 'meter: h: No such file or directory\n']],
    ['meter --from /b/h /b/f', [1, '', 'meter: /b/h: No such file or directory\n']],
    ['meter -f /b/f -f /b/h', [1, '', 'meter: /b/h: No such file or directory\n']],
    ['tool get /b/h', [1, '', 'tool get: /b/h: No such file or directory\n']],
    ['tool get --from /b/h', [1, '', 'tool get: /b/h: No such file or directory\n']],
    ['xargs wc <<< /b/h', [123, '', 'wc: /b/h: No such file or directory\n']],
    ['cat /b/h /a/x.txt', [1, 'hi\n', 'cat: /b/h: No such file or directory\n']],
  ])("a hidden file is not handed to its mount's own command: %s", async (line, answer) => {
    let called = 0
    const args = [
      new Argument('--from', { type: 'path' }),
      new Argument('-f', { type: 'path', action: 'append' }),
      new Argument('paths', { type: 'path', nargs: '*' }),
    ]
    const fn: CommandFn = () => {
      called += 1
      return [ENC.encode('own\n'), new IOResult()]
    }
    const { ws, b } = makeGrantsWorkspace()
    b.store.files.set('/h', ENC.encode('hidden\n'))
    b.store.files.set('/f', ENC.encode('x\n'))
    ws.mount('/b').registerCommands([
      ...['wc', 'cat', 'meter'].flatMap((name) =>
        command({ name, vfs: 'ram', spec: new CommandSpec({ arguments: args }), fn }),
      ),
      new CLI({
        spec: new CommandSpec({
          name: 'tool',
          subcommands: [new CommandSpec({ name: 'get', arguments: args })],
        }),
        handlers: { get: new CLIHandler({ fn }) },
      }),
    ])
    ws.createSession('agent', { profile: { paths: { hide: ['/b/h', '/b/k'] } } })
    await ws.shell('ln -s /b/h /b/l')
    const io = await ws.shell(line, { sessionId: 'agent' })
    expect([io.exitCode, stdoutStr(io), stderrStr(io)]).toEqual(answer)
    expect(called).toBe(0)
    for (const shown of ['wc /b/f', 'tool get --from /b/f', 'meter'])
      expect(stdoutStr(await ws.shell(shown, { sessionId: 'agent' }))).toBe('own\n')
    expect(called).toBe(3)
    const info = await ws.shell('meter --help /b/h', { sessionId: 'agent' })
    expect(info.exitCode).toBe(0)
    expect(stdoutStr(info)).toBe(stdoutStr(await ws.shell('meter --help')))
  })

  it('a root command is not handed a path of a hidden mount', async () => {
    const { ws } = makeGrantsWorkspace({ rootMount: true })
    const handed: string[][] = []
    ws.mount('/').registerCommands(
      command({
        name: 'stamp',
        vfs: 'ram',
        spec: new CommandSpec({
          arguments: [new Argument('paths', { type: 'path', nargs: '*' })],
        }),
        fn: (_client, paths) => {
          handed.push(paths.map((path) => path.virtual))
          return [ENC.encode('stamp\n'), new IOResult()]
        },
      }),
    )
    ws.createSession('agent', { profile: { paths: { hide: ['/b'] } } })
    for (const line of [
      'stamp /root.txt /b/secret.txt',
      'stamp /b/secret.txt /root.txt',
      'stamp /b/secret.txt',
    ]) {
      const io = await ws.shell(line, { sessionId: 'agent' })
      expect([io.exitCode, stderrStr(io)]).toEqual([
        1,
        'stamp: /b/secret.txt: No such file or directory\n',
      ])
    }
    expect(handed).toEqual([])
    await ws.shell('stamp /root.txt', { sessionId: 'agent' })
    expect(handed).toEqual([['/root.txt']])
  })

  it('a hidden file answers as the builtin says under its options', async () => {
    const { ws, b } = makeGrantsWorkspace()
    b.store.files.set('/h', ENC.encode('hidden\n'))
    b.store.files.set('/f', ENC.encode('x\n'))
    const called: string[][] = []
    ws.mount('/b').registerCommands(
      ['rm', 'ls'].flatMap((name) =>
        command({
          name,
          vfs: 'ram',
          spec: specOf(name),
          fn: (_client, paths) => {
            called.push(paths.map((path) => path.virtual))
            return [ENC.encode('own\n'), new IOResult()]
          },
        }),
      ),
    )
    ws.createSession('agent', { profile: { paths: { hide: ['/b/h'] } } })
    const gone = "rm: cannot remove '/b/h': No such file or directory\n"
    for (const [line, code, err] of [
      ['rm -f /b/h', 0, ''],
      ['rm /b/h', 1, gone],
      ['ls /b/h', 2, "ls: cannot access '/b/h': No such file or directory\n"],
    ] as const) {
      const io = await ws.shell(line, { sessionId: 'agent' })
      expect([io.exitCode, stdoutStr(io), stderrStr(io)]).toEqual([code, '', err])
    }
    expect(called).toEqual([])
    expect(b.store.files.has('/h')).toBe(true)
    await ws.shell('rm -f /b/f', { sessionId: 'agent' })
    expect(called).toEqual([['/b/f']])
  })

  it.each([
    ['rm -f /b/h /b/f', 0, ''],
    ['rm /b/f /b/h', 1, "rm: cannot remove '/b/h': No such file or directory\n"],
    ['md5sum /b/h /b/f', 1, 'md5sum: /b/h: No such file or directory\n'],
    ['cat /b/f /b/h', 1, 'cat: /b/h: No such file or directory\n'],
    ['grep x /b/f /b/h', 2, 'grep: /b/h: No such file or directory\n'],
  ])("a mount's own command takes the files beside a hidden one: %s", async (line, code, err) => {
    const { ws, b } = makeGrantsWorkspace()
    b.store.files.set('/h', ENC.encode('hidden\n'))
    b.store.files.set('/f', ENC.encode('x\n'))
    const called: string[][] = []
    const name = line.split(' ')[0] ?? ''
    ws.mount('/b').registerCommands(
      command({
        name,
        vfs: 'ram',
        spec: specOf(name),
        fn: (_client, paths) => {
          called.push(paths.map((path) => path.virtual))
          return [ENC.encode('own\n'), new IOResult()]
        },
      }),
    )
    ws.createSession('agent', { profile: { paths: { hide: ['/b/h'] } } })
    const io = await ws.shell(line, { sessionId: 'agent' })
    expect([io.exitCode, stdoutStr(io), stderrStr(io)]).toEqual([code, 'own\n', err])
    expect(called).toEqual([['/b/f']])
  })

  it('a dash is standard input only where the command reads it', async () => {
    const { ws, b } = makeGrantsWorkspace({ rootMount: true })
    b.store.files.set('/f', ENC.encode('x\n'))
    b.store.files.set('/-', ENC.encode('hidden\n'))
    const files = new Argument('paths', { type: 'path', nargs: '*' })
    for (const [name, argument] of [
      ['grep', new Argument('-f', { type: 'path', action: 'append' })],
      ['cp', new Argument('-t', { type: 'path' })],
      ['cat', new Argument('-n', { action: 'store_true' })],
    ] as const)
      ws.mount('/b').registerCommands(
        command({
          name,
          vfs: 'ram',
          spec: new CommandSpec({ arguments: [argument, files] }),
          fn: () => [ENC.encode('own\n'), new IOResult()],
        }),
      )
    ws.createSession('agent', { profile: { paths: { hide: ['/b/-'] } } })
    const gone = 'cp: -: No such file or directory\n'
    for (const [line, code, err] of [
      ['echo x | grep -f - /b/f', 0, ''],
      ['cd /b; echo x | cat - f', 0, ''],
      [
        'cd /a; cp -t - /b/f',
        1,
        'cp: paths span multiple mounts (/a/, /b/), cross-mount not supported\n',
      ],
      ['cd /b; cp - f', 1, gone],
    ] as const) {
      const io = await ws.shell(line, { sessionId: 'agent' })
      expect([io.exitCode, stdoutStr(io), stderrStr(io)]).toEqual([
        code,
        code === 0 ? 'own\n' : '',
        err,
      ])
    }
    ws.mount('/b').registerCommands([
      new CLI({
        spec: new CommandSpec({
          name: 'tool',
          subcommands: [new CommandSpec({ name: 'get', arguments: [files] })],
        }),
        handlers: {
          get: new CLIHandler({ fn: () => [ENC.encode('own\n'), new IOResult()] }),
        },
      }),
    ])
    for (const line of ['cp -t - f', 'tool get -']) {
      const io = await ws.shell(`cd /b; ${line}`, { sessionId: 'agent' })
      expect([io.exitCode, stdoutStr(io)]).toEqual([1, ''])
    }
  })

  it('a user-defined root mount is governed like any other', async () => {
    const { ws } = makeGrantsWorkspace({ rootMount: true })
    ws.createSession('no_root', {
      profile: SessionProfile({
        mounts: { '/a': MountMode.WRITE },
        paths: { hide: ['/root.txt'] },
      }),
    })
    ws.createSession('root_ro', { mounts: { '/a': MountMode.WRITE, '/': MountMode.READ } })

    const denied = await ws.shell('cat /root.txt', { sessionId: 'no_root' })
    expect(denied.exitCode).not.toBe(0)
    expect(stderrStr(denied)).toContain('No such file or directory')

    const readOk = await ws.shell('cat /root.txt', { sessionId: 'root_ro' })
    expect(readOk.exitCode).toBe(0)
    expect(stdoutStr(readOk)).toContain('top')

    const writeDenied = await ws.shell('echo x > /root.txt', { sessionId: 'root_ro' })
    expect(writeDenied.exitCode).not.toBe(0)
    expect(stderrStr(writeDenied)).toBe('bash: line 1: /root.txt: Read-only file system\n')
  })

  it('the implicit scratch root keeps pathless commands working', async () => {
    const { ws } = makeGrantsWorkspace()
    ws.createSession('agent', { mounts: { '/a': MountMode.READ } })

    const io = await ws.shell('echo hi | wc -l', { sessionId: 'agent' })
    expect(io.exitCode).toBe(0)
    expect(stdoutStr(io).trim()).toBe('1')
  })

  it('rejects invalid profiles', () => {
    const { ws } = makeGrantsWorkspace()
    expect(() => ws.createSession('agent', { mounts: { '/a': 'admin' as MountMode } })).toThrow(
      'invalid mount mode',
    )
  })

  it('accepts filesystem alias profiles, rejects bit-style forms', () => {
    const { ws } = makeGrantsWorkspace()
    const sess = ws.createSession('agent', { mounts: { '/a': 'rw' } })
    expect(sess.mountModes?.get('/a')).toBe(MountMode.WRITE)
    expect(() => ws.createSession('bits', { mounts: { '/a': 'w' } })).toThrow('invalid mount mode')
  })
})

describe('structure below a mount whose own content is hidden', () => {
  function makeNestedWorkspace(): Workspace {
    const base = new RAMVFS()
    base.store.files.set('/top.txt', ENC.encode('TOP\n'))
    const inner = new RAMVFS()
    inner.store.files.set('/deep.txt', ENC.encode('needle\n'))
    const ws = new Workspace({ '/base': base, '/base/inner': inner }, { mode: MountMode.WRITE })
    open.push(ws)
    return ws
  }

  it('a session can still walk down to the nested mount', async () => {
    // The root listing shows `base` as the traversal path to the nested
    // mount, so readdir and stat on /base answer with the structure; the
    // parent's own hidden content never appears, and a hidden path below
    // it reads as absent rather than as a refusal naming it.
    const ws = makeNestedWorkspace()
    const sess = ws.createSession('agent', {
      profile: { paths: { hide: ['/base/top.txt', '/base/other'] } },
    })
    await setCurrentSession(sess, async () => {
      expect(await ws.dispatch('readdir', '/base')).toEqual(['/base/inner'])
      const st = (await ws.dispatch('stat', '/base')) as FileStat
      expect(st.type).toBe(FileType.DIRECTORY)
      expect(await ws.dispatch('readdir', '/base/inner')).toEqual(['/base/inner/deep.txt'])
      await expect(ws.dispatch('readdir', '/base/other')).rejects.toMatchObject({
        code: 'ENOENT',
      })
    })
  })

  it('a link below a hidden mount stays out of a scoped listing', async () => {
    const { ws } = makeGrantsWorkspace()
    const ln = await ws.shell('ln -s /b/secret.txt /b/leak')
    expect(ln.exitCode).toBe(0)
    const sess = ws.createSession('agent', { profile: { paths: { hide: ['/b'] } } })
    await setCurrentSession(sess, async () => {
      const names = (await ws.dispatch('readdir', '/')) as string[]
      expect(names).not.toContain('/b')
      expect(names).toContain('/a')
    })
    expect((await ws.dispatch('readdir', '/')) as string[]).toContain('/b')
  })
})

describe('sessions on a shared session table', () => {
  it('a session created by one workspace narrows a sibling on the same store', async () => {
    const ram = new RAMVFS()
    const store = new RAMNamespaceStore()
    const wsA = new Workspace({ '/data': ram }, { mode: MountMode.EXEC, sessionStore: store })
    open.push(wsA)
    wsA.createSession('narrow', { mounts: { '/data': MountMode.READ } })
    await wsA.flushSessions()

    const wsB = new Workspace({ '/data': ram }, { mode: MountMode.EXEC, sessionStore: store })
    open.push(wsB)
    const denied = await wsB.shell('echo blocked > /data/x.txt', { sessionId: 'narrow' })
    expect(denied.exitCode).not.toBe(0)
  })
})

describe('nested mount disclosure', () => {
  // `tree` crosses a boundary from the mount table alone: a crossing
  // entry's row is synthesized as a directory without asking any
  // backend, so the dispatcher never sees it and cannot refuse it.
  // Before the session filter, `tree /base` drew `private` and counted
  // it, while `ls`, `find` and `du` on the same tree all hid it.
  function makeNested(): Workspace {
    const base = new RAMVFS()
    const priv = new RAMVFS()
    base.store.files.set('/top.txt', ENC.encode('public\n'))
    priv.store.files.set('/secret.txt', ENC.encode('SECRET\n'))
    const ws = new Workspace({ '/base': base, '/base/private': priv }, { mode: MountMode.WRITE })
    open.push(ws)
    return ws
  }

  it('tree does not disclose a hidden nested mount', async () => {
    const ws = makeNested()
    ws.createSession('agent', { profile: { paths: { hide: ['/base/private'] } } })

    const io = await ws.shell('tree /base', { sessionId: 'agent' })
    expect(io.exitCode).toBe(0)
    expect(stdoutStr(io)).not.toContain('private')
    expect(stdoutStr(io)).toBe('/base\n`-- top.txt\n\n1 directory, 1 file\n')
  })

  it('tree still crosses a visible nested mount', async () => {
    // The filter must not cost a session the mounts it can see.
    const ws = makeNested()
    ws.createSession('agent', { mounts: { '/base': MountMode.READ } })

    const io = await ws.shell('tree /base', { sessionId: 'agent' })
    expect(io.exitCode).toBe(0)
    expect(stdoutStr(io)).toBe(
      '/base\n|-- private\n|   `-- secret.txt\n`-- top.txt\n\n2 directories, 2 files\n',
    )
  })
})
