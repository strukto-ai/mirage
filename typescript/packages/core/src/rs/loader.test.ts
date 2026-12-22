import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { compiledModule } from './stream.ts'

afterEach(() => {
  vi.doUnmock('#mirage-rs-wasm')
  vi.resetModules()
})

it('defers a lazy module source and shares it across synchronous and asynchronous digests', async () => {
  const module = compiledModule()
  const load = vi.fn(() => module)
  vi.doMock('#mirage-rs-wasm', () => ({ default: load, AHEAD: false }))
  vi.resetModules()
  const streams = await import('./stream.ts')
  expect(load).not.toHaveBeenCalled()
  const synchronous = streams.openStreamSync('digest', { algorithm: 'md5' })
  try {
    expect(new TextDecoder().decode(synchronous.finish())).toBe('d41d8cd98f00b204e9800998ecf8427e')
  } finally {
    synchronous.close()
  }
  const asynchronous = await streams.openStream('digest', { algorithm: 'sha1' })
  try {
    asynchronous.feed(new TextEncoder().encode('abc'))
    expect(new TextDecoder().decode(asynchronous.finish())).toBe(
      'a9993e364706816aba3e25717850c26c9cd0d89d',
    )
    expect(streams.compiledModule()).toBe(module)
  } finally {
    asynchronous.close()
  }
  expect(load).toHaveBeenCalled()
})

// The instance a stream runs on.
function instance(stream: unknown): unknown {
  return (stream as { exports: unknown }).exports
}

it('instantiates nothing synchronously where the loader compiled asynchronously, as a page needs', async () => {
  const module = compiledModule()
  const Instance = WebAssembly.Instance
  WebAssembly.Instance = class extends Instance {
    constructor(module: WebAssembly.Module, imports?: WebAssembly.Imports) {
      if (WebAssembly.Module.exports(module).some((entry) => entry.name === 'mirage_rs_open'))
        throw new RangeError('WebAssembly.Instance is disallowed on the main thread')
      super(module, imports)
    }
  }
  vi.doMock('#mirage-rs-wasm', () => ({ default: module, AHEAD: true }))
  vi.resetModules()
  try {
    const { SessionProfile } = await import('../policy/profile.ts')
    const { StreamModule } = await import('./stream.ts')
    SessionProfile({ paths: { hide: ['/secret'] } })
    const streams = new StreamModule(module)
    await streams.ready()
    const md5 = { algorithm: 'md5' }
    const used = (): unknown => {
      const stream = streams.openSync('digest', md5, false)
      const exports = instance(stream)
      stream.close()
      return exports
    }
    const deferred = new StreamModule(module)
    await deferred.ready()
    const initial = deferred.openSync('digest', md5, false)
    const original = instance(initial)
    initial.close()
    deferred.retire(original as never, false)
    const next = deferred.openSync('digest', md5, false)
    const grown = instance(next) as { memory: WebAssembly.Memory }
    grown.memory.grow(513)
    next.close()
    const pin = deferred.openSync('digest', md5, false)
    await deferred.ready()
    const concurrent = deferred.openSync('digest', md5, false)
    expect(instance(concurrent)).toBe(grown)
    concurrent.close()
    pin.close()
    const fresh = await deferred.open('digest', md5)
    expect(instance(fresh)).not.toBe(grown)
    fresh.close()
    const first = used()
    streams.retire(first as never, false)
    const second = used()
    expect(second).not.toBe(first)
    // Retired again before another is made: it stays.
    streams.retire(second as never, false)
    expect(used()).toBe(second)
    await streams.ready()
    streams.retire(second as never, false)
    expect(used()).not.toBe(second)
  } finally {
    WebAssembly.Instance = Instance
  }
})

const GENERATED = new URL('../../dist/generated/', import.meta.url)

// Runs before anything a fresh process imports, and lists in `seen` what is
// done with a generated image, identified by path or bytes, so another
// package's own Wasm goes unlisted. `failing` reads are refused first.
const PROBE = `
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { basename } from 'node:path'
const root = new URL(${JSON.stringify(GENERATED.href)})
const files = fs.readdirSync(root).filter((name) => name.endsWith('.wasm'))
const images = new Map(files.map((name) => [fs.readFileSync(new URL(name, root)), basename(name, '.wasm')]))
const seen = (globalThis.seen = [])
globalThis.failing = 0
const modules = new WeakMap()
const note = (op, name) => {
  if (name !== undefined) seen.push(op + ' ' + name)
}
const read = (file) => {
  const name = basename(file instanceof URL ? file.pathname : String(file))
  return files.includes(name) ? basename(name, '.wasm') : undefined
}
function held(source) {
  if (source instanceof WebAssembly.Module) return modules.get(source)
  const bytes = ArrayBuffer.isView(source)
    ? Buffer.from(source.buffer, source.byteOffset, source.byteLength) : Buffer.from(source)
  for (const [image, name] of images) if (image.equals(bytes)) return name
}
for (const op of ['readFileSync', 'openSync']) {
  const real = fs[op]
  fs[op] = (file, ...rest) => {
    note(op, read(file))
    return real(file, ...rest)
  }
}
const { readFile } = fs.promises
fs.promises.readFile = async (file, ...rest) => {
  note('readFile', read(file))
  if (read(file) !== undefined && globalThis.failing > 0) {
    globalThis.failing -= 1
    throw new Error('read refused')
  }
  return readFile(file, ...rest)
}
syncBuiltinESMExports()
for (const op of ['Module', 'Instance']) {
  WebAssembly[op] = new Proxy(WebAssembly[op], {
    construct(target, args, self) {
      note(op, held(args[0]))
      return Reflect.construct(target, args, self)
    },
  })
}
const { compile, instantiate } = WebAssembly
WebAssembly.compile = async (source, ...rest) => {
  const name = held(source)
  note('compile', name)
  const module = await compile(source, ...rest)
  if (name !== undefined) modules.set(module, name)
  return module
}
WebAssembly.instantiate = (source, ...rest) => {
  note('instantiate', held(source))
  return instantiate(source, ...rest)
}
`

/** What `script`, run in a process of its own behind the probe, reports. */
async function observed(script: string): Promise<unknown> {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      '--experimental-transform-types',
      '--disable-warning=ExperimentalWarning',
      '--import',
      `data:text/javascript,${encodeURIComponent(PROBE)}`,
      '--input-type=module',
      '-e',
      `const report = (value) => process.stdout.write(JSON.stringify(value))\n${script}`,
    ],
    { timeout: 30_000 },
  )
  return JSON.parse(stdout)
}

const source = (path: string): string => JSON.stringify(new URL(path, import.meta.url).href)

describe('the Node loader', () => {
  const images = readdirSync(GENERATED)
    .filter((name) => name.startsWith('mirage_') && name.endsWith('.node.js'))
    .map((name) => name.slice(0, -'.node.js'.length))
  // Synchronous code runs on these, so their import compiles them.
  const ready = ['mirage_rs', 'mirage_shell']
  const compiled = (name: string): string[] => [`readFile ${name}`, `compile ${name}`]

  it('comes with every image the build wrote', () => {
    const wasm = readdirSync(GENERATED).filter((name) => /^mirage_.*\.wasm$/.test(name))
    expect(wasm.map((name) => name.slice(0, -'.wasm'.length)).sort()).toEqual([...images].sort())
    expect(images).toEqual(expect.arrayContaining(ready))
  })

  it.each(images)(
    'reads and compiles %s once, asynchronously',
    async (name) => {
      const report = await observed(`
        const { default: source } = await import(${JSON.stringify(new URL(`${name}.node.js`, GENERATED).href)})
        const imported = [...seen]
        const load = typeof source === 'function' ? source : () => source
        const loaded = await Promise.all([load(), load(), load()])
        loaded.push(await load())
        const one = new Set(loaded).size === 1 && loaded[0] instanceof WebAssembly.Module
        report({ imported, seen, one })
      `)
      expect(report).toEqual({
        imported: ready.includes(name) ? compiled(name) : [],
        seen: compiled(name),
        one: true,
      })
    },
    60_000,
  )

  it.each(images.filter((name) => !ready.includes(name)))(
    'tries %s again after a failed read',
    async (name) => {
      const report = await observed(`
        const { default: load } = await import(${JSON.stringify(new URL(`${name}.node.js`, GENERATED).href)})
        failing = 1
        const failed = await Promise.allSettled([load(), load()])
        const again = await Promise.all([load(), load()])
        report({
          failed: failed.map(({ reason }) => reason?.message),
          again: again[0] === again[1] && again[0] instanceof WebAssembly.Module,
          seen,
        })
      `)
      expect(report).toEqual({
        failed: ['read refused', 'read refused'],
        again: true,
        seen: [`readFile ${name}`, ...compiled(name)],
      })
    },
    60_000,
  )

  it('compiles the parser alone for the parser, its instance made on first use', async () => {
    const report = await observed(`
      const { parseShell } = await import(${source('./shell.ts')})
      const imported = [...seen]
      const type = parseShell('echo hi').rootNode.type
      report({ imported, type, seen })
    `)
    expect(report).toEqual({
      imported: compiled('mirage_shell'),
      type: 'program',
      seen: [...compiled('mirage_shell'), 'Instance mirage_shell'],
    })
  }, 60_000)

  it('compiles the main module for its synchronous streams, its instance made on first use', async () => {
    const report = await observed(`
      const { openStreamSync } = await import(${source('./stream.ts')})
      const imported = [...seen]
      const stream = openStreamSync('digest', { algorithm: 'md5' })
      const digest = new TextDecoder().decode(stream.finish())
      stream.close()
      report({ imported, digest, seen })
    `)
    expect(report).toEqual({
      imported: compiled('mirage_rs'),
      digest: 'd41d8cd98f00b204e9800998ecf8427e',
      seen: [...compiled('mirage_rs'), 'Instance mirage_rs'],
    })
  }, 60_000)

  it('leaves an on-demand module alone until its command runs', async () => {
    const clis = ['ast_grep', 'gh', 'office', 'pdf'].map((name) =>
      source(`../commands/cli/builtin/${name}/index.ts`),
    )
    const report = await observed(`
      for (const cli of [${clis.join(', ')}]) await import(cli)
      report(seen.filter((entry) => !entry.startsWith('Instance ')).sort())
    `)
    expect(report).toEqual(ready.flatMap(compiled).sort())
  }, 60_000)

  // Observe from before static imports until the last reply of each worker.
  function observedWorkers(script: string): Promise<unknown> {
    const preload = `${PROBE}
      import { parentPort } from 'node:worker_threads'
      const post = parentPort.postMessage.bind(parentPort)
      parentPort.postMessage = (message, ...rest) => post({ ...message, images: seen }, ...rest)
    `
    return observed(`
      import threads from 'node:worker_threads'
      import { syncBuiltinESMExports } from 'node:module'
      const replies = []
      threads.Worker = class extends threads.Worker {
        constructor(url, options) {
          if (options.eval) { super(url, options); return }
          super(url, { ...options, execArgv: [...options.execArgv,
            '--import', ${JSON.stringify(`data:text/javascript,${encodeURIComponent(preload)}`)}] })
          const index = replies.push(null) - 1
          this.on('message', reply => { replies[index] = reply.images })
        }
      }
      syncBuiltinESMExports()
      ${script}
    `)
  }

  it('reuses defaults in all three source launchers', async () => {
    const report = await observedWorkers(`
      await import(${source('./stream.ts')})
      await import(${source('./shell.ts')})
      const { WasmExecution } = await import(${source('../runtime/wasm/execution.ts')})
      const { PyodideWorkerClient } = await import(${source('../runtime/python/pyodide/client.ts')})
      const { Worker } = await import(${source('../concurrency/worker.ts')})
      const port = await new WasmExecution().ready()
      port.terminate()
      const client = await PyodideWorkerClient.create()
      if (client instanceof Error) throw client
      client.close()
      const diff = new Worker()
      try {
        await diff.call('diffDispatch', [{ kind: 'close' }])
      } finally {
        await diff.close()
      }
      report(replies)
    `)
    expect(report).toEqual([[], [], []])
  }, 60_000)

  // CI builds core before testing. A source-only run may have just the generated adapters.
  it.skipIf(!existsSync(new URL('../../dist/index.js', import.meta.url)))(
    'runs the first guest and diff requests without reacquiring packaged defaults',
    async () => {
      const entry = (path: string): string => source(`../../dist/${path}.js`)
      const report = await observedWorkers(`
      await import(${entry('runtime/engines')})
      const { Workspace, RAMVFS, MountMode, buildRuntime } = await import(${entry('index')})
      const { WasmExecution } = await import(${entry('runtime/wasm/execution')})
      const { WasiFiles } = await import(${entry('runtime/wasm/files')})
      // (module (memory (export "memory") 1) (func (export "_start")))
      const bytes = Buffer.from('0061736d01000000010401600000030201000503010001071302066d656d6f72790200065f737461727400000a040102000b', 'hex')
      const wasi = new WasmExecution(async () => bytes, 'probe')
      const ws = new Workspace({ '/data': new RAMVFS() }, {
        mode: MountMode.EXEC, machines: [buildRuntime('pyodide')]
      })
      try {
        const code = await wasi.run(['probe'], null, [], new WasiFiles(), async () => {}, async () => {})
        const python = await ws.shell('cd /data && python3 -c "print(42)"')
        await ws.vfs.write('/data/a', 'same')
        await ws.vfs.write('/data/b', 'same')
        const diff = await ws.shell('diff /data/a /data/b')
        report({ code, stdout: python.stdoutText, diff: diff.exitCode, replies })
      } finally {
        await wasi.close()
        await ws.close()
      }
    `)
      expect(report).toEqual({ code: 0, stdout: '42\n', diff: 0, replies: [[], [], []] })
    },
    60_000,
  )

  it('falls back per image and forwards only packaged defaults to nested workers', async () => {
    const loader = JSON.stringify(new URL('worker_wasm.js', GENERATED).href)
    const childSource = `
      import { parentPort } from 'node:worker_threads'
      await import(${source('./stream.ts')})
      await import(${source('./shell.ts')})
      const { workerWasm } = await import(${loader})
      parentPort.postMessage({ seen, next: workerWasm('pyodide') })
    `
    const report = await observed(`
      import { Worker } from 'node:worker_threads'
      import { once } from 'node:events'
      const { workerWasm } = await import(${loader})
      const streams = await import(${source('./stream.ts')})
      const initial = workerWasm('server')
      const adopted = new WebAssembly.Module(Uint8Array.of(0,97,115,109,1,0,0,0))
      streams.adoptModule(adopted)
      await import(${source('./shell.ts')})
      const full = workerWasm('server')
      const child = async workerData => {
        const worker = new Worker(new URL(${JSON.stringify(`data:text/javascript,${encodeURIComponent(childSource)}`)}), {
          execArgv: ['--experimental-transform-types', '--disable-warning=ExperimentalWarning',
          '--import', ${JSON.stringify(`data:text/javascript,${encodeURIComponent(PROBE)}`)}], workerData })
        try { return (await once(worker, 'message'))[0] }
        finally { await worker.terminate() }
      }
      const partial = await child(initial)
      const invalid = workerWasm('server')
      invalid.mirageWasm.mirage_rs.imageId = 'another build'
      const wrong = await child(invalid)
      const badType = workerWasm('server')
      badType.mirageWasm.mirage_shell.module = {}
      const unknown = workerWasm('server')
      unknown.mirageWasm.version++
      report({
        adopted: streams.compiledModule() === adopted,
        packaged: full.mirageWasm.mirage_rs.module === initial.mirageWasm.mirage_rs.module,
        partial: partial.seen, nested: (await child(partial.next)).seen, wrong: wrong.seen,
        badType: (await child(badType)).seen,
        unknown: (await child(unknown)).seen.sort(),
        foreign: (await child({ socket: 'only' })).seen.sort(),
      })
    `)
    expect(report).toEqual({
      adopted: true,
      packaged: true,
      partial: compiled('mirage_shell'),
      nested: [],
      wrong: compiled('mirage_rs'),
      badType: compiled('mirage_shell'),
      unknown: ready.flatMap(compiled).sort(),
      foreign: ready.flatMap(compiled).sort(),
    })
  }, 60_000)

  it('runs on a module adopted after the import and before the first use', async () => {
    const report = await observed(`
      import { readFile } from 'node:fs/promises'
      const streams = await import(${source('./stream.ts')})
      const bytes = await readFile(new URL(${JSON.stringify(new URL('mirage_rs.wasm', GENERATED).href)}))
      const adopted = await WebAssembly.compile(bytes)
      streams.adoptModule(adopted)
      report(streams.compiledModule() === adopted)
    `)
    expect(report).toBe(true)
  }, 60_000)
})

describe('the browser loader', () => {
  const loader = new URL('../../dist/generated/mirage_gh.js', import.meta.url).href
  const bytes = new Uint8Array(
    readFileSync(new URL('../../dist/generated/mirage_gh.wasm', import.meta.url)),
  )
  let round = 0
  const load = async (response: Response): Promise<WebAssembly.Module> => {
    vi.stubGlobal('fetch', () => Promise.resolve(response))
    try {
      round += 1
      const loaded = (await import(/* @vite-ignore */ `${loader}?${String(round)}`)) as {
        default: WebAssembly.Module
      }
      return loaded.default
    } finally {
      vi.unstubAllGlobals()
    }
  }

  it('compiles a module served as application/wasm while it downloads', async () => {
    const response = new Response(bytes, { headers: { 'Content-Type': 'application/wasm' } })
    expect(await load(response)).toBeInstanceOf(WebAssembly.Module)
  })

  it('compiles a module served under another type', async () => {
    const response = new Response(bytes, {
      headers: { 'Content-Type': 'application/octet-stream' },
    })
    expect(await load(response)).toBeInstanceOf(WebAssembly.Module)
  })

  it('names the URL and the fix when the answer is not WebAssembly', async () => {
    const response = new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html' } })
    await expect(load(response)).rejects.toThrow(
      /mirage_gh\.wasm answered 200 text\/html, not WebAssembly: .* under pnpm add @struktoai\/mirage-core/,
    )
  })
})
