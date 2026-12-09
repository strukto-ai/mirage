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

import { expect, it, vi } from 'vitest'
import { generic } from '../../generic_bind/factory.ts'
import { command as registerCommand } from '../../../config.ts'
import { Argument, CommandSpec } from '../../../spec/types.ts'
import { IOResult, materialize } from '../../../../io/types.ts'
import { enotdir } from '../../../../errors/fs.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import type { VfsContext } from '../../../../policy/types.ts'
import { SessionProfile } from '../../../../policy/profile.ts'
import { FileStat, FileType, Limit, MountMode, PathSpec } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Mount } from '../../../../workspace/mount/spec.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { runSearch } from './search.ts'
import type { RunSingle } from './types.ts'

const file: DispatchFn = (_op, path) =>
  Promise.resolve([new FileStat({ name: path.virtual, type: FileType.FILE }), new IOResult()])

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

it('keeps what a run reported when its reader stops inside it', async () => {
  const started: string[] = []
  let closed = false
  const reporting: RunSingle = (_cmd, operands) => {
    const virtual = operands[0]?.virtual ?? ''
    started.push(virtual)
    async function* out(): AsyncGenerator<Uint8Array> {
      try {
        await Promise.resolve()
        yield new TextEncoder().encode(`${virtual}:x\n`)
        yield new TextEncoder().encode(`${virtual}:xx\n`)
      } finally {
        closed = true
      }
    }
    const io = new IOResult({
      stderr: new TextEncoder().encode('grep: /m1/c: Permission denied\n'),
      exitCode: 2,
    })
    return Promise.resolve([out(), io])
  }
  const paths = [PathSpec.fromStrPath('/m1/a'), PathSpec.fromStrPath('/m2/b')]
  const [stream, io] = await runSearch(
    { name: 'grep', paths, texts: ['x'], flags: {} },
    {
      dispatch: file,
      runNative: reporting,
      files: undefined,
      cwd: '/',
      utf8: false,
      signal: undefined,
    },
  )
  const output = (stream as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
  const first = await output.next()
  expect(new TextDecoder().decode(first.value as Uint8Array)).toBe('/m1/a:x\n')
  await output.return?.()
  expect(new TextDecoder().decode(await materialize(io.stderr))).toBe(
    'grep: /m1/c: Permission denied\n',
  )
  expect(io.exitCode).toBe(2)
  expect(closed).toBe(true)
  expect(started).toEqual(['/m1/a'])
})

it('releases a native pull that stalls while rg buffers its footer', async () => {
  const controller = new AbortController()
  const pulling = deferred<undefined>()
  const closed = deferred<undefined>()
  const pending = deferred<IteratorResult<Uint8Array>>()
  const started: string[] = []
  let signal: AbortSignal | undefined
  const native: RunSingle = (_cmd, operands, _words, _flags, opts) => {
    started.push(operands[0]?.virtual ?? '')
    signal = opts?.signal
    const output: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            pulling.resolve(undefined)
            return pending.promise
          },
          return() {
            const done = { done: true, value: undefined } satisfies IteratorResult<Uint8Array>
            pending.resolve(done)
            closed.resolve(undefined)
            return Promise.resolve(done)
          },
        }
      },
    }
    return Promise.resolve([
      output,
      new IOResult({ exitCode: 2, stderr: new TextEncoder().encode('prior diagnostic\n') }),
    ])
  }
  const paths = [PathSpec.fromStrPath('/m1/a'), PathSpec.fromStrPath('/m2/b')]
  const [stream, io] = await runSearch(
    { name: 'rg', paths, texts: ['x'], flags: { stats: true } },
    {
      dispatch: file,
      runNative: native,
      files: undefined,
      cwd: '/',
      utf8: false,
      signal: controller.signal,
    },
  )
  if (stream === null || stream instanceof Uint8Array) throw new Error('expected streaming search')
  const reading = stream[Symbol.asyncIterator]().next()
  await pulling.promise
  controller.abort()
  await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
  await closed.promise
  expect(signal).toBe(controller.signal)
  expect(started).toEqual(['/m1/a'])
  expect(new TextDecoder().decode(await materialize(io.stderr))).toBe('prior diagnostic\n')
  expect(io.exitCode).toBe(2)
})

it.each([
  ['grep', '-r'],
  ['rg', ''],
] as const)(
  'checks filetypes inside a native directory during a composed %s',
  async (name, recursive) => {
    const ws = new Workspace(
      { '/a': new RAMVFS(), '/b': new RAMVFS() },
      { mode: MountMode.WRITE, commandLimits: { [name]: new Limit({ walkLimit: 1 }) } },
    )
    const builtin = generic(name)
    const native: string[] = []
    const privateCalls: string[] = []
    const command = `${name} ${recursive}`
    const targets = '/a/early /b/dir /a/later'
    try {
      ws.mount('/b').registerCommands(
        registerCommand({
          name,
          vfs: null,
          spec: builtin.spec,
          fn: (accessor, paths, texts, ctx) => {
            native.push(...paths.map((path) => path.virtual))
            return builtin.fn(accessor, paths, texts, ctx)
          },
        }),
      )
      const setup = await ws.shell(
        'mkdir /b/dir; echo match > /a/early; echo match > /b/dir/blocked.txt; echo match > /a/later',
      )
      expect(setup.exitCode).toBe(0)
      const control = await ws.shell(`${command} match ${targets}`)
      expect(control.exitCode).toBe(0)
      expect(native).toEqual(['/b/dir'])
      native.length = 0
      ws.mount('/b').registerCommands(
        registerCommand({
          name,
          vfs: null,
          filetype: '.txt',
          spec: new CommandSpec({
            arguments: [new Argument('-i')],
          }),
          fn: (_accessor, paths) => {
            privateCalls.push(...paths.map((path) => path.virtual))
            return [new TextEncoder().encode('private\n'), new IOResult()]
          },
        }),
      )
      const refused = await ws.shell(`${command} match ${targets}`)
      expect([refused.exitCode, refused.stdoutText, refused.stderrText]).toEqual([
        2,
        '/a/early:match\n',
        `${name}: incompatible command grammar for /b/dir/blocked.txt\n`,
      ])
      const quiet = await ws.shell(`${command} -q match ${targets}`)
      expect([quiet.exitCode, quiet.stdoutText, quiet.stderrText]).toEqual([0, '', ''])
      expect(native).toEqual([])
      expect(privateCalls).toEqual([])

      if (name === 'rg') expect((await ws.shell("echo '*.txt' > /b/dir/.ignore")).exitCode).toBe(0)
      const filter = name === 'grep' ? "--exclude='*.txt'" : ''
      const excluded = await ws.shell(`${command} ${filter} match ${targets}`)
      expect([excluded.exitCode, excluded.stdoutText, excluded.stderrText]).toEqual([
        0,
        '/a/early:match\n/a/later:match\n',
        '',
      ])
      expect(native).toEqual([])
      expect(privateCalls).toEqual([])

      const budgetSetup = await ws.shell('rm -f /b/dir/.ignore; echo match > /b/dir/a-first')
      expect(budgetSetup.exitCode).toBe(0)
      const bounded = await ws.shell(`${command} match ${targets}`)
      expect([bounded.exitCode, bounded.stdoutText, bounded.stderrText]).toEqual([
        2,
        '/a/early:match\n/b/dir/a-first:match\n/a/later:match\n',
        `${name}: /b/dir: stopped after 1 files (walk_limit); narrow the path\n`,
      ])
      expect(native).toEqual(['/b/dir/a-first'])
      expect(privateCalls).toEqual([])
    } finally {
      await ws.close()
    }
  },
)

it('admits a followed grep link by its original path', async () => {
  const ws = new Workspace({ '/a': new RAMVFS(), '/b': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    const setup = await ws.shell(
      'mkdir /a/dir; echo match > /b/source; ln -s /b/source /a/dir/allowed; ln -s /b/source /a/dir/blocked',
    )
    expect(setup.exitCode).toBe(0)
    const session = await ws.session('restricted', {
      permissions: SessionProfile({
        commands: { '*': { decision: 'deny', paths: ['/a/dir/blocked'] } },
      }),
    })
    const refused = await session.shell('grep -R match /a/dir')
    expect([refused.exitCode, refused.stdoutText, refused.stderrText]).toEqual([
      2,
      '/a/dir/allowed:match\n',
      'grep: /a/dir/blocked: Permission denied\n',
    ])
    const excluded = await session.shell('grep -R --exclude=blocked match /a/dir')
    expect([excluded.exitCode, excluded.stdoutText, excluded.stderrText]).toEqual([
      0,
      '/a/dir/allowed:match\n',
      '',
    ])
  } finally {
    await ws.close()
  }
})

it.each([
  ['grep', '-R'],
  ['rg', '-L --sort path'],
] as const)('charges each followed mount under its %s operand', async (name, follow) => {
  const ws = new Workspace(
    { '/a': new RAMVFS(), '/b': new RAMVFS(), '/c': new RAMVFS() },
    { mode: MountMode.WRITE, commandLimits: { [name]: new Limit({ walkLimit: 1 }) } },
  )
  const builtin = generic(name)
  try {
    if (name === 'grep') {
      for (const mount of ['/b', '/c']) {
        ws.mount(mount).registerCommands(
          registerCommand({
            name,
            spec: builtin.spec,
            vfs: null,
            filetype: '.txt',
            fn: builtin.fn,
          }),
        )
      }
    }
    const setup = await ws.shell(
      'mkdir /a/dir /b/source /c/source; ' +
        'echo match > /a/dir/00-first.txt; echo match > /a/dir/01-over.txt; ' +
        'echo match > /b/source/first.txt; echo match > /b/source/over.txt; ' +
        'echo match > /c/source/first.txt; ' +
        'ln -s /b/source /a/dir/b; ln -s /c/source /a/dir/c',
    )
    expect(setup.exitCode).toBe(0)
    const result = await ws.shell(`${name} ${follow} match /a/dir /a/dir/01-over.txt`)
    expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
      2,
      '/a/dir/00-first.txt:match\n/a/dir/b/first.txt:match\n' +
        '/a/dir/c/first.txt:match\n/a/dir/01-over.txt:match\n',
      `${name}: /a/dir: stopped after 1 files (walk_limit); narrow the path\n`,
    ])
  } finally {
    await ws.close()
  }
})

it.each([false, true])(
  'applies path rules inside a followed grep directory (split %s)',
  async (splitScope) => {
    const ws = new Workspace({ '/a': new RAMVFS(), '/b': new RAMVFS() }, { mode: MountMode.WRITE })
    const builtin = generic('grep')
    const called: [string, string][] = []
    try {
      if (splitScope) {
        ws.mount('/b').registerCommands(
          registerCommand({
            name: 'grep',
            vfs: null,
            spec: builtin.spec,
            filetype: '.txt',
            fn: (accessor, paths, texts, ctx) => {
              called.push(...paths.map((p): [string, string] => [p.virtual, p.vfsPath]))
              return builtin.fn(accessor, paths, texts, ctx)
            },
          }),
        )
      }
      const setup = await ws.shell(
        'mkdir /a/dir /b/source; echo match > /b/source/allowed.txt; ' +
          'echo match > /b/source/blocked.txt; ln -s /b/source /a/dir/alias',
      )
      expect(setup.exitCode).toBe(0)
      const session = await ws.session('restricted', {
        permissions: SessionProfile({
          commands: { '*': { decision: 'deny', paths: ['/a/dir/alias/blocked.txt'] } },
        }),
      })
      const result = await session.shell('grep -R match /a/dir')
      expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
        2,
        '/a/dir/alias/allowed.txt:match\n',
        'grep: /a/dir/alias/blocked.txt: Permission denied\n',
      ])
      expect(called).toEqual(splitScope ? [['/a/dir/alias/allowed.txt', 'source/allowed.txt']] : [])
    } finally {
      await ws.close()
    }
  },
)

it.each([
  ['--no-messages --messages', 'operand', 2, 'rg: /a/file: Not a directory\n'],
  ['--messages --no-messages', 'operand', 2, ''],
  ['--no-messages', 'backend', 1, 'rg: search backend unavailable\n'],
] as const)('handles native rg errors with %s (%s)', async (options, failure, status, message) => {
  const ws = new Workspace({ '/a': new RAMVFS(), '/b': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    const setup = await ws.shell('echo match > /a/file; echo match > /b/file')
    expect(setup.exitCode).toBe(0)
    const error =
      failure === 'operand'
        ? enotdir(PathSpec.fromStrPath('/a/file'))
        : new Error('search backend unavailable')
    vi.spyOn(ws.mount('/a'), 'runCommand').mockRejectedValue(error)
    const result = await ws.shell(`rg ${options} match /a/file /b/file`)
    expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
      status,
      '/b/file:match\n',
      message,
    ])
  } finally {
    await ws.close()
  }
})

it.each([
  ['grep', '-R'],
  ['rg', '-L --sort path'],
] as const)('prunes exhausted %s branches while reaching another mount', async (name, follow) => {
  const listed: string[] = []
  const ws = new Workspace(
    {
      '/a': new Mount(new RAMVFS(), { commandLimits: { [name]: new Limit({ walkLimit: 1 }) } }),
      '/b': new RAMVFS(),
    },
    {
      mode: MountMode.WRITE,
      policies: [
        {
          preVfs(ctx: VfsContext) {
            if (ctx.call.name === 'readdir') listed.push(ctx.path.virtual)
            return null
          },
        },
      ],
    },
  )
  const builtin = generic(name)
  const native: string[] = []
  try {
    if (name === 'grep') {
      ws.mount('/b').registerCommands(
        registerCommand({
          name,
          spec: builtin.spec,
          vfs: null,
          fn: (accessor, paths, texts, ctx) => {
            native.push(...paths.map((path) => path.rawPath))
            return builtin.fn(accessor, paths, texts, ctx)
          },
        }),
      )
    }
    const setup = await ws.shell(
      'mkdir -p /a/dir/{10-sub,20-pruned,30-exit} /b/source; ' +
        'echo match > /a/dir/00-first.txt; echo match > /a/dir/10-sub/first.txt; ' +
        'echo match > /a/dir/20-pruned/leaf.txt; echo match > /b/source/first.txt; ' +
        'ln -s /b/source /a/dir/30-exit/alias',
    )
    expect(setup.exitCode).toBe(0)
    listed.length = 0
    const result = await ws.shell(`${name} ${follow} match /a/dir /a/dir/10-sub/first.txt`)
    expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
      2,
      '/a/dir/00-first.txt:match\n/a/dir/30-exit/alias/first.txt:match\n' +
        '/a/dir/10-sub/first.txt:match\n',
      `${name}: /a/dir: stopped after 1 files (walk_limit); narrow the path\n`,
    ])
    expect(listed).toContain('/a/dir/10-sub')
    expect(listed).not.toContain('/a/dir/20-pruned')
    if (name === 'grep') expect(native).toEqual(['/a/dir/30-exit/alias'])
  } finally {
    await ws.close()
  }
})
