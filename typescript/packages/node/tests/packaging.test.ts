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

import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as esbuild from 'esbuild'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const NODE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TS_ROOT = resolve(NODE_ROOT, '..', '..')
const CORE_ROOT = resolve(NODE_ROOT, '..', 'core')
const CLI_ROOT = resolve(NODE_ROOT, '..', 'cli')
const PI_DURABLE_ROOT = resolve(NODE_ROOT, '..', 'pi-durable')
const SERVER_ROOT = resolve(NODE_ROOT, '..', 'server')
const CORE_NODE = join(CORE_ROOT, 'dist-node')
const CORE_DIST = join(CORE_ROOT, 'dist')
const NODE_DIST = join(NODE_ROOT, 'dist')
const HAS_BUILT_DIST =
  existsSync(join(NODE_DIST, 'index.js')) &&
  existsSync(join(CORE_NODE, 'index.js')) &&
  existsSync(join(CORE_DIST, 'index.js'))
const HAS_PI_DURABLE_DIST = existsSync(join(PI_DURABLE_ROOT, 'dist'))
const HAS_SERVER_DIST = existsSync(join(SERVER_ROOT, 'dist/errors.js'))

// Matches both formatted (`from '...'`) and minified (`from"..."`, `import"..."`, `import("...")`) relative specs.
const REL_IMPORT_RE = /(?:from\s*|import\s*\(\s*|import\s+)['"](\.[^'"]+)['"]/g
const STATIC_IMPORT_RE = /(?:from|import)\s*['"]([^'"]+)['"]/g
const REQUIRE_PACKAGED_DIST = process.env.MIRAGE_REQUIRE_PACKAGED_DIST === '1'

function runNodeJson(script: string, cwd = NODE_ROOT): unknown {
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  return JSON.parse(out) as unknown
}

const VLQ_TABLE = (() => {
  const table = new Int8Array(128).fill(-1)
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  for (let i = 0; i < chars.length; i += 1) {
    table[chars.charCodeAt(i)] = i
  }
  return table
})()

function assertValidSourceMap(mapFile: string, fileExists: (p: string) => boolean): void {
  const parsed = JSON.parse(readFileSync(mapFile, 'utf8')) as {
    sources: string[]
    sourcesContent?: (string | null)[]
    mappings: string
  }
  expect(parsed.sources.length, `${mapFile} has empty sources`).toBeGreaterThan(0)
  if (parsed.sourcesContent !== undefined) {
    expect(parsed.sourcesContent.length, `${mapFile} sourcesContent length mismatch`).toBe(
      parsed.sources.length,
    )
  }
  for (const s of parsed.sources) {
    expect(s.length, `${mapFile} has empty source entry`).toBeGreaterThan(0)
    expect(s.startsWith('mirage-entry:'), `${mapFile} leaked mirage-entry:`).toBe(false)
    expect(s.startsWith('mirage-chunk-ref:'), `${mapFile} leaked mirage-chunk-ref:`).toBe(false)
    expect(isAbsolute(s), `${mapFile} leaked absolute source ${s}`).toBe(false)
    expect(fileExists(resolve(dirname(mapFile), s)), `${mapFile} missing source ${s}`).toBe(true)
  }
  const mappings = parsed.mappings
  let i = 0
  let srcIdx = 0
  const decodeVlq = (): number => {
    let value = 0
    let shift = 0
    for (;;) {
      const code = mappings.charCodeAt(i)
      i += 1
      const digit = code < 128 ? (VLQ_TABLE[code] ?? -1) : -1
      if (digit < 0) throw new Error(`${mapFile}: invalid VLQ character at offset ${String(i - 1)}`)
      value += (digit & 31) << shift
      shift += 5
      if ((digit & 32) === 0) break
    }
    return (value & 1) === 1 ? -(value >> 1) : value >> 1
  }
  while (i < mappings.length) {
    const ch = mappings[i]
    if (ch === ';' || ch === ',') {
      i += 1
      continue
    }
    decodeVlq()
    if (i < mappings.length && mappings[i] !== ';' && mappings[i] !== ',') {
      srcIdx += decodeVlq()
      decodeVlq()
      decodeVlq()
      if (i < mappings.length && mappings[i] !== ';' && mappings[i] !== ',') {
        decodeVlq()
      }
      // A plain check: the maps hold too many segments for an expect() each.
      if (srcIdx < 0 || srcIdx >= parsed.sources.length) {
        throw new Error(
          `${mapFile}: decoded source index ${String(srcIdx)} out of range (0..${String(parsed.sources.length - 1)})`,
        )
      }
    }
  }
}

function listFiles(dir: string, skipDir?: string, suffix = '.js'): string[] {
  const out: string[] = []
  function walk(cur: string): void {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name)
      if (entry.isDirectory()) {
        if (skipDir !== undefined && full === skipDir) continue
        walk(full)
      } else if (entry.name.endsWith(suffix)) {
        out.push(full)
      }
    }
  }
  walk(dir)
  return out.sort()
}

function measureClosure(
  specs: string[],
  rootMarker: string,
  cwd?: string,
): {
  files: number
  bytes: number
  urls: string[]
} {
  const script = `
    import { registerHooks } from 'node:module'
    import { statSync } from 'node:fs'
    import { fileURLToPath } from 'node:url'
    const seen = new Set()
    registerHooks({
      load(url, ctx, nextLoad) {
        seen.add(url)
        return nextLoad(url, ctx)
      },
    })
    for (const s of ${JSON.stringify(specs)}) {
      await import(s)
    }
    const matched = [...seen].filter((u) => u.startsWith('file://') && u.includes(${JSON.stringify(rootMarker)}))
    let bytes = 0
    for (const u of matched) bytes += statSync(fileURLToPath(u)).size
    console.log(JSON.stringify({ files: matched.length, bytes, urls: [...seen] }))
  `
  return runNodeJson(script, cwd) as { files: number; bytes: number; urls: string[] }
}

function assertPureAscii(filePath: string): void {
  const buf = readFileSync(filePath)
  for (let i = 0; i < buf.length; i += 1) {
    const byte = buf[i] ?? 0
    if (byte > 0x7f) {
      throw new Error(
        `${filePath} has non-ASCII byte 0x${byte.toString(16)} at offset ${String(i)}`,
      )
    }
  }
}

describe.skipIf(!HAS_BUILT_DIST && !REQUIRE_PACKAGED_DIST)('eager-bundle ESM packaging', () => {
  it('preserves canonical class identity across root, node, core, and server subpaths', () => {
    const checkServer = HAS_SERVER_DIST || REQUIRE_PACKAGED_DIST
    const result = runNodeJson(`
      import { readFileSync } from 'node:fs'
      const pkg = JSON.parse(readFileSync(${JSON.stringify(join(NODE_ROOT, 'package.json'))}, 'utf8'))
      const root = await import('@struktoai/mirage-node')
      const wsSub = await import('@struktoai/mirage-node/workspace')
      const s3Sub = await import('@struktoai/mirage-node/vfs/s3/s3')
      const diskSub = await import('@struktoai/mirage-node/vfs/disk/disk')
      const coreRoot = await import('@struktoai/mirage-core')
      const coreRam = await import('@struktoai/mirage-core/vfs/ram/ram')
      const coreBase = await import('@struktoai/mirage-core/vfs/base')
      const coreParse = await import('@struktoai/mirage-core/shell/parse')
      const coreTypes = await import('@struktoai/mirage-core/types')
      const corePolicyErrors = await import('@struktoai/mirage-core/policy/errors')
      const coreQuickjs = await import('@struktoai/mirage-core/runtime/js/quickjs')
      const coreQuickjsFile = await import('@struktoai/mirage-core/runtime/js/quickjs/runtime')
      const corePyodide = await import('@struktoai/mirage-core/runtime/python/pyodide')
      const corePyodideFile = await import('@struktoai/mirage-core/runtime/python/pyodide/runtime')
      const nodeVersion = await import('@struktoai/mirage-node/version')
      const redisExec = await import('@struktoai/mirage-node/execution/redis')
      const redisNs = await import('@struktoai/mirage-node/workspace/mount/namespace/redis')
      const serverErrors = ${String(checkServer)} ? await import('@struktoai/mirage-server/errors') : null

      const ram = new root.RAMVFS()
      const ws = new root.Workspace({ '/work': [ram, root.MountMode.EXEC] })
      await ws.vfs.write('/work/a', 'hello')
      const echoed = await ws.shell('echo ok')
      await ws.vfs.write('/work/b', 'world')
      const diffed = await ws.shell('diff -u /work/a /work/b')
      await ws.close()

      console.log(JSON.stringify({
        identical: {
          Workspace: root.Workspace === wsSub.Workspace,
          S3VFS: root.S3VFS === s3Sub.S3VFS,
          DiskVFS: root.DiskVFS === diskSub.DiskVFS,
          RAMVFS_core: root.RAMVFS === coreRoot.RAMVFS,
          RAMVFS_sub: root.RAMVFS === coreRam.RAMVFS,
          VFS_core: root.VFS === coreRoot.VFS,
          VFS_sub: root.VFS === coreBase.VFS,
          PathSpec: root.PathSpec === coreRoot.PathSpec && root.PathSpec === coreTypes.PathSpec,
          MountMode: root.MountMode === coreTypes.MountMode,
          PolicyDenied: root.PolicyDenied === corePolicyErrors.PolicyDenied,
          QuickJsRuntime_sub:
            coreQuickjs.QuickJsRuntime === coreQuickjsFile.QuickJsRuntime &&
            Object.getPrototypeOf(Object.getPrototypeOf(coreQuickjs.QuickJsRuntime.prototype)) !== null,
          PyodideRuntime_sub:
            corePyodide.PyodideRuntime === corePyodideFile.PyodideRuntime &&
            Object.getPrototypeOf(Object.getPrototypeOf(corePyodide.PyodideRuntime.prototype)) !== null,
          ...(serverErrors === null
            ? {}
            : {
                ServerInstanceOfPolicyDenied:
                  serverErrors.fsError(new root.PolicyDenied('denied', '/work/a')).code === 'policy_refused',
              }),
        },
        versionMatch: nodeVersion.VERSION === pkg.version,
        echoStdout: echoed.stdoutText,
        echoExit: echoed.exitCode,
        diffExit: diffed.exitCode,
        parsedType: typeof coreParse.parse('echo ok'),
        luaNonEmpty:
          redisExec.LEASE_SCRIPT.length > 0 &&
          redisExec.PID_SCRIPT.length > 0 &&
          redisExec.HISTORY_SCRIPT.length > 0 &&
          redisNs.CAS_SCRIPT.length > 0,
        instanceOfBase: ram instanceof coreBase.VFS,
        instanceOfRam: ram instanceof coreRam.RAMVFS,
      }))
    `) as {
      identical: Record<string, boolean>
      versionMatch: boolean
      echoStdout: string
      echoExit: number
      diffExit: number
      parsedType: string
      luaNonEmpty: boolean
      instanceOfBase: boolean
      instanceOfRam: boolean
    }

    for (const [key, val] of Object.entries(result.identical)) {
      expect(val, `identity check failed for ${key}`).toBe(true)
    }
    expect(result.versionMatch).toBe(true)
    expect(result.echoExit).toBe(0)
    expect(result.echoStdout).toBe('ok\n')
    expect(result.diffExit).toBe(1)
    expect(result.parsedType).toBe('object')
    expect(result.luaNonEmpty).toBe(true)
    expect(result.instanceOfBase).toBe(true)
    expect(result.instanceOfRam).toBe(true)
  }, 60_000)

  it('orders package exports conditions cleanly (types -> workerd -> browser -> node -> import) and keeps esbuild dev-only', () => {
    const corePkg = JSON.parse(readFileSync(join(CORE_ROOT, 'package.json'), 'utf8')) as {
      exports: Record<string, string | Record<string, unknown>>
      dependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    const nodePkg = JSON.parse(readFileSync(join(NODE_ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
      devDependencies?: Record<string, string>
    }
    expect(corePkg.dependencies?.esbuild).toBeUndefined()
    expect(corePkg.peerDependencies?.esbuild).toBeUndefined()
    expect(corePkg.devDependencies?.esbuild).toBeDefined()
    expect(nodePkg.dependencies?.esbuild).toBeUndefined()
    expect(nodePkg.peerDependencies?.esbuild).toBeUndefined()
    expect(nodePkg.devDependencies?.esbuild).toBeDefined()

    const expectedOrder = ['types', 'workerd', 'browser', 'node', 'import']
    for (const [subpath, target] of Object.entries(corePkg.exports)) {
      if (typeof target === 'string') continue
      expect(Object.keys(target), `bad condition order for ${subpath}`).toEqual(expectedOrder)
      expect(target.node, `node condition should be import-only for ${subpath}`).toEqual({
        import: expect.stringMatching(/^\.\/dist(-node|\/generated)\/.*\.js$/) as unknown,
      })
    }
  })

  it('keeps opt-in CLI, runtime, machine, and pipe-server registrations dormant until explicitly imported', () => {
    const coreOnly = runNodeJson(`
      import { registerHooks } from 'node:module'
      const urls = []
      registerHooks({ load(u, c, next) { urls.push(u); return next(u, c) } })
      const specs = await import('@struktoai/mirage-core/commands/cli/specs')
      const table = await import('@struktoai/mirage-core/runtime/table')
      const machines = await import('@struktoai/mirage-core/machine/registry')
      await import('@struktoai/mirage-core')

      const beforeClis = specs.knownCliNames()
      const beforeRuntimes = table.knownRuntimes()
      const beforeProviders = machines.knownProviders()

      // A host importing core alone must be able to register its own 'git' CLI.
      specs.registerCliSpec({
        spec: { name: 'git', summary: 'custom git', commands: {} },
        handler: async () => 0,
      })
      const afterCustom = specs.knownCliNames()
      specs.unregisterCliSpec('git')

      console.log(JSON.stringify({
        beforeClis,
        beforeRuntimes,
        beforeProviders,
        afterCustom,
        pipeServerUrls: urls.filter((u) => u.endsWith('/mount/fsproto.js') || u.endsWith('/mount/sftp.js')),
      }))
    `) as {
      beforeClis: string[]
      beforeRuntimes: string[]
      beforeProviders: string[]
      afterCustom: string[]
      pipeServerUrls: string[]
    }

    expect(coreOnly.beforeClis).toEqual([])
    expect(coreOnly.beforeRuntimes).toEqual(['monty', 'remote', 'workspace'])
    expect(coreOnly.beforeProviders).toEqual([])
    expect(coreOnly.afterCustom).toEqual(['git'])
    expect(coreOnly.pipeServerUrls).toEqual([])

    const nodeLeaf = runNodeJson(`
      import { registerHooks } from 'node:module'
      const urls = []
      registerHooks({ load(u, c, next) { urls.push(u); return next(u, c) } })
      const specs = await import('@struktoai/mirage-core/commands/cli/specs')
      const table = await import('@struktoai/mirage-core/runtime/table')
      const machines = await import('@struktoai/mirage-core/machine/registry')
      await import('@struktoai/mirage-node/vfs/disk/disk')
      await import('@struktoai/mirage-node/workspace/record/disk')

      const beforeClis = specs.knownCliNames()
      const beforeRuntimes = table.knownRuntimes()
      const beforeProviders = machines.knownProviders()

      // A host importing node leaf subpaths must also be able to register its own 'git' CLI.
      specs.registerCliSpec({
        spec: { name: 'git', summary: 'custom git', commands: {} },
        handler: async () => 0,
      })
      const afterCustom = specs.knownCliNames()
      specs.unregisterCliSpec('git')

      console.log(JSON.stringify({
        beforeClis,
        beforeRuntimes,
        beforeProviders,
        afterCustom,
        pipeServerUrls: urls.filter((u) => u.endsWith('/mount/fsproto.js') || u.endsWith('/mount/sftp.js')),
        unexpectedNodeUrls: urls.filter(
          (u) =>
            (u.includes('/packages/node/dist/') &&
              (u.endsWith('/cache/file/redis.js') ||
                u.endsWith('/execution/redis.js') ||
                u.endsWith('/mount/constants.js') ||
                u.endsWith('/shell/console/redis/constants.js') ||
                u.endsWith('/workspace/mount/namespace/redis.js') ||
                u.endsWith('/io/network.js'))) ||
            u.includes('/node_modules/undici/'),
        ),
      }))
    `) as {
      beforeClis: string[]
      beforeRuntimes: string[]
      beforeProviders: string[]
      afterCustom: string[]
      pipeServerUrls: string[]
      unexpectedNodeUrls: string[]
    }

    expect(nodeLeaf.beforeClis).toEqual([])
    expect(nodeLeaf.beforeRuntimes).toEqual(['monty', 'remote', 'workspace'])
    expect(nodeLeaf.beforeProviders).toEqual([])
    expect(nodeLeaf.afterCustom).toEqual(['git'])
    expect(nodeLeaf.pipeServerUrls).toEqual([])
    expect(nodeLeaf.unexpectedNodeUrls).toEqual([])

    // Verify DiskVFS import does not touch Redis .lua files (even if .lua reads fail with EACCES)
    // and does not prematurely freeze mount OWNER UID/GID before privilege drop.
    const leafIsolation = runNodeJson(`
      import fs from 'node:fs'
      import { syncBuiltinESMExports } from 'node:module'
      const origReadFileSync = fs.readFileSync
      const luaReads = []
      fs.readFileSync = function (p, ...args) {
        const s = String(p)
        if (s.endsWith('.lua')) {
          luaReads.push(s)
          const err = new Error('EACCES: permission denied, open ' + s)
          err.code = 'EACCES'
          throw err
        }
        return origReadFileSync.call(this, p, ...args)
      }
      syncBuiltinESMExports()
      process.getuid = () => 0
      process.getgid = () => 0
      await import('@struktoai/mirage-node/vfs/disk/disk')
      process.getuid = () => 501
      process.getgid = () => 20
      const mountConstants = await import('@struktoai/mirage-node/mount/constants')
      console.log(JSON.stringify({ luaReads, owner: mountConstants.OWNER }))
    `) as { luaReads: string[]; owner: { uid: number; gid: number } }

    expect(leafIsolation.luaReads).toEqual([])
    expect(leafIsolation.owner).toEqual({ uid: 501, gid: 20 })

    // Verify DevVFS backend command registration stays dormant on direct vfs/dev/dev
    // import and installs only once workspace/core root is imported (preserving ===).
    const devRegistration = runNodeJson(`
      const BACKENDS = Symbol.for('mirage.backendCommands')
      const devMod = await import('@struktoai/mirage-core/vfs/dev/dev')
      const beforeRoot = Object.hasOwn(devMod.DevVFS, BACKENDS)
      const coreRoot = await import('@struktoai/mirage-core')
      const afterRoot = Object.hasOwn(devMod.DevVFS, BACKENDS)
      console.log(JSON.stringify({
        beforeRoot,
        afterRoot,
        sameClass: devMod.DevVFS === coreRoot.DevVFS,
      }))
    `) as { beforeRoot: boolean; afterRoot: boolean; sameClass: boolean }

    expect(devRegistration).toEqual({ beforeRoot: false, afterRoot: true, sameClass: true })

    // Verify standalone shell/voice does not install session voice reader or load Wasm.
    const voiceIsolation = runNodeJson(`
      import { registerHooks } from 'node:module'
      const urls = []
      registerHooks({ load(u, c, next) { urls.push(u); return next(u, c) } })
      const voiceMod = await import('@struktoai/mirage-core/shell/voice')
      const prev = voiceMod.useVoice(() => 'probe: ')
      voiceMod.useVoice(prev)
      console.log(JSON.stringify({
        prevName: prev.name,
        defaultVoice: voiceMod.shellVoice(),
        badUrls: urls.filter((u) => u.includes('/_chunks/') || u.includes('/generated/mirage_')),
      }))
    `) as { prevName: string; defaultVoice: string; badUrls: string[] }

    expect(voiceIsolation.prevName).not.toBe('runningVoice')
    expect(voiceIsolation.defaultVoice).toBe('bash: ')
    expect(voiceIsolation.badUrls).toEqual([])

    // Verify pure core utilities (like utils/ascii and utils/mode) land in
    // the pure stratum chunk: never overwrite a configured voice, never load Wasm,
    // zod, snapshot/fs, or stdlib/contextvars (so a host can still install a custom
    // globalThis.AsyncLocalStorage before importing stdlib/contextvars).
    const pureUtilIsolation = runNodeJson(`
      import { AsyncLocalStorage as NodeALS } from 'node:async_hooks'
      import { registerHooks } from 'node:module'
      const urls = []
      registerHooks({ load(u, c, next) { urls.push(u); return next(u, c) } })
      const voiceMod = await import('@struktoai/mirage-core/shell/voice')
      voiceMod.useVoice(() => 'custom: ')
      await import('@struktoai/mirage-core/utils/ascii')
      await import('@struktoai/mirage-core/utils/mode')
      const beforeAlsUrls = [...urls]

      let customCtorCalls = 0
      class CustomALS {
        #inner = new NodeALS()
        constructor() { customCtorCalls += 1 }
        run(store, fn) { return this.#inner.run(store, fn) }
        getStore() { return this.#inner.getStore() }
      }
      globalThis.AsyncLocalStorage = CustomALS
      const acMod = await import('@struktoai/mirage-core/stdlib/contextvars')
      const storage = acMod.createAsyncContext()
      const readBack = storage.run('ok', () => storage.getStore())
      console.log(JSON.stringify({
        voiceAfter: voiceMod.shellVoice(),
        loadedPureChunk: beforeAlsUrls.some((u) => u.endsWith('/_chunks/eager-pure.js')),
        badUrls: beforeAlsUrls.filter(
          (u) =>
            u.includes('/generated/mirage_') ||
            u.includes('/node_modules/zod/') ||
            u.endsWith('/stdlib/contextvars.js') ||
            u.endsWith('/workspace/snapshot/fs.js') ||
            (u.includes('/_chunks/') && !u.endsWith('/_chunks/eager-pure.js')),
        ),
        isolates: acMod.asyncContextIsolatesTasks,
        customCtorCalls,
        readBack,
      }))
    `) as {
      voiceAfter: string
      loadedPureChunk: boolean
      badUrls: string[]
      isolates: boolean
      customCtorCalls: number
      readBack: string
    }

    expect(pureUtilIsolation.voiceAfter).toBe('custom: ')
    expect(pureUtilIsolation.loadedPureChunk).toBe(true)
    expect(pureUtilIsolation.badUrls).toEqual([])
    expect(pureUtilIsolation.isolates).toBe(true)
    expect(pureUtilIsolation.customCtorCalls).toBeGreaterThanOrEqual(2)
    expect(pureUtilIsolation.readBack).toBe('ok')

    // Verify intermediate effect strata (z, ar, arz) load only their declared effects
    // without pulling higher strata (Shell Wasm, snapshot/fs, or session_context voice).
    const stratumCases: {
      spec: string
      expectedChunk: string
      forbid: string[]
    }[] = [
      {
        spec: '@struktoai/mirage-core/cache/file/config',
        expectedChunk: '/_chunks/eager-z.js',
        forbid: [
          '/generated/mirage_',
          '/stdlib/contextvars.js',
          '/workspace/snapshot/fs.js',
          '/_chunks/eager-a',
          '/_chunks/eager-v',
        ],
      },
      {
        spec: '@struktoai/mirage-core/commands/builtin/file_sniff',
        expectedChunk: '/_chunks/eager-ar.js',
        forbid: [
          '/node_modules/zod/',
          '/generated/mirage_shell.',
          '/workspace/snapshot/fs.js',
          '/_chunks/eager-v',
        ],
      },
      {
        spec: '@struktoai/mirage-core/core/ram/client',
        expectedChunk: '/_chunks/eager-arz.js',
        forbid: ['/generated/mirage_shell.', '/workspace/snapshot/fs.js', '/_chunks/eager-v'],
      },
    ]
    for (const { spec, expectedChunk, forbid } of stratumCases) {
      const res = runNodeJson(`
        import { registerHooks } from 'node:module'
        const urls = []
        registerHooks({ load(u, c, next) { urls.push(u); return next(u, c) } })
        const voiceMod = await import('@struktoai/mirage-core/shell/voice')
        voiceMod.useVoice(() => 'custom: ')
        await import(${JSON.stringify(spec)})
        console.log(JSON.stringify({
          voiceAfter: voiceMod.shellVoice(),
          loadedExpected: urls.some((u) => u.endsWith(${JSON.stringify(expectedChunk)})),
          urls,
        }))
      `) as { voiceAfter: string; loadedExpected: boolean; urls: string[] }
      expect(res.voiceAfter, `${spec} overwrote useVoice`).toBe('custom: ')
      expect(res.loadedExpected, `${spec} did not load ${expectedChunk}`).toBe(true)
      for (const frag of forbid) {
        expect(
          res.urls.filter((u) => u.includes(frag)),
          `${spec} unexpectedly loaded ${frag}`,
        ).toEqual([])
      }
    }

    const singleCli = runNodeJson(`
      const specs = await import('@struktoai/mirage-core/commands/cli/specs')
      const gitEntry = await import('@struktoai/mirage-core/clis/git')
      const gitDef = await import('@struktoai/mirage-core/commands/cli/builtin/git/index')
      const table = await import('@struktoai/mirage-core/runtime/table')
      console.log(JSON.stringify({
        clis: specs.knownCliNames(),
        sameDef: gitEntry.GIT === gitDef.GIT,
        runtimes: table.knownRuntimes(),
      }))
    `) as { clis: string[]; sameDef: boolean; runtimes: string[] }

    expect(singleCli.clis).toEqual(['git'])
    expect(singleCli.sameDef).toBe(true)
    expect(singleCli.runtimes).toEqual(['monty', 'remote', 'workspace'])

    const nodeFull = runNodeJson(`
      await import('@struktoai/mirage-node')
      const specs = await import('@struktoai/mirage-core/commands/cli/specs')
      const table = await import('@struktoai/mirage-core/runtime/table')
      const machines = await import('@struktoai/mirage-core/machine/registry')
      console.log(JSON.stringify({
        clis: specs.knownCliNames(),
        runtimes: table.knownRuntimes(),
        providers: machines.knownProviders(),
      }))
    `) as { clis: string[]; runtimes: string[]; providers: string[] }

    expect(nodeFull.clis).toContain('git')
    expect(nodeFull.clis).toContain('slack')
    expect(nodeFull.runtimes).toEqual(
      expect.arrayContaining(['local', 'monty', 'pyodide', 'quickjs', 'remote', 'sandlock']),
    )
    expect(nodeFull.providers).toEqual(
      expect.arrayContaining(['cloudflare_container', 'docker', 'e2b']),
    )
  }, 60_000)

  it('matches tsc exports and .name across core/dist and core/dist-node with zero TDZ', () => {
    const workerOnly = new Set(['runtime/python/pyodide/worker.js', 'runtime/wasm/worker.js'])
    const rels = listFiles(CORE_NODE, join(CORE_NODE, '_chunks'))
      .map((f) => f.slice(CORE_NODE.length + 1))
      .filter((rel) => existsSync(join(CORE_DIST, rel)) && !workerOnly.has(rel))

    expect(rels.length).toBeGreaterThan(1500)

    const report = runNodeJson(`
      import { pathToFileURL } from 'node:url'
      const coreDist = ${JSON.stringify(CORE_DIST)}
      const coreNode = ${JSON.stringify(CORE_NODE)}
      const rels = ${JSON.stringify(rels)}
      const exportMismatches = []
      const nameMismatches = []
      const tdzErrors = []

      // Import both trees in one process so module exports and .name can be compared directly.
      for (const rel of rels) {
        try {
          const [a, b] = await Promise.all([
            import(pathToFileURL(coreDist + '/' + rel).href),
            import(pathToFileURL(coreNode + '/' + rel).href),
          ])
          const ka = Object.keys(a).sort()
          const kb = Object.keys(b).sort()
          if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i])) {
            exportMismatches.push(rel + ': tsc=' + ka.join(',') + ' node=' + kb.join(','))
            continue
          }
          for (const k of ka) {
            if (typeof a[k] === 'function' && typeof b[k] === 'function' && a[k].name !== b[k].name) {
              nameMismatches.push(rel + '#' + k + ': tsc=' + JSON.stringify(a[k].name) + ' node=' + JSON.stringify(b[k].name))
            }
          }
        } catch (err) {
          tdzErrors.push(rel + ': ' + (err instanceof Error ? err.message : String(err)))
        }
      }
      console.log(JSON.stringify({ exportMismatches, nameMismatches, tdzErrors, checked: rels.length }))
    `) as {
      exportMismatches: string[]
      nameMismatches: string[]
      tdzErrors: string[]
      checked: number
    }

    expect(report.tdzErrors).toEqual([])
    expect(report.exportMismatches).toEqual([])
    expect(report.nameMismatches).toEqual([])
    expect(report.checked).toBe(rels.length)
  }, 120_000)

  it('takes names from another chunk only off its namespace', () => {
    // V8 tries a module's imports one by one for each name a function takes,
    // so thousands of them doubled what a first command cost.
    const chunks = listFiles(join(CORE_NODE, '_chunks'))
    expect(chunks.length).toBeGreaterThan(5)
    for (const chunk of chunks) {
      const text = readFileSync(chunk, 'utf8')
      expect(text.match(/import\s*\{[^}]*\}\s*from\s*"\.\/eager-[^"]*"/g), chunk).toBeNull()
    }
  })

  it('keeps lazy Wasm loaders and node secrets unloaded on root import', () => {
    const urls = runNodeJson(`
      import { registerHooks } from 'node:module'
      const seen = []
      registerHooks({
        load(url, ctx, nextLoad) {
          seen.push(url)
          return nextLoad(url, ctx)
        },
      })
      await import('@struktoai/mirage-node')
      console.log(JSON.stringify(seen))
    `) as string[]

    const forbidden = [
      '/generated/mirage_ast_grep.node.js',
      '/generated/mirage_gh.node.js',
      '/generated/mirage_pdf.node.js',
      '/generated/mirage_office_catalog.node.js',
      '/secrets/aws.js',
      '/secrets/dotenv.js',
      '/secrets/env.js',
      '/secrets/onepassword.js',
    ]
    for (const frag of forbidden) {
      expect(
        urls.some((u) => u.includes(frag)),
        `unexpected eager load: ${frag}`,
      ).toBe(false)
    }
    expect(urls.some((u) => u.includes('/packages/core/dist-node/_chunks/eager'))).toBe(true)
    expect(urls.some((u) => u.includes('/packages/node/dist/_chunks/eager'))).toBe(true)
  }, 60_000)

  it('keeps curated narrow subpaths isolated from eager chunks and optional deps', () => {
    const cases: { spec: string; rootMarker: string; maxBytes: number; forbid: string[] }[] = [
      {
        spec: '@struktoai/mirage-core/shell/parse',
        rootMarker: '/packages/core/dist-node/',
        maxBytes: 300 * 1024,
        forbid: ['/_chunks/', '/node_modules/zod/', '/generated/mirage_rs.'],
      },
      {
        spec: '@struktoai/mirage-core/remote/client',
        rootMarker: '/packages/core/dist-node/',
        maxBytes: 300 * 1024,
        forbid: ['/_chunks/', '/node_modules/zod/', '/generated/mirage_shell.'],
      },
      {
        spec: '@struktoai/mirage-core/runtime/js/quickjs',
        rootMarker: '/packages/core/',
        maxBytes: 1700 * 1024,
        forbid: ['/_chunks/'],
      },
      {
        spec: '@struktoai/mirage-core/runtime/python/pyodide',
        rootMarker: '/packages/core/',
        maxBytes: 1750 * 1024,
        forbid: ['/_chunks/'],
      },
      {
        spec: '@struktoai/mirage-core/utils/yaml',
        rootMarker: '/packages/core/dist-node/',
        maxBytes: 16 * 1024,
        forbid: ['/_chunks/', '/node_modules/zod/', '/generated/mirage_'],
      },
      {
        spec: '@struktoai/mirage-core/shell/voice',
        rootMarker: '/packages/core/dist-node/',
        maxBytes: 4 * 1024,
        forbid: ['/_chunks/', '/node_modules/zod/', '/generated/mirage_'],
      },
      {
        spec: '@struktoai/mirage-node/version',
        rootMarker: '/packages/node/dist/',
        maxBytes: 4 * 1024,
        forbid: ['/_chunks/', '/node_modules/zod/', '/generated/mirage_'],
      },
      {
        spec: '@struktoai/mirage-node/workspace/record/disk',
        rootMarker: '/packages/node/dist/',
        maxBytes: 24 * 1024,
        forbid: ['/_chunks/', '/node_modules/zod/', '/generated/mirage_'],
      },
    ]
    for (const { spec, rootMarker, maxBytes, forbid } of cases) {
      const res = measureClosure([spec], rootMarker)
      expect(res.files, `${spec} measured zero files`).toBeGreaterThan(0)
      for (const frag of forbid) {
        expect(
          res.urls.filter((u) => u.includes(frag)),
          `${spec} unexpectedly loaded ${frag}`,
        ).toEqual([])
      }
      expect(res.bytes, `${spec} exceeded ${String(maxBytes)} bytes`).toBeLessThan(maxBytes)
    }
  }, 60_000)

  it('keeps @struktoai/mirage-pi-durable/remote isolated from eager chunks and workspace code', () => {
    if (!HAS_PI_DURABLE_DIST) {
      if (REQUIRE_PACKAGED_DIST) {
        throw new Error('packages/pi-durable/dist is required when MIRAGE_REQUIRE_PACKAGED_DIST=1')
      }
      return
    }
    // Resolve the package's own export without adding a dependency from node back to pi-durable.
    const res = measureClosure(
      ['@struktoai/mirage-pi-durable/remote'],
      '/packages/core/dist-node/',
      PI_DURABLE_ROOT,
    )
    expect(
      res.files,
      '@struktoai/mirage-pi-durable/remote measured zero core files',
    ).toBeGreaterThan(0)
    for (const frag of ['/_chunks/', '/generated/mirage_shell.', '/workspace/agent/operations.']) {
      expect(
        res.urls.filter((u) => u.includes(frag)),
        `@struktoai/mirage-pi-durable/remote unexpectedly loaded ${frag}`,
      ).toEqual([])
    }
    expect(
      res.bytes,
      '@struktoai/mirage-pi-durable/remote exceeded core dist-node byte budget',
    ).toBeLessThan(512 * 1024)
  }, 60_000)

  it('keeps CLI static and lazy core closures lean without pulling zod, Wasm, or eager chunks', () => {
    const hasCli =
      existsSync(join(CLI_ROOT, 'dist/bin/mirage.js')) &&
      existsSync(join(CLI_ROOT, 'dist/bin/mirage-bash.js'))
    if (!hasCli) {
      if (REQUIRE_PACKAGED_DIST) {
        throw new Error('packages/cli/dist is required when MIRAGE_REQUIRE_PACKAGED_DIST=1')
      }
      return
    }

    const serverPkg = JSON.parse(readFileSync(join(SERVER_ROOT, 'package.json'), 'utf8')) as {
      exports: Record<string, string | { import: string }>
    }

    function walkCoreSpecifiers(entries: string[]): string[] {
      const seenFiles = new Set<string>()
      const coreSpecs = new Set<string>()
      const queue = [...entries]

      while (queue.length > 0) {
        const cur = queue.pop() ?? ''
        if (cur === '' || seenFiles.has(cur) || !existsSync(cur)) continue
        seenFiles.add(cur)
        const text = readFileSync(cur, 'utf8')
        for (const match of text.matchAll(STATIC_IMPORT_RE)) {
          const spec = match[1] ?? ''
          if (spec.startsWith('@struktoai/mirage-core/')) {
            coreSpecs.add(spec)
          } else if (spec.startsWith('@struktoai/mirage-server/')) {
            const key = '.' + spec.slice('@struktoai/mirage-server'.length)
            const target = serverPkg.exports[key]
            const rel = typeof target === 'string' ? target : target?.import
            if (rel !== undefined) queue.push(resolve(SERVER_ROOT, rel))
          } else if (spec.startsWith('.')) {
            queue.push(resolve(dirname(cur), spec))
          }
        }
      }
      return [...coreSpecs].sort()
    }

    const checkNoBad = (urls: string[], label: string): void => {
      const bad = urls.filter(
        (u) =>
          u.includes('/node_modules/zod/') ||
          u.includes('/generated/mirage_') ||
          u.includes('/_chunks/'),
      )
      expect(bad, `${label} pulled forbidden modules`).toEqual([])
    }

    // A bin turns the compile cache on and then imports its program, so the
    // static graph starts at that import (check_cli_cold_start.py's bootstrap_target).
    const programOf = (bin: string): string => {
      const path = join(CLI_ROOT, 'dist/bin', bin)
      const target = /\bimport\(\s*['"](\.[^'"]+)['"]\s*\)/.exec(readFileSync(path, 'utf8'))?.[1]
      if (target === undefined) throw new Error(`${bin} imports no program`)
      return resolve(dirname(path), target)
    }

    const staticSpecs = walkCoreSpecifiers([programOf('mirage.js'), programOf('mirage-bash.js')])
    expect(staticSpecs.length).toBeGreaterThan(0)

    const staticRes = measureClosure(staticSpecs, '/packages/core/dist-node/')
    expect(staticRes.files).toBeGreaterThan(0)
    checkNoBad(staticRes.urls, 'CLI static closure')
    expect(staticRes.bytes).toBeLessThan(80 * 1024)

    const cliDistEntries = readdirSync(join(CLI_ROOT, 'dist'))
    const streamChunk = cliDistEntries.find((n) => /^stream-.*\.js$/.test(n)) ?? 'stream.js'
    const sshHttpChunk = cliDistEntries.find((n) => /^ssh_http-.*\.js$/.test(n)) ?? 'ssh_http.js'
    expect(existsSync(join(CLI_ROOT, 'dist', streamChunk))).toBe(true)
    expect(existsSync(join(CLI_ROOT, 'dist', sshHttpChunk))).toBe(true)
    const streamSpecs = walkCoreSpecifiers([join(CLI_ROOT, 'dist', streamChunk)])
    const sshHttpSpecs = walkCoreSpecifiers([join(CLI_ROOT, 'dist', sshHttpChunk)])
    const yamlRes = measureClosure(
      ['@struktoai/mirage-core/utils/yaml'],
      '/packages/core/dist-node/',
    )
    expect(yamlRes.files).toBeGreaterThan(0)
    checkNoBad(yamlRes.urls, 'core utils/yaml')
    const nodeYamlRes = measureClosure(
      ['@struktoai/mirage-node/utils/yaml'],
      '/packages/node/dist/',
    )
    expect(nodeYamlRes.files).toBeGreaterThan(0)
    checkNoBad(nodeYamlRes.urls, 'node utils/yaml')

    const lazyRes = measureClosure(
      [...new Set([...staticSpecs, ...streamSpecs, ...sshHttpSpecs])],
      '/packages/core/dist-node/',
    )
    expect(lazyRes.files).toBeGreaterThan(0)
    checkNoBad(lazyRes.urls, 'CLI lazy closure')
    expect(lazyRes.bytes).toBeLessThan(180 * 1024)
  }, 60_000)

  it('isolates dynamic subtrees from the eager chunk and unrelated modules', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'mirage-eager-cut-'))
    try {
      const src = join(tmp, 'src')
      const dist = join(tmp, 'dist')
      const out = join(tmp, 'dist-node')
      writeFileSync(join(tmp, 'package.json'), JSON.stringify({ type: 'module' }))
      mkdirSync(src, { recursive: true })
      mkdirSync(dist, { recursive: true })
      const files: Record<string, string> = {
        'leaf.ts': 'export const LEAF = 1\n',
        'shared.ts':
          "import { LEAF } from './leaf.ts'\nexport const SHARED = LEAF\nexport let friend: () => number\nexport class Holder { static { friend = () => SHARED + 6 } }\n",
        'sub/asset_reader.ts':
          "import { readFileSync } from 'node:fs'\nexport function readAsset() { return readFileSync(new URL('./asset.txt', import.meta.url), 'utf8').trim() }\n",
        'registry.ts':
          'export const ITEMS: string[] = []\nexport function registerItem(name: string) { ITEMS.push(name) }\n',
        'opt_def.ts': "export const OPT_VALUE = { name: 'opt' }\n",
        'opt_reg.ts':
          "import { OPT_VALUE } from './opt_def.ts'\nimport { registerItem } from './registry.ts'\nregisterItem(OPT_VALUE.name)\nexport { OPT_VALUE }\n",
        'index.ts':
          "import { SHARED } from './shared.ts'\nimport { ITEMS } from './registry.ts'\nimport { readAsset } from './sub/asset_reader.ts'\nexport function run() { return SHARED }\nexport function asset() { return readAsset() }\nexport function registered() { return [...ITEMS] }\nexport async function lazy() { return (await import('./lazy_entry.ts')).go() }\n",
        'lazy_entry.ts':
          "import { SECRET } from './lazy_priv.ts'\nexport function go() { return SECRET }\n",
        'lazy_priv.ts': "import { SHARED } from './shared.ts'\nexport const SECRET = SHARED + 41\n",
      }
      for (const [rel, code] of Object.entries(files)) {
        const srcFile = join(src, rel)
        mkdirSync(dirname(srcFile), { recursive: true })
        writeFileSync(srcFile, code)
        const emitted = ts.transpileModule(code, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
        }).outputText
        const distFile = join(dist, rel.replace(/\.ts$/, '.js'))
        mkdirSync(dirname(distFile), { recursive: true })
        writeFileSync(distFile, emitted.replaceAll('.ts', '.js'))
      }
      mkdirSync(join(out, 'sub'), { recursive: true })

      const mod = (await import(
        pathToFileURL(join(CORE_ROOT, 'scripts/bundle-eager.mjs')).href
      )) as {
        bundleEager: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>
      }
      await mod.bundleEager({
        esbuild,
        ts,
        pkgRoot: tmp,
        outDir: out,
        eagerEntries: ['index.ts'],
        extraEagerEntries: ['opt_reg.ts'],
        narrowEntries: ['leaf.ts'],
        label: 'synthetic',
      })
      mkdirSync(join(out, 'sub'), { recursive: true })
      writeFileSync(join(out, 'sub/asset.txt'), 'hello-asset\n')

      const eagerText = readFileSync(join(out, '_chunks/eager.js'), 'utf8')
      expect(eagerText).not.toContain('SECRET')
      expect(eagerText).not.toContain('opt_reg')
      expect(eagerText).toMatch(/new URL\(["']\.\.\/sub\/asset\.txt["'],\s*import\.meta\.url\)/)
      expect(readFileSync(join(out, 'leaf.js'), 'utf8')).not.toContain('_chunks/eager.js')
      expect(readFileSync(join(out, 'opt_reg.js'), 'utf8')).toContain('registerItem')

      const loaded = runNodeJson(
        `
        import { pathToFileURL } from 'node:url'
        const idx = await import(pathToFileURL(${JSON.stringify(join(out, 'index.js'))}).href)
        const beforeOpt = idx.registered()
        const reg = await import(pathToFileURL(${JSON.stringify(join(out, 'opt_reg.js'))}).href)
        const def = await import(pathToFileURL(${JSON.stringify(join(out, 'opt_def.js'))}).href)
        const afterOpt = idx.registered()
        console.log(JSON.stringify({
          run: idx.run(),
          asset: idx.asset(),
          lazy: await idx.lazy(),
          beforeOpt,
          afterOpt,
          sameOpt: reg.OPT_VALUE === def.OPT_VALUE,
        }))
      `,
        tmp,
      ) as {
        run: number
        asset: string
        lazy: number
        beforeOpt: string[]
        afterOpt: string[]
        sameOpt: boolean
      }
      expect(loaded).toEqual({
        run: 1,
        asset: 'hello-asset',
        lazy: 42,
        beforeOpt: [],
        afterOpt: ['opt'],
        sameOpt: true,
      })

      // Verify monotone strata splitting and valid VLQ sourcemaps on cross-chunk refs.
      const stratOut = join(tmp, 'dist-strat')
      const effectSrc = join(src, 'effectful.ts')
      writeFileSync(
        effectSrc,
        "import { SHARED, friend } from './shared.ts'\nglobalThis.__STRAT_RAN = (globalThis.__STRAT_RAN ?? 0) + 1\nexport const EFFECT_VAL = SHARED + 10\nexport const askFriend = () => friend()\n",
      )
      writeFileSync(
        join(dist, 'effectful.js'),
        ts
          .transpileModule(readFileSync(effectSrc, 'utf8'), {
            compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
          })
          .outputText.replaceAll('.ts', '.js'),
      )
      await mod.bundleEager({
        esbuild,
        ts,
        pkgRoot: tmp,
        outDir: stratOut,
        eagerEntries: ['index.ts', 'effectful.ts'],
        narrowEntries: ['leaf.ts'],
        strata: [
          { tag: 'e', match: (_f: string, _s: string[], rel: string) => rel === 'effectful.ts' },
        ],
        label: 'synthetic-strata',
      })
      assertValidSourceMap(join(stratOut, '_chunks/eager-pure.js.map'), existsSync)
      assertValidSourceMap(join(stratOut, '_chunks/eager-e.js.map'), existsSync)
      const stratLoaded = runNodeJson(
        `
        import { pathToFileURL } from 'node:url'
        const sh = await import(pathToFileURL(${JSON.stringify(join(stratOut, 'shared.js'))}).href)
        const ranAfterPure = globalThis.__STRAT_RAN ?? 0
        const ef = await import(pathToFileURL(${JSON.stringify(join(stratOut, 'effectful.js'))}).href)
        const ranAfterEffect = globalThis.__STRAT_RAN ?? 0
        console.log(JSON.stringify({ shared: sh.SHARED, effect: ef.EFFECT_VAL, friend: ef.askFriend(), ranAfterPure, ranAfterEffect }))
      `,
        tmp,
      ) as Record<string, number>
      expect(stratLoaded).toEqual({
        shared: 1,
        effect: 11,
        friend: 7,
        ranAfterPure: 0,
        ranAfterEffect: 1,
      })

      // An alias would keep the value an exported `let` had when its chunk loaded.
      for (const late of [
        'export let count = 0\nexport function bump() { count += 1 }\n',
        'let count = 0\nexport const bump = () => count++\nexport { count as total }\n',
      ]) {
        writeFileSync(join(src, 'late.ts'), late)
        writeFileSync(join(dist, 'late.js'), late)
        await expect(
          mod.bundleEager({
            esbuild,
            ts,
            pkgRoot: tmp,
            outDir: join(tmp, 'dist-late'),
            eagerEntries: ['index.ts', 'late.ts'],
            narrowEntries: ['leaf.ts'],
            label: 'synthetic-late',
          }),
        ).rejects.toThrow(/sets its exported count after it has loaded/)
      }

      // Verify relative `export *` across eager modules fails with a clear message.
      const starSrc = join(src, 'star_reexport.ts')
      writeFileSync(starSrc, "export * from './shared.ts'\n")
      writeFileSync(join(dist, 'star_reexport.js'), "export * from './shared.js'\n")
      await expect(
        mod.bundleEager({
          esbuild,
          ts,
          pkgRoot: tmp,
          outDir: join(tmp, 'dist-star'),
          eagerEntries: ['index.ts', 'star_reexport.ts'],
          narrowEntries: ['leaf.ts'],
          label: 'synthetic-star',
        }),
      ).rejects.toThrow(/unsupported relative export \*/)

      // Verify core/scripts/bundle-node.mjs executes when invoked through a symlink.
      const linkPath = join(tmp, 'bundle-node-link.mjs')
      const symlinkOut = join(tmp, 'symlink-dist-node')
      symlinkSync(join(CORE_ROOT, 'scripts/bundle-node.mjs'), linkPath)
      const linkStdout = execFileSync(process.execPath, [linkPath], {
        cwd: NODE_ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          MIRAGE_UNBUNDLED_NODE: '1',
          MIRAGE_CORE_NODE_OUT_DIR: symlinkOut,
        },
      })
      expect(linkStdout).toContain('bundle-eager (@struktoai/mirage-core (node))')
      expect(existsSync(join(symlinkOut, 'index.js'))).toBe(true)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('keeps worker and rs closures isolated from eager chunks and within byte budgets', () => {
    const cases = [
      { entry: 'rs/stream.js', maxBytes: 80 * 1024, maxFiles: 20 },
      { entry: 'rs/shell.js', maxBytes: 100 * 1024, maxFiles: 12 },
      { entry: 'runtime/wasm/worker.js', maxBytes: 150 * 1024, maxFiles: 1 },
      { entry: 'runtime/python/pyodide/worker.js', maxBytes: 600 * 1024, maxFiles: 2 },
    ]
    for (const { entry, maxBytes, maxFiles } of cases) {
      const entryPath = join(CORE_NODE, entry)
      expect(existsSync(entryPath), `missing worker entry: ${entry}`).toBe(true)
      const seen = new Set<string>()
      let bytes = 0
      const stack = [entryPath]
      while (stack.length > 0) {
        const cur = resolve(stack.pop() ?? '')
        if (seen.has(cur)) continue
        expect(existsSync(cur), `${entry} references missing file ${cur}`).toBe(true)
        seen.add(cur)
        const text = readFileSync(cur, 'utf8')
        bytes += Buffer.byteLength(text, 'utf8')
        for (const match of text.matchAll(REL_IMPORT_RE)) {
          const next = resolve(dirname(cur), match[1] ?? '')
          if (next.endsWith('.js') || next.endsWith('.mjs')) stack.push(next)
        }
      }
      const chunks = [...seen].filter((f) => f.includes('/_chunks/'))
      expect(chunks, `${entry} unexpectedly pulled eager chunk(s)`).toEqual([])
      expect(seen.size, `${entry} exceeded file budget`).toBeLessThanOrEqual(maxFiles)
      expect(bytes, `${entry} closure exceeded byte budget (${String(bytes)})`).toBeLessThan(
        maxBytes,
      )
    }
  })

  it('emits ASCII bundles and relative source maps with zero local build path leaks', () => {
    const existsCache = new Map<string, boolean>()
    const cachedExists = (p: string): boolean => {
      const hit = existsCache.get(p)
      if (hit !== undefined) return hit
      const ok = existsSync(p)
      existsCache.set(p, ok)
      return ok
    }
    for (const outDir of [CORE_NODE, NODE_DIST]) {
      const jsFiles = listFiles(outDir)
      expect(jsFiles.length).toBeGreaterThan(0)
      for (const file of jsFiles) {
        const text = readFileSync(file, 'utf8')
        expect(text, `${file} leaked mirage-entry:`).not.toContain('mirage-entry:')
        expect(text, `${file} leaked mirage-chunk-ref:`).not.toContain('mirage-chunk-ref:')
        expect(text, `${file} leaked TS_ROOT`).not.toContain(TS_ROOT)
        expect(text, `${file} leaked POSIX TS_ROOT`).not.toContain(TS_ROOT.replaceAll('\\', '/'))
      }
      const mapFiles = listFiles(outDir, undefined, '.js.map')
      expect(mapFiles.length).toBeGreaterThan(0)
      for (const mapFile of mapFiles) {
        assertValidSourceMap(mapFile, cachedExists)
      }
    }
    const asciiFiles = [
      ...listFiles(join(CORE_NODE, '_chunks')),
      ...listFiles(join(NODE_DIST, '_chunks')),
      join(CORE_NODE, 'runtime/wasm/worker.js'),
      join(CORE_NODE, 'runtime/python/pyodide/worker.js'),
    ]
    expect(asciiFiles.length).toBeGreaterThanOrEqual(4)
    for (const file of asciiFiles) {
      assertPureAscii(file)
    }

    // All six Redis .lua asset reads must use literal `new URL("<rel>", import.meta.url)`
    // (friendly to Next.js/Vercel nft, Vite, and webpack) and resolve to existing files on disk.
    const luaSources: [string, string[]][] = [
      ['cache/file/redis.js', ['./version.lua']],
      ['shell/console/redis/constants.js', ['./append.lua']],
      ['workspace/mount/namespace/redis.js', ['./cas.lua']],
      ['execution/redis.js', ['./lease.lua', './pid.lua', './history.lua']],
    ]
    for (const [relFile, relLuas] of luaSources) {
      const jsPath = join(NODE_DIST, relFile)
      const jsText = readFileSync(jsPath, 'utf8')
      for (const relLua of relLuas) {
        expect(jsText, `${relFile} missing literal new URL(${relLua}, import.meta.url)`).toMatch(
          new RegExp(
            `new URL\\(["']${relLua.replaceAll('.', '\\.')}["'],\\s*import\\.meta\\.url\\)`,
          ),
        )
        expect(existsSync(resolve(dirname(jsPath), relLua)), `missing asset ${relLua}`).toBe(true)
      }
    }
  }, 60_000)
})
