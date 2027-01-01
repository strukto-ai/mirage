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

import { StubVFS, makeMount, ReadsMany } from '../../../tests/fixtures/mounted_reads.ts'
import { generic } from '../../commands/builtin/generic_bind/factory.ts'
import { mountPrefixOf } from '../../utils/key_prefix.ts'
import { describe, expect, it, vi } from 'vitest'
import { Command, type CommandFn } from '../../commands/types.ts'
import { CommandSpec, Argument } from '../../commands/spec/types.ts'
import { specOf } from '../../commands/spec/builtins.ts'
import { IOResult, materialize, type ByteSource } from '../../io/types.ts'
import type { RAMState } from '../../core/ram/client.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { revisionFor } from '../../observe/context.ts'
import { ANY_WRITE } from '../../cache/types.ts'
import { BackendClient } from '../../core/api/base.ts'
import { captureLogs } from '../../test-utils.ts'
import { VFS } from '../../vfs/base.ts'
import type { Handed, ReadDirOptions } from '../../vfs/types.ts'
import { eacces, eloop, enoent } from '../../errors/fs.ts'
import { FileStat, FileType, MountMode, PathSpec } from '../../types.ts'
import { Workspace } from '../workspace/workspace.ts'
import { MountEntry } from './mount.ts'
import type { DispatchFn } from '../../runtime/types.ts'
import { Files } from '../files.ts'
import type { Policy } from '../../policy/base.ts'
import { SessionProfile } from '../../policy/profile.ts'
import { command } from '../../commands/registry.ts'

/** A promise to wait on, and what settles it. */
function gate<T = undefined>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

const BASIC_SPEC = new CommandSpec({
  arguments: [new Argument('paths', { metavar: '', type: 'path', nargs: '*' })],
})

const OK_CMD: CommandFn = () => [null, new IOResult({ exitCode: 0 })]

const OK_CMD_STDOUT: CommandFn = () => [new TextEncoder().encode('ok'), new IOResult()]

describe('Mount constructor validation', () => {
  it('requires prefix to start with /', () => {
    expect(() => new MountEntry({ prefix: 'ram/', vfs: new StubVFS() })).toThrow(/start with/)
  })

  it('requires prefix to end with /', () => {
    expect(() => new MountEntry({ prefix: '/ram', vfs: new StubVFS() })).toThrow(/end with/)
  })

  it('rejects double-slash prefixes', () => {
    expect(() => new MountEntry({ prefix: '//ram/', vfs: new StubVFS() })).toThrow(/\/\//)
  })

  it('defaults mode to READ', () => {
    const m = new MountEntry({ prefix: '/ram/', vfs: new StubVFS() })
    expect(m.mode).toBe(MountMode.READ)
  })

  it('rejects a renderer that names no method', () => {
    class MisnamedRenderer extends StubVFS {
      override readonly renderers: Readonly<Record<string, string>> = { '.doc': 'renderDoc' }
    }
    expect(() => new MountEntry({ prefix: '/ram/', vfs: new MisnamedRenderer() })).toThrow(
      "'renderDoc', which is not a method",
    )
  })
})

describe('Mount.resolveCommand fallback chain', () => {
  it('prefers filetype-specific over VFS-specific', () => {
    const m = makeMount()
    const [generic] = command({ name: 'cat', vfs: 'ram', spec: BASIC_SPEC, fn: OK_CMD })
    const [json] = command({
      name: 'cat',
      vfs: 'ram',
      spec: BASIC_SPEC,
      fn: OK_CMD,
      filetype: '.json',
    })
    if (generic === undefined || json === undefined) throw new Error('missing')
    m.register(generic)
    m.register(json)
    expect(m.resolveCommand('cat', '.json')).toBe(json)
    expect(m.resolveCommand('cat', '.csv')).toBe(generic)
  })

  it('falls back to general when no VFS-specific match', () => {
    const m = makeMount()
    const [echo] = command({ name: 'echo', vfs: null, spec: BASIC_SPEC, fn: OK_CMD })
    if (echo === undefined) throw new Error('missing')
    m.registerGeneral(echo)
    expect(m.resolveCommand('echo')).toBe(echo)
  })

  it('returns null when nothing matches', () => {
    const m = makeMount()
    expect(m.resolveCommand('nope')).toBeNull()
  })

  it('keeps the shared command for other files when a filetype command is added', () => {
    const m = makeMount()
    const shared = generic('cat')
    m.registerGeneral(shared)
    const [csv] = command({
      name: 'cat',
      vfs: null,
      spec: BASIC_SPEC,
      fn: OK_CMD,
      filetype: '.csv',
    })
    if (csv === undefined) throw new Error('missing')
    m.registerCommands([csv])
    expect(m.resolveCommand('cat', '.csv')).toBe(csv)
    expect(m.resolveCommand('cat', '.txt')).toBe(shared)
  })
})

describe('Mount.runCommand glob operands', () => {
  // The dispatcher hands a pattern to the handler whole. Resolving is the
  // handler's job, done once through the shared adapter, which is where
  // the namespace facts (links, nested mount roots, a trailing slash) are
  // in view; the mount's own glob cannot see them, so expanding here
  // would destroy what the handler needs. Python's dispatcher never
  // expands either.
  class GlobbingVFS extends StubVFS {
    override readdir(): Promise<FileStat[]> {
      return Promise.resolve([new FileStat({ name: 'a.txt', type: FileType.FILE })])
    }
  }
  const pattern = new PathSpec({
    virtual: '/ram/*.txt',
    directory: '/ram/',
    vfsPath: '*.txt',
    pattern: '*.txt',
    resolved: false,
    rawPath: '*.txt',
  })

  it('hands the pattern to the handler rather than expanding it', async () => {
    const vfs = new GlobbingVFS()
    const m = new MountEntry({ prefix: '/ram/', vfs, mode: MountMode.WRITE })
    let got: string[] = []
    const [cmd] = command({
      name: 'cat',
      vfs: 'ram',
      spec: BASIC_SPEC,
      fn: (_a, paths) => {
        got = paths.map((p) => p.virtual)
        return [null, new IOResult({ exitCode: 0 })]
      },
    })
    if (cmd === undefined) throw new Error('missing')
    m.register(cmd)
    await m.runCommand('cat', [pattern], [], {})
    expect(got).toEqual(['/ram/*.txt'])
  })
})

describe('Mount.specFor', () => {
  it('returns the registered spec', () => {
    const m = makeMount()
    const [cmd] = command({ name: 'cat', vfs: 'ram', spec: BASIC_SPEC, fn: OK_CMD })
    if (cmd === undefined) throw new Error('missing')
    m.register(cmd)
    expect(m.specFor('cat')).toBe(cmd.spec)
  })

  it('returns null for unknown commands', () => {
    expect(makeMount().specFor('nope')).toBeNull()
  })
})

describe('Mount.runCommand', () => {
  it.each([
    [MountMode.READ, false, 'version'],
    [MountMode.READ, true, 'version'],
    [MountMode.WRITE, false, 'version'],
    [MountMode.WRITE, true, 'version'],
    [MountMode.READ, false, 'help'],
    [MountMode.READ, true, 'help'],
    [MountMode.WRITE, false, 'help'],
    [MountMode.WRITE, true, 'help'],
  ] as const)(
    'only wrapper responses bypass the write guard: %s declared=%s %s',
    async (mode, declared, flag) => {
      const vfs = new RAMVFS()
      const m = new MountEntry({ prefix: '/ram/', vfs, mode })
      const calls: string[] = []
      const [cmd] = command<RAMState>({
        name: 'mutate',
        vfs: 'ram',
        spec: new CommandSpec({
          arguments: [...(declared ? [new Argument(`--${flag}`, { action: 'store_true' })] : [])],
        }),
        write: true,
        fn: (client) => {
          calls.push('handler')
          client.store.files.set('/changed', new TextEncoder().encode('changed'))
          return [new TextEncoder().encode('custom version\n'), new IOResult()]
        },
      })
      if (cmd === undefined) throw new Error('missing command')
      m.register(cmd)
      const [stdout, io] = await m.runCommand('mutate', [], [], { [flag]: true })
      const output = new TextDecoder().decode(await materialize(stdout))
      // A declared --help is still answered by the command's wrapper, but
      // the guard reads only the spec, so a read-only mount refuses it.
      if (declared && mode === MountMode.READ) {
        expect(io.exitCode).toBe(1)
        expect(new TextDecoder().decode(io.stderr as Uint8Array)).toBe(
          'mutate: read-only mount at /ram/\n',
        )
        expect(calls).toEqual([])
        expect(vfs.store.files.has('/changed')).toBe(false)
      } else if (declared && flag === 'version') {
        expect(io.exitCode).toBe(0)
        expect(output).toBe('custom version\n')
        expect(calls).toEqual(['handler'])
        expect(new TextDecoder().decode(vfs.store.files.get('/changed'))).toBe('changed')
      } else {
        expect(io.exitCode).toBe(0)
        expect(output).not.toBe('')
        expect(calls).toEqual([])
        expect(vfs.store.files.has('/changed')).toBe(false)
      }
    },
  )

  it('refuses a generic run with no workspace files', async () => {
    // A generic reaches files only through its line's own; run bare, none.
    const vfs = new RAMVFS()
    const m = new MountEntry({ prefix: '/rw/', vfs, mode: MountMode.WRITE })
    m.register(generic('tee'))
    const [stdout, io] = await m.runCommand(
      'tee',
      [PathSpec.fromStrPath('/rw/f')],
      [],
      {},
      {
        stdin: new TextEncoder().encode('x'),
      },
    )
    await materialize(stdout)
    expect(io.exitCode).toBe(1)
    expect(new TextDecoder().decode(await io.materializeStderr())).toBe('tee: no workspace files\n')
    expect(vfs.store.files.has('/f')).toBe(false)
  })

  it('returns 127 for unknown command', async () => {
    const m = makeMount()
    const [, io] = await m.runCommand('nope', [], [], {})
    expect(io.exitCode).toBe(127)
    expect(new TextDecoder().decode(io.stderr as Uint8Array)).toMatch(/command not found/)
  })

  it('dispatches to a registered command and returns its IOResult', async () => {
    const m = makeMount()
    const [cmd] = command({
      name: 'cat',
      vfs: 'ram',
      spec: BASIC_SPEC,
      fn: OK_CMD_STDOUT,
    })
    if (cmd === undefined) throw new Error('missing')
    m.register(cmd)
    const [stdout, io] = await m.runCommand('cat', [PathSpec.fromStrPath('/x.txt')], [], {})
    expect(io.exitCode).toBe(0)
    expect(await materialize(stdout)).toEqual(new TextEncoder().encode('ok'))
  })

  it('rejects write commands on a READ mount', async () => {
    const m = makeMount(MountMode.READ)
    const [wcmd] = command({
      name: 'rm',
      vfs: 'ram',
      spec: BASIC_SPEC,
      fn: OK_CMD,
      write: true,
    })
    if (wcmd === undefined) throw new Error('missing')
    m.register(wcmd)
    const [, io] = await m.runCommand('rm', [PathSpec.fromStrPath('/x')], [], {})
    expect(io.exitCode).toBe(1)
    expect(new TextDecoder().decode(io.stderr as Uint8Array)).toMatch(/read-only/)
  })

  it('terminates the read-only refusal with a newline', async () => {
    // stderr accumulates across a line, so an unterminated refusal ran
    // into the next one: `{ rm /ro/a; rm /ro/b; }` printed the single
    // line `rm: read-only mount at /ro/rm: read-only mount at /ro/`.
    const m = makeMount(MountMode.READ)
    const [wcmd] = command({
      name: 'rm',
      vfs: 'ram',
      spec: BASIC_SPEC,
      fn: OK_CMD,
      write: true,
    })
    if (wcmd === undefined) throw new Error('missing')
    m.register(wcmd)
    const [, io] = await m.runCommand('rm', [PathSpec.fromStrPath('/x')], [], {})
    expect(new TextDecoder().decode(io.stderr as Uint8Array)).toBe(
      `rm: read-only mount at ${m.prefix}\n`,
    )
  })

  it.each([
    [MountMode.READ, false],
    [MountMode.READ, true],
    [MountMode.WRITE, false],
    [MountMode.WRITE, true],
  ])(
    'refuses up front only a write command the dispatcher cannot see (%s, builtin %s)',
    async (mode, builtin) => {
      // The dispatcher refuses a builtin's writes, not a user command's.
      const m = makeMount(mode)
      const calls: number[] = []
      const [cmd] = command({
        name: 'filter',
        vfs: 'ram',
        spec: BASIC_SPEC,
        write: true,
        fn: (_client, paths) => {
          calls.push(paths.length)
          return [new TextEncoder().encode('ran\n'), new IOResult()]
        },
      })
      if (cmd === undefined) throw new Error('missing')
      if (builtin) m.registerBuiltinCommands([cmd])
      else m.register(cmd)
      const [stdout, io] = await m.runCommand('filter', [PathSpec.fromStrPath('/a')], [], {})
      if (mode === MountMode.READ && !builtin) {
        expect(io.exitCode).toBe(1)
        expect(new TextDecoder().decode(io.stderr as Uint8Array)).toBe(
          `filter: read-only mount at ${m.prefix}\n`,
        )
        expect(calls).toEqual([])
      } else {
        expect(io.exitCode).toBe(0)
        expect(new TextDecoder().decode(await materialize(stdout))).toBe('ran\n')
        expect(calls).toEqual([1])
      }
    },
  )

  it('passes the mount prefix through PathSpecs given to the command', async () => {
    const m = makeMount()
    let seenPrefix: string | null = null
    const fn: CommandFn = (_client, paths) => {
      seenPrefix =
        (paths[0] === undefined ? undefined : mountPrefixOf(paths[0].virtual, paths[0].vfsPath)) ??
        null
      return [null, new IOResult()]
    }
    const [cmd] = command({ name: 'cat', vfs: 'ram', spec: BASIC_SPEC, fn })
    if (cmd === undefined) throw new Error('missing')
    m.register(cmd)
    await m.runCommand('cat', [PathSpec.fromStrPath('/ram/hello.txt')], [], {})
    expect(seenPrefix).toBe('/ram')
  })

  it('a directory does not route to a filetype handler', async () => {
    // A filetype handler is chosen from the operand's NAME, and a
    // directory can carry any extension, so without a type check `cat`
    // on a directory named `dir.tally` runs the renderer, which reads
    // bytes that are not there and reports ENOENT: registering a
    // renderer made the command worse than the built-in it replaced.
    const m = makeMount()
    const fired: string[] = []
    const renderer: CommandFn = (_client, paths) => {
      fired.push(paths[0]?.virtual ?? '')
      return [new TextEncoder().encode('rendered\n'), new IOResult()]
    }
    const builtins: string[] = []
    const builtin: CommandFn = (_client, paths) => {
      builtins.push(paths[0]?.virtual ?? '')
      return [null, new IOResult()]
    }
    const [plain] = command({ name: 'cat', vfs: 'ram', spec: BASIC_SPEC, fn: builtin })
    const [typed] = command({
      name: 'cat',
      vfs: 'ram',
      spec: BASIC_SPEC,
      fn: renderer,
      filetype: '.tally',
    })
    if (plain === undefined || typed === undefined) throw new Error('missing')
    m.register(plain)
    m.register(typed)
    const dispatch: DispatchFn = (name, p) => {
      expect(name).toBe('stat')
      return Promise.resolve([
        p.virtual.endsWith('dir.tally')
          ? new FileStat({ name: p.virtual, type: FileType.DIRECTORY })
          : new FileStat({ name: p.virtual, type: FileType.FILE, size: 4 }),
        new IOResult(),
      ])
    }
    const vfs = new Files(dispatch, null, null, { logOps: false })

    await m.runCommand('cat', [PathSpec.fromStrPath('/dir.tally')], [], {}, { vfs })
    expect(fired).toEqual([])
    expect(builtins).toEqual(['/dir.tally'])

    await m.runCommand('cat', [PathSpec.fromStrPath('/file.tally')], [], {}, { vfs })
    expect(fired).toEqual(['/file.tally'])
  })
})

describe('Mount.call', () => {
  it('dispatches to the VFS function', async () => {
    class Reading extends StubVFS {
      override read(path: PathSpec): Promise<Uint8Array> {
        return Promise.resolve(new TextEncoder().encode(path.virtual))
      }
    }
    const m = makeMount(MountMode.WRITE, new Reading())
    const result = await m.call('read', '/x.txt')
    expect(result).toBeInstanceOf(Uint8Array)
  })

  it('throws on unknown op', async () => {
    const m = makeMount()
    await expect(m.call('nope', '/x')).rejects.toThrow(/no op/)
  })
})

describe('a lookup beside another', () => {
  it('finds a file a listing landing beside it names', async () => {
    const row = new FileStat({ name: 'a', size: 1, type: FileType.FILE })
    class Drive extends StubVFS {
      override readonly handed = { read: ['entry'] } as const
      override read(path: PathSpec, handed?: Handed): Promise<Uint8Array> {
        if (handed?.entry == null) return Promise.reject(enoent(path))
        return Promise.resolve(new Uint8Array(1))
      }
      override readdir(): Promise<FileStat[]> {
        return Promise.resolve([row])
      }
      override write(): Promise<void> {
        return Promise.resolve()
      }
    }
    const m = makeMount(MountMode.WRITE, new Drive())
    await m.index.setDir('/ram/w', [])
    const listDir = m.index.listDir.bind(m.index)
    vi.spyOn(m.index, 'listDir').mockImplementationOnce(async (...args) => {
      const stale = await listDir(...args)
      await m.index.setDir('/ram/w', [['a', row]])
      return stale
    })
    await expect(m.call('read', '/ram/w/a')).resolves.toBeInstanceOf(Uint8Array)
  })
})

describe('Mount.revisions', () => {
  it('starts empty and exposes the revisions map directly', () => {
    const m = makeMount()
    expect(m.revisions.size).toBe(0)
  })

  it('exposes installed pins to read functions via revisionFor during call', async () => {
    let observed: string | null = '<unset>'
    class Pinned extends StubVFS {
      override read(path: PathSpec): Promise<Uint8Array> {
        observed = revisionFor(path.virtual)
        return Promise.resolve(new Uint8Array())
      }
    }
    const m = makeMount(MountMode.WRITE, new Pinned())
    m.revisions.set('/ram/x.txt', 'rev-1')
    await m.call('read', '/ram/x.txt')
    expect(observed).toBe('rev-1')
  })

  it('does not leak revisions outside the call scope', async () => {
    class Empty extends StubVFS {
      override read(): Promise<Uint8Array> {
        return Promise.resolve(new Uint8Array())
      }
    }
    const m = makeMount(MountMode.WRITE, new Empty())
    m.revisions.set('/ram/x.txt', 'rev-1')
    await m.call('read', '/ram/x.txt')
    expect(revisionFor('/ram/x.txt')).toBeNull()
  })
})

it('a builtin command is still held at its write', async () => {
  const vfs = new RAMVFS()
  vfs.store.files.set('/a', new TextEncoder().encode('original'))
  const ws = new Workspace({ '/ram/': [vfs, MountMode.READ] }, { mode: MountMode.WRITE })
  try {
    // The write is refused where it happens and gzip says so in its own
    // words (the fatal write_error form), leaving the store untouched.
    const io = await ws.shell('gzip /ram/a')
    expect([io.exitCode, new TextDecoder().decode(io.stderr)]).toEqual([
      1,
      '\ngzip: /ram/a.gz: Read-only file system\n',
    ])
    expect([...vfs.store.files.entries()]).toEqual([['/a', new TextEncoder().encode('original')]])
  } finally {
    await ws.close()
  }
})

it('runs a command registered for one filetype only on that filetype', async () => {
  const ws = new Workspace({ '/ram/': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('echo hit > /ram/x.csv; echo hit > /ram/x.txt')
    ws.mount('/ram/').registerCommands(
      command({
        name: 'summarize',
        vfs: null,
        spec: BASIC_SPEC,
        fn: OK_CMD_STDOUT,
        filetype: '.csv',
      }),
    )
    const csv = await ws.shell('summarize /ram/x.csv')
    const txt = await ws.shell('summarize /ram/x.txt')
    expect([csv.exitCode, csv.stdoutText]).toEqual([0, 'ok'])
    expect([txt.exitCode, txt.stderrText]).toEqual([
      127,
      'bash: line 1: summarize: command not found',
    ])
  } finally {
    await ws.close()
  }
})

// The per-program refusal voices and codes (grep's 2, diff's prefixed hint,
// CPython's and curl's wording, tar's old-option 2) describe the real
// program, so a command a mount registers under its name is refused like the
// control `mycmd`.
it.each(['grep', 'diff', 'python3', 'curl', 'tar', 'mycmd'])(
  'refuses a borrowed %s like a custom command',
  async (name) => {
    const ws = new Workspace({ '/data/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const spec = new CommandSpec({
        arguments: [
          new Argument('-k'),
          new Argument('--quiet', { action: 'store_true' }),
          new Argument('--max', { type: 'float' }),
          new Argument('rest', { nargs: '*' }),
        ],
        oldOptionStyle: true,
      })
      ws.mount('/data/').register(new Command({ name, spec, vfs: null, fn: OK_CMD_STDOUT }))
      const ok = await ws.shell(`cd /data && ${name} -k a x`)
      expect([ok.exitCode, ok.stdoutText]).toEqual([0, 'ok'])
      for (const [words, line] of [
        ['--bogus x', "unrecognized option '--bogus'"],
        ['-k', "option requires an argument -- 'k'"],
        ['--quiet=x', "option '--quiet' doesn't allow an argument"],
        ['--max=z', "invalid float value: 'z' for '--max'"],
        ['k', "Old option 'k' requires an argument."],
      ] as const) {
        const refused = await ws.shell(`cd /data && ${name} ${words}`)
        expect([words, refused.exitCode, refused.stderrText]).toEqual([
          words,
          1,
          `${name}: ${line}\nTry '${name} --help' for more information.\n`,
        ])
      }
    } finally {
      await ws.close()
    }
  },
)

it.each(['cat', 'stat', 'ls'])(
  'checks both grammars before running cross-mount %s',
  async (name) => {
    const ws = new Workspace({ '/a': new RAMVFS(), '/b': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const privateRun = vi.fn(OK_CMD_STDOUT)
      // It reads its first operand as text.
      const spec = new CommandSpec({
        arguments: [new Argument('label'), new Argument('paths', { type: 'path', nargs: '*' })],
      })
      ws.mount('/b').register(new Command({ name, spec, vfs: null, fn: privateRun }))
      expect((await ws.shell('touch /a/file /b/file')).exitCode).toBe(0)
      for (const paths of ['/a/file /b/file', '/b/file /a/file']) {
        const result = await ws.shell(`${name} ${paths}`)
        expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
          2,
          '',
          `${name}: incompatible command grammar for /b/file\n`,
        ])
      }
      expect(privateRun).not.toHaveBeenCalled()
      expect((await ws.shell(`cd /b; ${name} x file`)).stdoutText).toBe('ok')
    } finally {
      await ws.close()
    }
  },
)

it.each([
  ['grep', '-R', '-r'],
  ['rg', '-L', '--no-follow'],
])('checks the owner of a followed %s link', async (name, follow, skip) => {
  const ws = new Workspace({ '/a/': new RAMVFS(), '/b/': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    let calls = 0
    const privateSearch: CommandFn = () => {
      calls++
      return [new TextEncoder().encode('private\n'), new IOResult()]
    }
    ws.mount('/b/').register(
      new Command({
        name,
        spec: new CommandSpec({ arguments: [new Argument('rest', { nargs: '*' })] }),
        vfs: null,
        fn: privateSearch,
      }),
    )
    const setup = await ws.shell(
      'mkdir /a/tree && echo match > /b/data && ln -s /b/data /a/tree/alias',
    )
    expect(setup.exitCode).toBe(0)
    const skipped = await ws.shell(`cd /a && ${name} ${skip} match tree`)
    expect([skipped.exitCode, skipped.stdoutText, skipped.stderrText]).toEqual([1, '', ''])
    const followed = await ws.shell(`cd /a && ${name} ${follow} match tree`)
    expect([followed.exitCode, followed.stdoutText, followed.stderrText]).toEqual([
      2,
      '',
      `${name}: incompatible command grammar for tree/alias\n`,
    ])
    expect(calls).toBe(0)
  } finally {
    await ws.close()
  }
})

it('rechecks the selected search registration at the native call', async () => {
  const ws = new Workspace({ '/a/': new RAMVFS(), '/b/': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    const calls: string[] = []
    await ws.shell('touch /a/file /b/file')
    const replacement: CommandFn = () => {
      calls.push('replacement')
      return [new TextEncoder().encode('private\n'), new IOResult()]
    }
    const first: CommandFn = () => {
      calls.push('first')
      ws.mount('/b/').register(
        new Command({ name: 'grep', spec: new CommandSpec(), vfs: null, fn: replacement }),
      )
      return [new TextEncoder().encode('/a/file:hit\n'), new IOResult()]
    }
    ws.mount('/a/').register(
      new Command({ name: 'grep', spec: specOf('grep'), vfs: null, fn: first }),
    )
    const result = await ws.shell('grep hit /a/file /b/file')
    expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
      2,
      '/a/file:hit\n',
      'grep: incompatible command grammar for /b/file\n',
    ])
    expect(calls).toEqual(['first'])
  } finally {
    await ws.close()
  }
})

const ECHO_CMD: CommandFn = (_client, paths, texts) => [
  new TextEncoder().encode(JSON.stringify([paths.map((p) => p.virtual), texts])),
  new IOResult(),
]

// The steps that read a line with the builtin's grammar before routing
// (find's expression, the implied `.`, the program file, a path flag's mount,
// the help page) belong to the builtin, so a command a mount registers under
// its name runs as the control `mycmd` does.
it.each(['find --mode=a x', 'rg x', 'grep -f a x', 'sort -o /b/out x', 'grep --help'])(
  'routes a borrowed `%s` like a custom command',
  async (line) => {
    const ws = new Workspace(
      { '/a/': new RAMVFS(), '/b/': new RAMVFS() },
      { mode: MountMode.WRITE },
    )
    try {
      const [name = '', ...words] = line.split(' ')
      const spec = new CommandSpec({
        arguments: [
          new Argument('--mode'),
          new Argument('-f'),
          new Argument('-o'),
          new Argument('rest', { nargs: '*' }),
        ],
      })
      for (const registered of [name, 'mycmd']) {
        ws.mount('/a/').register(new Command({ name: registered, spec, vfs: null, fn: ECHO_CMD }))
      }
      const borrowed = await ws.shell(`cd /a && ${line}`)
      const control = await ws.shell(`cd /a && mycmd ${words.join(' ')}`)
      expect([borrowed.exitCode, borrowed.stdoutText, borrowed.stderrText]).toEqual([
        control.exitCode,
        control.stdoutText,
        control.stderrText.replaceAll('mycmd', name),
      ])
    } finally {
      await ws.close()
    }
  },
)

// The mount a line runs on is picked by the words in operand slots that were
// classified as paths, read by position: never a file an option reads, even
// one an operand repeats, nor a word the cwd's spec left as text. /a borrows
// grep (text operands), find and rg (path operands); the builtin rg reads
// `/a/patterns` and a lone `/b/input` as its pattern, a text slot, so those
// lines run on /a, where a path on /b is refused rather than handed to /a's rg.
// Only the paths the borrowed spec reads count, its option values included:
// grep's `-f` takes text, so `/b/input` there is no path, and rg's takes a
// path.
const SPAN = 'rg: paths span multiple mounts (/a/, /b/), cross-mount not supported\n'

it.each([
  ['cd /b && grep -f /a/patterns /b/input', 0, 'hi\n', ''],
  [
    'cd /b && grep -f /a/patterns /b/input /a/patterns',
    2,
    '',
    'grep: incompatible command grammar for /a/patterns\n',
  ],
  ['cd /a && grep hi /b/input', 0, '[[],["hi","/b/input"]]', ''],
  ['cd /b && grep -f /b/input /a/x', 0, '[[],["/a/x"]]', ''],
  ['cd /a && rg /a/patterns /b/input', 0, '/a/patterns\n', ''],
  ['cd /a && rg /b/input', 2, '', SPAN],
  ['cd /a && rg /b/input /a/patterns', 2, '', SPAN],
  ['cd /a && rg -f /b/input /a/patterns', 2, '', SPAN],
  ['cd /a && find //b/input -print0', 0, '//b/input\0', ''],
])('keeps `%s` on its own command', async (line, code, stdout, stderr) => {
  const ws = new Workspace({ '/a/': new RAMVFS(), '/b/': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    for (const [name, type] of [
      ['grep', 'str'],
      ['find', 'path'],
      ['rg', 'path'],
    ] as const) {
      ws.mount('/a/').register(
        new Command({
          name,
          spec: new CommandSpec({
            arguments: [new Argument('-f', { type }), new Argument('rest', { nargs: '*', type })],
          }),
          vfs: null,
          fn: ECHO_CMD,
        }),
      )
    }
    await ws.shell("echo hi > /a/patterns; printf 'hi\\n/a/patterns\\n' > /b/input")
    const result = await ws.shell(line)
    expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([code, stdout, stderr])
  } finally {
    await ws.close()
  }
})

it('keeps a private search option free of builtin traversal policy', async () => {
  const observed: { walks: boolean | undefined; paths: string[] }[] = []
  const ws = new Workspace(
    { '/private': new RAMVFS() },
    {
      mode: MountMode.WRITE,
      policies: [
        {
          preCommand: (ctx) => {
            if (ctx.command !== 'grep') return null
            observed.push({ walks: ctx.walks, paths: ctx.paths.map((path) => path.virtual) })
            return ctx.walks ? { kind: 'deny', reason: 'recursive commands are disabled' } : null
          },
        },
      ],
    },
  )
  try {
    ws.mount('/private').registerCommands(
      command({
        name: 'grep',
        vfs: null,
        fn: ECHO_CMD,
        spec: new CommandSpec({
          arguments: [
            new Argument('-r', { action: 'store_true' }),
            new Argument('rest', { nargs: '*' }),
          ],
        }),
      }),
    )
    const line = 'cd /private && grep -r needle'
    const explained = await ws.explain(line)
    const ran = await ws.shell(line)
    expect(explained.exitCode).toBe(0)
    expect([ran.exitCode, ran.stdoutText, ran.stderrText]).toEqual([0, '[[],["needle"]]', ''])
    expect(observed).toEqual([
      { walks: false, paths: [] },
      { walks: false, paths: [] },
    ])
  } finally {
    await ws.close()
  }
})

it.each([
  [false, false],
  [true, false],
  [false, true],
])(
  'uses search targets followed after admission (private %s, spans %s)',
  async (privateDestination, spans) => {
    let admit!: () => void
    let retarget!: () => void
    const admitted = new Promise<void>((resolve) => {
      admit = resolve
    })
    const retargeted = new Promise<void>((resolve) => {
      retarget = resolve
    })
    const ws = new Workspace(
      { '/a': new RAMVFS(), '/b': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        policies: [
          {
            async preCommand(ctx): Promise<null> {
              if (ctx.command === 'grep') {
                admit()
                await retargeted
              }
              return null
            },
          },
        ],
      },
    )
    try {
      ws.createSession('retarget')
      const setup = await ws.shell(
        "echo 'needle local' > /a/file && echo 'needle remote' > /b/file " +
          '&& ln -s /a/file /a/alias && ln -s /a/file /a/other',
      )
      expect(setup.exitCode).toBe(0)
      const native: CommandFn = (_client, paths) => [
        new TextEncoder().encode(`${paths[0]?.virtual ?? ''}\n`),
        new IOResult(),
      ]
      if (!spans) {
        ws.mount('/a/').registerCommands(
          command({ name: 'grep', spec: specOf('grep'), vfs: null, fn: ECHO_CMD }),
        )
        ws.mount('/b/').registerCommands(
          command({
            name: 'grep',
            spec: privateDestination
              ? new CommandSpec({ arguments: [new Argument('rest', { nargs: '*' })] })
              : specOf('grep'),
            vfs: null,
            fn: privateDestination ? ECHO_CMD : native,
          }),
        )
      }
      const operands = spans ? '/a/other /a/alias' : '/a/alias'
      const search = ws.shell(`grep needle ${operands}`)
      try {
        await Promise.race([admitted, search])
        const result = await ws.shell('ln -sfn /b/file /a/alias', { sessionId: 'retarget' })
        expect(result.exitCode, result.stderrText).toBe(0)
      } finally {
        retarget()
        await search
      }
      const result = await search
      let expected: [number, string, string] = [0, '/b/file\n', '']
      if (privateDestination) {
        expected = [2, '', 'grep: incompatible command grammar for /a/alias\n']
      }
      if (spans) expected = [0, '/a/other:needle local\n/a/alias:needle remote\n', '']
      expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual(expected)
    } finally {
      await ws.close()
    }
  },
)

it('admits the walked search name before native dispatch', async () => {
  const ws = new Workspace({ '/a': new RAMVFS(), '/b': new RAMVFS() }, { mode: MountMode.WRITE })
  const alias = '/a/dir/link/leaf.txt'
  const localAlias = '/a/local/link/leaf.txt'
  const calls: string[][] = []
  try {
    for (const name of ['rg', 'grep']) {
      ws.mount('/b/').registerCommands(
        command({
          name,
          spec: specOf(name),
          filetype: '.txt',
          vfs: null,
          fn: (_client, paths) => {
            calls.push(...paths.map((path) => [path.virtual, path.vfsPath]))
            return [new TextEncoder().encode('hit\n'), new IOResult()]
          },
        }),
      )
    }
    const setup = await ws.shell(
      'mkdir /a/dir /a/local /a/target /b/target ' +
        '&& touch /b/target/leaf.txt && echo hit > /a/target/leaf.txt && echo hit > /a/other.txt ' +
        '&& ln -s /b/target /a/dir/link && ln -s /a/target /a/local/link',
    )
    expect(setup.exitCode).toBe(0)
    ws.createSession('limited', {
      profile: SessionProfile({
        commands: {
          rg: { decision: 'deny', reason: 'restricted alias', paths: [alias, localAlias] },
          grep: { decision: 'deny', reason: 'restricted alias', paths: [alias] },
        },
      }),
    })
    const allowed = await ws.shell('rg -L hit /a/dir')
    expect([allowed.exitCode, allowed.stdoutText, allowed.stderrText]).toEqual([0, 'hit\n', ''])
    expect(calls).toEqual([[alias, 'target/leaf.txt']])
    calls.length = 0
    const denied = await ws.shell('rg -L hit /a/dir', { sessionId: 'limited' })
    expect([denied.exitCode, denied.stdoutText]).toEqual([2, ''])
    expect(denied.stderrText).toContain(alias)
    expect(denied.stderrText).toContain('Permission denied')
    expect(calls).toEqual([])
    for (const cmd of ['rg -L', 'grep -r', 'grep -R']) {
      const line = `cd /a && ${cmd} hit ./dir/link ./other.txt`
      const explicitAllowed = await ws.shell(line)
      expect([
        explicitAllowed.exitCode,
        explicitAllowed.stdoutText,
        explicitAllowed.stderrText,
      ]).toEqual([0, 'hit\n./other.txt:hit\n', ''])
      expect(calls).toEqual([[alias, 'target/leaf.txt']])
      calls.length = 0
      const explicitDenied = await ws.shell(line, { sessionId: 'limited' })
      expect([explicitDenied.exitCode, explicitDenied.stdoutText]).toEqual([2, './other.txt:hit\n'])
      expect(explicitDenied.stderrText).toContain('./dir/link/leaf.txt')
      expect(explicitDenied.stderrText).toContain('Permission denied')
      expect(calls).toEqual([])
    }
    const nativeAllowed = await ws.shell('rg -L hit /a/local')
    expect([nativeAllowed.exitCode, nativeAllowed.stdoutText, nativeAllowed.stderrText]).toEqual([
      0,
      `${localAlias}:hit\n`,
      '',
    ])
    const nativeDenied = await ws.shell('rg -L hit /a/local', { sessionId: 'limited' })
    expect([nativeDenied.exitCode, nativeDenied.stdoutText]).toEqual([2, ''])
    expect(nativeDenied.stderrText).toContain(localAlias)
    expect(nativeDenied.stderrText).toContain('Permission denied')
  } finally {
    await ws.close()
  }
})

it('expands private search targets under their operand base', async () => {
  const ws = new Workspace({ '/private': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    ws.mount('/private/').registerCommands(
      command({
        name: 'grep',
        spec: new CommandSpec({
          arguments: [
            new Argument('-e', { type: 'path' }),
            new Argument('paths', { type: 'path', nargs: '*' }),
          ],
          operandBase: '-e',
        }),
        vfs: null,
        fn: ECHO_CMD,
      }),
    )
    const setup = await ws.shell(
      'mkdir /private/sub && touch /private/root.txt /private/sub/leaf.txt',
    )
    expect(setup.exitCode).toBe(0)
    for (const line of [
      'shopt -s nullglob && grep -e sub *.txt',
      'rm root.txt && shopt -s failglob && grep -e sub *.txt',
    ]) {
      const result = await ws.shell(`cd /private && ${line}`)
      expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
        0,
        '[["/private/sub/leaf.txt"],[]]',
        '',
      ])
    }
  } finally {
    await ws.close()
  }
})

it('checks private search spans against the session-visible namespace', async () => {
  for (const hidden of [false, true]) {
    const ws = new Workspace(
      {
        '/private': new RAMVFS(),
        '/visible': new RAMVFS(),
        ...(hidden ? { '/hidden': new RAMVFS() } : {}),
      },
      { mode: MountMode.WRITE },
    )
    try {
      ws.mount('/private').registerCommands(
        command({
          name: 'grep',
          vfs: null,
          fn: ECHO_CMD,
          spec: new CommandSpec({
            arguments: [
              new Argument('--config', { type: 'path' }),
              new Argument('input', { type: 'path' }),
              new Argument('label'),
            ],
          }),
        }),
      )
      ws.createSession('filtered', { profile: { paths: { hide: ['/hidden'] } } })
      for (const [args, out] of [
        ['/hidden/log /visible/label', '[["/hidden/log"],["/visible/label"]]'],
        ['--config=/hidden/settings /private/log label', '[["/private/log"],["label"]]'],
      ] as const) {
        const ran = await ws.shell(`cd /private && grep ${args}`, { sessionId: 'filtered' })
        expect([ran.exitCode, ran.stdoutText, ran.stderrText]).toEqual([0, out, ''])
      }
      for (const args of ['/visible/log label', '--config=/visible/settings /private/log label']) {
        const ran = await ws.shell(`cd /private && grep ${args}`, { sessionId: 'filtered' })
        expect([ran.exitCode, ran.stdoutText, ran.stderrText]).toEqual([
          2,
          '',
          'grep: paths span multiple mounts (/private/, /visible/), cross-mount not supported\n',
        ])
      }
    } finally {
      await ws.close()
    }
  }
})

it('explains the same search targets that admission sees through a link', async () => {
  const observed: string[][] = []
  const ws = new Workspace(
    { '/private': new RAMVFS(), '/public': new RAMVFS() },
    {
      mode: MountMode.WRITE,
      policies: [
        {
          preCommand: (ctx) => {
            if (ctx.command !== 'grep') return null
            const paths = ctx.paths.map((path) => path.virtual)
            observed.push(paths)
            return paths.includes('/private/local')
              ? { kind: 'deny', reason: 'local target' }
              : null
          },
        },
      ],
    },
  )
  try {
    ws.mount('/private').registerCommands(
      command({
        name: 'grep',
        vfs: null,
        fn: OK_CMD_STDOUT,
        spec: new CommandSpec({
          arguments: [
            new Argument('-i'),
            new Argument('text'),
            new Argument('paths', { type: 'path', nargs: '*' }),
          ],
        }),
      }),
    )
    expect((await ws.shell('ln -s /public/log /private/alias')).exitCode).toBe(0)
    const line = 'cd /private && grep -i needle local alias'
    const explained = await ws.explain(line)
    const ran = await ws.shell(line)
    expect(explained.exitCode).toBe(126)
    expect(ran.exitCode).toBe(126)
    expect(observed).toEqual([
      ['/private/local', '/private/alias', '/public/log'],
      ['/private/local', '/private/alias', '/public/log'],
    ])
  } finally {
    await ws.close()
  }
})

it('admits both orders of an explicit search span with the builtin positional roles', async () => {
  let deny = false
  const admitted: string[][] = []
  const privateRun = vi.fn(OK_CMD_STDOUT)
  const builtinRun = vi.fn(OK_CMD_STDOUT)
  const ws = new Workspace(
    { '/private': new RAMVFS(), '/public': new RAMVFS() },
    {
      mode: MountMode.WRITE,
      policies: [
        {
          preCommand: (ctx) => {
            if (ctx.command !== 'grep') return null
            const paths = ctx.paths.map((p) => p.virtual)
            admitted.push(paths)
            return deny && paths.includes('/public/log')
              ? { kind: 'deny', reason: 'public log' }
              : null
          },
        },
      ],
    },
  )
  try {
    ws.mount('/private').registerCommands(
      command({
        name: 'grep',
        vfs: null,
        spec: new CommandSpec({
          arguments: [
            new Argument('-i'),
            new Argument('text'),
            new Argument('paths', { type: 'path', nargs: '*' }),
          ],
        }),
        fn: privateRun,
      }),
    )
    ws.mount('/public').registerCommands(
      command({ name: 'grep', vfs: null, spec: specOf('grep'), fn: builtinRun }),
    )
    for (const paths of ['log /public/log', '/public/log log']) {
      const result = await ws.shell(`cd /private && grep -i needle ${paths}`)
      expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
        2,
        '',
        'grep: incompatible command grammar for log\n',
      ])
    }
    deny = true
    for (const paths of ['log /public/log', '/public/log log']) {
      const result = await ws.shell(`cd /private && grep -i needle ${paths}`)
      expect(result.exitCode).not.toBe(0)
      expect(result.decision).not.toBeNull()
    }
    expect(admitted).toEqual([
      ['/private/log', '/public/log'],
      ['/public/log', '/private/log'],
      ['/private/log', '/public/log'],
      ['/public/log', '/private/log'],
    ])
    expect(privateRun).not.toHaveBeenCalled()
    expect(builtinRun).not.toHaveBeenCalled()
  } finally {
    await ws.close()
  }
})

it('leaves a search operand whose stat loops to its own error beside a filetype handler', async () => {
  class LoopRAM extends RAMVFS {
    override stat(path: PathSpec): Promise<FileStat> {
      if (path.virtual.endsWith('/loop.log')) return Promise.reject(eloop(path))
      return super.stat(path)
    }
  }

  const fn = vi.fn(OK_CMD_STDOUT)
  const ws = new Workspace(
    { '/private': new LoopRAM(), '/public': new RAMVFS() },
    { mode: MountMode.WRITE },
  )
  try {
    ws.mount('/private').register(generic('grep'))
    ws.mount('/private').registerCommands(
      command({ name: 'grep', vfs: null, spec: new CommandSpec(), filetype: '.log', fn }),
    )
    await ws.shell('echo hit > /public/input')
    const result = await ws.shell('grep hit /private/loop.log /public/input')
    expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
      2,
      '/public/input:hit\n',
      'grep: /private/loop.log: Too many levels of symbolic links\n',
    ])
    expect(fn).not.toHaveBeenCalled()
  } finally {
    await ws.close()
  }
})

it('checks the fallback before a matching filetype handler and skips a directory by mode', async () => {
  const fn = vi.fn(OK_CMD_STDOUT)
  const ws = new Workspace(
    { '/private': new RAMVFS(), '/public': new RAMVFS() },
    { mode: MountMode.WRITE },
  )
  try {
    ws.mount('/private').registerCommands([
      ...command({ name: 'grep', vfs: null, spec: new CommandSpec(), fn }),
      ...command({ name: 'grep', vfs: null, spec: specOf('grep'), filetype: '.log', fn }),
    ])
    await ws.shell(
      'mkdir /private/dir.log; echo hit > /private/dir.log/inside; echo hit > /public/input',
    )
    const file = await ws.shell('grep -q hit /public/input /private/missing.log')
    expect([file.exitCode, file.stdoutText, file.stderrText]).toEqual([
      2,
      '',
      'grep: incompatible command grammar for /private/missing.log\n',
    ])
    const directory = await ws.shell('grep -d skip hit /private/dir.log /public/input')
    expect([directory.exitCode, directory.stdoutText, directory.stderrText]).toEqual([
      0,
      '/public/input:hit\n',
      '',
    ])
    expect(fn).not.toHaveBeenCalled()

    ws.mount('/private').register(generic('grep'))
    ws.mount('/private').registerCommands(
      command({ name: 'grep', vfs: null, spec: new CommandSpec(), filetype: '.log', fn }),
    )
    const missing = await ws.shell('grep -q hit /public/input /private/missing.log')
    expect([missing.exitCode, missing.stdoutText, missing.stderrText]).toEqual([
      2,
      '',
      'grep: incompatible command grammar for /private/missing.log\n',
    ])
    const recursive = await ws.shell('grep -r hit /public/input /private/dir.log')
    expect([recursive.exitCode, recursive.stdoutText, recursive.stderrText]).toEqual([
      0,
      '/public/input:hit\n/private/dir.log/inside:hit\n',
      '',
    ])
    expect(fn).not.toHaveBeenCalled()
  } finally {
    await ws.close()
  }
})

it('answers mixed builtin information modes without calling registered search handlers', async () => {
  const fn = vi.fn(OK_CMD_STDOUT)
  const ws = new Workspace(
    { '/private': new RAMVFS(), '/public': new RAMVFS() },
    { mode: MountMode.WRITE },
  )
  try {
    for (const name of ['grep', 'rg']) {
      ws.mount('/private').registerCommands(
        command({ name, vfs: null, spec: new CommandSpec(), fn }),
      )
    }
    for (const request of [
      'grep --help',
      'grep --version',
      'rg --help',
      'rg --version',
      "rg --type-add 'mine:*.mine' --type-list",
    ]) {
      const control = await ws.shell(`cd /public && ${request}`)
      const mixed = await ws.shell(`cd /private && ${request} needle /private/log /public/log`)
      expect([mixed.exitCode, mixed.stdoutText, mixed.stderrText]).toEqual([
        0,
        control.stdoutText,
        '',
      ])
    }
    expect(fn).not.toHaveBeenCalled()
  } finally {
    await ws.close()
  }
})

it('uses the concrete glob targets for both admission and grammar preflight', async () => {
  const paths: string[][] = []
  const ws = new Workspace(
    { '/logs': new RAMVFS(), '/logs/private': new RAMVFS() },
    {
      mode: MountMode.WRITE,
      policies: [
        {
          preCommand: (ctx) => {
            if (ctx.command === 'grep') paths.push(ctx.paths.map((p) => p.virtual))
            return null
          },
        },
      ],
    },
  )
  try {
    ws.mount('/logs/private').registerCommands(
      command({ name: 'grep', vfs: null, spec: BASIC_SPEC, fn: OK_CMD_STDOUT }),
    )
    await ws.shell('mkdir /logs/public; echo hit > /logs/public/x; echo hit > /logs/private/x')
    const typed = await ws.shell('grep hit /logs/private/x /logs/public/x')
    const expanded = await ws.shell('grep hit /logs/*/x')
    expect([expanded.exitCode, expanded.stdoutText, expanded.stderrText]).toEqual([
      2,
      '',
      'grep: incompatible command grammar for /logs/private/x\n',
    ])
    expect([typed.exitCode, typed.stdoutText, typed.stderrText]).toEqual([
      expanded.exitCode,
      expanded.stdoutText,
      expanded.stderrText,
    ])
    const globstar = await ws.shell('shopt -s globstar && grep hit /logs/**/x')
    expect([globstar.exitCode, globstar.stdoutText, globstar.stderrText]).toEqual([
      expanded.exitCode,
      expanded.stdoutText,
      expanded.stderrText,
    ])
    const concretePaths = ['/logs/private/x', '/logs/public/x']
    expect(paths).toEqual([concretePaths, concretePaths, concretePaths])
    const literal = await ws.shell("grep hit '/logs/*/x'")
    expect(literal.stderrText).toContain('/logs/*/x')
    expect(literal.stderrText).not.toContain('incompatible command grammar')
  } finally {
    await ws.close()
  }
})

it.each(['grep', 'rg'])('honors the selected grammar for %s glob refusals', async (name) => {
  const ws = new Workspace({ '/a': new RAMVFS(), '/b': new RAMVFS() }, { mode: MountMode.WRITE })
  const spec = new CommandSpec({ arguments: [new Argument('rest', { nargs: '*' })] })
  const echoTexts: CommandFn = (_client, _paths, texts) => [
    new TextEncoder().encode(texts.join(' ') + '\n'),
    new IOResult(),
  ]
  try {
    for (const commandName of [name, 'mycmd']) {
      ws.mount('/b').registerCommands(
        command({ name: commandName, vfs: null, spec, fn: echoTexts }),
      )
    }
    for (const commandName of ['mycmd', name]) {
      const result = await ws.shell(`cd /b && shopt -s failglob && ${commandName} foo missing*`)
      expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
        0,
        'foo missing*\n',
        '',
      ])
    }

    for (const [args, missing] of [
      ['foo missing*', 'missing*'],
      ['-f patterns* missing*', 'patterns*'],
    ] as const) {
      const refusal = await ws.shell(`cd /a && shopt -s failglob && ${name} ${args}`)
      expect([refusal.exitCode, refusal.stdoutText, refusal.stderrText]).toEqual([
        1,
        '',
        `bash: line 1: no match: ${missing}\n`,
      ])
    }

    const setup = await ws.shell("echo foo > '/a/missing*' && echo foo > /a/missing-other")
    expect(setup.exitCode).toBe(0)
    const literal = await ws.shell(
      `cd /a && shopt -s failglob && set -f && ${name} -H foo missing*`,
    )
    expect([literal.exitCode, literal.stdoutText, literal.stderrText]).toEqual([
      0,
      'missing*:foo\n',
      '',
    ])
  } finally {
    await ws.close()
  }
})

it.each([false, true])(
  'closes native output and releases mount admission (started=%s)',
  async (started) => {
    let closed = false
    const [cmd] = command({
      name: 'writer',
      vfs: 'ram',
      spec: new CommandSpec(),
      fn: () => [
        new HeldSource(new TextEncoder().encode('prefix'), () => {
          closed = true
        }),
        new IOResult(),
      ],
    })
    if (cmd === undefined) throw new Error('missing command')
    const mount = makeMount()
    mount.register(cmd)
    const [output] = await mount.runCommand('writer', [], [], {})
    const iterator = output as AsyncIterableIterator<Uint8Array>
    if (started) expect((await iterator.next()).value).toEqual(new TextEncoder().encode('prefix'))
    await iterator.return?.()
    expect(closed).toBe(true)
    await mount.activity.wait()
  },
)

/** Yields its bytes once, then waits until it is closed, once. */
class HeldSource implements AsyncIterableIterator<Uint8Array> {
  private sent = false
  private closed = false
  private release: (() => void) | null = null

  constructor(
    private readonly data: Uint8Array,
    private readonly onClose: () => void,
  ) {}

  [Symbol.asyncIterator](): AsyncIterableIterator<Uint8Array> {
    return this
  }

  async next(): Promise<IteratorResult<Uint8Array>> {
    if (!this.sent) {
      this.sent = true
      return { done: false, value: this.data }
    }
    if (!this.closed) {
      await new Promise<void>((resolve) => {
        this.release = resolve
      })
    }
    return { done: true, value: undefined }
  }

  return(): Promise<IteratorResult<Uint8Array>> {
    if (!this.closed) {
      this.closed = true
      this.onClose()
    }
    this.release?.()
    return Promise.resolve({ done: true, value: undefined })
  }
}

const [HANDED_CAT] = command<RAMState>({
  name: 'cat',
  vfs: 'ram',
  spec: new CommandSpec({ arguments: [new Argument('path', { type: 'path' })] }),
  fn: () => [new TextEncoder().encode('handed\n'), new IOResult()],
})

const [HANDED_PEEK] = command<RAMState>({
  name: 'peek',
  vfs: 'ram',
  spec: new CommandSpec({ arguments: [new Argument('path', { type: 'path' })] }),
  fn: async (_client, paths, _texts, ctx) => {
    const [path] = paths
    if (ctx.vfs === undefined || path === undefined) throw new Error('peek reads one path')
    return [await ctx.vfs.read(path), new IOResult()]
  },
})

class HandedRAM extends RAMVFS {
  override commands(): readonly Command[] {
    return [HANDED_CAT, HANDED_PEEK].filter((cmd) => cmd !== undefined)
  }
}

describe('handed commands under restrictions', () => {
  // Mirage cannot see what a handler reads through its own client, so it
  // does not try: a hide covers what the handler reads through ctx.vfs.
  it('run where the session restricts their mount', async () => {
    const ws = new Workspace(
      { '/data/': new HandedRAM(), '/other/': new RAMVFS() },
      { mode: MountMode.WRITE },
    )
    try {
      await ws.shell('echo hi > /data/n.txt; echo s > /data/secret')
      ws.createSession('here', { profile: { paths: { hide: ['/data/secret'] } } })
      ws.createSession('elsewhere', { profile: { paths: { hide: ['/other/x'] } } })
      for (const [sid, line, out, err, code] of [
        [undefined, 'cat /data/n.txt', 'handed\n', '', 0],
        ['here', 'cat /data/n.txt', 'handed\n', '', 0],
        ['here', 'peek /data/n.txt', 'hi\n', '', 0],
        ['elsewhere', 'peek /data/secret', 's\n', '', 0],
        ['here', 'peek /data/secret', '', 'peek: /data/secret: No such file or directory\n', 1],
      ] as const) {
        const io = await ws.shell(line, sid === undefined ? {} : { sessionId: sid })
        const dec = new TextDecoder()
        expect(
          [dec.decode(io.stdout), dec.decode(io.stderr), io.exitCode],
          `${String(sid)} ${line}`,
        ).toEqual([out, err, code])
      }
    } finally {
      await ws.close()
    }
  })
})

describe('a user write past the dispatcher', () => {
  const ENC = new TextEncoder()
  function stamp(throws: boolean): CommandFn {
    return (client) => {
      ;(client as RAMState).store.files.set('/a.txt', ENC.encode('v2\n'))
      if (throws) throw new Error('half done')
      return [null, new IOResult()]
    }
  }

  // A handler that throws as it is called, before it returns a promise, is
  // still the runner's to drop the caches after.
  it.each([
    [true, false, 0, 'v2\n'],
    [false, false, 0, 'v1\n'],
    [true, true, 1, 'v2\n'],
  ])(
    "drops only its own mount's caches (write %s, throws %s)",
    async (write, throws, code, own) => {
      const one = new RAMVFS()
      const two = new RAMVFS()
      for (const [vfs, key] of [
        [one, '/a.txt'],
        [two, '/b.txt'],
      ] as const) {
        ;(vfs as unknown as { cachesReads: boolean }).cachesReads = true
        vfs.store.files.set(key, ENC.encode('v1\n'))
      }
      const ws = new Workspace({ '/one/': one, '/two/': two }, { cache: {}, mode: MountMode.WRITE })
      try {
        ws.mount('/one/').registerCommands([
          new Command({
            name: 'stamp',
            spec: new CommandSpec(),
            vfs: null,
            write,
            fn: stamp(throws),
          }),
        ])
        await ws.shell('cat /one/a.txt /two/b.txt')
        two.store.files.set('/b.txt', ENC.encode('v2\n'))
        expect((await ws.shell('cd /one && stamp')).exitCode).toBe(code)
        expect((await ws.shell('cat /one/a.txt')).stdoutText).toBe(own)
        expect((await ws.shell('cat /two/b.txt')).stdoutText).toBe('v1\n')
      } finally {
        await ws.close()
      }
    },
  )
})

it.each([false, true])(
  'preserves a settled plain pwrite replacement, native hook %s',
  async (hasNative) => {
    const vfs = new RAMVFS()
    const path = PathSpec.fromStrPath('/ram/f', 'f')
    const enc = new TextEncoder()
    await vfs.write(path, enc.encode('before'))
    const supports = vfs.supports.bind(vfs)
    vi.spyOn(vfs, 'supports').mockImplementation((name) => name !== 'pwrite' && supports(name))
    const bodies: AsyncIterator<Uint8Array>[] = []
    const native = hasNative
      ? vi.spyOn(vfs, '_replace').mockImplementation(async (request) => {
          expect(request.condition).toEqual(ANY_WRITE)
          if (request.body instanceof Uint8Array) throw new Error('expected a streamed rewrite')
          const body = request.body[Symbol.asyncIterator]()
          bodies.push(body)
          expect((await body.next()).done).toBe(false)
          return undefined
        })
      : null
    const ordinary = vi.spyOn(vfs, 'write')
    const mount = makeMount(MountMode.WRITE, vfs)
    await mount.call('pwrite', '/ram/f', [enc.encode('X'), 1])
    if (native !== null) {
      expect(native).toHaveBeenCalledOnce()
      expect(ordinary).not.toHaveBeenCalled()
      expect((await bodies[0]?.next())?.done).toBe(true)
    } else {
      expect(ordinary).toHaveBeenCalledOnce()
      expect(await vfs.read(path)).toEqual(enc.encode('bXfore'))
    }
  },
)

/** A store whose names are text, as an object store's are. */
class TextNames extends RAMVFS {
  override readonly byteNames = false
}

// Twin of test_a_name_a_store_cannot_hold_is_missing_and_cannot_be_made: what
// Linux says on a disk whose names are text (vfat), but for the quoting
// coreutils gives such a name.
describe('a name a store cannot hold', () => {
  it.each([
    ['cat {n}', 1, 'cat: {n}: No such file or directory'],
    ['cat < {n}', 1, 'bash: line 1: {n}: No such file or directory'],
    ['sort {n}', 2, 'sort: cannot read: {n}: No such file or directory'],
    ['test -e {n}', 1, ''],
    ['rm -f {n}', 0, ''],
    ['rm {n}', 1, "rm: cannot remove '{n}': No such file or directory"],
    ['echo x > {n}', 1, 'bash: line 1: {n}: Invalid argument'],
    ['echo x >> {n}', 1, 'bash: line 1: {n}: Invalid argument'],
    ['touch {n}', 1, "touch: cannot touch '{n}': Invalid argument"],
    ['touch -c {n}', 0, ''],
    ['mkdir {n}', 1, "mkdir: cannot create directory '{n}': Invalid argument"],
    ['mkdir {n}/x', 1, "mkdir: cannot create directory '{n}/x': No such file or directory"],
    ['mkdir -p d/{n}/x/y', 1, "mkdir: cannot create directory 'd/{n}': Invalid argument"],
    ['echo x > {n}/x', 1, 'bash: line 1: {n}/x: No such file or directory'],
    ['cp p {n}', 1, "cp: cannot create regular file '{n}': Invalid argument"],
    ['cp {n} q', 1, "cp: cannot stat '{n}': No such file or directory"],
    ['mv p {n}', 1, "mv: cannot move 'p' to a subdirectory of itself, '{n}'"],
    ['mv p {n}/q', 1, "mv: cannot move 'p' to '{n}/q': No such file or directory"],
    ['mv {n} q', 1, "mv: cannot stat '{n}': No such file or directory"],
    ['ln p {n}', 1, "ln: failed to create hard link '{n}' => 'p': Invalid argument"],
    ['truncate -s 3 {n}', 1, "truncate: cannot open '{n}' for writing: Invalid argument"],
    ['truncate -c -s 3 {n}', 0, ''],
    ['sort -o {n} p', 2, 'sort: open failed: {n}: Invalid argument'],
    ['touch none/{n}', 1, "touch: cannot touch 'none/{n}': No such file or directory"],
    ['echo x > none/{n}', 1, 'bash: line 1: none/{n}: No such file or directory'],
    ['mkdir none/{n}', 1, "mkdir: cannot create directory 'none/{n}': No such file or directory"],
    ['mv p none/{n}', 1, "mv: cannot move 'p' to 'none/{n}': No such file or directory"],
    ['cat p/{n}', 1, 'cat: p/{n}: Not a directory'],
    ['touch p/{n}', 1, "touch: cannot touch 'p/{n}': Not a directory"],
    ['mkdir -p p/{n}/x', 1, "mkdir: cannot create directory 'p': Not a directory"],
    ['mkdir -p p/q/{n}', 1, "mkdir: cannot create directory 'p': Not a directory"],
  ])('answers %s', async (line, code, told) => {
    const ws = new Workspace({ '/t': new TextNames() }, { mode: MountMode.EXEC })
    try {
      await ws.shell('cd /t; echo a > p; mkdir d')
      const io = await ws.shell(line.replaceAll('{n}', () => "$'n\\xff'"))
      const said = told === '' ? '' : `${told.replaceAll('{n}', 'n\xff')}\n`
      expect([io.exitCode, Buffer.from(io.stderr).toString('latin1')]).toEqual([code, said])
      expect((await ws.shell('ls -A . d')).stdoutText).toBe('.:\nd\np\n\nd:\n')
    } finally {
      await ws.close()
    }
  })

  it('lets mkdir -p make the folders above it', async () => {
    const ws = new Workspace({ '/t': new TextNames() }, { mode: MountMode.EXEC })
    try {
      await ws.shell('cd /t; ls')
      const io = await ws.shell("mkdir -pv a/b/$'n\\xff'/c d/$'n\\xff'; find .")
      expect(io.stdoutText).toBe(
        "mkdir: created directory 'a'\n" +
          "mkdir: created directory 'a/b'\n" +
          "mkdir: created directory 'd'\n" +
          '.\n./a\n./a/b\n./d\n',
      )
      expect(Buffer.from(io.stderr).toString('latin1')).toBe(
        "mkdir: cannot create directory 'a/b/n\xff': Invalid argument\n" +
          "mkdir: cannot create directory 'd/n\xff': Invalid argument\n",
      )
    } finally {
      await ws.close()
    }
  })

  it('is the first one down a path that its mount says', () => {
    const mount = new MountEntry({ prefix: '/m\udcff/', vfs: new TextNames() })
    expect(mount.unspelled('/m\udcff/a/b')).toBeNull()
    expect(mount.unspelled('/m\udcff/a/n\udcff/b\udcfe')).toBe('/m\udcff/a/n\udcff')
    expect(mount.spells('/m\udcff/n\udcff')).toBe(false)
    expect(new MountEntry({ prefix: '/r/', vfs: new RAMVFS() }).spells('/r/n\udcff')).toBe(true)
  })

  it('is held by a store of bytes', async () => {
    const ws = new Workspace({ '/r': new RAMVFS() }, { mode: MountMode.EXEC })
    try {
      const io = await ws.shell(
        "cd /r; echo a > $'n\\xff'; mkdir -p $'d\\xff/x'; mv $'n\\xff' $'m\\xff'; cat $'m\\xff'; ls",
      )
      expect(Buffer.from(io.stdout).toString('latin1')).toBe('a\nd\xff\nm\xff\n')
      expect(io.stderrText).toBe('')
    } finally {
      await ws.close()
    }
  })

  it('stays out of a batch of reads', async () => {
    const vfs = new ReadsMany({ a: new Uint8Array([97]) })
    const mount = new MountEntry({ prefix: '/m/', vfs })
    expect([...(await mount.batchRead(['/m/a', '/m/n\udcff'], 10)).keys()]).toEqual(['/m/a'])
    expect(await mount.batchRead(['/m/n\udcff'], 10)).toEqual(new Map())
    expect(vfs.asked).toBe(1)
  })
})

class SearchInputsRAM extends RAMVFS {
  readonly reads: string[] = []

  override read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
    signal?: AbortSignal,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    this.reads.push(path.virtual)
    return super.read(path, handed, offset, size, signal)
  }
}

function searchInputs(name: string) {
  const canonical = new SearchInputsRAM()
  const privateMount = new SearchInputsRAM()
  const ws = new Workspace({ '/a': canonical, '/b': privateMount }, { mode: MountMode.WRITE })
  const calls: string[] = []
  const builtin = generic(name)
  const search: CommandFn = (client, paths, texts, ctx) => {
    calls.push(...paths.map((path) => path.virtual))
    return builtin.fn(client, paths, texts, ctx)
  }
  ws.mount('/a/').register(new Command({ name, spec: builtin.spec, vfs: null, fn: search }))
  ws.mount('/b/').register(
    new Command({
      name,
      spec: new CommandSpec({ arguments: [new Argument('-i')] }),
      vfs: null,
      fn: search,
    }),
  )
  return { ws, canonical, privateMount, calls }
}

const seedSearchInputs =
  "printf 'miss\\nmatch\\n' > /a/keep.txt; " +
  "printf 'match\\n' > /b/skip.txt; " +
  "printf 'match\\n' > /b/patterns; " +
  "printf 'skip.txt\\n' > /b/exclude"

it.each([
  ['grep', '-f -', '/b/skip.txt'],
  ['rg', '-f -', '/b/skip.txt'],
  ['grep', '--exclude-from=/b/exclude match', '/b/skip.txt'],
  ['rg', '--ignore-file=/b/exclude match', '/b/skip.txt'],
  ['grep', '-f -', '/a/alias'],
  ['rg', '-f -', '/a/alias'],
])('refuses mixed %s %s on %s before reading inputs', async (name, program, target) => {
  const { ws, canonical, privateMount, calls } = searchInputs(name)
  try {
    expect((await ws.shell(seedSearchInputs)).exitCode).toBe(0)
    if (target === '/a/alias') {
      expect((await ws.shell('ln -s /b/skip.txt /a/alias')).exitCode).toBe(0)
    }
    const pulls: string[] = []
    const patternChunks = [new TextEncoder().encode('match\n')][Symbol.iterator]()
    const patterns: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            pulls.push('pattern')
            return Promise.resolve(patternChunks.next())
          },
        }
      },
    }
    const io = await ws.shell(`${name} ${program} /a/keep.txt ${target}`, { stdin: patterns })
    expect([io.exitCode, io.stdoutText, io.stderrText]).toEqual([
      2,
      '',
      `${name}: incompatible command grammar for ${target}\n`,
    ])
    expect([pulls, canonical.reads, privateMount.reads, calls]).toEqual([[], [], [], []])
  } finally {
    await ws.close()
  }
})

it.each(['grep', 'rg'])('reads a %s pattern file on a private mount as data', async (name) => {
  const { ws, privateMount, calls } = searchInputs(name)
  try {
    expect((await ws.shell(seedSearchInputs)).exitCode).toBe(0)
    const io = await ws.shell(`${name} -f /b/patterns /a/keep.txt`, { cwd: '/a' })
    expect([io.exitCode, io.stdoutText, io.stderrText]).toEqual([0, 'match\n', ''])
    expect(privateMount.reads).toEqual(['/b/patterns'])
    expect(calls).toEqual(['/a/keep.txt'])
  } finally {
    await ws.close()
  }
})

class DeniedSearchStatRAM extends RAMVFS {
  override stat(path: PathSpec): Promise<FileStat> {
    if (path.virtual === '/b/denied.txt') return Promise.reject(eacces(path))
    return super.stat(path)
  }
}

it.each([
  ['grep', '-r', ''],
  ['rg', '', ' (os error 13)'],
])(
  'keeps an ordinary %s error when filetype metadata is denied',
  async (name, recursive, errno) => {
    const ws = new Workspace(
      { '/a': new RAMVFS(), '/b': new DeniedSearchStatRAM() },
      { mode: MountMode.WRITE },
    )
    const privateSearch = vi.fn<CommandFn>(OK_CMD_STDOUT)
    try {
      expect((await ws.shell('echo match > /a/keep; echo match > /b/denied.txt')).exitCode).toBe(0)
      ws.mount('/b/').register(
        new Command({
          name,
          spec: new CommandSpec({ arguments: [new Argument('-i')] }),
          vfs: null,
          filetype: '.txt',
          fn: privateSearch,
        }),
      )
      const io = await ws.shell(`${name} ${recursive} match /a/keep /b/denied.txt`)
      expect([io.exitCode, io.stdoutText, io.stderrText]).toEqual([
        2,
        '/a/keep:match\n',
        `${name}: /b/denied.txt: Permission denied${errno}\n`,
      ])
      expect(privateSearch).not.toHaveBeenCalled()
    } finally {
      await ws.close()
    }
  },
)

it.each([
  ['grep', '-r', '--exclude-dir=10-private'],
  ['rg', '', "-g '!**/10-private/**'"],
])('only reads the scopes %s reaches', async (name, recursive, exclude) => {
  const parent = new SearchInputsRAM()
  const child = new SearchInputsRAM()
  const later = new SearchInputsRAM()
  const ws = new Workspace(
    { '/tree': parent, '/tree/10-private': child, '/later': later },
    { mode: MountMode.WRITE },
  )
  const calls: string[] = []
  const builtin = generic(name)
  const search: CommandFn = (client, paths, texts, ctx) => {
    calls.push(...paths.map((path) => path.virtual))
    return builtin.fn(client, paths, texts, ctx)
  }
  try {
    for (const mount of ['/tree/', '/later/']) {
      ws.mount(mount).register(new Command({ name, spec: builtin.spec, vfs: null, fn: search }))
    }
    ws.mount('/tree/10-private/').register(
      new Command({
        name,
        spec: new CommandSpec({ arguments: [new Argument('-i')] }),
        vfs: null,
        fn: search,
      }),
    )
    const setup = await ws.shell(
      'echo match > /tree/00-first.txt; echo match > /tree/10-private/input.txt; ' +
        'echo match > /later/input.txt',
    )
    expect(setup.exitCode).toBe(0)
    for (const targets of ['/tree', '/tree /later/input.txt']) {
      const io = await ws.shell(`${name} ${recursive} -q match ${targets}`)
      expect([io.exitCode, io.stdoutText, io.stderrText]).toEqual([0, '', ''])
      expect(calls).toEqual(['/tree/00-first.txt'])
      expect(parent.reads).toEqual(['/tree/00-first.txt'])
      expect([child.reads, later.reads]).toEqual([[], []])
      calls.length = 0
      parent.reads.length = 0
    }

    ws.createSession('hidden', { profile: { paths: { hide: ['/tree/10-private'] } } })
    const filtered = await ws.shell(`${name} ${recursive} ${exclude} match /tree /later/input.txt`)
    const hidden = await ws.shell(`${name} ${recursive} match /tree /later/input.txt`, {
      sessionId: 'hidden',
    })
    for (const io of [filtered, hidden]) {
      expect([io.exitCode, io.stdoutText, io.stderrText]).toEqual([
        0,
        '/tree/00-first.txt:match\n/later/input.txt:match\n',
        '',
      ])
    }
    expect(child.reads).toEqual([])
    expect(calls.some((path) => path.startsWith('/tree/10-private'))).toBe(false)
  } finally {
    await ws.close()
  }
})

// A mount of folders alone, not local, that lists `d`, `d/a`, `d/b` and `d/c`,
// each with a file `f`, and says when a call begins. Twin of Python's
// HeldFolders.
class HeldFolders extends VFS {
  override readonly name = 'folders'
  readonly asked: string[] = []
  most = 0
  signal: AbortSignal | undefined
  hold: ((name: string) => Promise<unknown> | undefined) | null = null
  private readonly ram = new RAMVFS()
  private running = 0

  constructor() {
    super()
    for (const path of ['/d', '/d/a', '/d/b', '/d/c']) {
      this.ram.store.dirs.add(path)
      this.ram.store.files.set(`${path}/f`, new Uint8Array([10]))
    }
  }

  private async answered<T>(name: string, answer: Promise<T>): Promise<T> {
    this.asked.push(name)
    this.most = Math.max(this.most, ++this.running)
    await (this.hold?.(name) ?? new Promise((resolve) => setImmediate(resolve)))
    this.running--
    return answer
  }

  override stat(path: PathSpec): Promise<FileStat> {
    return this.answered(`stat ${path.virtual}`, this.ram.stat(path))
  }

  override readdir(path: PathSpec, options?: ReadDirOptions): Promise<FileStat[]> {
    this.signal = options?.signal
    return this.answered(path.virtual, this.ram.readdir(path))
  }
}

// Twins of test_a_line_does_not_wait_for_a_call_a_stopped_line_left.
it.each([
  ['ls /m/d', '/m/d', 'a\nb\nc\nf\n'],
  ['stat -c %n /m/d/f', 'stat /m/d/f', '/m/d/f\n'],
])('%s does not wait for a call a stopped line left', async (line, call, printed) => {
  const vfs = new HeldFolders()
  const ws = new Workspace({ '/m': vfs })
  const begun = gate()
  let stuck = true
  vfs.hold = (name) => {
    if (name !== call || !stuck) return undefined
    stuck = false
    begun.resolve(undefined)
    return new Promise(() => undefined)
  }
  const controller = new AbortController()
  try {
    const stopped = ws.shell(line, { signal: controller.signal })
    await begun.promise
    // One that came while the call was running, and one after it.
    const waiting = ws.shell(line)
    controller.abort()
    await expect(stopped).rejects.toMatchObject({ name: 'AbortError' })
    expect((await waiting).stdoutText).toBe(printed)
    expect((await ws.shell(line)).stdoutText).toBe(printed)
  } finally {
    await ws.close()
  }
})

// A mount whose calls of one kind are never answered, whatever stops their line.
class StuckRAM extends RAMVFS {
  override readonly local = false
  override readonly cachesReads = false
  stuck = ''

  private never(name: string): Promise<never> | null {
    return this.stuck === name ? new Promise(() => undefined) : null
  }

  override supports(name: string): boolean {
    return !['read_tree', 'walk_tree', 'find'].includes(name) && super.supports(name)
  }

  override stat(path: PathSpec): Promise<FileStat> {
    return this.never('stat') ?? super.stat(path)
  }

  override readdir(path: PathSpec): Promise<FileStat[]> {
    return this.never('readdir') ?? super.readdir(path)
  }

  override read(...args: Parameters<RAMVFS['read']>): ReturnType<RAMVFS['read']> {
    if (this.stuck === 'pull') return this.pulls()
    return this.never('read') ?? super.read(...args)
  }

  private async *pulls(): AsyncGenerator<Uint8Array> {
    yield new TextEncoder().encode('x\n')
    await this.never('pull')
  }
}

// Twin of test_timeout_ends_a_command_on_a_stuck_call.
it.each([
  ['read', 'cp /m/a/f /out'],
  ['read', 'mv /m/a/f /out'],
  ['read', 'tar -cf /out.tar /m/a'],
  ['read', 'cat < /m/a/f'],
  ['read', 'source /m/a/f'],
  ['read', 'diff -r /m/a /m/b'],
  ['read', 'sort /m/a/f'],
  ['pull', 'cp /m/a/f /out'],
  ['pull', 'mv /m/a/f /out'],
  ['pull', 'tar -cf /out.tar /m/a'],
  ['pull', 'cat < /m/a/f'],
  ['pull', 'source /m/a/f'],
  ['pull', 'diff -r /m/a /m/b'],
  ['pull', 'sort /m/a/f'],
  ['read', 'grep -f /m/a/f /m/b/f'],
  ['read', 'find -files0-from /m/a/f'],
  ['stat', 'realpath /m/a/f'],
  ['stat', 'cd /m/a'],
  ['stat', 'find /m/a -ls'],
  ['readdir', 'rm -r /m/a'],
  ['stat', 'stat /m/a/f'],
  ['stat', 'test -f /m/a/f'],
  ['stat', 'cp /m/a/f /out'],
  ['stat', 'rm /m/a/f'],
  ['stat', 'touch /m/a/f'],
  ['readdir', 'ls /m/a'],
  ['readdir', 'find /m/a'],
  ['readdir', 'diff -r /m/a /m/b'],
  ['readdir', 'rg x /m/a'],
  ['readdir', 'cp -r /m/a /out'],
])('timeout ends a stuck %s under %s', async (stuck, line) => {
  const mount = new StuckRAM()
  for (const folder of ['/a', '/b']) {
    mount.store.dirs.add(folder)
    mount.store.files.set(`${folder}/f`, new Uint8Array([120, 10]))
  }
  const root = new RAMVFS()
  const ws = new Workspace({ '/': root, '/m': mount }, { mode: MountMode.WRITE })
  const logs = captureLogs()
  mount.stuck = stuck
  try {
    const result = await ws.shell(`timeout 0.1 bash -c '${line}'`)
    expect([result.exitCode, result.stderrText]).toEqual([124, ''])
    // Nothing of it holds up the next command, and nobody is paged for it.
    mount.stuck = ''
    expect((await ws.shell('cat /m/a/f')).stdoutText).toBe('x\n')
    expect(logs.records.filter(({ level }) => level !== 'debug')).toEqual([])
  } finally {
    logs.restore()
    await ws.close()
  }
})

// A mount whose first call stops the line that makes it and is never answered.
class StopsItsLine extends RAMVFS {
  override readonly local = false
  override readonly cachesReads = false
  readonly stop = new AbortController()
  readonly later: string[] = []

  constructor() {
    super()
    for (const folder of ['/a', '/b']) {
      this.store.dirs.add(folder)
      this.store.files.set(`${folder}/f`, new Uint8Array([120, 10]))
    }
  }

  private begun(name: string, path: PathSpec): Promise<never> | null {
    if (this.stop.signal.aborted) {
      this.later.push(`${name} ${path.virtual}`)
      return null
    }
    this.stop.abort()
    return new Promise(() => undefined)
  }

  override supports(name: string): boolean {
    return !['read_tree', 'walk_tree', 'find'].includes(name) && super.supports(name)
  }

  override stat(path: PathSpec): Promise<FileStat> {
    return this.begun('stat', path) ?? super.stat(path)
  }

  override readdir(path: PathSpec): Promise<FileStat[]> {
    return this.begun('readdir', path) ?? super.readdir(path)
  }

  override read(...args: Parameters<RAMVFS['read']>): ReturnType<RAMVFS['read']> {
    return this.begun('read', args[0]) ?? super.read(...args)
  }
}

// Twin of test_a_stopped_line_asks_for_nothing_more.
it.each([
  'cat < /m/a/f',
  'sort /m/a/f',
  'cmp /m/a/f /m/b/f',
  'paste /m/a/f /m/b/f',
  'diff /m/a/f /m/b/f',
  'diff -r /m/a /m/b',
  'md5sum /m/a/f /m/b/f',
  'du /m/a /m/b',
  'find /m/a /m/b -maxdepth 1',
  'ls /m/a /m/b',
  'cp -r /m/a /m/b /out',
])('%s asks for nothing more once it is stopped', async (line) => {
  const mount = new StopsItsLine()
  const ws = new Workspace({ '/': new RAMVFS(), '/m': mount }, { mode: MountMode.WRITE })
  const { signal } = mount.stop
  try {
    await ws.shell('mkdir /out')
    await expect(ws.shell(line, { signal })).rejects.toMatchObject({ name: 'AbortError' })
    await ws.shell('sleep 0')
    expect(mount.later).toEqual([])
  } finally {
    await ws.close()
  }
})

// Twin of test_a_read_its_stop_gave_up_is_not_looked_into.
it('looks no further into a read its stop gave up', async () => {
  const mount = new StopsItsLine()
  const judged: [string, boolean][] = []
  const recorder: Policy = {
    preVfs: ({ call, path }) => {
      if (path.virtual === '/m/a/f') judged.push([call.name, mount.stop.signal.aborted])
      return null
    },
  }
  const ws = new Workspace({ '/m': mount }, { policies: [recorder] })
  const { signal } = mount.stop
  try {
    await expect(ws.shell('sort /m/a/f', { signal })).rejects.toMatchObject({ name: 'AbortError' })
    await ws.shell('sleep 0')
    expect(judged).toEqual([['read', false]])
  } finally {
    await ws.close()
  }
})

it('leaves no failure of a stream nobody pulls unheard', async () => {
  const unheard: unknown[] = []
  const onUnhandled = (err: unknown): void => {
    unheard.push(err)
  }
  process.on('unhandledRejection', onUnhandled)
  const entry = new MountEntry({ prefix: '/m/', vfs: new RAMVFS() })
  try {
    const stream = entry.readStream(PathSpec.fromStrPath('/m/missing', 'missing'))
    await new Promise((resolve) => setImmediate(resolve))
    expect(unheard).toEqual([])
    await expect(materialize(stream)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

it('tells a listing that its line was stopped, and keeps no late answer', async () => {
  const vfs = new HeldFolders()
  const ws = new Workspace({ '/m': vfs })
  const begun = gate<AbortSignal | undefined>()
  const late = gate()
  vfs.hold = (name) => {
    if (name !== '/m/d') return undefined
    vfs.hold = null
    begun.resolve(vfs.signal)
    return late.promise
  }
  const controller = new AbortController()
  try {
    const stopped = ws.shell('ls /m/d', { signal: controller.signal })
    const signal = await begun.promise
    expect(signal?.aborted).toBe(false)
    controller.abort()
    await expect(stopped).rejects.toMatchObject({ name: 'AbortError' })
    expect(signal?.aborted).toBe(true)
    late.resolve(undefined)
    await new Promise((resolve) => setImmediate(resolve))
    await ws.shell('ls /m/d')
    expect(vfs.asked.filter((name) => name === '/m/d')).toHaveLength(2)
  } finally {
    await ws.close()
  }
})

// Twin of test_a_walk_reads_ahead_past_a_listing_dropped_as_it_came.
it.each([
  ['the host', null, 1],
  ['a write', new BackendClient(), 2],
])('reads ahead past a listing %s dropped as it came', async (_who, by, times) => {
  const vfs = new HeldFolders()
  const ws = new Workspace({ '/m': vfs })
  const begun = gate()
  const dropped = gate()
  vfs.hold = (name) => {
    if (name !== '/m/d') return undefined
    vfs.hold = null
    begun.resolve(undefined)
    return dropped.promise
  }
  try {
    const running = ws.shell('ls -R /m/d')
    await begun.promise
    await ws.registry.dropCaches(by)
    dropped.resolve(undefined)
    expect((await running).stdoutText).toBe(
      '/m/d:\na\nb\nc\nf\n\n/m/d/a:\nf\n\n/m/d/b:\nf\n\n/m/d/c:\nf\n',
    )
    const listed = vfs.asked.filter((name) => !name.startsWith('stat'))
    // The host's drop names no change, so what came is the line's to use.
    expect(listed.sort()).toEqual([
      ...Array<string>(times).fill('/m/d'),
      '/m/d/a',
      '/m/d/b',
      '/m/d/c',
    ])
    expect(vfs.most).toBe(3)
  } finally {
    await ws.close()
  }
})
