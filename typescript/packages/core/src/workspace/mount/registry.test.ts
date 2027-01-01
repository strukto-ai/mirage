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
import { CLIHandler } from '../../commands/cli/types.ts'

import { mountPrefixOf } from '../../utils/key_prefix.ts'
import { describe, expect, it, vi } from 'vitest'
import { CLI } from '../../commands/cli/types.ts'
import { command } from '../../commands/registry.ts'
import { Argument, CommandSpec } from '../../commands/spec/types.ts'
import { IOResult } from '../../io/types.ts'
import { VFS } from '../../vfs/base.ts'
import { MountMode, PathSpec, ReadPolicy } from '../../types.ts'
import { isNoMount } from '../../errors/fs.ts'
import { RAMFileCacheStore } from '../../cache/file/ram.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import type { MountEntry } from './mount.ts'
import { MountRegistry } from './registry.ts'
import { MountCommandAmbiguous, SharedStorageError, MountCommandUnsupported } from './errors.ts'
import { SessionState } from '../session/session.ts'
import { sessionAccess } from '../../context/session_context.ts'
import { classifyPaths } from '../../utils/hidden.ts'
import { BackendClient } from '../../core/api/base.ts'
import { ResponseCache } from '../../core/api/responses.ts'
import { onLog } from '../../test-utils.ts'
import type { CommandFn } from '../../commands/types.ts'

class StubVFS extends VFS {
  override readonly name = 'stub'
  override close(): Promise<void> {
    return Promise.resolve()
  }
}

class RAMStubVFS extends VFS {
  override readonly name = 'ram'
  override close(): Promise<void> {
    return Promise.resolve()
  }
}

const NOOP_CMD: CommandFn = () => [null, new IOResult({ exitCode: 0 })]
const EMPTY_SPEC = new CommandSpec()

function fallbackRegistry(write = true): MountRegistry {
  const registry = new MountRegistry(
    { '/longer': new RAMStubVFS(), '/short': new RAMStubVFS() },
    MountMode.WRITE,
  )
  for (const prefix of ['/longer', '/short']) {
    registry
      .mountForPrefix(prefix)
      .registerCommands(
        command({ name: 'remote', vfs: 'ram', spec: EMPTY_SPEC, fn: NOOP_CMD, write }),
      )
  }
  return registry
}

describe('MountRegistry.resolve', () => {
  it('resolves a nested path to the matching mount; PathSpec keeps original + sets prefix', () => {
    const ram = new StubVFS()
    const reg = new MountRegistry({ '/data': ram }, MountMode.WRITE)
    const [r, p, mode] = reg.resolve('/data/foo.txt')
    expect(r).toBe(ram)
    expect(p.virtual).toBe('/data/foo.txt')
    expect(mountPrefixOf(p.virtual, p.vfsPath)).toBe('/data')
    expect(p.mountPath).toBe('/foo.txt')
    expect(mode).toBe(MountMode.WRITE)
  })

  it('resolves the mount root exactly', () => {
    const ram = new StubVFS()
    const reg = new MountRegistry({ '/data': ram }, MountMode.READ)
    const [, p] = reg.resolve('/data')
    expect(p.virtual).toBe('/data')
    expect(p.mountPath).toBe('/')
  })

  it('picks the longest matching prefix', () => {
    const root = new StubVFS()
    const logs = new StubVFS()
    const reg = new MountRegistry({ '/data': root, '/data/logs': logs }, MountMode.READ)
    const [picked, p] = reg.resolve('/data/logs/2026.log')
    expect(picked).toBe(logs)
    expect(p.virtual).toBe('/data/logs/2026.log')
    expect(p.mountPath).toBe('/2026.log')
  })

  it('falls back to the shorter mount when longer does not match', () => {
    const root = new StubVFS()
    const logs = new StubVFS()
    const reg = new MountRegistry({ '/data': root, '/data/logs': logs }, MountMode.READ)
    const [picked] = reg.resolve('/data/other')
    expect(picked).toBe(root)
  })

  it('uses a root mount when nothing more specific matches', () => {
    const rootRes = new StubVFS()
    const reg = new MountRegistry({ '/': rootRes }, MountMode.READ)
    const [r, p] = reg.resolve('/anywhere/deep/file')
    expect(r).toBe(rootRes)
    expect(p.virtual).toBe('/anywhere/deep/file')
    const [, root] = reg.resolve('/')
    expect(root.virtual).toBe('/')
    expect(root.mountPath).toBe('/')
  })

  it('preserves a trailing slash on the resolved path', () => {
    const ram = new StubVFS()
    const reg = new MountRegistry({ '/data': ram }, MountMode.READ)
    const [, p] = reg.resolve('/data/logs/')
    expect(p.virtual).toBe('/data/logs/')
    expect(p.mountPath).toBe('/logs')
  })

  it('throws when no mount matches the path', () => {
    const reg = new MountRegistry({ '/data': new StubVFS() }, MountMode.READ)
    expect(() => reg.resolve('/elsewhere')).toThrow(/no mount matches/)
  })

  it('normalizes mount prefixes so "/data", "data", and "/data/" collide', () => {
    const a = new StubVFS()
    const b = new StubVFS()
    expect(() => new MountRegistry({ '/data': a, 'data/': b }, MountMode.READ)).toThrow(
      /duplicate mount prefix/,
    )
  })

  it('refuses one VFS at a second prefix', () => {
    const vfs = new RAMVFS()
    const build = (): MountRegistry => new MountRegistry({ '/a': vfs, '/b': vfs }, MountMode.READ)
    expect(build).toThrow(SharedStorageError)
    expect(build).toThrow(
      /^mount \/b\/: this VFS is already mounted at \/a\/; mount a separate VFS instead$/,
    )
  })
})

describe('MountRegistry.descendantMounts', () => {
  function multi(): MountRegistry {
    return new MountRegistry(
      { '/': new StubVFS(), '/r2': new StubVFS(), '/ram': new StubVFS() },
      MountMode.WRITE,
    )
  }

  function nested(): MountRegistry {
    return new MountRegistry(
      {
        '/': new StubVFS(),
        '/data': new StubVFS(),
        '/data/inner': new StubVFS(),
      },
      MountMode.WRITE,
    )
  }

  it('returns descendant mounts strictly under the given path', () => {
    const reg = multi()
    const prefixes = reg.descendantMounts('/').map((m) => m.prefix)
    expect(prefixes).toContain('/r2/')
    expect(prefixes).toContain('/ram/')
    expect(prefixes).not.toContain('/')
  })

  it('returns descendants in mount-prefix sorted order', () => {
    const reg = multi()
    const prefixes = reg.descendantMounts('/').map((m) => m.prefix)
    const sorted = [...prefixes].sort()
    expect(prefixes).toEqual(sorted)
  })

  it('returns empty when the path is exactly a mount root with no nested mount', () => {
    const reg = new MountRegistry({ '/data': new StubVFS() }, MountMode.WRITE)
    expect(reg.descendantMounts('/data')).toEqual([])
    expect(reg.descendantMounts('/data/')).toEqual([])
  })

  it('returns empty for a path inside a mount with no nested mount', () => {
    const reg = new MountRegistry({ '/data': new StubVFS() }, MountMode.WRITE)
    expect(reg.descendantMounts('/data/sub')).toEqual([])
  })

  it('lists nested mounts under the parent', () => {
    const reg = nested()
    const prefixes = reg.descendantMounts('/').map((m) => m.prefix)
    expect(prefixes).toContain('/data/')
    expect(prefixes).toContain('/data/inner/')
  })

  it('descendants of a nested-parent mount excludes self and includes child', () => {
    const reg = nested()
    const prefixes = reg.descendantMounts('/data').map((m) => m.prefix)
    expect(prefixes).toEqual(['/data/inner/'])
  })

  it('excludes self when path is exactly a mount root', () => {
    const reg = nested()
    const prefixes = reg.descendantMounts('/data').map((m) => m.prefix)
    expect(prefixes).not.toContain('/data/')
  })
})

describe('MountRegistry.resolveMount: cross-mount fallback', () => {
  it('falls back to a VFS-specific mount when cwd mount lacks the cmd', async () => {
    const reg = new MountRegistry(
      { '/a': new RAMStubVFS(), '/b': new RAMStubVFS() },
      MountMode.READ,
    )
    const b = reg.mountForPrefix('/b')
    const [onlyB] = command({ name: 'only-on-b', vfs: 'ram', spec: EMPTY_SPEC, fn: NOOP_CMD })
    if (onlyB === undefined) throw new Error('missing only-on-b cmd')
    b.register(onlyB)
    const mount = await reg.resolveMount('only-on-b', [], '/a/x')
    expect(mount).toBe(b)
  })

  it('never answers a general command with the /dev mount', () => {
    // Every mount carries the general set (place() registers it), but
    // /dev must not claim command routing, or a pathless general command
    // would resolve to the device mount. Mirrors Python's
    // test_mount_for_command_never_answers_dev.
    const reg = new MountRegistry({}, MountMode.READ)
    expect(reg.mountForCommand('seq')).toBeNull()
    reg.mount('/d/', new RAMStubVFS(), MountMode.WRITE)
    const mount = reg.mountForCommand('seq')
    expect(mount).not.toBeNull()
    expect(mount?.prefix).toBe('/d/')
  })

  it('finds nested VFS mount even when a parent mount intercepts cwd', async () => {
    const reg = new MountRegistry(
      { '/home': new RAMStubVFS(), '/home/zecheng/notes': new RAMStubVFS() },
      MountMode.READ,
    )
    const notes = reg.mountForPrefix('/home/zecheng/notes')
    const [notesSearch] = command({
      name: 'notes-search',
      vfs: 'ram',
      spec: EMPTY_SPEC,
      fn: NOOP_CMD,
    })
    if (notesSearch === undefined) throw new Error('missing notes-search cmd')
    notes.register(notesSearch)
    const mount = await reg.resolveMount('notes-search', [], '/home/zecheng')
    expect(mount).toBe(notes)
  })

  it('returns null when no mount has the command', async () => {
    const reg = new MountRegistry(
      { '/a': new RAMStubVFS(), '/b': new RAMStubVFS() },
      MountMode.READ,
    )
    const mount = await reg.resolveMount('nonexistent-cmd', [], '/a/x')
    expect(mount).toBeNull()
  })

  it('returns null when cwd matches no mount and no mount has the command', async () => {
    const reg = new MountRegistry({ '/a': new RAMStubVFS() }, MountMode.READ)
    const mount = await reg.resolveMount('notes-search', [], '/somewhere/else')
    expect(mount).toBeNull()
  })

  it('returns the cwd mount directly when it has the command', async () => {
    const reg = new MountRegistry(
      { '/a': new RAMStubVFS(), '/b': new RAMStubVFS() },
      MountMode.READ,
    )
    const a = reg.mountForPrefix('/a')
    const b = reg.mountForPrefix('/b')
    const [grepA] = command({ name: 'grep', vfs: 'ram', spec: EMPTY_SPEC, fn: NOOP_CMD })
    const [grepB] = command({ name: 'grep', vfs: 'ram', spec: EMPTY_SPEC, fn: NOOP_CMD })
    if (grepA === undefined || grepB === undefined) throw new Error('missing grep cmd')
    a.register(grepA)
    b.register(grepB)
    const mount = await reg.resolveMount('grep', [], '/a/x')
    expect(mount).toBe(a)
  })

  it('routes by first path arg when present, ignoring cwd', async () => {
    const reg = new MountRegistry(
      { '/a': new RAMStubVFS(), '/b': new RAMStubVFS() },
      MountMode.READ,
    )
    const b = reg.mountForPrefix('/b')
    const [grepB] = command({ name: 'grep', vfs: 'ram', spec: EMPTY_SPEC, fn: NOOP_CMD })
    if (grepB === undefined) throw new Error('missing grep cmd')
    b.register(grepB)
    const path = new PathSpec({
      vfsPath: 'b/file.txt',
      virtual: '/b/file.txt',
      directory: '/b',
    })
    const mount = await reg.resolveMount('grep', [path], '/a/x')
    expect(mount).toBe(b)
  })

  it('resolves write command on READ fallback mount so execution reports read-only', async () => {
    const reg = new MountRegistry(
      { '/a': new RAMStubVFS(), '/b': new RAMStubVFS() },
      MountMode.READ,
    )
    const b = reg.mountForPrefix('/b')
    const [writeCmd] = command({
      name: 'mutate',
      vfs: 'ram',
      spec: EMPTY_SPEC,
      fn: NOOP_CMD,
      write: true,
    })
    if (writeCmd === undefined) throw new Error('missing write cmd')
    b.register(writeCmd)
    const mount = await reg.resolveMount('mutate', [], '/a/x')
    expect(mount).toBe(b)
    if (mount === null) throw new Error('missing mutate mount')
    const [, io] = await mount.runCommand('mutate', [], [], {})
    expect(io.exitCode).toBe(1)
    expect(new TextDecoder().decode(io.stderr as Uint8Array)).toContain(
      'mutate: read-only mount at /b/',
    )
  })
})

describe('MountRegistry.executionMount: ambiguous fallback', () => {
  it('chooses the only writable mount while discovery remains stable', async () => {
    const registry = fallbackRegistry()
    registry.mountForPrefix('/longer').mode = MountMode.READ
    expect(registry.commandMount('remote', [], '/')?.prefix).toBe('/longer/')
    expect(registry.mountForCommand('remote')?.prefix).toBe('/longer/')
    expect((await registry.resolveMount('remote', [], '/'))?.prefix).toBe('/short/')
  })

  it('refuses multiple writable targets before readying either backend', async () => {
    const registry = fallbackRegistry()
    const first = vi.spyOn(registry.mountForPrefix('/longer'), 'ensureReady')
    const second = vi.spyOn(registry.mountForPrefix('/short'), 'ensureReady')
    await expect(registry.resolveMount('remote', [], '/')).rejects.toThrow(
      new MountCommandAmbiguous('remote', ['/longer/', '/short/']),
    )
    expect(first).not.toHaveBeenCalled()
    expect(second).not.toHaveBeenCalled()
  })

  it('keeps explicit paths and cwd authoritative even when read-only', async () => {
    const registry = fallbackRegistry()
    const first = registry.mountForPrefix('/longer')
    first.mode = MountMode.READ
    expect(await registry.resolveMount('remote', [], '/longer/room')).toBe(first)
    expect(
      await registry.resolveMount('remote', [PathSpec.fromStrPath('/longer/item')], '/short'),
    ).toBe(first)
  })

  it('keeps deterministic reads and logs the fallback choice', () => {
    const registry = fallbackRegistry(false)
    const debug = vi.fn()
    const stopLog = onLog('mirage.workspace.mount.registry', 'debug', debug)
    try {
      expect(registry.executionMount('remote', [], '/')?.prefix).toBe('/longer/')
      expect(debug).toHaveBeenCalledWith(
        'remote: multiple mounts /longer/, /short/; using /longer/',
      )
    } finally {
      stopLog()
    }
  })

  it('preserves the existing read-only refusal when neither target can write', async () => {
    const registry = fallbackRegistry()
    registry.mountForPrefix('/longer').mode = MountMode.READ
    registry.mountForPrefix('/short').mode = MountMode.READ
    const mount = await registry.resolveMount('remote', [], '/')
    expect(mount?.prefix).toBe('/longer/')
    const result = await mount?.runCommand('remote', [], [], {})
    expect(result?.[1].exitCode).toBe(1)
    expect(new TextDecoder().decode(result?.[1].stderr as Uint8Array)).toBe(
      'remote: read-only mount at /longer/\n',
    )
  })

  it('uses the owning session mode and a writable show carve-out', () => {
    const registry = fallbackRegistry()
    const access = new SessionState({
      sessionId: 'limited',
      mountModes: new Map([
        ['/longer', MountMode.READ],
        ['/short', MountMode.READ],
      ]),
      visibility: { shown: { entries: [{ path: '/short/open', mode: MountMode.WRITE }] } },
    })
    expect(registry.executionMount('remote', [], '/', [], access)?.prefix).toBe('/short/')
    registry.mountForPrefix('/short').mode = MountMode.READ
    expect(registry.executionMount('remote', [], '/', [], access)?.prefix).toBe('/longer/')
  })

  it('excludes hidden and session-private targets from execution and discovery', () => {
    const registry = fallbackRegistry()
    const access = new SessionState({
      sessionId: 'limited',
      visibility: { paths: classifyPaths(['/longer']) },
    })
    expect(registry.executionMount('remote', [], '/', [], access)?.prefix).toBe('/short/')
    expect(registry.mountForCommand('remote', access)?.prefix).toBe('/short/')
    registry.mountForPrefix('/short').visible = (sessionId) => sessionId === 'owner'
    expect(registry.executionMount('remote', [], '/', [], access)).toBeNull()
  })

  it('goes by the mounts its session sees for a name of several words', () => {
    const registry = new MountRegistry({ '/own': new RAMStubVFS() }, MountMode.WRITE)
    registry
      .mountForPrefix('/own')
      .registerCommands(
        command({ name: 'meter read', vfs: null, spec: new CommandSpec(), fn: () => null }),
      )
    const limited = new SessionState({
      sessionId: 'limited',
      visibility: { paths: classifyPaths(['/own']) },
    })
    const whole = new SessionState({ sessionId: 'whole' })
    expect(registry.matchCommandPrefix(['meter', 'read', 'x'], sessionAccess(limited))).toBe(1)
    expect(registry.matchCommandPrefix(['meter', 'read', 'x'], sessionAccess(whole))).toBe(2)
    expect(registry.shownMounts(sessionAccess(limited)).map((m) => m.prefix)).toEqual(['/dev/'])
    expect(registry.shownMounts(sessionAccess(whole)).map((m) => m.prefix)).toContain('/own/')
  })

  it('keeps a hidden bound owner while excluding it from unbound fallback', async () => {
    const registry = fallbackRegistry()
    const owner = registry.mountForPrefix('/longer')
    const access = new SessionState({
      sessionId: 'limited',
      visibility: { paths: classifyPaths(['/longer']) },
    })
    const path = PathSpec.fromStrPath('/longer/item')
    expect(await registry.resolveMount('remote', [path], '/', [], access)).toBe(owner)
    expect(await registry.resolveMount('remote', [], '/longer', [], access)).toBe(owner)
    expect(await registry.resolveMount('remote', [], '/', [], access)).toBe(
      registry.mountForPrefix('/short'),
    )
  })

  it('keeps the route to a shown writable descendant eligible', () => {
    const registry = fallbackRegistry()
    const access = new SessionState({
      sessionId: 'limited',
      mountModes: new Map([['/longer', MountMode.READ]]),
      visibility: {
        paths: classifyPaths(['/longer', '/short']),
        shown: { entries: [{ path: '/longer/open', mode: MountMode.WRITE }] },
      },
    })
    expect(registry.executionMount('remote', [], '/', [], access)?.prefix).toBe('/longer/')
  })

  it.each([
    ['gzip', ['-c']],
    ['tar', ['-t']],
  ])('does not treat %s read-only options as a writing fallback', (name, argv) => {
    const registry = fallbackRegistry()
    expect(registry.executionMount(name, [], '/', argv)?.prefix).toBe('/longer/')
  })

  it('keeps stdin out of inferred mount selection without discarding a literal dash path', () => {
    const registry = new MountRegistry(
      { '/': new RAMStubVFS(), '/longer': new RAMStubVFS(), '/b': new RAMStubVFS() },
      MountMode.WRITE,
      { '/longer': MountMode.READ },
    )
    const spec = new CommandSpec({
      arguments: [new Argument('paths', { type: 'path', nargs: '*' })],
    })
    for (const prefix of ['/longer', '/b']) {
      registry
        .mountForPrefix(prefix)
        .registerCommands(command({ name: 'stream', vfs: 'ram', spec, fn: NOOP_CMD, write: true }))
    }
    expect(registry.invocationMount('stream', [], '/', ['-'])?.prefix).toBe('/b/')
    expect(registry.invocationMount('stream', [], '/', ['-', '/longer/item'])?.prefix).toBe(
      '/longer/',
    )
    expect(registry.invocationMount('stream', [], '/', ['/-'])).toBeNull()
  })

  it('lets a selected subcommand tree own its words before inferring flat paths', () => {
    const registry = new MountRegistry(
      { '/': new RAMStubVFS(), '/longer': new RAMStubVFS(), '/b': new RAMStubVFS() },
      MountMode.WRITE,
    )
    const spec = new CommandSpec({
      arguments: [new Argument('paths', { type: 'path', nargs: '*' })],
    })
    const flat = registry.mountForPrefix('/longer')
    flat.registerCommands(command({ name: 'tool', vfs: 'ram', spec, fn: NOOP_CMD }))
    const tree = registry.mountForPrefix('/b')
    tree.registerCommands([
      new CLI({
        spec: new CommandSpec({ name: 'tool', subcommands: [new CommandSpec({ name: 'send' })] }),
        handlers: { send: new CLIHandler({ fn: NOOP_CMD, write: true }) },
      }),
    ])
    expect(registry.invocationMount('tool', [], '/', ['send'])).toBe(tree)
    expect(
      registry.invocationMount('tool', [PathSpec.fromStrPath('/longer/item')], '/', ['send']),
    ).toBe(flat)
    expect(registry.invocationMount('tool', [], '/longer', ['send'])).toBe(flat)
    expect(registry.invocationMount('tool', [], '/', ['/longer/item'])).toBe(flat)
    tree.mode = MountMode.READ
    expect(registry.invocationMount('tool', [], '/', ['send'])).toBeNull()
    tree.mode = MountMode.WRITE
    flat.registerCommands(command({ name: 'tool', vfs: 'ram', spec, fn: NOOP_CMD, write: true }))
    expect(registry.invocationMount('tool', [], '/', ['send'])?.prefix).toBe('/b/')
    expect(
      registry.invocationCandidates('tool', [], '/', ['send']).map((mount) => mount.prefix),
    ).toEqual(['/longer/', '/b/'])
    expect(() => registry.executionMount('tool', [], '/', ['send'])).toThrow(MountCommandAmbiguous)
    tree.registerCommands([
      new CLI({
        spec: new CommandSpec({ name: 'tool', arguments: [new Argument('args', { nargs: '*' })] }),
        handlers: { '': new CLIHandler({ fn: NOOP_CMD, write: true }) },
      }),
    ])
    expect(registry.invocationMount('tool', [], '/', ['/longer/item'])).toBe(flat)
  })

  it('uses the selected flat writer grammar for a path-shaped text operand', () => {
    const registry = fallbackRegistry()
    registry.mount('/', new RAMStubVFS(), MountMode.WRITE)
    registry.mountForPrefix('/longer').registerCommands(
      command({
        name: 'remote',
        vfs: 'ram',
        fn: NOOP_CMD,
        spec: new CommandSpec({ arguments: [new Argument('paths', { type: 'path', nargs: '*' })] }),
      }),
    )
    registry.mountForPrefix('/short').registerCommands(
      command({
        name: 'remote',
        vfs: 'ram',
        fn: NOOP_CMD,
        write: true,
        spec: new CommandSpec({ arguments: [new Argument('texts', { nargs: '*' })] }),
      }),
    )
    expect(registry.invocationMount('remote', [], '/', ['/label'])?.prefix).toBe('/short/')
  })
})

class LimitedVFS extends VFS {
  override readonly name = 'limited'
  override close(): Promise<void> {
    return Promise.resolve()
  }
}

describe('MountRegistry.resolveMount: path-bound dispatch', () => {
  function pathBoundRegistryWithFallback(): MountRegistry {
    const reg = new MountRegistry({ '/limited/': new LimitedVFS() }, MountMode.WRITE)
    reg.mount('/', new RAMStubVFS(), MountMode.WRITE)
    const root = reg.mountForPrefix('/')
    const [fallbackOnly] = command({
      name: 'fallback-only',
      vfs: 'ram',
      spec: EMPTY_SPEC,
      fn: NOOP_CMD,
    })
    if (fallbackOnly === undefined) throw new Error('missing fallback-only cmd')
    root.register(fallbackOnly)
    return reg
  }

  it('rejects a path-bound command unsupported by its backend', async () => {
    const reg = pathBoundRegistryWithFallback()
    const path = new PathSpec({
      vfsPath: 'limited/file.txt',
      virtual: '/limited/file.txt',
      directory: '/limited',
    })
    await expect(reg.resolveMount('fallback-only', [path], '/limited')).rejects.toThrow(
      MountCommandUnsupported,
    )
    await expect(reg.resolveMount('fallback-only', [path], '/limited')).rejects.toThrow(
      'fallback-only: /limited/file.txt: Operation not supported',
    )
  })

  it('names the folder of a blank operand', async () => {
    // The folder a bare `grep -r` reads is spelled as nothing.
    const reg = pathBoundRegistryWithFallback()
    const path = new PathSpec({
      vfsPath: 'limited',
      virtual: '/limited',
      directory: '/',
      rawPath: '',
    })
    await expect(reg.resolveMount('fallback-only', [path], '/limited')).rejects.toThrow(
      'fallback-only: /limited: Operation not supported',
    )
  })

  it('allows the fallback mount when the command is not path-bound', async () => {
    const reg = pathBoundRegistryWithFallback()
    const mount = await reg.resolveMount('fallback-only', [], '/limited')
    expect(mount).not.toBeNull()
    expect(mount?.prefix).toBe('/')
  })
})

describe('MountRegistry.matchCommandPrefix', () => {
  function regWith(names: string[]): MountRegistry {
    const reg = new MountRegistry({ '/data': new RAMStubVFS() }, MountMode.WRITE)
    const mount = reg.mountForPrefix('/data')
    for (const name of names) {
      const [rc] = command({ name, vfs: 'ram', spec: EMPTY_SPEC, fn: NOOP_CMD })
      if (rc === undefined) throw new Error(`missing cmd ${name}`)
      mount.register(rc)
    }
    return reg
  }

  it('returns 1 for a single-token command', () => {
    expect(regWith(['cat']).matchCommandPrefix(['cat', 'a.txt'])).toBe(1)
  })

  it('returns the longest nested command name', () => {
    const reg = regWith(['gws docs documents get', 'gws docs +write'])
    expect(reg.matchCommandPrefix(['gws', 'docs', 'documents', 'get', '--params', '{}'])).toBe(4)
    expect(reg.matchCommandPrefix(['gws', 'docs', '+write', '--text', 'hi'])).toBe(3)
  })

  it('does not match a partial (unregistered) prefix', () => {
    expect(regWith(['gws docs documents get']).matchCommandPrefix(['gws', 'docs'])).toBe(1)
  })

  it('an installed CLI head wins over a multiword mount command', () => {
    // Dispatch is by name: the head alone is the command, the
    // subcommand words belong to the tree walk, so an installed CLI
    // must not be swallowed by a same-head multiword mount command.
    const reg = regWith(['gws docs documents get'])
    reg.tools.install(
      'gws',
      new CLI({
        spec: new CommandSpec({ name: 'gws', subcommands: [new CommandSpec({ name: 'run' })] }),
        handlers: { run: new CLIHandler({ fn: () => [null, new IOResult()] }) },
      }),
    )
    expect(reg.matchCommandPrefix(['gws', 'docs', 'documents', 'get'])).toBe(1)
  })

  it('falls back to 1 for unknown and 0 for empty', () => {
    const reg = regWith([])
    expect(reg.matchCommandPrefix(['nope', 'x'])).toBe(1)
    expect(reg.matchCommandPrefix([])).toBe(0)
  })
})

describe('MountRegistry mount lookup contract', () => {
  it('mountFor throws the typed noMount for a path outside every mount', () => {
    const reg = new MountRegistry({ '/data': new StubVFS() }, MountMode.WRITE)
    let thrown: unknown = null
    try {
      reg.mountFor('/unknown/file.txt')
    } catch (err) {
      thrown = err
    }
    expect(isNoMount(thrown)).toBe(true)
  })

  it('tryMountFor returns null on a miss and the mount on a hit', () => {
    const reg = new MountRegistry({ '/data': new StubVFS() }, MountMode.WRITE)
    expect(reg.tryMountFor('/unknown/file.txt')).toBeNull()
    expect(reg.tryMountFor('/data/file.txt')?.prefix).toBe('/data/')
  })

  it('mountForPrefix throws the typed noMount; tryMountForPrefix returns null', () => {
    const reg = new MountRegistry({ '/data': new StubVFS() }, MountMode.WRITE)
    let thrown: unknown = null
    try {
      reg.mountForPrefix('/unknown/')
    } catch (err) {
      thrown = err
    }
    expect(isNoMount(thrown)).toBe(true)
    expect(reg.tryMountForPrefix('/unknown/')).toBeNull()
    expect(reg.tryMountForPrefix('/data/')?.prefix).toBe('/data/')
  })

  it('tryMountForPrefix normalizes the registration spelling', () => {
    const reg = new MountRegistry({ '/data': new StubVFS() }, MountMode.WRITE)
    for (const spelling of ['/data', 'data/', '/data/']) {
      expect(reg.tryMountForPrefix(spelling)?.prefix).toBe('/data/')
    }
  })
})

describe('MountRegistry listing gate', () => {
  // The closure the registry injects into each mount's CacheManager. Its
  // job is to run the shared verdict, and to answer without probing where
  // probing is wrong.
  class StubReconciler {
    readonly asked: string[] = []
    constructor(
      private readonly answer: boolean,
      private readonly rejects?: Error,
    ) {}
    reconcileRead(): Promise<void> {
      return Promise.resolve()
    }
    mayServeListing(_mount: MountEntry, folder: string, _version: string | null): Promise<boolean> {
      this.asked.push(folder)
      if (this.rejects !== undefined) return Promise.reject(this.rejects)
      return Promise.resolve(this.answer)
    }
    onGone(): Promise<void> {
      return Promise.resolve()
    }
  }

  function gated(reconciler?: StubReconciler) {
    const registry = new MountRegistry({ data: new RAMVFS() }, MountMode.WRITE)
    registry.attachFileCache(new RAMFileCacheStore())
    const mount = registry.mountFor('/data/f.txt')
    if (reconciler !== undefined) registry.setReconciler(reconciler)
    return { registry, mount }
  }

  const gateOf = (registry: MountRegistry) =>
    registry as unknown as {
      mayServeListing(m: MountEntry, folder: string, version: string | null): Promise<boolean>
    }

  it('trusts a listing with no reconciler wired', async () => {
    const { registry, mount } = gated()
    expect(await gateOf(registry).mayServeListing(mount, '/data/d', null)).toBe(true)
  })

  it('consults the reconciler about a listing', async () => {
    const rec = new StubReconciler(false)
    const { registry, mount } = gated(rec)
    expect(await gateOf(registry).mayServeListing(mount, '/data/d', null)).toBe(false)
    expect(rec.asked).toEqual(['/data/d'])
  })

  it("refuses a retiring mount's listing without asking", async () => {
    const rec = new StubReconciler(true)
    const { registry, mount } = gated(rec)
    mount.retiring = true
    expect(await gateOf(registry).mayServeListing(mount, '/data/d', null)).toBe(false)
    expect(rec.asked).toEqual([])
  })

  // No EBUSY twin: this side's probe never enters mount.use(), so the
  // synchronous retiring check is the whole guard.
  it('propagates a listing check failure', async () => {
    const rec = new StubReconciler(true, new Error('backend down'))
    const { registry, mount } = gated(rec)
    await expect(gateOf(registry).mayServeListing(mount, '/data/d', null)).rejects.toThrow(
      'backend down',
    )
  })
})

/** A client that keeps answers of its own. */
class AnsweringClient extends BackendClient {
  readonly answers = new ResponseCache<string, number>()
  asked = 0

  override caches(): readonly ResponseCache<unknown, unknown>[] {
    return [this.answers]
  }

  ask(): Promise<number> {
    return this.answers.get('q', () => Promise.resolve(++this.asked))
  }
}

describe("a client's own answers", () => {
  it("go with its mount's caches", async () => {
    // A store's search results never pass the cache stage, so the drop after
    // a write past the dispatcher must reach the client itself.
    const client = new AnsweringClient()
    const registry = new MountRegistry({}, MountMode.READ)
    registry.mount('/s/', new VFS({ name: 'answering', client }))
    expect([await client.ask(), await client.ask()]).toEqual([1, 1])
    await registry.dropCaches()
    expect(await client.ask()).toBe(2)
  })

  it('are never served on a fresh mount', async () => {
    // An answer carries no token to check, so a mount that checks before
    // serving keeps none.
    const client = new AnsweringClient()
    const registry = new MountRegistry({}, MountMode.READ)
    registry.mount('/s/', new VFS({ name: 'answering', client }), MountMode.READ, {
      policy: ReadPolicy.FRESH,
      ttl: 600,
    })
    expect([await client.ask(), await client.ask()]).toEqual([1, 2])
  })
})

it.each([
  ['outdate', null],
  ['invalidate', new BackendClient()],
] as const)('a read in flight keeps nothing after every mount drops (%s)', async (drop, by) => {
  // The read began before the write and lands once the file cache is cleared,
  // while an earlier mount is still dropping. Its own mount was retired with
  // the clear, so the old bytes are handed back, not kept.
  const cache = new RAMFileCacheStore()
  const registry = new MountRegistry({}, MountMode.READ)
  registry.attachFileCache(cache)
  const first = new RAMVFS()
  const second = new RAMVFS()
  ;(first as unknown as { cachesReads: boolean }).cachesReads = true
  ;(second as unknown as { cachesReads: boolean }).cachesReads = true
  const earlier = registry.mount('/a/', first, MountMode.WRITE)
  const reading = registry.mount('/b/', second, MountMode.WRITE)
  const manager = reading.cacheManager
  if (manager === null) throw new Error('no cache manager')
  let fetched = (): void => undefined
  let endFetch = (): void => undefined
  let droppingA = (): void => undefined
  let endDrop = (): void => undefined
  const fetchStarted = new Promise<void>((resolve) => (fetched = resolve))
  const fetchMayEnd = new Promise<void>((resolve) => (endFetch = resolve))
  const dropStarted = new Promise<void>((resolve) => (droppingA = resolve))
  const dropMayEnd = new Promise<void>((resolve) => (endDrop = resolve))
  const dropped = earlier.indexStore[drop].bind(earlier.indexStore)
  vi.spyOn(earlier.indexStore, drop).mockImplementation(async () => {
    droppingA()
    await dropMayEnd
    await dropped()
  })
  const read = manager.fill(PathSpec.fromStrPath('/b/x.txt'), async () => {
    fetched()
    await fetchMayEnd
    return new TextEncoder().encode('old')
  })
  await fetchStarted
  const dropping = registry.dropCaches(by)
  await dropStarted
  endFetch()
  await new Promise((resolve) => setTimeout(resolve, 10))
  endDrop()
  await dropping
  expect(new TextDecoder().decode(await read)).toBe('old')
  expect(await cache.exists('/b/x.txt')).toBe(false)
})

describe('MountRegistry.heldInMemory', () => {
  it('sums the RAM mounts', () => {
    const one = new RAMVFS()
    const two = new RAMVFS()
    one.store.files.set('/a', new Uint8Array(4))
    two.store.files.set('/b', new Uint8Array(2))
    const reg = new MountRegistry({ '/one': one }, MountMode.WRITE)
    expect(reg.heldInMemory()).toBe(4)
    reg.mount('/two', two, MountMode.WRITE)
    reg.mount('/other', new StubVFS(), MountMode.READ)
    expect(reg.heldInMemory()).toBe(6)
    two.store.files.set('/b', new Uint8Array(3))
    expect(reg.heldInMemory()).toBe(7)
    reg.unmount('/one')
    expect(reg.heldInMemory()).toBe(3)
  })
})

describe('MountRegistry.networkOf', () => {
  it('refuses a setting its host cannot hold, however often a stored session asks', () => {
    const reg = new MountRegistry({}, MountMode.WRITE)
    const refused: unknown[] = []
    reg.checkNetwork = (setting) => {
      refused.push(setting)
      throw new Error('no address is seen here')
    }
    const setting = { denied_domains: ['10.0.0.0/8'] }
    for (let i = 0; i < 2; i += 1) {
      expect(() => reg.networkOf(setting)).toThrow('no address is seen here')
    }
    expect(refused).toEqual([setting, setting])
    expect(reg.networkOf(null)).toBeNull()
  })

  it('starts the host watch once a profile narrows a workspace that limits nothing', () => {
    const reg = new MountRegistry({ '/data': new RAMVFS() }, MountMode.WRITE)
    const watch = vi.fn()
    reg.setNetworkWatch(watch)
    expect(reg.networkOf(true)).toBeNull()
    expect(watch).not.toHaveBeenCalled()
    const narrowed = reg.networkOf(false)
    expect(narrowed?.lets('', '127.0.0.1', 80)).toBe(false)
    expect(reg.networkOf(false)).toBe(narrowed)
    expect(watch).toHaveBeenCalledTimes(1)
  })
})

describe('MountRegistry.mountBeneath', () => {
  it('answers the mount a path reaches past the top mount', () => {
    const reg = new MountRegistry({}, MountMode.READ)
    const root = reg.mount('/', new RAMVFS(), MountMode.READ)
    const view = reg.mount('/usr/bin/', new RAMVFS(), MountMode.READ)
    expect(reg.tryMountFor('/usr/bin/perl')).toBe(view)
    expect(reg.mountBeneath(view, '/usr/bin/perl')).toBe(root)
    expect(reg.mountBeneath(root, '/x')).toBeNull()
  })
})
