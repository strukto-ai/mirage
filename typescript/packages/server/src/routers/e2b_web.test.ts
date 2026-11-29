import { MountMode } from '@struktoai/mirage-core/types'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { Workspace } from '@struktoai/mirage-core/workspace/workspace/workspace'
import { afterEach, expect, it } from 'vitest'
import { HttpError } from '../errors.ts'
import {
  checkSandboxAccess,
  type CommandEnd,
  type DataHooks,
  type EndCommand,
  type FileOperation,
  dataRoutes,
  type LifecycleBackend,
  lifecycleRoutes,
  Sandbox,
  type SandboxRecord,
} from './e2b.ts'

const ORIGIN = 'http://sandbox.test'
const CONNECT_JSON = 'application/connect+json'

class FakeBackend implements LifecycleBackend {
  readonly records = new Map<string, SandboxRecord>()
  readonly workspaces = new Map<string, Workspace>()
  readonly sandboxes = new Map<string, Sandbox>()

  get(sandboxId: string): Promise<SandboxRecord | null> {
    return Promise.resolve(this.records.get(sandboxId) ?? null)
  }

  put(record: SandboxRecord): Promise<void> {
    this.records.set(record.sandboxId, record)
    return Promise.resolve()
  }

  setExpiry(
    sandboxId: string,
    expiresAtMs: number,
    onlyExtend: boolean,
  ): Promise<SandboxRecord | null> {
    const record = this.records.get(sandboxId)
    if (record === undefined || record.expiresAtMs <= performance.timeOrigin + performance.now()) {
      return Promise.resolve(null)
    }
    const updated = {
      ...record,
      expiresAtMs: onlyExtend ? Math.max(record.expiresAtMs, expiresAtMs) : expiresAtMs,
    }
    this.records.set(sandboxId, updated)
    return Promise.resolve(updated)
  }

  delete(sandboxId: string): Promise<void> {
    this.records.delete(sandboxId)
    return Promise.resolve()
  }

  start(): Promise<string> {
    const workspaceId = `workspace-${String(this.workspaces.size + 1)}`
    this.workspaces.set(
      workspaceId,
      new Workspace({ '/home/user': new RAMVFS() }, { mode: MountMode.WRITE }),
    )
    return Promise.resolve(workspaceId)
  }

  async stop(workspaceId: string): Promise<void> {
    await this.sandboxes.get(workspaceId)?.stop()
    this.sandboxes.delete(workspaceId)
    await this.workspaces.get(workspaceId)?.close()
    this.workspaces.delete(workspaceId)
  }

  /** The sandbox `record` runs in, built on its first data request as a host does. */
  sandboxOf(record: SandboxRecord): Sandbox | undefined {
    const held = this.sandboxes.get(record.workspaceId)
    if (held !== undefined) return held
    const workspace = this.workspaces.get(record.workspaceId)
    if (workspace === undefined) return undefined
    const sandbox = new Sandbox(workspace, record.envVars)
    this.sandboxes.set(record.workspaceId, sandbox)
    return sandbox
  }
}

const stores: FakeBackend[] = []

afterEach(async () => {
  for (const store of stores.splice(0)) {
    await Promise.all([...store.workspaces.values()].map((ws) => ws.close()))
  }
})

/** Serve one data request as a host would: look the record up, check it, then run it. */
async function serve(store: FakeBackend, request: Request, hooks?: DataHooks): Promise<Response> {
  const record = await store.get(request.headers.get('e2b-sandbox-id') ?? '')
  const refused = checkSandboxAccess(request, record)
  if (refused !== null) return refused
  const sandbox = record === null ? undefined : store.sandboxOf(record)
  if (sandbox === undefined) throw new Error('access check let a gone sandbox through')
  return dataRoutes(request, sandbox, hooks)
}

function sandboxHeaders(lease: { sandboxID: string; envdAccessToken: string }) {
  return {
    'e2b-sandbox-id': lease.sandboxID,
    'e2b-sandbox-port': '49983',
    'x-access-token': lease.envdAccessToken,
  }
}

function startFrame(line: string, stdin = false): Uint8Array<ArrayBuffer> {
  const payload = new TextEncoder().encode(
    JSON.stringify({ process: { cmd: '/bin/bash', args: ['-l', '-c', line] }, stdin }),
  )
  const frame = new Uint8Array(5 + payload.byteLength)
  new DataView(frame.buffer).setUint32(1, payload.byteLength)
  frame.set(payload, 5)
  return frame
}

interface Frame {
  flags: number
  payload: {
    event?: { start?: { pid: number }; data?: { stdout?: string }; end?: { exitCode: number } }
    error?: { code: string }
  }
}

function framesOf(body: Uint8Array): Frame[] {
  const frames: Frame[] = []
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength)
  for (let offset = 0; offset < body.byteLength;) {
    const end = offset + 5 + view.getUint32(offset + 1)
    frames.push({
      flags: view.getUint8(offset),
      payload: JSON.parse(
        new TextDecoder().decode(body.subarray(offset + 5, end)),
      ) as Frame['payload'],
    })
    offset = end
  }
  return frames
}

it('serves create, a command, a stat and health through web requests only', async () => {
  const store = new FakeBackend()
  stores.push(store)
  const lifecycle = lifecycleRoutes(store)

  const created = await lifecycle(
    new Request(`${ORIGIN}/v2/sandboxes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ timeout: 60, envVars: { GREETING: 'hello' } }),
    }),
    'alice',
  )
  expect(created.status).toBe(201)
  const sandbox = (await created.json()) as { sandboxID: string; envdAccessToken: string }
  expect(store.records.get(sandbox.sandboxID)?.owner).toBe('alice')
  const headers = sandboxHeaders(sandbox)

  const health = await serve(store, new Request(`${ORIGIN}/health`, { headers }))
  expect(health.status).toBe(204)

  const command = await serve(
    store,
    new Request(`${ORIGIN}/process.Process/Start`, {
      method: 'POST',
      headers: { ...headers, 'content-type': CONNECT_JSON },
      body: startFrame('printf %s "$GREETING" > greeting.txt && cat greeting.txt'),
    }),
  )
  expect(command.status).toBe(200)
  expect(command.headers.get('content-type')).toBe(CONNECT_JSON)
  const frames = framesOf(new Uint8Array(await command.arrayBuffer()))
  const stdout = frames
    .map((frame) => frame.payload.event?.data?.stdout)
    .filter((chunk) => chunk !== undefined)
    .map((chunk) => atob(chunk))
    .join('')
  expect(stdout).toBe('hello')
  expect(frames.at(-2)?.payload.event?.end?.exitCode).toBe(0)
  expect(frames.at(-1)).toEqual({ flags: 2, payload: {} })

  const stat = await serve(
    store,
    new Request(`${ORIGIN}/filesystem.Filesystem/Stat`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'greeting.txt' }),
    }),
  )
  expect(stat.status).toBe(200)
  expect(await stat.json()).toMatchObject({
    entry: { name: 'greeting.txt', type: 'FILE_TYPE_FILE', path: '/home/user/greeting.txt' },
  })

  const missing = await serve(
    store,
    new Request(`${ORIGIN}/health`, { headers: { ...headers, 'e2b-sandbox-id': 'missing' } }),
  )
  expect(missing.status).toBe(502)

  const forged = await serve(
    store,
    new Request(`${ORIGIN}/filesystem.Filesystem/Stat`, {
      method: 'POST',
      headers: { ...headers, 'x-access-token': 'forged', 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'greeting.txt' }),
    }),
  )
  expect(forged.status).toBe(401)
  expect(await forged.json()).toMatchObject({ code: 'unauthenticated' })

  const raw = await lifecycle(
    new Request(`${ORIGIN}/v2/sandboxes`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: new Uint8Array([1]),
    }),
    'alice',
  )
  expect(raw.status).toBe(400)
  expect(raw.headers.has('connection')).toBe(false)
})

it('cancels a running command and refuses file work once the host stops the sandbox', async () => {
  const store = new FakeBackend()
  stores.push(store)
  const created = await lifecycleRoutes(store)(
    new Request(`${ORIGIN}/v2/sandboxes`, { method: 'POST' }),
    'alice',
  )
  const headers = sandboxHeaders(
    (await created.json()) as { sandboxID: string; envdAccessToken: string },
  )
  const command = await serve(
    store,
    new Request(`${ORIGIN}/process.Process/Start`, {
      method: 'POST',
      headers: { ...headers, 'content-type': CONNECT_JSON },
      body: startFrame('cat', true),
    }),
  )
  expect(command.status).toBe(200)
  const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = command.body?.getReader()
  if (reader === undefined) throw new Error('command answered without a stream')
  const chunks: Uint8Array[] = []
  const first = await reader.read()
  if (first.value !== undefined) chunks.push(first.value)
  expect(framesOf(chunks[0] ?? new Uint8Array()).at(0)?.payload.event?.start).toBeDefined()
  await store.sandboxes.get(headers['e2b-sandbox-id'])?.stop()
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    chunks.push(next.value)
  }
  const body = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0))
  chunks.reduce((at, chunk) => {
    body.set(chunk, at)
    return at + chunk.byteLength
  }, 0)
  expect(framesOf(body).at(-1)).toEqual({
    flags: 2,
    payload: { error: { code: 'canceled', message: 'command canceled' } },
  })

  const stat = await serve(
    store,
    new Request(`${ORIGIN}/filesystem.Filesystem/Stat`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ path: '.' }),
    }),
  )
  expect(stat.status).toBe(401)
  expect(await stat.json()).toMatchObject({ code: 'unauthenticated' })
})

async function hostedSandbox(store: FakeBackend) {
  const created = await lifecycleRoutes(store)(
    new Request(`${ORIGIN}/v2/sandboxes`, { method: 'POST' }),
    'alice',
  )
  return sandboxHeaders((await created.json()) as { sandboxID: string; envdAccessToken: string })
}

function startRequest(headers: Record<string, string>, line: string): Request {
  return new Request(`${ORIGIN}/process.Process/Start`, {
    method: 'POST',
    headers: { ...headers, 'content-type': CONNECT_JSON },
    body: startFrame(line),
  })
}

const QUOTA = new HttpError('rate_limited', 'sandbox quota exhausted')

it('ends a command its hook refuses with that error, before a start frame', async () => {
  const store = new FakeBackend()
  stores.push(store)
  const headers = await hostedSandbox(store)
  const hooks: DataHooks = { command: () => Promise.reject(QUOTA) }
  const command = await serve(store, startRequest(headers, 'echo hi'), hooks)
  expect(command.status).toBe(200)
  expect(framesOf(new Uint8Array(await command.arrayBuffer()))).toEqual([
    { flags: 2, payload: { error: { code: 'resource_exhausted', message: QUOTA.message } } },
  ])
})

it('answers a file call its hook refuses with that error', async () => {
  const store = new FakeBackend()
  stores.push(store)
  const headers = await hostedSandbox(store)
  const hooks: DataHooks = { file: () => Promise.reject(QUOTA) }
  const download = await serve(store, new Request(`${ORIGIN}/files?path=a`, { headers }), hooks)
  expect(download.status).toBe(429)
  expect(await download.json()).toEqual({ code: 429, message: QUOTA.message })
  const stat = await serve(
    store,
    new Request(`${ORIGIN}/filesystem.Filesystem/Stat`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ path: '.' }),
    }),
    hooks,
  )
  expect(stat.status).toBe(429)
  expect(await stat.json()).toEqual({ code: 'resource_exhausted', message: QUOTA.message })
})

/** Hooks that admit every command and record how each ended. */
function endRecorder(): {
  ends: CommandEnd[]
  ended: Promise<void>
  end: EndCommand
  hooks: DataHooks
} {
  const ends: CommandEnd[] = []
  let done = (): void => undefined
  const ended = new Promise<void>((resolve) => {
    done = resolve
  })
  const end: EndCommand = (how) => {
    ends.push(how)
    done()
    return Promise.resolve()
  }
  return { ends, ended, end, hooks: { command: () => Promise.resolve(end) } }
}

async function uploadRequest(
  headers: Record<string, string>,
  path: string,
  text: string,
): Promise<Request> {
  const form = new FormData()
  form.append('file', new Blob([text]), path)
  const encoded = new Response(form)
  return new Request(`${ORIGIN}/files?path=${path}`, {
    method: 'POST',
    headers: { ...headers, 'content-type': encoded.headers.get('content-type') ?? '' },
    body: await encoded.arrayBuffer(),
  })
}

it('runs each command and file operation through its hook until it ends', async () => {
  const store = new FakeBackend()
  stores.push(store)
  const headers = await hostedSandbox(store)
  const seen: string[] = []
  const hooks: DataHooks = {
    command(command) {
      seen.push(`command ${command.line}`)
      return Promise.resolve((end) => {
        seen.push(`ended ${JSON.stringify(end)}`)
        return Promise.resolve()
      })
    },
    async file(operation, _signal, work) {
      seen.push(`file ${JSON.stringify(operation)}`)
      try {
        return await work()
      } finally {
        seen.push('file ended')
      }
    },
  }
  const command = await serve(store, startRequest(headers, 'printf hi > hi.txt'), hooks)
  expect(framesOf(new Uint8Array(await command.arrayBuffer())).at(-2)?.payload.event?.end).toEqual({
    exitCode: 0,
    exited: true,
    status: 'exited',
  })
  expect(seen).toEqual(['command printf hi > hi.txt', 'ended {"kind":"exited","exitCode":0}'])
  const download = await serve(
    store,
    new Request(`${ORIGIN}/files?path=hi.txt`, { headers }),
    hooks,
  )
  expect(seen.at(-1)).toBe('file {"kind":"read","path":"hi.txt"}')
  expect(await download.text()).toBe('hi')
  await tick()
  expect(seen.at(-1)).toBe('file ended')
})

it('answers a command whose end the host refuses with that error, not its exit', async () => {
  const store = new FakeBackend()
  stores.push(store)
  const headers = await hostedSandbox(store)
  const lost = new HttpError('unavailable', 'changes were lost')
  const hooks: DataHooks = { command: () => Promise.resolve(() => Promise.reject(lost)) }
  const command = await serve(store, startRequest(headers, 'printf hi'), hooks)
  const frames = framesOf(new Uint8Array(await command.arrayBuffer()))
  expect(frames.some((frame) => frame.payload.event?.end !== undefined)).toBe(false)
  expect(frames.at(-1)).toEqual({
    flags: 2,
    payload: { error: { code: 'unavailable', message: lost.message } },
  })
})

it('ends the admission of a command once its client leaves', async () => {
  const store = new FakeBackend()
  stores.push(store)
  const headers = await hostedSandbox(store)
  const { ends, ended, hooks } = endRecorder()
  const command = await serve(
    store,
    new Request(`${ORIGIN}/process.Process/Start`, {
      method: 'POST',
      headers: { ...headers, 'content-type': CONNECT_JSON },
      body: startFrame('cat', true),
    }),
    hooks,
  )
  const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = command.body?.getReader()
  if (reader === undefined) throw new Error('command answered without a stream')
  const first = await reader.read()
  expect(framesOf(first.value ?? new Uint8Array()).at(0)?.payload.event?.start).toBeDefined()
  await reader.cancel()
  await ended
  await tick()
  expect(ends).toEqual([{ kind: 'canceled' }])
})

it('ends the admission of a command the sandbox stopped before it started', async () => {
  const store = new FakeBackend()
  stores.push(store)
  const headers = await hostedSandbox(store)
  const { ends, end } = endRecorder()
  const stopping: DataHooks = {
    async command() {
      await Promise.all([...store.sandboxes.values()].map((sandbox) => sandbox.stop()))
      return end
    },
  }
  const command = await serve(store, startRequest(headers, 'printf hi'), stopping)
  expect(framesOf(new Uint8Array(await command.arrayBuffer()))).toEqual([
    { flags: 2, payload: { error: { code: 'canceled', message: 'command canceled' } } },
  ])
  expect(ends).toEqual([{ kind: 'canceled' }])
})

it('reads none of an upload its file hook refuses', async () => {
  const store = new FakeBackend()
  stores.push(store)
  const headers = await hostedSandbox(store)
  const operations: FileOperation[] = []
  const hooks: DataHooks = {
    file(operation) {
      operations.push(operation)
      return Promise.reject(QUOTA)
    },
  }
  const request = await uploadRequest(headers, 'a.txt', 'hello')
  const upload = await serve(store, request, hooks)
  expect(upload.status).toBe(429)
  expect(operations).toEqual([{ kind: 'write', path: 'a.txt' }])
  expect(request.bodyUsed).toBe(false)
})

/** The same upload as `uploadRequest`, its body sent in 16-byte chunks with no length. */
async function streamedUpload(
  headers: Record<string, string>,
  path: string,
  text: string,
): Promise<Request> {
  const whole = await uploadRequest(headers, path, text)
  const bytes = new Uint8Array(await whole.arrayBuffer())
  let at = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.byteLength) {
        controller.close()
        return
      }
      controller.enqueue(bytes.slice(at, at + 16))
      at += 16
    },
  })
  return new Request(whole.url, {
    method: 'POST',
    headers: { ...headers, 'content-type': whole.headers.get('content-type') ?? '' },
    body,
    duplex: 'half',
  } as RequestInit)
}

it('refuses an upload past the host limit as it streams in', async () => {
  const store = new FakeBackend()
  stores.push(store)
  const headers = await hostedSandbox(store)
  const hooks: DataHooks = { maxUploadBytes: 400 }
  const small = await serve(store, await streamedUpload(headers, 'a.txt', 'hi'), hooks)
  expect(small.status).toBe(200)
  const large = await serve(store, await streamedUpload(headers, 'b.txt', 'x'.repeat(500)), hooks)
  expect(large.status).toBe(413)
})

it('keeps the server cap for an upload limit that is not a size', async () => {
  const store = new FakeBackend()
  stores.push(store)
  const headers = await hostedSandbox(store)
  for (const maxUploadBytes of [Number.NaN, -1]) {
    const upload = await serve(store, await uploadRequest(headers, 'a.txt', 'hi'), {
      maxUploadBytes,
    })
    expect(upload.status).toBe(200)
  }
})

/** Read the rest of a command's stream into frames, after the chunks already read. */
async function framesFrom(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  read: Uint8Array[] = [],
): Promise<Frame[]> {
  const chunks = [...read]
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    chunks.push(next.value)
  }
  const body = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0))
  chunks.reduce((at, chunk) => {
    body.set(chunk, at)
    return at + chunk.byteLength
  }, 0)
  return framesOf(body)
}

function stdinCommand(
  headers: Record<string, string>,
  extra: Record<string, string> = {},
  line = 'cat',
) {
  return new Request(`${ORIGIN}/process.Process/Start`, {
    method: 'POST',
    headers: { ...headers, ...extra, 'content-type': CONNECT_JSON },
    body: startFrame(line, true),
  })
}

async function startedReader(
  response: Response,
): Promise<[ReadableStreamDefaultReader<Uint8Array>, Uint8Array, number]> {
  const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = response.body?.getReader()
  if (reader === undefined) throw new Error('command answered without a stream')
  const first = await reader.read()
  const chunk = first.value ?? new Uint8Array()
  const pid = framesOf(chunk).at(0)?.payload.event?.start?.pid
  if (pid === undefined) throw new Error('command sent no start frame')
  return [reader, chunk, pid]
}

it('ends a command once when its end throws at once', async () => {
  const store = new FakeBackend()
  stores.push(store)
  const headers = await hostedSandbox(store)
  const lost = new HttpError('unavailable', 'changes were lost')
  let calls = 0
  const end: EndCommand = () => {
    calls += 1
    throw lost
  }
  const command = await serve(store, startRequest(headers, 'printf hi'), {
    command: () => Promise.resolve(end),
  })
  expect(framesOf(new Uint8Array(await command.arrayBuffer())).at(-1)).toEqual({
    flags: 2,
    payload: { error: { code: 'unavailable', message: lost.message } },
  })
  expect(calls).toBe(1)
})

it('sends the last frame after an end slower than the stall cutoff', async () => {
  const store = new FakeBackend()
  stores.push(store)
  const headers = await hostedSandbox(store)
  const ends: CommandEnd[] = []
  const end: EndCommand = async (how) => {
    await new Promise((resolve) => setTimeout(resolve, 400))
    ends.push(how)
  }
  const command = await serve(store, stdinCommand(headers), { command: () => Promise.resolve(end) })
  const [reader, first] = await startedReader(command)
  await Promise.all([...store.sandboxes.values()].map((sandbox) => sandbox.stop()))
  expect((await framesFrom(reader, [first])).at(-1)).toEqual({
    flags: 2,
    payload: { error: { code: 'canceled', message: 'command canceled' } },
  })
  expect(ends).toEqual([{ kind: 'canceled' }])
})

it('reports a command that exited before its client stopped reading as exited', async () => {
  const store = new FakeBackend()
  stores.push(store)
  const headers = await hostedSandbox(store)
  const { ends, ended, hooks } = endRecorder()
  const command = await serve(store, startRequest(headers, 'printf hi'), hooks)
  const [reader] = await startedReader(command)
  const sandbox = [...store.sandboxes.values()][0]
  while (sandbox !== undefined && sandbox.processes.size > 0) await tick()
  await reader.cancel()
  await ended
  expect(ends).toEqual([{ kind: 'exited', exitCode: 0 }])
})

it('ends a command past its deadline as a deadline', async () => {
  const store = new FakeBackend()
  stores.push(store)
  const headers = await hostedSandbox(store)
  const { ends, hooks } = endRecorder()
  const command = await serve(store, stdinCommand(headers, { 'connect-timeout-ms': '200' }), hooks)
  expect(framesOf(new Uint8Array(await command.arrayBuffer())).at(-1)).toEqual({
    flags: 2,
    payload: { error: { code: 'deadline_exceeded', message: expect.any(String) as string } },
  })
  expect(ends).toEqual([{ kind: 'deadline' }])
})

it('aborts the admission signal at the deadline while the host ends the command', async () => {
  const store = new FakeBackend()
  stores.push(store)
  const headers = await hostedSandbox(store)
  let abortedDuringEnd = false
  const hooks: DataHooks = {
    command(_command, signal) {
      return Promise.resolve(async () => {
        abortedDuringEnd = await new Promise<boolean>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              resolve(true)
            },
            { once: true },
          )
          setTimeout(() => {
            resolve(false)
          }, 2000)
        })
      })
    },
  }
  const command = await serve(
    store,
    new Request(`${ORIGIN}/process.Process/Start`, {
      method: 'POST',
      headers: { ...headers, 'connect-timeout-ms': '300', 'content-type': CONNECT_JSON },
      body: startFrame('printf hi'),
    }),
    hooks,
  )
  expect(framesOf(new Uint8Array(await command.arrayBuffer())).at(-2)?.payload.event?.end).toEqual({
    exitCode: 0,
    exited: true,
    status: 'exited',
  })
  expect(abortedDuringEnd).toBe(true)
})

it("aborts a file hook's signal once its operation is done", async () => {
  const store = new FakeBackend()
  stores.push(store)
  const headers = await hostedSandbox(store)
  const signals: AbortSignal[] = []
  const hooks: DataHooks = {
    file(_operation, signal, work) {
      signals.push(signal)
      return work()
    },
  }
  const upload = await serve(store, await uploadRequest(headers, 'a.txt', 'hi'), hooks)
  expect(upload.status).toBe(200)
  const download = await serve(store, new Request(`${ORIGIN}/files?path=a.txt`, { headers }), hooks)
  expect(await download.text()).toBe('hi')
  await tick()
  expect(signals.map((signal) => signal.aborted)).toEqual([true, true])
})

it('ends a command killed before its client left as killed', async () => {
  const store = new FakeBackend()
  stores.push(store)
  const headers = await hostedSandbox(store)
  const { ends, ended, hooks } = endRecorder()
  const command = await serve(store, stdinCommand(headers, {}, 'printf hi; cat'), hooks)
  const [reader, , pid] = await startedReader(command)
  await new Promise((resolve) => setTimeout(resolve, 50))
  const kill = await serve(
    store,
    new Request(`${ORIGIN}/process.Process/SendSignal`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ process: { pid }, signal: 9 }),
    }),
  )
  expect(kill.status).toBe(200)
  await reader.cancel()
  await ended
  expect(ends).toEqual([{ kind: 'killed' }])
})

it('ends a killed command as killed', async () => {
  const store = new FakeBackend()
  stores.push(store)
  const headers = await hostedSandbox(store)
  const { ends, hooks } = endRecorder()
  const command = await serve(store, stdinCommand(headers), hooks)
  const [reader, first, pid] = await startedReader(command)
  const kill = await serve(
    store,
    new Request(`${ORIGIN}/process.Process/SendSignal`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ process: { pid }, signal: 9 }),
    }),
  )
  expect(kill.status).toBe(200)
  expect((await framesFrom(reader, [first])).at(-2)?.payload.event?.end).toEqual({
    exitCode: 137,
    exited: true,
    status: 'signal: killed',
  })
  expect(ends).toEqual([{ kind: 'killed' }])
})

it('ends a command killed just before its client left as killed', async () => {
  const store = new FakeBackend()
  stores.push(store)
  const headers = await hostedSandbox(store)
  const { ends, ended, hooks } = endRecorder()
  const command = await serve(store, stdinCommand(headers), hooks)
  const [reader, , pid] = await startedReader(command)
  await tick()
  const process = [...store.sandboxes.values()][0]?.processes.get(pid)
  if (process === undefined) throw new Error('command is not running')
  // What the kill route does, with the client leaving before the command sees it.
  process.killed = true
  process.execution.cancel()
  void reader.cancel()
  await ended
  expect(ends).toEqual([{ kind: 'killed' }])
})

it('keeps the last frame when an end gives up on its aborted signal', async () => {
  const store = new FakeBackend()
  stores.push(store)
  const headers = await hostedSandbox(store)
  const hooks: DataHooks = {
    command(_command, signal) {
      return Promise.resolve(() => {
        signal.throwIfAborted()
        return Promise.resolve()
      })
    },
  }
  const command = await serve(store, stdinCommand(headers), hooks)
  const [reader, first] = await startedReader(command)
  await Promise.all([...store.sandboxes.values()].map((sandbox) => sandbox.stop()))
  expect((await framesFrom(reader, [first])).at(-1)).toEqual({
    flags: 2,
    payload: { error: { code: 'canceled', message: 'command canceled' } },
  })
})

it("aborts a file hook's signal when the hook throws at once", async () => {
  const store = new FakeBackend()
  stores.push(store)
  const headers = await hostedSandbox(store)
  const signals: AbortSignal[] = []
  const hooks: DataHooks = {
    file(_operation, signal) {
      signals.push(signal)
      throw QUOTA
    },
  }
  const download = await serve(store, new Request(`${ORIGIN}/files?path=a`, { headers }), hooks)
  expect(download.status).toBe(429)
  expect(signals.map((signal) => signal.aborted)).toEqual([true])
})

function gate(): [Promise<undefined>, () => void] {
  let release = (): void => undefined
  const released = new Promise<undefined>((resolve) => {
    release = () => {
      resolve(undefined)
    }
  })
  return [released, release]
}

/** A backend whose next reads, or next stop, answer only once released, as slow storage would. */
class SlowBackend extends FakeBackend {
  private readonly held: Promise<undefined>[] = []
  private stopping: Promise<undefined> | null = null

  holdReads(count: number): () => void {
    const [released, release] = gate()
    for (let i = 0; i < count; i++) this.held.push(released)
    return release
  }

  holdStop(): () => void {
    const [released, release] = gate()
    this.stopping = released
    return release
  }

  override async get(sandboxId: string): Promise<SandboxRecord | null> {
    const record = await super.get(sandboxId)
    const hold = this.held.shift()
    if (hold !== undefined) await hold
    return record
  }

  override async stop(workspaceId: string): Promise<void> {
    if (this.stopping !== null) await this.stopping
    await super.stop(workspaceId)
  }
}

async function createdSandbox(store: FakeBackend): Promise<string> {
  const created = await lifecycleRoutes(store)(
    new Request(`${ORIGIN}/v2/sandboxes`, { method: 'POST' }),
    'alice',
  )
  return ((await created.json()) as { sandboxID: string }).sandboxID
}

function connect(store: FakeBackend, id: string, timeout: number): Promise<Response> {
  return lifecycleRoutes(store)(
    new Request(`${ORIGIN}/v2/sandboxes/${id}/connect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ timeout }),
    }),
    'alice',
  )
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

it('keeps the longer timeout when two reconnects interleave', async () => {
  const store = new SlowBackend()
  stores.push(store)
  const id = await createdSandbox(store)
  const release = store.holdReads(2)
  const longer = connect(store, id, 600)
  const shorter = connect(store, id, 60)
  await tick()
  release()
  expect((await longer).status).toBe(200)
  expect((await shorter).status).toBe(200)
  expect(store.records.get(id)?.expiresAtMs).toBeGreaterThan(Date.now() + 500_000)
})

it('answers 404 and keeps no record for a reconnect that read before a kill', async () => {
  const store = new SlowBackend()
  stores.push(store)
  const id = await createdSandbox(store)
  const release = store.holdReads(1)
  const reconnect = connect(store, id, 600)
  await tick()
  const killed = await lifecycleRoutes(store)(
    new Request(`${ORIGIN}/sandboxes/${id}`, { method: 'DELETE' }),
    'alice',
  )
  expect(killed.status).toBe(204)
  release()
  expect((await reconnect).status).toBe(404)
  expect(store.records.has(id)).toBe(false)
})

it('answers 404 to a reconnect that read before a kill expired the record', async () => {
  const store = new SlowBackend()
  stores.push(store)
  const id = await createdSandbox(store)
  const releaseRead = store.holdReads(1)
  const reconnect = connect(store, id, 600)
  await tick()
  const releaseStop = store.holdStop()
  const killed = lifecycleRoutes(store)(
    new Request(`${ORIGIN}/sandboxes/${id}`, { method: 'DELETE' }),
    'alice',
  )
  await tick()
  releaseRead()
  expect((await reconnect).status).toBe(404)
  expect(store.records.get(id)?.expiresAtMs).toBeLessThan(Date.now() + 500_000)
  releaseStop()
  expect((await killed).status).toBe(204)
  expect(store.records.has(id)).toBe(false)
})
