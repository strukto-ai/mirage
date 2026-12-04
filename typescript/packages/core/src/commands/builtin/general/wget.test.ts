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

import { MountMode, PathSpec } from '../../../types.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IOResult, materialize, type ByteSource } from '../../../io/types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { GENERAL_WGET } from './wget.ts'
import { enoent } from '../../../errors/fs.ts'
import { Files } from '../../../workspace/files.ts'
import type { DispatchFn } from '../../../runtime/types.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

function mockFetch(respBody: string, status = 200): void {
  globalThis.fetch = vi.fn(() =>
    Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      statusText: 'OK',
      arrayBuffer: () => Promise.resolve(ENC.encode(respBody).buffer),
      body: new Response(respBody).body,
      headers: new Headers(),
    } as unknown as Response),
  ) as typeof fetch
}

async function runWget(
  texts: string[],
  flags: Record<string, string | boolean | number | string[]> = {},
  refuse?: Error,
): Promise<{
  out: string
  err: string
  exitCode: number
  writes: Record<string, Uint8Array | AsyncIterable<Uint8Array>>
}> {
  const vfs = new RAMVFS()
  const cmd = GENERAL_WGET[0]
  if (cmd === undefined) throw new Error('wget not registered')
  // What each write sent through the dispatcher, by path.
  const writes: Record<string, Uint8Array> = {}
  const dispatch: DispatchFn = async (_op, path, args) => {
    if (refuse !== undefined) throw refuse
    writes[path.virtual] = await materialize(args?.[0] as ByteSource)
    return [null, new IOResult()]
  }
  const result = await cmd.fn((vfs as { accessor?: unknown }).accessor as never, [], texts, {
    stdin: null,
    flags,
    cwd: PathSpec.fromStrPath('/'),
    vfs: new Files(dispatch, null, null, { logOps: false }),
  })
  if (result === null) return { out: '', err: '', exitCode: -1, writes }
  const [out, ioResult] = result
  const buf =
    out === null
      ? new Uint8Array()
      : out instanceof Uint8Array
        ? out
        : await materialize(out as AsyncIterable<Uint8Array>)
  return {
    out: DEC.decode(buf),
    err: await ioResult.stderrStr(),
    exitCode: ioResult.exitCode,
    writes,
  }
}

describe('wget', () => {
  const original = globalThis.fetch
  beforeEach(() => {
    mockFetch('file-body')
  })
  afterEach(() => {
    globalThis.fetch = original
  })

  // Real wget puts its progress report on stderr and nothing on stdout.
  it('saves URL basename by default and reports on stderr', async () => {
    const r = await runWget(['https://x.test/path/doc.pdf'])
    expect(r.writes['/doc.pdf']).toBeInstanceOf(Uint8Array)
    expect(r.out).toBe('')
    expect(r.err).toContain("'doc.pdf' saved [9/9]")
  })

  it('-O specifies destination', async () => {
    const r = await runWget(['https://x.test/file'], { args_O: '/tmp/dest.bin' })
    const written = r.writes['/tmp/dest.bin']
    expect(written).toBeInstanceOf(Uint8Array)
    if (written instanceof Uint8Array) {
      expect(DEC.decode(written)).toBe('file-body')
    }
  })

  // GNU Wget 1.25.0 names itself, takes anything and asks for the bytes as
  // stored, on every request; Connection is fetch's own.
  it("sends wget's own headers", async () => {
    mockFetch('file-body')
    await runWget(['https://x.test/f'], { args_O: '/tmp/d', q: true })
    const init = vi.mocked(globalThis.fetch).mock.calls[0]?.[1]
    expect(init?.headers).toEqual({
      'User-Agent': 'Wget/1.25.0',
      Accept: '*/*',
      'Accept-Encoding': 'identity',
    })
  })

  it('-q suppresses stdout', async () => {
    const r = await runWget(['https://x.test/a.txt'], { q: true })
    expect(r.out).toBe('')
  })

  it('--spider checks without saving and reports on stderr', async () => {
    const r = await runWget(['https://x.test/exists'], { spider: true })
    expect(Object.keys(r.writes)).toHaveLength(0)
    expect(r.out).toBe('')
    expect(r.err).toBe('Remote file exists.\n')
  })

  it('missing URL is a usage error with exit 1', async () => {
    await expect(runWget([])).rejects.toMatchObject({ exitCode: 1 })
  })

  // Pinned against GNU Wget 1.25.0: any 4xx/5xx is exit 8, and the -O target
  // is still created (empty), because wget truncates it before it learns the
  // response code.
  it('exits 8 on a 404 and still creates an empty destination', async () => {
    mockFetch('not found', 404)
    const r = await runWget(['https://x.test/missing'], { args_O: '/tmp/w.txt' })
    expect(r.exitCode).toBe(8)
    expect(r.err).toContain('ERROR 404:')
    const written = r.writes['/tmp/w.txt']
    expect(written).toBeInstanceOf(Uint8Array)
    if (written instanceof Uint8Array) expect(written.byteLength).toBe(0)
  })

  it('-q keeps exit 8 but silences the message', async () => {
    mockFetch('not found', 404)
    const r = await runWget(['https://x.test/missing'], { args_O: '/tmp/w.txt', q: true })
    expect(r.exitCode).toBe(8)
    expect(r.err).toBe('')
  })

  it('--spider on a 404 exits 8 with the broken-link message', async () => {
    mockFetch('not found', 404)
    const r = await runWget(['https://x.test/missing'], { spider: true })
    expect(r.exitCode).toBe(8)
    expect(r.err).toBe('Remote file does not exist -- broken link!!!\n')
  })

  // GNU Wget 1.25.0: `wget -q -O /nonexistent/out URL` still prints
  // "/nonexistent/out: No such file or directory" and exits 1.
  it.each([false, true])('names a refused -O write with its strerror (-q %s)', async (q) => {
    const r = await runWget(
      ['https://x.test/f'],
      { args_O: '/tmp/nope/w.txt', q },
      enoent('/tmp/nope/w.txt'),
    )
    expect(r.exitCode).toBe(1)
    expect(r.err).toBe('/tmp/nope/w.txt: No such file or directory\n')
  })

  it('lets a write error outside the fs family propagate', async () => {
    await expect(
      runWget(['https://x.test/f'], { args_O: '/tmp/w.txt' }, new TypeError('backend bug')),
    ).rejects.toThrow('backend bug')
  })

  it('reports a refused connection as exit 4', async () => {
    globalThis.fetch = vi.fn(() => Promise.reject(new TypeError('fetch failed'))) as typeof fetch
    const r = await runWget(['http://127.0.0.1:1/x'])
    expect(r.exitCode).toBe(4)
    expect(r.err).toContain('failed: Connection refused.')
  })
})

it('writes -O - to stdout without recording a file write', async () => {
  const original = globalThis.fetch
  try {
    mockFetch('page')
    const result = await runWget(['http://x.test/'], { args_O: '-', q: true })
    expect(result.out).toBe('page')
    expect(result.exitCode).toBe(0)
    expect(result.writes).toEqual({})
    mockFetch('missing', 404)
    const failed = await runWget(['http://x.test/index.html'], { q: true })
    expect(failed.exitCode).toBe(8)
    expect(failed.writes).toEqual({})
  } finally {
    globalThis.fetch = original
  }
})

// Twins of test_wget.py's workspace tests: each line runs in a workspace with
// a RAM mount at /data, and the fetch answers every request alike.
describe('wget in a workspace', () => {
  const original = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = original
  })

  function answering(body: () => BodyInit = () => 'file-body'): number[] {
    const calls: number[] = []
    globalThis.fetch = vi.fn(() => {
      calls.push(calls.length)
      return Promise.resolve(new Response(body(), { status: 200 }))
    }) as typeof fetch
    return calls
  }

  async function shell(line: string): Promise<[string, string, number]> {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell('cd /data')
      const io = await ws.shell(line)
      return [new TextDecoder().decode(io.stdout), new TextDecoder().decode(io.stderr), io.exitCode]
    } finally {
      await ws.close()
    }
  }

  it.each([
    ["wget -O '' http://x.test/f; echo rc=$?", 'No such file or directory\n'],
    [
      'wget --timeout=-1 http://x.test/f; echo rc=$?',
      "wget: --timeout: Negative time period '-1'\n",
    ],
  ])('refuses %s before it connects', async (line, said) => {
    // An empty -O is opened before the request, and a negative timeout is a
    // usage error (GNU Wget 1.25.0).
    const calls = answering()
    const [out, err] = await shell(line)
    expect(err).toBe(said)
    expect(['rc=1\n', 'rc=2\n']).toContain(out)
    expect(calls).toEqual([])
  })

  it.each([
    [new DOMException('aborted', 'AbortError'), 'Connection timed out'],
    [new TypeError('terminated'), 'Connection reset by peer'],
  ])('gives up at the byte a body breaks off at (%s)', async (failure, reason) => {
    // What arrived is saved, and wget says where it gave up, exit 4. A pulled
    // stream, since an errored one drops the chunks it still queues.
    answering(() => {
      let pulls = 0
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1
          if (pulls === 1) controller.enqueue(new TextEncoder().encode('part'))
          else controller.error(failure)
        },
      })
    })
    const [out, err, status] = await shell('wget http://x.test/f; cat f')
    expect([out, status]).toEqual(['part', 0])
    expect(err).toBe(`Read error at byte 4 (${reason}). Giving up.\n`)
  })
})
