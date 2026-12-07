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
import { createHash, randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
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
const BULK_PARTS = 8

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

const WRITER = String.raw`
import os
import sys
import time
from pathlib import Path

membership = Path("/proc/self/cgroup").read_text()
if os.fork():
    os._exit(0)
os.setsid()
if os.fork():
    os._exit(0)
for fd in (0, 1, 2):
    os.close(fd)
ready, heartbeat = map(Path, sys.argv[1:])
with heartbeat.open("ab", buffering=0) as writer:
    writer.write(b".")
    temporary = ready.with_suffix(".tmp")
    descendant = Path("/proc/self/cgroup").read_text()
    temporary.write_text(membership + f"{os.getpid()}\n" + descendant)
    temporary.replace(ready)
    while True:
        writer.write(b".")
        time.sleep(0.01)
`

const ENCODE_FIXTURE = `
import io
import runpy
import sys
import tempfile
from pathlib import Path

codec = runpy.run_path(sys.argv[1])
original = Path(sys.argv[2]).read_bytes()
with tempfile.TemporaryDirectory() as temp:
    stage = Path(temp)
    control, headers, end = codec["decode"](io.BytesIO(original), stage)
    packed = io.BytesIO()
    assert codec["encode"](packed, control, headers, stage) == end
    assert packed.getvalue() == original
    sys.stdout.buffer.write(packed.getvalue())
`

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
        if (this.loseBulk) this.writeMs.push(performance.now() - started)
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
        let delivered = false
        return new ReadableStream<Uint8Array>(
          {
            pull: async (controller) => {
              if (interrupt && delivered) {
                await reader.cancel()
                controller.error(new InjectedDrop('download stream interrupted'))
                return
              }
              const result = await reader.read()
              if (result.done) {
                if (this.loseBulk) this.readMs.push(performance.now() - started)
                controller.close()
              } else {
                this.sample()
                if (interrupt) this.downloadPrefix = result.value.byteLength
                delivered = true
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

function encodeFixture(): Uint8Array {
  const python = new URL('../../../../../../python/', import.meta.url)
  return execFileSync(
    'python3',
    [
      '-c',
      ENCODE_FIXTURE,
      fileURLToPath(new URL('mirage/machine/sync/guest.py.txt', python)),
      fileURLToPath(new URL('tests/fixtures/sync_archive/component_utf8_order.msync', python)),
    ],
    { timeout: REQUEST_MS },
  )
}

async function exerciseArchive(
  sandbox: Sandbox,
  helper: GuestHelper,
  provider: LiveProvider,
  fixture: Uint8Array,
) {
  const archive = await helper.upload(chunks(fixture))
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
) {
  const blocks = Array.from({ length: BULK_PARTS }, () => randomBytes(128 * 1024))
  const repeats = SYNC_PART_BYTES / (128 * 1024)
  const expected = createHash('sha256')
  async function* source() {
    for (const block of blocks) {
      for (let i = 0; i < repeats; i++) {
        expected.update(block)
        provider.sample()
        yield Promise.resolve(block)
      }
    }
  }
  provider.loseBulk = true
  const uploadBaseline = process.memoryUsage().arrayBuffers
  let peak = uploadBaseline
  provider.sample = () => {
    peak = Math.max(peak, process.memoryUsage().arrayBuffers)
  }
  const meter = setInterval(provider.sample, 10)
  try {
    const transfer = await helper.upload(source())
    provider.sample()
    const uploadPeak = peak
    expect(transfer.parts).toBe(BULK_PARTS)
    expect(transfer.sha256).toBe(expected.digest('hex'))
    const downloadBaseline = process.memoryUsage().arrayBuffers
    peak = downloadBaseline
    const downloaded = createHash('sha256')
    for await (const part of helper.download(transfer)) {
      provider.sample()
      downloaded.update(part)
    }
    const downloadPeak = peak
    expect(downloaded.digest('hex')).toBe(transfer.sha256)
    expect(provider.uploadPrefix).toBeGreaterThan(0)
    expect(provider.uploadPrefix).toBeLessThan(SYNC_PART_BYTES)
    expect(provider.downloadPrefix).toBeGreaterThan(0)
    expect(provider.downloadPrefix).toBeLessThan(SYNC_PART_BYTES)
    expect(provider.writes).toHaveLength(BULK_PARTS + 1)
    expect(provider.reads).toHaveLength(BULK_PARTS + 1)
    expect(provider.writes[0]).toBe(provider.writes[1])
    expect(provider.reads[0]).toBe(provider.reads[1])
    provider.loseBulk = false
    const abort = new AbortController()
    provider.abortRead = abort
    await expect(transport.download(transfer.id, 0, abort.signal)).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(provider.cancelledReadClosed).toBe(true)
    provider.abortRead = undefined
    await helper.dropTransfer(transfer.id)
    return { uploadBaseline, uploadPeak, downloadBaseline, downloadPeak }
  } finally {
    clearInterval(meter)
    provider.loseBulk = false
  }
}

async function run(sandbox: Sandbox, command: string): Promise<string> {
  return (await sandbox.commands.run(command, { timeoutMs: REQUEST_MS })).stdout
}

async function waitFor(sandbox: Sandbox, predicate: string): Promise<void> {
  await run(sandbox, `until ${predicate}; do sleep 0.05; done`)
}

async function exerciseStrict(
  sandbox: Sandbox,
  helper: GuestHelper,
  freezer: boolean,
  homeFreezer: boolean,
) {
  const group = runCgroup('sync-live', 'writer')
  const membership = `0::${group.slice('/sys/fs/cgroup'.length)}`
  const home = await run(sandbox, 'printf "%s" "$HOME"')
  const admission = `${home}/${SYNC_HOME}/${SYNC_ADMISSION}`
  const ready = `${REPLICA}/ready`
  const heartbeat = `${REPLICA}/heartbeat`
  const program = ['python3', '-c', WRITER, ready, heartbeat]
  const command = (generation: number) => {
    const argv = strictRunArgv('sync-live', 'writer', program, admission, generation)
    expect(argv.slice(STRICT_RUN_PROGRAM_AT)).toEqual(program)
    return argv.map(singleQuote).join(' ')
  }

  expect((await helper.openAdmission(2)).state).toBe('open')
  const stale: unknown = await run(sandbox, command(1)).catch((error: unknown) => error)
  expect(stale).toBeInstanceOf(CommandExitError)
  if (!(stale instanceof CommandExitError)) throw new Error('stale writer was not fenced')
  expect(stale.exitCode).toBe(125)
  expect(stale.stderr).toContain(`${SYNC_FENCED_MARK} writer\n`)
  expect(await sandbox.files.exists(ready)).toBe(false)
  expect(await sandbox.files.exists(heartbeat)).toBe(false)

  await run(sandbox, command(2))
  await waitFor(sandbox, `test -s ${ready}`)
  const [leader, pid, descendant] = (await sandbox.files.read(ready)).trim().split('\n')
  expect(leader).toBe(membership)
  expect(descendant).toBe(membership)
  expect(await run(sandbox, `cat ${group}/cgroup.procs`)).toBe(`${pid ?? ''}\n`)
  let size: number
  try {
    expect((await helper.closeAdmission(2)).state).toBe('closed')
    expect((await helper.state()).group).toEqual({
      populated: true,
      frozen: false,
      blocking: [{ tag: 'sync-live', run: 'writer', pids: [Number(pid)] }],
    })
    if (freezer && !homeFreezer) {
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
    if (!freezer) {
      await expect(helper.freeze()).rejects.toMatchObject({
        constructor: GuestHelperError,
        code: 'freezer_unavailable',
      })
      expect((await helper.state()).group.frozen).toBe(false)
      await run(sandbox, `kill ${String(Number(pid))}`)
      await waitFor(sandbox, `grep -qx 'populated 0' ${CGROUP_HOME}/cgroup.events`)
      return
    }
    expect((await helper.freeze()).frozen).toBe(true)
    size = Number(await run(sandbox, `stat -c %s ${heartbeat}`))
    expect((await helper.state()).group.frozen).toBe(true)
    expect(Number(await run(sandbox, `stat -c %s ${heartbeat}`))).toBe(size)
  } finally {
    if (freezer) expect((await helper.thaw()).frozen).toBe(false)
  }
  await waitFor(sandbox, `test "$(stat -c %s ${heartbeat})" -gt ${String(size)}`)
  await run(sandbox, `kill ${String(Number(pid))}`)
  await waitFor(sandbox, `grep -qx 'populated 0' ${CGROUP_HOME}/cgroup.events`)
  expect((await helper.state()).group.populated).toBe(false)
}

it.skipIf(!process.env.E2B_API_KEY)(
  'syncs through the guest helper and fences sandbox writers across exact-ID lifecycle changes',
  async () => {
    const fixture = encodeFixture()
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
      expect((await helper.openAdmission(1)).state).toBe('open')
      expect((await helper.closeAdmission(1)).state).toBe('closed')

      await exerciseArchive(sandbox, helper, provider, fixture)
      const { uploadBaseline, uploadPeak, downloadBaseline, downloadPeak } = await exerciseBulk(
        helper,
        provider,
        transport,
      )
      console.info(
        `E2B template ${info.templateId}, envd ${info.envdVersion}, ${String(BULK_PARTS * SYNC_PART_BYTES)} transfer bytes, ` +
          `sampled ArrayBuffer bytes upload baseline ${String(uploadBaseline)}, peak ${String(uploadPeak)}; ` +
          `download baseline ${String(downloadBaseline)}, peak ${String(downloadPeak)}`,
      )
      console.info(
        'E2B TypeScript successful 4 MiB SDK write ms:',
        provider.writeMs.map((ms) => ms.toFixed(1)).join(', '),
      )
      console.info(
        'E2B TypeScript successful 4 MiB SDK read ms:',
        provider.readMs.map((ms) => ms.toFixed(1)).join(', '),
      )
      expect(provider.writeMs).toHaveLength(BULK_PARTS)
      expect(provider.readMs).toHaveLength(BULK_PARTS)
      await exerciseStrict(
        sandbox,
        helper,
        probe.cgroup.freezer,
        capabilities.includes('home_freezer_writable=yes'),
      )

      await expect(transport.pause()).rejects.toThrow('lost pause acknowledgment')
      expect((await provider.getInfo(sandbox.sandboxId)).state).toBe('paused')
      expect((await transport.reach()).state).toBe('running')
      expect((await helper.state('main')).roots[0]?.cursor).toBe(43)
      await expect(transport.stop()).rejects.toThrow('lost stop acknowledgment')
      expect((await transport.reach()).state).toBe('destroyed')
    } finally {
      await sandbox.kill({ requestTimeoutMs: REQUEST_MS })
      console.info(`E2B TypeScript sandbox ${sandbox.sandboxId} cleanup complete`)
    }
  },
  270_000,
)
