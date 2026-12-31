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

import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { generic } from '../../generic_bind/factory.ts'
import { command as registerCommand } from '../../../registry.ts'
import { Argument, CommandSpec } from '../../../spec/types.ts'
import { IOResult, materialize, type ByteSource } from '../../../../io/types.ts'
import { eacces, enoent, enotdir } from '../../../../errors/fs.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import type { VfsContext } from '../../../../policy/types.ts'
import { SessionProfile } from '../../../../policy/profile.ts'
import { StreamRefusal } from '../../../../rs/errors.ts'
import { FileStat, FileType, Limit, MountMode, PathSpec } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import type { Handed } from '../../../../vfs/types.ts'
import { NamespaceReader } from '../../../../workspace/dispatcher/reader.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import { Channel } from '../../../../shell/console/index.ts'
import { interleaved } from '../../../../shell/console/utils.ts'
import { BatchedRAM } from '../../../../test-utils.ts'
import { concat } from '../../../../stdlib/bytes.ts'
import { Mount } from '../../../../workspace/mount/spec.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { Totals } from '../../rg_search.ts'
import { formatTotals } from '../../rg_stream.ts'
import { GrepResult } from '../grep.ts'
import { RgResult } from '../rg.ts'
import { runSearch } from './search.ts'
import type { RunSingle } from './types.ts'

const file: DispatchFn = (_op, path) =>
  Promise.resolve([new FileStat({ name: path.virtual, type: FileType.FILE }), new IOResult()])

/** A RAM mount whose index covers its tree and names no file. */
class CoveringRAM extends RAMVFS {
  override readonly searchCoversTree = true

  override async *searchFiles(): AsyncGenerator<never> {
    await Promise.resolve()
    yield* []
  }
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

it.each([
  ['grep', {}],
  ['rg', { stats: true }],
] as const)(
  'keeps what a run reported when its reader stops inside it (%s %o)',
  async (name, flags) => {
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
      { name, paths, texts: ['x'], flags },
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
  },
)

it.each([
  ['grep', { recursive: true }, null, ''],
  ['rg', { stats: true }, 'stats', '4 matches'],
  ['rg', { json: true }, 'summary', '"matches":4'],
] as const)(
  'sends what a run says out among its output (%s %o)',
  async (name, flags, kind, total) => {
    const native: RunSingle = (_cmd, operands) => {
      const target = operands[0]?.virtual ?? ''
      const io = new IOResult()
      async function* out(): AsyncGenerator<Uint8Array> {
        await Promise.resolve()
        yield encodeText(`${target}/1:x\n`)
        io.addStderr(encodeText(`grep: ${target}/2: gone\n`))
        yield encodeText(`${target}/3:x\n`)
        io.stderr = encodeText(`grep: ${target}/4: gone\n`)
        const run = new Totals()
        run.matches = 2
        if (kind !== null) yield await formatTotals(run, kind, 0)
      }
      return Promise.resolve([out(), io])
    }
    const paths = [PathSpec.fromStrPath('/m1/a'), PathSpec.fromStrPath('/m2/b')]
    const [stream, io] = await runSearch(
      { name, paths, texts: ['x'], flags },
      {
        dispatch: file,
        runNative: native,
        files: undefined,
        cwd: '/',
        utf8: false,
        signal: undefined,
      },
    )
    const pairs: [Channel, string][] = []
    for await (const [channel, data] of interleaved(stream as AsyncIterable<Uint8Array>, io))
      pairs.push([channel, new TextDecoder().decode(data)])
    expect(pairs.slice(0, 8)).toEqual(
      ['/m1/a', '/m2/b'].flatMap((target) => [
        [Channel.STDOUT, `${target}/1:x\n`],
        [Channel.STDERR, `grep: ${target}/2: gone\n`],
        [Channel.STDOUT, `${target}/3:x\n`],
        [Channel.STDERR, `grep: ${target}/4: gone\n`],
      ]),
    )
    // The runs' footers go out as one that totals them.
    const footers = pairs.slice(8).map(([, data]) => data)
    expect(footers).toEqual(kind === null ? [] : [expect.stringContaining(total)])
  },
)

it('keeps lines that look like totals where a run failed before its own', async () => {
  const lines = new Totals()
  lines.matches = 7
  const totals = await formatTotals(lines, 'stats', 0)
  const native: RunSingle = (_cmd, operands) => {
    async function* out(): AsyncGenerator<Uint8Array> {
      await Promise.resolve()
      yield totals
      throw enoent(operands[0] ?? '')
    }
    return Promise.resolve([out(), new RgResult()])
  }
  const paths = [PathSpec.fromStrPath('/m1/a'), PathSpec.fromStrPath('/m2/b')]
  const [stream] = await runSearch(
    { name: 'rg', paths, texts: ['x'], flags: { stats: true } },
    {
      dispatch: file,
      runNative: native,
      files: undefined,
      cwd: '/',
      utf8: false,
      signal: undefined,
    },
  )
  const printed = new TextDecoder().decode(await materialize(stream))
  const kept = new TextDecoder().decode(totals).repeat(2)
  expect(printed.slice(0, kept.length)).toBe(kept)
  expect(printed.slice(kept.length)).toContain('\n0 matches\n')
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
  // What the run had said is there as soon as the search has stopped.
  expect(new TextDecoder().decode(await materialize(io.stderr))).toBe('prior diagnostic\n')
  expect(io.exitCode).toBe(2)
  await closed.promise
  expect(signal).toBe(controller.signal)
  expect(started).toEqual(['/m1/a'])
})

it('keeps directory ignore notes when rg splits a directory into files', async () => {
  const ws = new Workspace({ '/a': new RAMVFS(), '/b': new RAMVFS() }, { mode: MountMode.WRITE })
  const builtin = generic('rg')
  const calls: string[] = []
  const bad = "error parsing glob '[': unclosed character class; missing ']'\n"
  const note = `rg: /b/dir/.ignore: line 1: ${bad}`
  const explicit = 'rg: /a/absent: No such file or directory (os error 2)\n'
  const early = '/a/early:hit\n'
  const keep = '/b/dir/keep.txt:hit\n'
  const cases = [
    ['--ignore-file /a/absent hit', '', 0, early + keep, explicit + note],
    ['--no-ignore-messages --ignore-file /a/absent hit', '', 0, early + keep, ''],
    ['--no-messages hit', '', 0, early + keep, ''],
    ['miss', '', 1, '', note],
    ['hit', ' /b/dir', 0, early + keep.repeat(2), note.repeat(2)],
  ] as const
  try {
    const setup = await ws.shell(
      'mkdir /b/dir && echo hit > /a/early && echo hit > /b/dir/keep.txt ' +
        "&& echo hit > /b/dir/drop.txt && printf '[\\ndrop.txt\\n' > /b/dir/.ignore",
    )
    expect(setup.exitCode).toBe(0)
    for (const split of [false, true]) {
      if (split) {
        ws.mount('/b').registerCommands(
          registerCommand({
            name: 'rg',
            spec: builtin.spec,
            vfs: null,
            filetype: '.txt',
            fn: (client, paths, texts, ctx) => {
              calls.push(...paths.map((path) => path.virtual))
              return builtin.fn(client, paths, texts, ctx)
            },
          }),
        )
      }
      for (const [args, extra, code, stdout, stderr] of cases) {
        const result = await ws.shell(`rg ${args} /a/early /b/dir${extra}`)
        expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
          code,
          stdout,
          stderr,
        ])
        if (split) {
          expect(calls).toEqual(
            extra === '' ? ['/b/dir/keep.txt'] : ['/b/dir/keep.txt', '/b/dir/keep.txt'],
          )
          calls.length = 0
        }
      }
    }
  } finally {
    await ws.close()
  }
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
          fn: (client, paths, texts, ctx) => {
            native.push(...paths.map((path) => path.virtual))
            return builtin.fn(client, paths, texts, ctx)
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
          fn: (_client, paths) => {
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

it.each([false, true])(
  'charges grep’s directory and file scopes together (native first: %s)',
  async (nativeFirst) => {
    const ws = new Workspace({ '/a': new RAMVFS(), '/b': new RAMVFS() }, { mode: MountMode.WRITE })
    const builtin = generic('grep')
    const [folder, single] = nativeFirst ? ['00-dir', '10-file'] : ['10-dir', '00-file']
    const first = nativeFirst ? `${folder}/match.txt` : single
    try {
      ws.mount('/a').registerCommands(
        registerCommand({
          name: 'grep',
          spec: builtin.spec,
          vfs: null,
          limit: new Limit({ walkLimit: 1 }),
          fn: builtin.fn,
        }),
      )
      const setup = await ws.shell(
        `mkdir -p /a/dir/${folder}; echo match > /a/dir/${folder}/match.txt; ` +
          `echo match > /a/dir/${single}; echo match > /b/file; ln -s /b/file /a/dir/20-link`,
      )
      expect(setup.exitCode).toBe(0)
      const result = await ws.shell('grep -R match /a/dir')
      expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
        2,
        `/a/dir/${first}:match\n/a/dir/20-link:match\n`,
        'grep: /a/dir: stopped after 1 files (walk_limit); narrow the path\n',
      ])
    } finally {
      await ws.close()
    }
  },
)

it('stops native grep at the backend limit before a later branch', async () => {
  const listed: string[] = []
  const ram = new RAMVFS()
  ram.walkLimit = 1
  const ws = new Workspace(
    { '/a': ram },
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
  try {
    const setup = await ws.shell(
      'mkdir -p /a/dir/sub; echo match > /a/dir/00.txt; ' +
        'echo match > /a/dir/01.txt; echo match > /a/dir/sub/later.txt',
    )
    expect(setup.exitCode).toBe(0)
    listed.length = 0
    const result = await ws.shell('grep -r match /a/dir')
    expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
      2,
      '/a/dir/00.txt:match\n',
      'grep: /a/dir: stopped after 1 files (walk_limit); narrow the path\n',
    ])
    expect(listed).not.toContain('/a/dir/sub')
  } finally {
    await ws.close()
  }
})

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
            fn: (client, paths, texts, ctx) => {
              called.push(...paths.map((p): [string, string] => [p.virtual, p.vfsPath]))
              return builtin.fn(client, paths, texts, ctx)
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
  ['--no-messages', 'backend', 2, 'rg: search backend unavailable\n'],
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
  const scans = vi.spyOn(NamespaceReader.prototype, 'linkStatsBelow')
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
          fn: (client, paths, texts, ctx) => {
            native.push(...paths.map((path) => path.rawPath))
            return builtin.fn(client, paths, texts, ctx)
          },
        }),
      )
    }
    const setup = await ws.shell(
      'mkdir -p /a/dir/{10-sub,20-pruned,30-exit} /a/unused /b/source; ' +
        'echo match > /a/dir/00-first.txt; echo match > /a/dir/10-sub/first.txt; ' +
        'echo match > /a/dir/20-pruned/leaf.txt; echo match > /b/source/first.txt; ' +
        'ln -s /b/source /a/unused/target; ln -s /a/unused/target /a/dir/30-exit/alias; ' +
        'for i in {0..31}; do touch /a/dir/21-file-$i; ' +
        'ln -s /a/dir/00-first.txt /a/unused/link-$i; done',
    )
    expect(setup.exitCode).toBe(0)
    listed.length = 0
    scans.mockClear()
    const result = await ws.shell(`${name} ${follow} match /a/dir /a/dir/10-sub/first.txt`)
    expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
      2,
      '/a/dir/00-first.txt:match\n/a/dir/30-exit/alias/first.txt:match\n' +
        '/a/dir/10-sub/first.txt:match\n',
      `${name}: /a/dir: stopped after 1 files (walk_limit); narrow the path\n`,
    ])
    expect(listed).toContain('/a/dir/10-sub')
    expect(listed).not.toContain('/a/dir/20-pruned')
    expect(scans.mock.calls.length).toBeGreaterThan(0)
    expect(scans.mock.calls.length).toBeLessThanOrEqual(6)
    expect(scans.mock.calls.every(([path]) => path === '/a/dir' || path === '/')).toBe(true)
    if (name === 'grep') expect(native).toEqual(['/a/dir/30-exit/alias'])
  } finally {
    scans.mockRestore()
    await ws.close()
  }
})

it.each([
  ['grep', '-r'],
  ['rg', '--sort path'],
] as const)(
  'charges walked %s files under the selected handler’s effective limit',
  async (name, options) => {
    const cases = [
      { configured: 'handler', status: 2, chosen: ['00.txt', '02.js', '01.txt'], limit: 1 },
      { configured: 'workspace', status: 2, chosen: ['00.txt', '01.txt', '01.txt'], limit: 2 },
      {
        configured: 'mount',
        status: 0,
        chosen: ['00.txt', '01.txt', '02.js', '01.txt'],
        limit: null,
      },
    ]
    for (const { configured, status, chosen, limit } of cases) {
      const ws = new Workspace(
        {
          '/a': new RAMVFS(),
          '/b': new Mount(new RAMVFS(), {
            commandLimits: configured === 'mount' ? { [name]: new Limit({ walkLimit: -1 }) } : {},
          }),
        },
        {
          mode: MountMode.WRITE,
          commandLimits: configured === 'handler' ? {} : { [name]: new Limit({ walkLimit: 2 }) },
        },
      )
      const builtin = generic(name)
      const native: string[] = []
      const fn: typeof builtin.fn = (client, paths, texts, ctx) => {
        native.push(...paths.map((p) => p.rawPath))
        return builtin.fn(client, paths, texts, ctx)
      }
      try {
        ws.mount('/b').registerCommands([
          ...registerCommand({
            name,
            spec: builtin.spec,
            vfs: null,
            limit: new Limit({ walkLimit: 1 }),
            fn,
          }),
          ...registerCommand({ name, spec: builtin.spec, vfs: null, filetype: '.js', fn }),
        ])
        const setup = await ws.shell(
          'mkdir /b/dir; echo match > /a/early; ' +
            'echo match > /b/dir/00.txt; echo match > /b/dir/01.txt; echo match > /b/dir/02.js',
        )
        expect(setup.exitCode).toBe(0)
        const result = await ws.shell(`${name} ${options} match /a/early /b/dir /b/dir/01.txt`)
        const expected = chosen.map((file) => `/b/dir/${file}`)
        expect(native).toEqual(expected)
        expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
          status,
          ['/a/early', ...expected].map((path) => `${path}:match\n`).join(''),
          limit === null
            ? ''
            : `${name}: /b/dir: stopped after ${String(limit)} files (walk_limit); narrow the path\n`,
        ])
      } finally {
        await ws.close()
      }
    }
  },
)

class InFlightStatRAM extends RAMVFS {
  constructor(private readonly counts: [number, number]) {
    super()
  }

  override async stat(path: PathSpec): Promise<FileStat> {
    this.counts[0] += 1
    this.counts[1] = Math.max(this.counts[1], this.counts[0])
    try {
      // Loop turns, no timer: until the other operand's stat is under way
      // too, or long past when it would be. A command's op waits a turn of
      // the loop once the command's time budget is spent, and a wait in
      // microtasks would be over before that turn comes.
      for (let turn = 0; turn < 100 && this.counts[0] < 2; turn++)
        await new Promise<void>((resolve) => setImmediate(resolve))
      return await super.stat(path)
    } finally {
      this.counts[0] -= 1
    }
  }
}

// Twin of test_a_search_across_mounts_stats_its_operands_together.
it('stats the operands of a search across mounts together', async () => {
  const counts: [number, number] = [0, 0]
  const ws = new Workspace(
    { '/a': new InFlightStatRAM(counts), '/b': new InFlightStatRAM(counts) },
    { mode: MountMode.WRITE },
  )
  try {
    const result = await ws.shell('grep -r needle /a/nope /b/nope')
    expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
      2,
      '',
      'grep: /a/nope: No such file or directory\ngrep: /b/nope: No such file or directory\n',
    ])
    expect(counts[1]).toBe(2)
  } finally {
    await ws.close()
  }
})

// Twin of test_operands_that_share_a_path_keep_their_own_stats.
it.each([false, true])(
  'reads a mount below the operand of rg together (beside a link: %s)',
  async (linked) => {
    // rg passes over a link, so one under the operand changes nothing.
    const store = new BatchedRAM()
    const ws = new Workspace({ '/w': new RAMVFS(), '/w/db': store }, { mode: MountMode.WRITE })
    try {
      await ws.shell('mkdir /w/docs')
      if (linked) await ws.shell('ln -s /w/db /w/docs/link')
      const result = await ws.shell('rg -l [abc] /w')
      expect(result.stdoutText).toBe('/w/db/a\n/w/db/b\n/w/db/secret/c\n')
      expect(result.exitCode).toBe(0)
      expect(store.batches.length).toBeGreaterThan(0)
      expect(store.reads).toEqual([])
    } finally {
      await ws.close()
    }
  },
)

it('keeps the own stat of operands that share a path', async () => {
  const ws = new Workspace({ '/a': new RAMVFS(), '/b': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('echo needle > /a/f; echo needle > /b/g')
    const result = await ws.shell('grep -r needle /a/f /a/f/../f /b/g')
    expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
      2,
      '/a/f:needle\n/b/g:needle\n',
      'grep: /a/f/../f: Not a directory\n',
    ])
  } finally {
    await ws.close()
  }
})

class StatRecordingRAM extends RAMVFS {
  readonly asked: string[] = []

  override stat(path: PathSpec): Promise<FileStat> {
    this.asked.push(path.virtual)
    return super.stat(path)
  }
}

// Twin of test_a_quiet_search_across_mounts_asks_no_later_operand_ahead: rg
// maps its files only where every path it names is one.
it.each([
  ['grep -rq needle /a/f /b/d', []],
  ['rg -q needle /a/d /b/d', []],
  ['rg -q --no-mmap needle /a/f /b/d', []],
  ['rg -q needle /a/f - /b/g < /a/f', []],
  ['rg -q needle /a/f /b/g /b/d /b/h', ['/b/g', '/b/d']],
  ['rg -q needle /a/f /a/nope /b/h', []],
])('%s asks no later operand ahead that it does not need', async (line, asked) => {
  const later = new StatRecordingRAM()
  const ws = new Workspace({ '/a': new RAMVFS(), '/b': later }, { mode: MountMode.WRITE })
  try {
    await ws.shell('mkdir /a/d /b/d; echo needle | tee /a/f /a/d/f /b/d/g /b/g /b/h > /dev/null')
    later.asked.length = 0
    const result = await ws.shell(line)
    expect(result.exitCode).toBe(0)
    expect(later.asked).toEqual(asked)
  } finally {
    await ws.close()
  }
})

class ReadFlagRAM extends RAMVFS {
  constructor(private readonly seen: [boolean]) {
    super()
  }

  override read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
    signal?: AbortSignal,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    this.seen[0] = true
    return super.read(path, handed, offset, size, signal)
  }
}

class LateStatRAM extends RAMVFS {
  constructor(
    private readonly seen: [boolean],
    readonly waited: boolean[],
  ) {
    super()
  }

  override async stat(path: PathSpec): Promise<FileStat> {
    if (path.virtual === '/b/d') {
      // Loop turns, no timer: until the earlier operand is read, or long past
      // when it would be. A command's op waits a turn of the loop once the
      // command's time budget is spent, and a wait in microtasks would be over
      // before that turn comes.
      for (let turn = 0; turn < 200 && !this.seen[0]; turn++)
        await new Promise<void>((resolve) => setImmediate(resolve))
      this.waited.push(this.seen[0])
    }
    return await super.stat(path)
  }
}

// Twin of test_a_search_across_mounts_walks_an_operand_before_later_stats_land.
it('walks an operand of a search across mounts before later stats land', async () => {
  const seen: [boolean] = [false]
  const late = new LateStatRAM(seen, [])
  const ws = new Workspace({ '/a': new ReadFlagRAM(seen), '/b': late }, { mode: MountMode.WRITE })
  try {
    await ws.shell('echo needle > /a/f; mkdir /b/d; echo needle > /b/d/g')
    seen[0] = false
    late.waited.length = 0
    const result = await ws.shell('grep -r needle /a/f /b/d')
    expect(result.exitCode).toBe(0)
    expect(result.stdoutText).toBe('/a/f:needle\n/b/d/g:needle\n')
    expect(late.waited).toEqual([true])
  } finally {
    await ws.close()
  }
})

// Twin of test_a_reader_that_stops_waits_on_no_later_operand_stat: the later
// operand's stat, asked ahead, never answers; the reader stops after the first
// operand's output and is not held up by it.
// A missing path settles that rg maps none of them.
it.each([
  ['grep', { recursive: true }],
  ['rg', { sort: 'path' }],
  ['rg', {}],
] as const)('waits on no later operand stat once its reader stops (%s %o)', async (name, flags) => {
  const stalled = deferred<undefined>()
  const dispatch: DispatchFn = async (op, path) => {
    if (op === 'stat' && path.virtual === '/m2/b') await stalled.promise
    if (op === 'stat' && path.virtual === '/m1/no') throw enoent(path)
    return [new FileStat({ name: path.virtual, type: FileType.FILE }), new IOResult()]
  }
  const native: RunSingle = (_cmd, operands) => {
    const virtual = operands[0]?.virtual ?? ''
    // eslint-disable-next-line @typescript-eslint/require-await
    async function* out(): AsyncGenerator<Uint8Array> {
      yield new TextEncoder().encode(`${virtual}:x\n`)
    }
    return Promise.resolve([out(), new IOResult()])
  }
  const paths = ['/m1/a', '/m1/no', '/m2/b'].map((path) => PathSpec.fromStrPath(path))
  const [stream] = await runSearch(
    { name, paths, texts: ['x'], flags },
    {
      dispatch,
      runNative: native,
      files: undefined,
      cwd: '/',
      utf8: false,
      signal: undefined,
    },
  )
  const output = (stream as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
  try {
    const first = await output.next()
    expect(new TextDecoder().decode(first.value as Uint8Array)).toBe('/m1/a:x\n')
    await output.return?.()
  } finally {
    stalled.resolve(undefined)
  }
})

const CUSTOM_RECORD = '/custom/note.md:NEEDLE custom'
const RAM_RECORD = '/ram/note.md:NEEDLE ram\n'
const RAM_NUMBERED = '/ram/note.md:2:NEEDLE ram\n'
const TWO_RUNS = '/custom/note.md /ram/note.md'

function bytes(...parts: (string | number[])[]): Uint8Array {
  return concat(
    parts.map((part) => (typeof part === 'string' ? encodeText(part) : Uint8Array.from(part))),
  )
}

// Twin of _records_workspace: /custom with a grep and rg under the builtin
// grammars that print `chunks` and no final newline, beside /ram.
async function recordsWorkspace(
  chunks: Uint8Array[],
  options: { calls?: string[]; fail?: boolean; limit?: Limit } = {},
): Promise<Workspace> {
  const ws = new Workspace(
    { '/custom': new RAMVFS(), '/ram': new RAMVFS() },
    {
      mode: MountMode.WRITE,
      ...(options.limit === undefined ? {} : { commandLimits: { grep: options.limit } }),
    },
  )
  for (const name of ['grep', 'rg'] as const) {
    ws.mount('/custom').registerCommands(
      registerCommand({
        name,
        vfs: null,
        spec: generic(name).spec,
        fn: (_client, paths) => {
          options.calls?.push(...paths.map((path) => path.virtual))
          async function* out(): AsyncGenerator<Uint8Array> {
            await Promise.resolve()
            yield* chunks
            if (options.fail === true) throw enoent(paths[0] ?? '')
          }
          return [out(), new IOResult()]
        },
      }),
    )
  }
  const setup = await ws.shell(
    "printf 'Alpha\\nNEEDLE custom\\n' > /custom/note.md; " +
      "printf 'Gamma\\nNEEDLE ram\\n' > /ram/note.md; touch /ram/empty; " +
      "printf 'quiet\\n' > /ram/rules",
  )
  expect(setup.exitCode).toBe(0)
  return ws
}

// Twin of test_plain_grep_ends_an_unterminated_run_before_the_next_record.
it.each([
  ['-i needle', RAM_RECORD],
  ['-y needle', RAM_RECORD],
  ['--ignore-case needle', RAM_RECORD],
  ['-i -i needle', RAM_RECORD],
  ['-i -- needle', RAM_RECORD],
  ['NEEDLE', RAM_RECORD],
  ['-n NEEDLE', RAM_NUMBERED],
  ['--line-number NEEDLE', RAM_NUMBERED],
  ['-in needle', RAM_NUMBERED],
  ['-ni needle', RAM_NUMBERED],
])('ends an unterminated run before the next record of grep %s', async (options, ram) => {
  const ws = await recordsWorkspace([encodeText(CUSTOM_RECORD)])
  try {
    const result = await ws.shell(`grep ${options} ${TWO_RUNS}`)
    expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
      0,
      `${CUSTOM_RECORD}\n${ram}`,
      '',
    ])
  } finally {
    await ws.close()
  }
})

// Twin of test_other_grep_forms_keep_the_runs_bytes.
it.each([
  `grep -H -i needle ${TWO_RUNS}`,
  `grep -h -i needle ${TWO_RUNS}`,
  `grep -c -i needle ${TWO_RUNS}`,
  `grep -l -i needle ${TWO_RUNS}`,
  `grep -o -i needle ${TWO_RUNS}`,
  `grep -Z -i needle ${TWO_RUNS}`,
  `grep -z -i needle ${TWO_RUNS}`,
  `grep -A0 -i needle ${TWO_RUNS}`,
  `grep -s -i needle ${TWO_RUNS}`,
  `grep -i -e needle ${TWO_RUNS}`,
  `grep -r -i needle ${TWO_RUNS}`,
  `grep --color -i needle ${TWO_RUNS}`,
  "printf 'needle\\n' | grep -i needle /custom/note.md - /ram/note.md",
  `rg -i needle ${TWO_RUNS}`,
])('keeps the runs’ bytes of %s', async (line) => {
  const ws = await recordsWorkspace([encodeText(CUSTOM_RECORD)])
  try {
    const result = await ws.shell(line)
    expect(result.stdoutText.startsWith(CUSTOM_RECORD)).toBe(true)
    const rest = result.stdoutText.slice(CUSTOM_RECORD.length)
    expect(rest).not.toBe('')
    expect(rest.startsWith('\n')).toBe(false)
  } finally {
    await ws.close()
  }
})

// Twin of test_an_exclusion_file_keeps_the_runs_bytes_even_when_empty.
it.each(['/ram/empty', '/ram/rules'])(
  'keeps the runs’ bytes under an exclusion file %s',
  async (rules) => {
    const ws = await recordsWorkspace([encodeText(CUSTOM_RECORD)])
    try {
      const result = await ws.shell(`grep -i --exclude-from=${rules} needle ${TWO_RUNS}`)
      expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
        0,
        `${CUSTOM_RECORD}${RAM_RECORD}`,
        '',
      ])
    } finally {
      await ws.close()
    }
  },
)

// Twin of test_plain_grep_separates_only_records_a_later_run_follows.
it.each([
  {
    chunks: [CUSTOM_RECORD],
    operands: '/custom/note.md /ram/note.md /custom/note.md',
    expected: [0, bytes(CUSTOM_RECORD, '\n', RAM_RECORD, CUSTOM_RECORD), ''],
  },
  {
    chunks: ['/custom/note.md:NEE', '', 'DLE custom'],
    operands: TWO_RUNS,
    expected: [0, bytes(CUSTOM_RECORD, '\n', RAM_RECORD), ''],
  },
  {
    chunks: [CUSTOM_RECORD],
    operands: '/custom/note.md /ram/empty /custom/note.md',
    expected: [0, bytes(CUSTOM_RECORD, '\n', CUSTOM_RECORD), ''],
  },
  {
    chunks: [CUSTOM_RECORD],
    operands: '/custom/note.md /ram/missing /custom/note.md',
    expected: [
      2,
      bytes(CUSTOM_RECORD, '\n', CUSTOM_RECORD),
      'grep: /ram/missing: No such file or directory\n',
    ],
  },
  {
    chunks: [CUSTOM_RECORD],
    operands: '/ram/note.md /custom/note.md',
    expected: [0, bytes(RAM_RECORD, CUSTOM_RECORD), ''],
  },
  {
    chunks: [`${CUSTOM_RECORD}\r\n`],
    operands: TWO_RUNS,
    expected: [0, bytes(CUSTOM_RECORD, '\r\n', RAM_RECORD), ''],
  },
  {
    chunks: [bytes('/custom/note.md:', [0xff, 0xfe])],
    operands: TWO_RUNS,
    expected: [0, bytes('/custom/note.md:', [0xff, 0xfe], '\n', RAM_RECORD), ''],
  },
  {
    chunks: [],
    operands: TWO_RUNS,
    fail: true,
    expected: [2, bytes(RAM_RECORD), 'grep: /custom/note.md: No such file or directory\n'],
  },
  {
    chunks: [CUSTOM_RECORD],
    operands: TWO_RUNS,
    fail: true,
    expected: [
      2,
      bytes(CUSTOM_RECORD, '\n', RAM_RECORD),
      'grep: /custom/note.md: No such file or directory\n',
    ],
  },
])(
  'separates only the records a later run follows: $operands',
  async ({ chunks, operands, fail, expected }) => {
    const calls: string[] = []
    const ws = await recordsWorkspace(
      chunks.map((chunk) => (typeof chunk === 'string' ? encodeText(chunk) : chunk)),
      { calls, fail: fail === true },
    )
    try {
      const result = await ws.shell(`grep -i needle ${operands}`)
      expect([result.exitCode, result.stdout, result.stderrText]).toEqual(expected)
      expect(calls).toEqual(operands.split(' ').filter((path) => path.startsWith('/custom')))
    } finally {
      await ws.close()
    }
  },
)

// Twin of test_a_separated_record_reaches_pipes_and_redirects.
it('passes a separated record to pipes and redirects', async () => {
  const ws = await recordsWorkspace([encodeText(CUSTOM_RECORD)])
  try {
    const counted = await ws.shell(`grep -i needle ${TWO_RUNS} | wc -l`)
    expect(counted.stdoutText).toBe('2\n')
    const written = await ws.shell(`grep -i needle ${TWO_RUNS} > /ram/out; cat /ram/out`)
    expect(written.stdoutText).toBe(`${CUSTOM_RECORD}\n${RAM_RECORD}`)
  } finally {
    await ws.close()
  }
})

// Twin of test_the_output_cap_counts_the_separating_newline.
it.each([29, 30, 31])('counts the separating newline under a %i byte cap', async (cap) => {
  const ws = await recordsWorkspace([encodeText(CUSTOM_RECORD)], {
    limit: new Limit({ maxBytes: cap }),
  })
  try {
    const result = await ws.shell(`grep -i needle ${TWO_RUNS}`)
    expect(result.stdoutText).toBe(`${CUSTOM_RECORD}\n${RAM_RECORD}`.slice(0, cap))
  } finally {
    await ws.close()
  }
})

// Twin of test_a_reader_that_stops_after_the_separator_closes_the_next_run.
it('closes the next run when its reader stops after the separator', async () => {
  const closed: string[] = []
  const unterminated: RunSingle = (_cmd, operands) => {
    const virtual = operands[0]?.virtual ?? ''
    async function* out(): AsyncGenerator<Uint8Array> {
      try {
        await Promise.resolve()
        yield encodeText(`${virtual}:x`)
      } finally {
        closed.push(virtual)
      }
    }
    return Promise.resolve([out(), new IOResult()])
  }
  const paths = [PathSpec.fromStrPath('/m1/a'), PathSpec.fromStrPath('/m2/b')]
  const [stream, io] = await runSearch(
    { name: 'grep', paths, texts: ['x'], flags: { line_number: true } },
    {
      dispatch: file,
      runNative: unterminated,
      files: undefined,
      cwd: '/',
      utf8: false,
      signal: undefined,
    },
  )
  const output = (stream as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
  expect(new TextDecoder().decode((await output.next()).value as Uint8Array)).toBe('/m1/a:x')
  expect(new TextDecoder().decode((await output.next()).value as Uint8Array)).toBe('\n')
  await output.return?.()
  expect(closed).toEqual(['/m1/a', '/m2/b'])
  expect(io.exitCode).toBe(0)
})

// Twin of test_runs_are_separated_as_the_groups_of_one_grep: what a run
// printed, its status, and the groups grep says it had.
it.each<[string, [string, number, boolean?, boolean?][], string]>([
  [
    'printed',
    [
      ['a\n', 0, true, true],
      ['b\n', 0, true, true],
    ],
    'a\n--\nb\n',
  ],
  [
    'nothing',
    [
      ['', 1, false, false],
      ['b\n', 0, true, true],
    ],
    'b\n',
  ],
  [
    'left out',
    [
      ['', 0, true, true],
      ['b\n', 0, true, true],
    ],
    '--\nb\n',
  ],
  [
    'left out last',
    [
      ['a\n', 0, true, true],
      ['', 1],
      ['', 0, true, true],
    ],
    'a\n--\n',
  ],
  [
    'left out, unreadable',
    [
      ['', 2, true, true],
      ['b\n', 0, true, true],
    ],
    '--\nb\n',
  ],
  [
    'unreadable',
    [
      ['', 2, false, false],
      ['b\n', 0, true, true],
    ],
    'b\n',
  ],
  [
    'binary last',
    [
      ['a\n', 0, true, true],
      ['', 0, true, false],
    ],
    'a\n',
  ],
  [
    'binary, then text',
    [
      ['a\n', 0, true, true],
      ['--\nb\n', 0, true, false],
    ],
    'a\n--\nb\n',
  ],
  [
    'binary first',
    [
      ['', 0, true, false],
      ['b\n', 0, true, true],
    ],
    '--\nb\n',
  ],
  [
    'user command',
    [
      ['a\n', 0],
      ['', 0],
      ['b\n', 0],
    ],
    'a\n--\nb\n',
  ],
  [
    'user command, nothing',
    [
      ['', 0],
      ['b\n', 0],
    ],
    'b\n',
  ],
])('separates runs as the groups of one grep: %s', async (_name, runs, expected) => {
  const left = [...runs]
  const run: RunSingle = () => {
    const [data, exitCode, grouped, opened] = left.shift() ?? ['', 1]
    const result = grouped === undefined ? new IOResult() : new GrepResult()
    result.exitCode = exitCode
    if (result instanceof GrepResult) {
      result.grouped = grouped === true
      result.opened = opened === true
    }
    return Promise.resolve([encodeText(data), result])
  }
  const paths = runs.map((_, number) => PathSpec.fromStrPath(`/m${String(number)}/f`))
  const [stream, io] = await runSearch(
    { name: 'grep', paths, texts: ['x'], flags: { after_context: '1' } },
    {
      dispatch: file,
      runNative: run,
      files: undefined,
      cwd: '/',
      utf8: true,
      signal: undefined,
    },
  )
  expect(new TextDecoder().decode(await materialize(stream))).toBe(expected)
  expect(io.exitCode).toBe(runs.some(([, code]) => code === 2) ? 2 : 0)
})

// Twin of test_a_line_left_out_beside_an_unreadable_file_is_a_group: the
// output of grep 3.11 over one disk tree that holds both mounts' files.
it('counts a line left out beside an unreadable file as a group', async () => {
  const ws = new Workspace({ '/a': new RAMVFS(), '/b': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    const setup = await ws.shell(
      "printf 'x\\xff\\nb\\n' > /a/bad; echo x > /a/blocked; printf 'x\\nc\\n' > /b/good",
    )
    expect(setup.exitCode).toBe(0)
    const session = await ws.session('restricted', {
      permissions: SessionProfile({
        commands: { '*': { decision: 'deny', paths: ['/a/blocked'] } },
      }),
    })
    const found = await session.shell('LC_ALL=C.UTF-8 grep -r -A1 x /a /b')
    expect([found.exitCode, found.stdoutText, found.stderrText]).toEqual([
      2,
      '--\n/b/good:x\n/b/good-c\n',
      'grep: /a/bad: binary file matches\ngrep: /a/blocked: Permission denied\n',
    ])
    // Nothing on the first mount was selected here.
    const none = await session.shell('LC_ALL=C.UTF-8 grep -r -A1 c /a /b')
    expect([none.exitCode, none.stdoutText, none.stderrText]).toEqual([
      2,
      '/b/good:c\n',
      'grep: /a/blocked: Permission denied\n',
    ])
  } finally {
    await ws.close()
  }
})

interface NestedIgnores {
  name: string
  cwd: string
  files: Record<string, string>
  cases: [line: string, exit: number, stdout: string[], stderr: string[]][]
}

// Outputs from ripgrep 14.1.1 (debian:stable-slim) over one disk tree holding
// both mounts' files, stdout and stderr lines sorted.
const NESTED_IGNORES = JSON.parse(
  readFileSync(
    new URL(
      '../../../../../../../../integ/fixtures/commands/rg_nested_ignore.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as NestedIgnores[]

// RAM mounts at /db and /db/team/old holding one tree's files.
function nestedRam(files: Record<string, string>): Record<string, RAMVFS> {
  const parent = new RAMVFS()
  const child = new RAMVFS()
  for (const [path, body] of Object.entries(files)) {
    const nested = path.startsWith('/db/team/old/')
    const { store } = nested ? child : parent
    const parts = path.slice((nested ? '/db/team/old' : '/db').length).split('/')
    for (let end = 2; end < parts.length; end++) store.dirs.add(parts.slice(0, end).join('/'))
    store.files.set(parts.join('/'), encodeText(body))
  }
  return { '/db': parent, '/db/team/old': child }
}

// One line over the nested mounts: its exit, stdout and stderr, the paths rg
// ran on by itself, and the mount calls as `<call> <path>`. `denied` is a mount
// call to refuse, `walkLimit` rg's walk limit.
async function nestedRg(
  files: Record<string, string>,
  line: string,
  { denied, walkLimit }: { denied?: string; walkLimit?: number } = {},
): Promise<{ got: [number, string, string]; runs: string[]; calls: string[] }> {
  const calls: string[] = []
  const runs: string[] = []
  const ws = new Workspace(nestedRam(files), {
    mode: MountMode.WRITE,
    policies: [
      {
        preVfs(ctx: VfsContext) {
          const call = `${ctx.call.name} ${ctx.path.virtual}`
          calls.push(call)
          if (call === denied) throw eacces(ctx.path)
          return null
        },
      },
    ],
    ...(walkLimit === undefined ? {} : { commandLimits: { rg: new Limit({ walkLimit }) } }),
  })
  const builtin = generic('rg')
  try {
    for (const root of ['/db', '/db/team/old'])
      ws.mount(root).registerCommands(
        registerCommand({
          name: 'rg',
          spec: builtin.spec,
          vfs: null,
          fn: (client, paths, texts, ctx) => {
            runs.push(...paths.map((path) => path.virtual))
            return builtin.fn(client, paths, texts, ctx)
          },
        }),
      )
    const result = await ws.shell(line)
    return { got: [result.exitCode, result.stdoutText, result.stderrText], runs, calls }
  } finally {
    await ws.close()
  }
}

const sortedLines = (text: string): string[] => text.split('\n').slice(0, -1).sort()

describe.each(NESTED_IGNORES)('rg over a nested mount: $name', ({ cwd, files, cases }) => {
  it.each(cases)('answers `%s` as one tree', async (line, code, stdout, stderr) => {
    const { got } = await nestedRg(files, `cd ${cwd} && ${line}`)
    expect([got[0], sortedLines(got[1]), sortedLines(got[2])]).toEqual([code, stdout, stderr])
  })
})

describe('rg split over a nested mount', () => {
  const tree = {
    '/db/other/deep/d.txt': 'invoice D\n',
    '/db/other/e.txt': 'invoice E\n',
    '/db/skip/s.txt': 'invoice S\n',
    '/db/team/a.txt': 'invoice A\n',
    '/db/team/b.txt': 'invoice B\n',
    '/db/team/old/z.txt': 'invoice Z\n',
  }

  it('hands kept subtrees over whole and skips ignored ones', async () => {
    const files = { ...tree, '/db/.ignore': 'skip/\na.txt\n' }
    const { got, runs, calls } = await nestedRg(files, 'rg -l invoice /db')
    expect(got).toEqual([
      0,
      '/db/other/deep/d.txt\n/db/other/e.txt\n/db/team/b.txt\n/db/team/old/z.txt\n',
      '',
    ])
    expect(runs).toEqual(['/db/other', '/db/team/b.txt', '/db/team/old'])
    expect(calls.filter((call) => call.includes('/db/skip/'))).toEqual([])
    expect(calls).not.toContain('readdir /db/skip')
    expect(calls).not.toContain('read /db/team/a.txt')
  })

  it('charges no ignored file to the walk limit', async () => {
    const files = {
      ...Object.fromEntries(
        [0, 1, 2, 3, 4, 5].map((n) => [`/db/team/${String(n)}.txt`, 'invoice\n']),
      ),
      '/db/team/old/z.txt': 'nothing\n',
      '/db/.ignore': '[0-3].txt\n',
    }
    const { got } = await nestedRg(files, 'rg -l invoice /db', { walkLimit: 2 })
    expect(got).toEqual([0, '/db/team/4.txt\n/db/team/5.txt\n', ''])
  })

  it('stops at the walk limit and still reaches the child', async () => {
    const files = {
      ...Object.fromEntries([0, 1, 2, 3].map((n) => [`/db/team/${String(n)}.txt`, 'invoice\n'])),
      '/db/team/old/z.txt': 'invoice\n',
    }
    const { got, runs, calls } = await nestedRg(files, 'rg -l invoice /db/team', { walkLimit: 1 })
    expect(got).toEqual([
      2,
      '/db/team/0.txt\n/db/team/old/z.txt\n',
      'rg: /db/team: stopped after 1 files (walk_limit); narrow the path\n',
    ])
    expect(runs).toEqual(['/db/team/0.txt', '/db/team/old'])
    expect(calls).not.toContain('stat /db/team/2.txt')
  })

  // ripgrep 14.1.1's wording: its parallel walker names a path once, and starts
  // the implicit cwd's paths `./`.
  it.each<[string, string, [number, string, string]]>([
    [
      'readdir /db/team',
      'rg invoice /db/team',
      [2, '', 'rg: /db/team: Permission denied (os error 13)\n'],
    ],
    [
      'stat /db/team/a.txt',
      'cd /db/team && rg -l invoice',
      [2, 'b.txt\nold/z.txt\n', 'rg: ./a.txt: Permission denied (os error 13)\n'],
    ],
  ])('words a refused `%s`', async (denied, line, expected) => {
    expect((await nestedRg(tree, line, { denied })).got).toEqual(expected)
  })

  it.each(['readdir /db/other', 'read /db/team/a.txt'])(
    'reports no refused `%s` a rule leaves out',
    async (denied) => {
      const files = { ...tree, '/db/.ignore': 'other/\na.txt\nskip/\n' }
      const { got } = await nestedRg(files, 'rg -l invoice /db', { denied })
      expect(got).toEqual([0, '/db/team/b.txt\n/db/team/old/z.txt\n', ''])
    },
  )

  // The composing walk lists the operand; the directories above it are listed
  // for their ignore files, by it and by the one run it starts on another mount.
  it.each([
    ['rg -l invoice /db', 2, 2],
    ['rg -l invoice /db/team', 2, 2],
    ['rg --no-ignore -l invoice /db/team', 0, 1],
  ])('lists the directories above its operand once a run: %s', async (line, db, team) => {
    const { got, runs, calls } = await nestedRg({ '/db/team/old/z.txt': 'invoice\n' }, line)
    expect(got).toEqual([0, '/db/team/old/z.txt\n', ''])
    expect(runs).toEqual(['/db/team/old'])
    const listed = (path: string): number => calls.filter((c) => c === `readdir ${path}`).length
    expect([listed('/db'), listed('/db/team')]).toEqual([db, team])
  })

  it.each([
    ['error', new Error('backend down')],
    ['engine refusal', new StreamRefusal('backend down', new Uint8Array())],
  ])("lets a nested mount's failed run outrank a match beside it: %s", async (_, error) => {
    const ws = new Workspace(nestedRam(tree), { mode: MountMode.WRITE })
    try {
      ws.mount('/db/team/old').registerCommands(
        registerCommand({
          name: 'rg',
          spec: generic('rg').spec,
          vfs: null,
          fn: () => Promise.reject(error),
        }),
      )
      const result = await ws.shell("rg -l 'invoice B' /db")
      expect([result.exitCode, result.stdoutText]).toEqual([2, '/db/team/b.txt\n'])
      expect(result.stderrText).toContain('backend down')
    } finally {
      await ws.close()
    }
  })

  it.each([
    ['cd /db && rg -l invoice', 1],
    ['rg -l nothere /db', 1],
    ['cd /db && rg -l nothere', 1],
  ])('walks once where a run searched a file: %s', async (line, listed) => {
    const files = Object.fromEntries(
      Object.entries(tree).filter(([path]) => !/^\/db\/team\/[ab]/.test(path)),
    )
    const { calls } = await nestedRg(files, line)
    expect(calls.filter((call) => call === 'readdir /db/other').length).toBe(listed)
  })

  it.each([
    [2, 2],
    [1, 0],
  ])("takes a user rg's status %i alone for whether it failed", async (code, status) => {
    const ws = new Workspace(nestedRam(tree), { mode: MountMode.WRITE })
    try {
      ws.mount('/db/team/old').registerCommands(
        registerCommand({
          name: 'rg',
          spec: generic('rg').spec,
          vfs: null,
          fn: () =>
            Promise.resolve([
              new Uint8Array(),
              new IOResult({ exitCode: code, stderr: encodeText('rg: backend down\n') }),
            ]),
        }),
      )
      const result = await ws.shell("rg -l 'invoice B' /db")
      expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
        status,
        '/db/team/b.txt\n',
        'rg: backend down\n',
      ])
    } finally {
      await ws.close()
    }
  })

  it('lets a refused nested rg outrank a match beside it', async () => {
    const readOnly = new Mount(new RAMVFS(), { mode: MountMode.READ })
    const ws = new Workspace(
      { ...nestedRam(tree), '/db/team/old': readOnly },
      { mode: MountMode.WRITE },
    )
    const builtin = generic('rg')
    try {
      ws.mount('/db/team/old').registerCommands(
        registerCommand({ name: 'rg', spec: builtin.spec, vfs: null, fn: builtin.fn, write: true }),
      )
      const result = await ws.shell("rg -l 'invoice B' /db")
      expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
        2,
        '/db/team/b.txt\n',
        'rg: read-only mount at /db/team/old/\n',
      ])
    } finally {
      await ws.close()
    }
  })

  it('counts a user rg with its own filters as a search', async () => {
    const files = { '/db/.ignore': '*.txt\n', '/db/team/old/z.txt': 'invoice Z\n' }
    const ws = new Workspace(nestedRam(files), { mode: MountMode.WRITE })
    const builtin = generic('rg')
    try {
      ws.mount('/db/team/old').registerCommands(
        registerCommand({
          name: 'rg',
          spec: builtin.spec,
          vfs: null,
          fn: (client, paths, texts, ctx) =>
            builtin.fn(client, paths, texts, {
              ...ctx,
              flags: { ...ctx.flags, no_ignore: true },
            }),
        }),
      )
      const result = await ws.shell('cd /db && rg nothere')
      expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([1, '', ''])
    } finally {
      await ws.close()
    }
  })

  it('keeps an empty run empty when a file appears after it', async () => {
    const mounts = nestedRam({})
    const ws = new Workspace(mounts, { mode: MountMode.WRITE })
    const builtin = generic('rg')
    try {
      ws.mount('/db/team/old').registerCommands(
        registerCommand({
          name: 'rg',
          spec: builtin.spec,
          vfs: null,
          fn: async (client, paths, texts, ctx) => {
            const result = await builtin.fn(client, paths, texts, ctx)
            if (result === null) return null
            const data = await materialize(result[0])
            mounts['/db/team/old']?.store.files.set('/new.txt', encodeText('other\n'))
            return [data, result[1]]
          },
        }),
      )
      const result = await ws.shell('cd /db && rg nothere')
      expect(result.exitCode).toBe(2)
      expect(result.stderrText).toContain('No files were searched')
    } finally {
      await ws.close()
    }
  })

  it("leaves the builtin's answer where a user rg declines", async () => {
    const files = {
      '/db/hit.txt': 'invoice\n',
      '/db/team/old/.ignore': '[\n',
      '/db/team/old/plain.txt': 'other\n',
    }
    const ws = new Workspace(nestedRam(files), { mode: MountMode.WRITE })
    try {
      ws.mount('/db/team/old').registerCommands(
        registerCommand({
          name: 'rg',
          spec: generic('rg').spec,
          vfs: null,
          fn: () => Promise.resolve(null),
        }),
      )
      const result = await ws.shell('rg -l invoice /db')
      expect([result.exitCode, result.stdoutText]).toEqual([0, '/db/hit.txt\n'])
      expect(result.stderrText.match(/error parsing glob/g)).toHaveLength(1)
    } finally {
      await ws.close()
    }
  })

  it('shows a message a user rg adds before its output drains', async () => {
    const ws = new Workspace(nestedRam(tree), { mode: MountMode.WRITE })
    const builtin = generic('rg')
    const warns: typeof builtin.fn = async (client, paths, texts, ctx) => {
      const result = await builtin.fn(client, paths, texts, ctx)
      if (result !== null) result[1].stderr = encodeText('rg: backend slow\n')
      return result
    }
    try {
      ws.mount('/db/team/old').registerCommands(
        registerCommand({ name: 'rg', spec: builtin.spec, vfs: null, fn: warns }),
      )
      const result = await ws.shell("rg -l 'invoice B' /db")
      expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
        0,
        '/db/team/b.txt\n',
        'rg: backend slow\n',
      ])
    } finally {
      await ws.close()
    }
  })

  it.each(
    ['--stats', '--json'].flatMap((flag) =>
      ['none', 'refused', 'builtin', 'user'].map((run) => [flag, run] as const),
    ),
  )('ends %s with one summary whatever ran: %s', async (flag, run) => {
    // The bad line is an error to report even where nothing ran.
    const files: Record<string, string> = {
      '/db/.ignore': '[\n',
      '/db/team/old/z.txt': 'invoice\n',
    }
    if (run === 'none' || run === 'refused') files['/db/team/.ignore'] = 'old/\n'
    if (run === 'refused') files['/db/team/a.txt'] = 'invoice\n'
    const ws = new Workspace(nestedRam(files), {
      mode: MountMode.WRITE,
      commandLimits: { rg: new Limit({ walkLimit: run === 'refused' ? 0 : -1 }) },
    })
    try {
      if (run === 'user')
        ws.mount('/db/team/old').registerCommands(
          registerCommand({
            name: 'rg',
            spec: generic('rg').spec,
            vfs: null,
            fn: () => Promise.resolve([encodeText('/db/team/old/z.txt:invoice\n'), new IOResult()]),
          }),
        )
      const result = await ws.shell(`rg ${flag} invoice /db/team`)
      const summary = flag === '--stats' ? 'files searched\n' : '"summary"'
      expect([result.exitCode, result.stdoutText.split(summary).length - 1]).toEqual([2, 1])
    } finally {
      await ws.close()
    }
  })

  it('lists files past a bad ignore line in an emptied mount', async () => {
    const files = {
      '/db/hit.txt': 'invoice\n',
      '/db/team/old/.ignore': '[\n*.txt\n',
      '/db/team/old/z.txt': 'other\n',
    }
    const { got } = await nestedRg(files, 'rg --files /db')
    expect(got.slice(0, 2)).toEqual([0, '/db/hit.txt\n'])
    expect(got[2].match(/error parsing glob/g)).toHaveLength(1)
  })

  // No later run may change that: /db/z empties /db/a after its search.
  it('counts an index that named no file as a search', async () => {
    const index = new CoveringRAM()
    index.store.files.set('/miss.txt', encodeText('other\n'))
    const ws = new Workspace(
      { '/db': new RAMVFS(), '/db/a': index, '/db/z': new RAMVFS() },
      { mode: MountMode.WRITE },
    )
    const builtin = generic('rg')
    const ran: boolean[] = []
    const deletes: typeof builtin.fn = (client, paths, texts, ctx) => {
      ran.push(index.store.files.delete('/miss.txt'))
      return builtin.fn(client, paths, texts, ctx)
    }
    try {
      ws.mount('/db/z').registerCommands(
        registerCommand({ name: 'rg', spec: builtin.spec, vfs: null, fn: deletes }),
      )
      const result = await ws.shell('cd /db && rg nothere')
      expect(ran).toEqual([true])
      expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([1, '', ''])
    } finally {
      await ws.close()
    }
  })
})

function registerOwnSearch(ws: Workspace, name: string, ...switches: string[]): void {
  const spec = new CommandSpec({
    arguments: [
      ...switches.map((field) => new Argument(field, { action: 'store_true' })),
      new Argument('pattern', { nargs: '?' }),
      new Argument('paths', { type: 'path', nargs: '*' }),
    ],
  })
  ws.mount('/own').registerCommands(
    registerCommand({
      name,
      spec,
      vfs: null,
      fn: (_client, paths) => [
        encodeText(paths.map((path) => path.virtual + ':own\n').join('')),
        new IOResult(),
      ],
    }),
  )
}

it('follows foreign links under their own names after a whole grep search', async () => {
  const ws = new Workspace(
    { '/own': new RAMVFS(), '/other': new RAMVFS() },
    { mode: MountMode.WRITE },
  )
  try {
    registerOwnSearch(ws, 'grep', '-R', '-r')
    const setup = await ws.shell(
      'echo hit > /other/f; ln -s /other /own/l; echo hit > /own/local; ln -s local /own/same',
    )
    expect(setup.exitCode).toBe(0)
    const result = await ws.shell('grep -R hit /own')
    expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
      0,
      '/own:own\n/own/l/f:hit\n',
      '',
    ])
    const relative = await ws.shell('cd /own && grep -R hit .')
    expect(relative.stdoutText).toBe('/own:own\n./l/f:hit\n')
    const plain = await ws.shell('grep -r hit /own /other/f')
    expect(plain.stdoutText).toBe('/own:own\n/other/f:hit\n')
  } finally {
    await ws.close()
  }
})

it.each<[string, string[], string]>([
  ['/own/sub', [], '/own/sub:own\n/own/outside:own\n/own/sub/alias/in/f:hit\n'],
  [
    '/own/chain',
    [],
    '/own/chain:own\n/own/next:own\n/own/outside:own\n/own/chain/link/hop/in/f:hit\n',
  ],
  ['/own', [], '/own:own\n/own/outside/in/f:hit\n'],
  ['/own/sub', ['/own/outside/in'], '/own/sub:own\n'],
  ['/own/chain', ['/own/outside/in'], '/own/chain:own\n'],
])(
  'reaches nested mounts once through a local alias under %s with hide %j',
  async (operand, hide, output) => {
    const store = new BatchedRAM()
    const ws = new Workspace(
      { '/own': new RAMVFS(), '/own/outside/in': store },
      { mode: MountMode.WRITE },
    )
    try {
      registerOwnSearch(ws, 'grep', '-R')
      const setup = await ws.shell(
        'mkdir /own/sub /own/chain /own/next; ln -s /own/outside /own/sub/alias; ' +
          'ln -s /own/next /own/chain/link; ln -s /own/outside /own/next/hop; ' +
          'echo hit > /own/outside/in/f',
      )
      expect(setup.exitCode).toBe(0)
      ws.createSession('s', { profile: { paths: { hide } } })
      const result = await ws.shell('grep -R hit ' + operand, { sessionId: 's' })
      expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([0, output, ''])
      expect(store.reads.length + store.batches.length > 0).toBe(hide.length === 0)
    } finally {
      await ws.close()
    }
  },
)

it('applies ancestor ignores before entering mounts after a whole rg search', async () => {
  const calls: string[] = []
  const ws = new Workspace(
    {
      '/own': new RAMVFS(),
      '/own/skip/in': new RAMVFS(),
      '/own/keep/in': new RAMVFS(),
    },
    {
      mode: MountMode.WRITE,
      policies: [
        {
          preVfs(ctx: VfsContext) {
            calls.push(ctx.path.virtual)
            return null
          },
        },
      ],
    },
  )
  try {
    registerOwnSearch(ws, 'rg', '--no-ignore')
    const setup = await ws.shell(
      'echo skip/ > /own/.ignore; echo hit > /own/skip/in/f; echo hit > /own/keep/in/f',
    )
    expect(setup.exitCode).toBe(0)
    calls.length = 0
    const result = await ws.shell('rg hit /own')
    expect([result.exitCode, result.stdoutText, result.stderrText]).toEqual([
      0,
      '/own:own\n/own/keep/in/f:hit\n',
      '',
    ])
    expect(calls.filter((path) => path.startsWith('/own/skip'))).toEqual([])
    const allFiles = await ws.shell('rg --no-ignore hit /own')
    expect(allFiles.stdoutText.trim().split('\n').sort()).toEqual([
      '/own/keep/in/f:hit',
      '/own/skip/in/f:hit',
      '/own:own',
    ])
  } finally {
    await ws.close()
  }
})
