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

import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  CommandExitError,
  Sandbox,
  SandboxNotFoundError,
  type CommandHandle,
  type CommandRequestOpts,
  type CommandResult,
} from 'e2b'
import { expect, it } from 'vitest'
import { singleQuote } from '../../utils/quote.ts'
import {
  CGROUP_HOME,
  CGROUP_LINE,
  CGROUP_MARK,
  STRICT_RUN_PROGRAM_AT,
  STRICT_RUN_WRAPPER,
  SYNC_ADMISSION,
  SYNC_FENCED_MARK,
  SYNC_HOME,
  SYNC_PART_BYTES,
  SYNC_TRANSFERS,
  runCgroup,
  strictRunArgv,
} from '../constants.ts'
import { GuestHelper, GuestHelperError } from '../sync/guest_helper.ts'
import { E2BSyncTransport, type E2BSyncProvider } from './sync_transport.ts'

const LEASE_MS = 240_000
const REQUEST_MS = 15_000
const INCARNATION = '0'.repeat(32)
const REPLICA = '/tmp/mirage-sync-live/replica'
const FIXTURES = new URL('../../../../../../python/tests/fixtures/', import.meta.url)
const BULK_PART_COUNTS = [2, 10]
const BULK_TAIL = Buffer.from('short final part')

const CAPABILITIES = `
printf 'uid=%s ' "$(id -u)"
if sudo -n true 2>/dev/null; then printf 'sudo=yes '; else printf 'sudo=no '; fi
if test -w ${CGROUP_HOME}/cgroup.freeze; then printf 'home_freezer_writable=yes '; else printf 'home_freezer_writable=no '; fi
group=${CGROUP_HOME}/sync-live-migration
mkdir "$group"
if /bin/sh -c 'printf "%s\n" "$$" >"$1/cgroup.procs" && grep -Fxq "0::\${1#/sys/fs/cgroup}" /proc/$$/cgroup' sh "$group" 2>/dev/null; then
    printf 'direct_migration=yes\n'
else
    printf 'direct_migration=no\n'
fi
rmdir "$group"
`

const WRITER = readFileSync(new URL('sync_double_fork_writer.py', FIXTURES), 'utf8')

type CorpusPart =
  | string
  | { frame: string; count?: number; width?: number }
  | { hex: string }
  | { repeat: string; count: number }

interface CorpusCase {
  name: string
  sha256: string
  parts: CorpusPart[]
}

const CORPUS = JSON.parse(
  readFileSync(new URL('sync_archive/cases.json', FIXTURES), 'utf8'),
) as CorpusCase[]

// Assembles a case of the shared MSYNC1 corpus; python/tests/fixtures/sync_corpus.py
// documents the parts. It only concatenates, and the case's digest pins the bytes.
function corpusArchive(name: string): Buffer {
  const found = CORPUS.find((item) => item.name === name)
  if (found === undefined) throw new Error(`no corpus case ${name}`)
  const out: Buffer[] = []
  for (const part of found.parts) {
    if (typeof part === 'string') out.push(Buffer.from(part, 'utf8'))
    else if ('hex' in part) out.push(Buffer.from(part.hex, 'hex'))
    else if ('repeat' in part) out.push(Buffer.from(part.repeat.repeat(part.count), 'hex'))
    else {
      for (let index = 0; index < (part.count ?? 1); index++) {
        const text =
          part.count === undefined
            ? part.frame
            : part.frame.replace('{index}', String(index).padStart(part.width ?? 0, '0'))
        const raw = Buffer.from(text, 'utf8')
        const length = Buffer.alloc(4)
        length.writeUInt32BE(raw.length)
        out.push(length, raw)
      }
    }
  }
  const packed = Buffer.concat(out)
  if (createHash('sha256').update(packed).digest('hex') !== found.sha256) {
    throw new Error(`corpus case ${name} does not match its digest`)
  }
  return packed
}

class InjectedDrop extends Error {}

type Connection = Awaited<ReturnType<E2BSyncProvider['connect']>>
type RequestOptions = NonNullable<Parameters<E2BSyncProvider['connect']>[1]>
type BackgroundOptions = Parameters<Connection['commands']['run']>[1]

function sdkOptions(options?: RequestOptions): CommandRequestOpts {
  const { signal, requestTimeoutMs = REQUEST_MS } = options ?? {}
  return { requestTimeoutMs, ...(signal === undefined ? {} : { signal }) }
}

class LiveProvider implements E2BSyncProvider {
  readonly SandboxNotFoundError = SandboxNotFoundError
  readonly writes: string[] = []
  readonly reads: string[] = []
  readonly writeMs: number[] = []
  readonly readMs: number[] = []
  readonly requests: string[] = []
  readonly replies: string[] = []
  loseBulk = false
  observeWrite?: (size: number) => void
  loseControl = false
  uploadPrefix = 0
  downloadPrefix = 0
  abortRead: AbortController | undefined
  cancelledReadClosed = false
  sample: () => void = () => undefined

  constructor(private readonly sandboxId: string) {}

  async connect(id: string, options?: RequestOptions): Promise<Connection> {
    expect(id).toBe(this.sandboxId)
    const sandbox = await Sandbox.connect(id, { ...sdkOptions(options), timeoutMs: LEASE_MS })
    return {
      sandboxId: sandbox.sandboxId,
      files: this.wrapFiles(sandbox.files),
      commands: this.wrapCommands(sandbox.commands),
    }
  }

  getInfo(id: string, options?: RequestOptions): ReturnType<typeof Sandbox.getInfo> {
    expect(id).toBe(this.sandboxId)
    return Sandbox.getInfo(id, sdkOptions(options))
  }

  async pause(id: string, options?: RequestOptions): Promise<boolean> {
    expect(id).toBe(this.sandboxId)
    expect(await Sandbox.pause(id, sdkOptions(options))).toBe(true)
    throw new InjectedDrop('lost pause acknowledgment')
  }

  async kill(id: string, options?: RequestOptions): Promise<boolean> {
    expect(id).toBe(this.sandboxId)
    expect(await Sandbox.kill(id, sdkOptions(options))).toBe(true)
    throw new InjectedDrop('lost stop acknowledgment')
  }

  private wrapFiles(files: Sandbox['files']): Connection['files'] {
    return {
      exists: files.exists.bind(files),
      rename: files.rename.bind(files),
      makeDir: files.makeDir.bind(files),
      remove: files.remove.bind(files),
      write: async (path, bytes, options) => {
        this.observeWrite?.(bytes.byteLength)
        if (this.loseBulk && bytes.byteLength === SYNC_PART_BYTES) {
          this.sample()
          this.writes.push(createHash('sha256').update(new Uint8Array(bytes)).digest('hex'))
          if (this.writes.length === 1) {
            const interruptedBody = async function* (provider: LiveProvider) {
              const prefix = new Uint8Array(bytes, 0, bytes.byteLength / 2)
              provider.uploadPrefix = prefix.byteLength
              yield Promise.resolve(prefix)
              throw new InjectedDrop('upload stream interrupted')
            }
            return files.write(path, interruptedBody(this), sdkOptions(options))
          }
        }
        const started = performance.now()
        const result = await files.write(path, bytes, sdkOptions(options))
        this.observeWrite?.(bytes.byteLength)
        if (this.loseBulk && bytes.byteLength === SYNC_PART_BYTES) {
          this.writeMs.push(performance.now() - started)
        }
        return result
      },
      read: async (path, options) => {
        const started = performance.now()
        const stream = await files.read(path, { ...sdkOptions(options), format: 'stream' })
        const abort = this.abortRead
        if (!this.loseBulk && abort === undefined) return stream
        if (this.loseBulk) this.reads.push(path)
        const interrupt = this.loseBulk && this.reads.length === 1
        const reader = stream.getReader()
        let received = 0
        return new ReadableStream<Uint8Array>(
          {
            pull: async (controller) => {
              if (interrupt && received > 0) {
                await reader.cancel()
                controller.error(new InjectedDrop('download stream interrupted'))
                return
              }
              const result = await reader.read()
              if (result.done) {
                if (this.loseBulk && received === SYNC_PART_BYTES) {
                  this.readMs.push(performance.now() - started)
                }
                controller.close()
              } else {
                this.sample()
                if (interrupt) this.downloadPrefix = result.value.byteLength
                received += result.value.byteLength
                controller.enqueue(result.value)
                abort?.abort()
              }
            },
            cancel: async () => {
              try {
                await reader.cancel()
              } finally {
                if (abort?.signal.aborted === true) this.cancelledReadClosed = true
              }
            },
          },
          { highWaterMark: 0 },
        )
      },
    }
  }

  private wrapCommands(commands: Sandbox['commands']): Connection['commands'] {
    const start = async (command: string, options: BackgroundOptions) => {
      let markReplied: () => void = () => undefined
      const replied = new Promise<void>((resolve) => {
        markReplied = resolve
      })
      let reply = ''
      const process = await commands.run(command, {
        ...sdkOptions(options),
        timeoutMs: options.timeoutMs,
        stdin: options.stdin,
        background: true,
        retainOutput: false,
        onStdout: (chunk) => {
          if (!this.loseControl) {
            options.onStdout(chunk)
            return
          }
          reply += chunk
          if (!reply.endsWith('\n')) return
          this.replies.push(reply)
          const line = reply
          reply = ''
          if (this.replies.length === 1) {
            markReplied()
          } else {
            options.onStdout(line)
          }
        },
      })
      const sendStdin = process.sendStdin.bind(process)
      process.sendStdin = async (data, requestOptions) => {
        if (this.loseControl) {
          expect(typeof data).toBe('string')
          this.requests.push(String(data))
        }
        await sendStdin(data, requestOptions)
        if (this.loseControl && this.requests.length === 1) {
          await replied
          throw new InjectedDrop('control reply lost after ACK committed')
        }
      }
      return process
    }
    function run(command: string, options?: RequestOptions): Promise<CommandResult>
    function run(command: string, options: BackgroundOptions): Promise<CommandHandle<undefined>>
    function run(command: string, options?: RequestOptions | BackgroundOptions) {
      if (options !== undefined && 'background' in options) return start(command, options)
      return commands.run(command, sdkOptions(options))
    }
    return { run, list: commands.list.bind(commands), kill: commands.kill.bind(commands) }
  }
}

async function* chunks(data: Uint8Array): AsyncGenerator<Uint8Array> {
  yield Promise.resolve(data)
}

async function exerciseArchive(sandbox: Sandbox, helper: GuestHelper, provider: LiveProvider) {
  const archive = await helper.upload(chunks(corpusArchive('component_utf8_order')))
  const root = await helper.hydrate({
    root: 'main',
    path: REPLICA,
    incarnation: INCARNATION,
    revision: 42,
    archive,
  })
  expect(root.cursor).toBe(42)
  await helper.dropTransfer(archive.id)
  expect(await sandbox.files.exists(`${REPLICA}/a/b`)).toBe(true)
  expect(await sandbox.files.exists(`${REPLICA}/𐀀`)).toBe(true)
  await sandbox.files.write(`${REPLICA}/a/b/message`, 'changed')
  const capture = await helper.capture({
    root: 'main',
    incarnation: INCARNATION,
    epoch: 1,
    attempt: 'live-capture',
    base: 42,
    scratch: { include: [], ignore: [] },
  })
  expect(capture.noop).toBe(false)
  const parts: Uint8Array[] = []
  for await (const part of helper.download(capture.archive)) parts.push(part)
  const packed = Buffer.concat(parts).toString()
  expect(packed).toContain('"path":"a/b/message"')
  expect(packed).toContain('changed')
  provider.loseControl = true
  const ack = await helper.ack({
    root: 'main',
    incarnation: INCARNATION,
    attempt: 'live-capture',
    sha256: capture.archive.sha256,
    revision: 43,
  })
  provider.loseControl = false
  expect(ack).toMatchObject({ cursor: 43, sealed: null })
  expect(provider.requests).toHaveLength(2)
  expect(provider.requests[0]).toBe(provider.requests[1])
  expect(provider.replies).toHaveLength(2)
  expect(provider.replies[0]).toBe(provider.replies[1])
  const home = await run(sandbox, 'printf "%s" "$HOME"')
  expect(
    await sandbox.files.exists(`${home}/${SYNC_HOME}/${SYNC_TRANSFERS}/${capture.archive.id}`),
  ).toBe(false)
}

async function exerciseBulk(
  helper: GuestHelper,
  provider: LiveProvider,
  transport: E2BSyncTransport,
  fullParts: number,
  interrupt: boolean,
) {
  const blocks = Array.from({ length: fullParts }, () => randomBytes(128 * 1024))
  const repeats = SYNC_PART_BYTES / (128 * 1024)
  const expected = createHash('sha256')
  let produced = 0
  const observed: [size: number, produced: number][] = []
  async function* source() {
    for (const block of blocks) {
      for (let i = 0; i < repeats; i++) {
        expected.update(block)
        produced += block.byteLength
        provider.sample()
        yield Promise.resolve(block)
      }
    }
    expected.update(BULK_TAIL)
    produced += BULK_TAIL.byteLength
    yield Promise.resolve(BULK_TAIL)
  }
  const expectedSizes = [
    ...Array.from({ length: fullParts }, () => SYNC_PART_BYTES),
    BULK_TAIL.byteLength,
  ]
  provider.loseBulk = interrupt
  provider.observeWrite = (size) => {
    observed.push([size, produced])
    provider.sample()
  }
  const uploadBaseline = process.memoryUsage().arrayBuffers
  let peak = uploadBaseline
  provider.sample = () => {
    peak = Math.max(peak, process.memoryUsage().arrayBuffers)
  }
  const meter = setInterval(provider.sample, 10)
  try {
    const transfer = await helper.upload(source())
    provider.sample()
    const uploadPeak = peak - uploadBaseline
    expect(transfer.parts).toBe(expectedSizes.length)
    expect(transfer.size).toBe(fullParts * SYNC_PART_BYTES + BULK_TAIL.byteLength)
    expect(transfer.sha256).toBe(expected.digest('hex'))
    let consumed = 0
    const expectedWrites = expectedSizes.flatMap((size) => {
      consumed += size
      return [
        [size, consumed],
        [size, consumed],
      ]
    })
    if (interrupt) expectedWrites.unshift([SYNC_PART_BYTES, SYNC_PART_BYTES])
    expect(observed).toEqual(expectedWrites)

    const downloadBaseline = process.memoryUsage().arrayBuffers
    peak = downloadBaseline
    const downloaded = createHash('sha256')
    const downloadedSizes: number[] = []
    for await (const part of helper.download(transfer)) {
      provider.sample()
      downloadedSizes.push(part.byteLength)
      downloaded.update(part)
    }
    const downloadPeak = peak - downloadBaseline
    expect(downloadedSizes).toEqual(expectedSizes)
    expect(downloaded.digest('hex')).toBe(transfer.sha256)
    console.info(
      `E2B TypeScript ${String(transfer.size)} transfer bytes, ` +
        `peak sampled ArrayBuffer growth upload ${String(uploadPeak)}, download ${String(downloadPeak)} bytes`,
    )
    if (interrupt) {
      expect(provider.uploadPrefix).toBeGreaterThan(0)
      expect(provider.uploadPrefix).toBeLessThan(SYNC_PART_BYTES)
      expect(provider.downloadPrefix).toBeGreaterThan(0)
      expect(provider.downloadPrefix).toBeLessThan(SYNC_PART_BYTES)
      expect(provider.writes).toHaveLength(fullParts + 1)
      expect(provider.reads).toHaveLength(transfer.parts + 1)
      expect(provider.writes[0]).toBe(provider.writes[1])
      expect(provider.reads[0]).toBe(provider.reads[1])
      expect(provider.writeMs).toHaveLength(fullParts)
      expect(provider.readMs).toHaveLength(fullParts)
      provider.loseBulk = false
      const abort = new AbortController()
      provider.abortRead = abort
      await expect(transport.download(transfer.id, 0, abort.signal)).rejects.toMatchObject({
        name: 'AbortError',
      })
      expect(provider.cancelledReadClosed).toBe(true)
    }
    await helper.dropTransfer(transfer.id)
  } finally {
    clearInterval(meter)
    provider.sample = () => undefined
    delete provider.observeWrite
    provider.abortRead = undefined
    provider.loseBulk = false
  }
}

async function run(sandbox: Sandbox, command: string): Promise<string> {
  return (await sandbox.commands.run(command, { timeoutMs: REQUEST_MS })).stdout
}

async function waitFor(sandbox: Sandbox, predicate: string): Promise<void> {
  await run(sandbox, `until ${predicate}; do sleep 0.05; done`)
}

function expectFenced(error: unknown): void {
  expect(error).toBeInstanceOf(CommandExitError)
  if (!(error instanceof CommandExitError)) throw new Error('stale writer was not fenced')
  expect(error.exitCode).toBe(125)
  expect(error.stderr).toContain(`${SYNC_FENCED_MARK} writer\n`)
}

async function exerciseStrict(
  sandbox: Sandbox,
  helper: GuestHelper,
  homeFreezer: boolean,
): Promise<number> {
  const group = runCgroup('sync-live', 'writer')
  const membership = `0::${group.slice('/sys/fs/cgroup'.length)}`
  const home = await run(sandbox, 'printf "%s" "$HOME"')
  const admission = `${home}/${SYNC_HOME}/${SYNC_ADMISSION}`
  const ready = `${REPLICA}/ready`
  const heartbeat = `${REPLICA}/heartbeat`
  const program = ['python3', '-c', WRITER, ready, heartbeat]
  const command = (generation: number, wrapper = STRICT_RUN_WRAPPER) => {
    const argv = strictRunArgv('sync-live', 'writer', program, admission, generation)
    expect(argv.slice(STRICT_RUN_PROGRAM_AT)).toEqual(program)
    expect(argv[2]).toBe(STRICT_RUN_WRAPPER)
    argv[2] = wrapper
    return argv.map(singleQuote).join(' ')
  }

  const expectLaunchFenced = async (line: string, generation: number) => {
    let announce: () => void = () => undefined
    const gate = new Promise<'ready'>((resolve) => {
      announce = () => {
        resolve('ready')
      }
    })
    let output = ''
    const start = await sandbox.commands.run(line, {
      background: true,
      stdin: true,
      timeoutMs: REQUEST_MS * 2,
      requestTimeoutMs: REQUEST_MS,
      onStdout: (chunk) => {
        output += chunk
        if (output === 'ready\n') announce()
      },
    })
    const finished = start.wait()
    expect(await Promise.race([gate, finished])).toBe('ready')
    expect((await helper.closeAdmission(generation)).state).toBe('closed')
    await run(sandbox, `grep -qx 'populated 0' ${CGROUP_HOME}/cgroup.events`)
    await start.sendStdin('go\n', { requestTimeoutMs: REQUEST_MS })
    expectFenced(await finished.catch((error: unknown) => error))
    expect(await sandbox.files.exists(ready)).toBe(false)
    expect(await sandbox.files.exists(heartbeat)).toBe(false)
    expect((await helper.state()).group.populated).toBe(false)
  }

  expect((await helper.openAdmission(2)).state).toBe('open')
  expectFenced(await run(sandbox, command(1)).catch((error: unknown) => error))
  await expectLaunchFenced(`printf 'ready\\n'; IFS= read -r release && exec ${command(2)}`, 2)

  const innerShell = "( /bin/sh -c '"
  const marker = STRICT_RUN_WRAPPER.indexOf(innerShell)
  expect(marker).toBeGreaterThanOrEqual(0)
  expect(marker).toBe(STRICT_RUN_WRAPPER.lastIndexOf(innerShell))
  const at = marker + innerShell.length
  expect(STRICT_RUN_WRAPPER.slice(at).startsWith('fence() {')).toBe(true)
  const latch = 'printf "ready\\n"; IFS= read -r release || exit 1; '
  const latchedWrapper = STRICT_RUN_WRAPPER.slice(0, at) + latch + STRICT_RUN_WRAPPER.slice(at)
  expect(latchedWrapper.slice(0, at) + latchedWrapper.slice(at + latch.length)).toBe(
    STRICT_RUN_WRAPPER,
  )
  expect((await helper.openAdmission(3)).state).toBe('open')
  await expectLaunchFenced(command(3, latchedWrapper), 3)

  expect((await helper.openAdmission(4)).state).toBe('open')
  await run(sandbox, command(4))
  await waitFor(sandbox, `test -s ${ready}`)
  const [leader, pid, descendant] = (await sandbox.files.read(ready)).trim().split('\n')
  expect(leader).toBe(membership)
  expect(descendant).toBe(membership)
  expect(await run(sandbox, `cat ${group}/cgroup.procs`)).toBe(`${pid ?? ''}\n`)
  let size: number
  try {
    expect((await helper.closeAdmission(4)).state).toBe('closed')
    const blocking = [{ tag: 'sync-live', run: 'writer', pids: [Number(pid)] }]
    expect((await helper.state()).group).toEqual({ populated: true, frozen: false, blocking })
    if (!homeFreezer) {
      const tagFreezer = `${group.slice(0, group.lastIndexOf('/'))}/cgroup.freeze`
      const mode = Number((await run(sandbox, `stat -c %a ${tagFreezer}`)).trim())
      const deny = `chmod a-w ${tagFreezer}`
      await run(sandbox, `${deny} || sudo -n ${deny}`)
      try {
        await expect(helper.freeze()).rejects.toMatchObject({
          constructor: GuestHelperError,
          code: 'freezer_unavailable',
        })
        expect((await helper.state()).group.frozen).toBe(false)
        console.info('E2B TypeScript denied tag freezer: freezer_unavailable')
      } finally {
        const restore = `chmod ${String(mode)} ${tagFreezer}`
        await run(sandbox, `${restore} || sudo -n ${restore}`)
      }
    }
    const cursor = (await helper.state('main')).roots[0]?.cursor
    if (cursor !== 43) throw new Error(`expected cursor 43, got ${String(cursor)}`)
    const fixture = corpusArchive('apply_replacements')
    // The cursor fields keep their width, so only the end digest changes.
    const controlStart = Buffer.byteLength('MSYNC1\n')
    const controlEnd = controlStart + 4 + fixture.readUInt32BE(controlStart)
    const end = fixture.lastIndexOf('{"bytes":')
    const oldDigest = createHash('sha256')
      .update(fixture.subarray(0, end - 4))
      .digest('hex')
    const trailer = fixture.subarray(end - 4).toString('latin1')
    expect(trailer).toContain(oldDigest)
    const control = fixture.subarray(0, controlEnd).toString('latin1')
    expect(control).toContain('"base":41,')
    expect(control).toContain('"target":42,')
    const rebased = control
      .replace('"base":41,', `"base":${String(cursor)},`)
      .replace('"target":42,', `"target":${String(cursor + 1)},`)
    expect(rebased.length).toBe(controlEnd)
    const body = Buffer.concat([
      Buffer.from(rebased, 'latin1'),
      fixture.subarray(controlEnd, end - 4),
    ])
    const digest = createHash('sha256').update(body).digest('hex')
    const patch = Buffer.concat([body, Buffer.from(trailer.replace(oldDigest, digest), 'latin1')])
    const archive = await helper.upload(chunks(patch))
    expect((await helper.freeze()).frozen).toBe(true)
    const frozenBytes = await sandbox.files.read(heartbeat, { format: 'bytes' })
    size = frozenBytes.byteLength
    expect(size).toBeGreaterThan(0)
    try {
      await expect(
        helper.apply({
          root: 'main',
          incarnation: INCARNATION,
          base: cursor,
          revision: cursor + 1,
          archive,
        }),
      ).rejects.toMatchObject({ constructor: GuestHelperError, detail: { code: 'busy', blocking } })
    } finally {
      await helper.dropTransfer(archive.id)
    }
    expect((await helper.state('main')).roots[0]?.cursor).toBe(43)
    expect(await sandbox.files.read(`${REPLICA}/a/b/message`)).toBe('changed')
    expect(await sandbox.files.exists(`${REPLICA}/a-/sub/body`)).toBe(false)

    const capture = await helper.capture({
      root: 'main',
      incarnation: INCARNATION,
      epoch: 2,
      attempt: 'frozen-writer',
      base: 43,
      scratch: { include: [], ignore: [] },
    })
    expect(capture.noop).toBe(false)
    const parts: Uint8Array[] = []
    for await (const part of helper.download(capture.archive)) parts.push(part)
    const packed = Buffer.concat(parts)
    const sha256 = createHash('sha256').update(frozenBytes).digest('hex')
    const headerEnd = Buffer.from(
      `"path":"heartbeat","sha256":"${sha256}","size":${String(size)},"type":"file"}`,
    )
    const header = packed.indexOf(headerEnd)
    expect(header).toBeGreaterThanOrEqual(0)
    const offset = header + headerEnd.byteLength
    expect(packed.subarray(offset, offset + size)).toEqual(Buffer.from(frozenBytes))
    expect((await helper.state()).group.frozen).toBe(true)
    expect(await sandbox.files.read(heartbeat, { format: 'bytes' })).toEqual(frozenBytes)
    const ack = await helper.ack({
      root: 'main',
      incarnation: INCARNATION,
      attempt: 'frozen-writer',
      sha256: capture.archive.sha256,
      revision: 44,
    })
    expect(ack).toMatchObject({ cursor: 44, sealed: null })
    expect((await helper.state()).group.frozen).toBe(true)
    expect(await sandbox.files.read(heartbeat, { format: 'bytes' })).toEqual(frozenBytes)
  } finally {
    expect((await helper.thaw()).frozen).toBe(false)
  }
  await waitFor(sandbox, `test "$(stat -c %s ${heartbeat})" -gt ${String(size)}`)
  await run(sandbox, `kill ${String(Number(pid))}`)
  await waitFor(sandbox, `grep -qx 'populated 0' ${CGROUP_HOME}/cgroup.events`)
  expect((await helper.state()).group.populated).toBe(false)
  return 44
}

it('assembles every shared corpus case to its digest', () => {
  expect(CORPUS).toHaveLength(52)
  for (const { name } of CORPUS) corpusArchive(name)
})

it.skipIf(!process.env.E2B_API_KEY)(
  'syncs through the guest helper and fences sandbox writers across exact-ID lifecycle changes',
  async () => {
    const sandbox = await Sandbox.create({
      timeoutMs: LEASE_MS,
      requestTimeoutMs: REQUEST_MS,
      metadata: { mirage_sync_gate: process.env.MIRAGE_SYNC_GATE_RUN ?? 'transport-typescript' },
    })
    try {
      console.info(`E2B TypeScript sandbox ${sandbox.sandboxId}`)
      const info = await sandbox.getInfo()
      expect((await run(sandbox, CGROUP_LINE)).trim()).toBe(CGROUP_MARK)
      const provider = new LiveProvider(sandbox.sandboxId)
      const transport = new E2BSyncTransport(sandbox.sandboxId, provider)
      const helper = new GuestHelper(transport)
      expect((await transport.reach()).state).toBe('running')
      const probe = await helper.probe()
      console.info('E2B TypeScript cgroup probe', probe.cgroup)
      expect(probe.cgroup.v2).toBe(true)
      const capabilities = (await run(sandbox, CAPABILITIES)).trim()
      console.info(capabilities)
      expect(probe.cgroup.freezer).toBe(true)
      expect((await helper.openAdmission(1)).state).toBe('open')
      expect((await helper.closeAdmission(1)).state).toBe('closed')

      await exerciseArchive(sandbox, helper, provider)
      console.info(`E2B template ${info.templateId}, envd ${info.envdVersion}`)
      for (const fullParts of BULK_PART_COUNTS) {
        await exerciseBulk(
          helper,
          provider,
          transport,
          fullParts,
          fullParts === Math.max(...BULK_PART_COUNTS),
        )
      }
      console.info(
        'E2B TypeScript successful 4 MiB SDK write ms:',
        provider.writeMs.map((ms) => ms.toFixed(1)).join(', '),
      )
      console.info(
        'E2B TypeScript successful 4 MiB SDK read ms:',
        provider.readMs.map((ms) => ms.toFixed(1)).join(', '),
      )
      const cursor = await exerciseStrict(
        sandbox,
        helper,
        capabilities.includes('home_freezer_writable=yes'),
      )

      await expect(transport.pause()).rejects.toThrow('lost pause acknowledgment')
      expect((await provider.getInfo(sandbox.sandboxId)).state).toBe('paused')
      expect((await transport.reach()).state).toBe('running')
      expect((await helper.state('main')).roots[0]?.cursor).toBe(cursor)
      await expect(transport.stop()).rejects.toThrow('lost stop acknowledgment')
      expect((await transport.reach()).state).toBe('destroyed')
    } finally {
      await sandbox.kill({ requestTimeoutMs: REQUEST_MS })
      console.info(`E2B TypeScript sandbox ${sandbox.sandboxId} cleanup complete`)
    }
  },
  270_000,
)
