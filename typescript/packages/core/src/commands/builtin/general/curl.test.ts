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
import { GENERAL_CURL, responseLines as renderResponseLines } from './curl.ts'
import { enoent } from '../../../errors/fs.ts'
import { Files } from '../../../workspace/files.ts'
import type { DispatchFn } from '../../../runtime/types.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

interface FetchCall {
  url: string
  init?: RequestInit
}

const RESPONSE_HEADERS: [string, string][] = [
  ['Content-Type', 'text/plain'],
  ['Content-Length', '10'],
]

function mockFetch(respBody: string, status = 200): FetchCall[] {
  const calls: FetchCall[] = []
  globalThis.fetch = vi.fn((url: string | URL | Request, init?: RequestInit) => {
    const urlStr = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url
    calls.push({ url: urlStr, ...(init !== undefined ? { init } : {}) })
    return Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      statusText: 'OK',
      arrayBuffer: () => Promise.resolve(ENC.encode(respBody).buffer),
      body: new Response(respBody).body,
      text: () => Promise.resolve(respBody),
      headers: new Headers(RESPONSE_HEADERS),
    } as unknown as Response)
  }) as typeof fetch
  return calls
}

// A 302 to /f and then the final response, as the redirecting server
// hands them to the client one hop at a time.
function mockRedirect(): FetchCall[] {
  const calls: FetchCall[] = []
  const hops = [
    { status: 302, statusText: 'Found', body: '302: Found', headers: [['Location', '/f']] },
    { status: 200, statusText: 'OK', body: 'hello body', headers: RESPONSE_HEADERS },
  ] as const
  globalThis.fetch = vi.fn((url: string | URL | Request, init?: RequestInit) => {
    const urlStr = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url
    calls.push({ url: urlStr, ...(init !== undefined ? { init } : {}) })
    const hop = calls.length > 1 ? hops[1] : hops[0]
    return Promise.resolve({
      ok: hop.status === 200,
      status: hop.status,
      statusText: hop.statusText,
      arrayBuffer: () => Promise.resolve(ENC.encode(hop.body).buffer),
      body: new Response(hop.body).body,
      text: () => Promise.resolve(hop.body),
      headers: new Headers(hop.headers as [string, string][]),
    } as unknown as Response)
  }) as typeof fetch
  return calls
}

// A server that never answers: the fetch settles only when the caller's
// signal aborts it, the way a real stalled connection would.
function mockStall(): void {
  globalThis.fetch = vi.fn(
    (_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'))
        })
      }),
  ) as typeof fetch
}

async function runCurl(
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
  const cmd = GENERAL_CURL[0]
  if (cmd === undefined) throw new Error('curl not registered')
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

describe('curl', () => {
  const original = globalThis.fetch
  beforeEach(() => {
    mockFetch('hello body')
  })
  afterEach(() => {
    globalThis.fetch = original
  })

  it('GET returns body', async () => {
    const r = await runCurl(['https://x.test/hi'])
    expect(r.out).toBe('hello body')
    expect(r.exitCode).toBe(0)
  })

  // Real curl prints nothing on stdout with -o: the body goes to the file and
  // the only stdout-adjacent output is the progress meter, which is on stderr.
  it('-o writes to file and prints nothing on stdout', async () => {
    const r = await runCurl(['https://x.test/file'], { output: '/tmp/out.txt' })
    const written = r.writes['/tmp/out.txt']
    expect(written).toBeInstanceOf(Uint8Array)
    if (written instanceof Uint8Array) {
      expect(DEC.decode(written)).toBe('hello body')
    }
    expect(r.out).toBe('')
  })

  it('-s with -o silences stdout', async () => {
    const r = await runCurl(['https://x.test/x'], { output: '/tmp/o', silent: true })
    expect(r.out).toBe('')
  })

  it('-X POST -d sends body', async () => {
    const calls = mockFetch('ok')
    const r = await runCurl(['https://x.test/p'], { request: 'POST', data: 'payload' })
    expect(r.exitCode).toBe(0)
    expect(calls[0]?.init?.method).toBe('POST')
    expect(new TextDecoder().decode(calls[0]?.init?.body as ArrayBuffer)).toBe('payload')
  })

  it('-H adds headers', async () => {
    const calls = mockFetch('ok')
    await runCurl(['https://x.test/p'], { header: 'X-Auth: token' })
    const headers = calls[0]?.init?.headers as Record<string, string>
    expect(headers['X-Auth']).toBe('token')
  })

  // curl 8.14.1 names itself and takes anything unless the line names
  // either; an empty -A, or a -H with no value, sends neither.
  it("sends curl's own User-Agent and Accept unless the line names them", async () => {
    const calls = mockFetch('ok')
    await runCurl(['https://x.test/p'])
    expect(calls[0]?.init?.headers).toEqual({ 'User-Agent': 'curl/8.14.1', Accept: '*/*' })
    const bare = mockFetch('ok')
    await runCurl(['https://x.test/p'], { user_agent: '' })
    expect(bare[0]?.init?.headers).toEqual({ Accept: '*/*' })
    const none = mockFetch('ok')
    await runCurl(['https://x.test/p'], { header: ['User-Agent:', 'Accept:'] })
    expect(none[0]?.init?.headers).toEqual({})
  })

  it('-A overrides default User-Agent', async () => {
    const calls = mockFetch('ok')
    await runCurl(['https://x.test/p'], { user_agent: 'my-agent/9' })
    const headers = calls[0]?.init?.headers as Record<string, string>
    expect(headers['User-Agent']).toBe('my-agent/9')
  })

  it('-H User-Agent overrides default', async () => {
    const calls = mockFetch('ok')
    await runCurl(['https://x.test/p'], { header: 'User-Agent: from-H/1' })
    const headers = calls[0]?.init?.headers as Record<string, string>
    expect(headers['User-Agent']).toBe('from-H/1')
  })

  it('missing URL is a usage error with exit 2', async () => {
    await expect(runCurl([])).rejects.toMatchObject({ exitCode: 2 })
  })

  // Pinned against curl 8.14.1: an HTTP error status is a successful transfer.
  // The body is printed and the exit code stays 0 unless -f is given.
  it('prints the body and exits 0 on a 404 without -f', async () => {
    mockFetch('not found', 404)
    const r = await runCurl(['https://x.test/missing'])
    expect(r.exitCode).toBe(0)
    expect(r.out).toBe('not found')
  })

  it('writes the error body to -o and exits 0 on a 404 without -f', async () => {
    mockFetch('not found', 404)
    const r = await runCurl(['https://x.test/missing'], { output: '/tmp/e.txt' })
    expect(r.exitCode).toBe(0)
    const written = r.writes['/tmp/e.txt']
    if (written instanceof Uint8Array) expect(DEC.decode(written)).toBe('not found')
  })

  it('-f turns a 404 into exit 22 and writes nothing', async () => {
    mockFetch('not found', 404)
    const r = await runCurl(['https://x.test/missing'], { fail: true, output: '/tmp/e.txt' })
    expect(r.exitCode).toBe(22)
    expect(r.err).toContain('curl: (22) The requested URL returned error: 404')
    expect(Object.keys(r.writes)).toHaveLength(0)
  })

  it('-sf keeps exit 22 but silences the message', async () => {
    mockFetch('not found', 404)
    const r = await runCurl(['https://x.test/missing'], { fail: true, silent: true })
    expect(r.exitCode).toBe(22)
    expect(r.err).toBe('')
  })

  it('-sSf restores the message', async () => {
    mockFetch('not found', 404)
    const r = await runCurl(['https://x.test/missing'], {
      fail: true,
      silent: true,
      show_error: true,
    })
    expect(r.exitCode).toBe(22)
    expect(r.err).toContain('curl: (22)')
  })

  it('reports a refused connection as exit 7', async () => {
    globalThis.fetch = vi.fn(() => Promise.reject(new TypeError('fetch failed'))) as typeof fetch
    const r = await runCurl(['http://127.0.0.1:1/x'])
    expect(r.exitCode).toBe(7)
    expect(r.err).toContain('curl: (7) Failed to connect to 127.0.0.1 port 1')
  })

  it('only follows redirects when -L is given', async () => {
    const calls = mockRedirect()
    const r = await runCurl(['http://x.test/r'])
    expect(calls.map((c) => c.url)).toEqual(['http://x.test/r'])
    expect(r.out).toBe('302: Found')
    const withL = mockRedirect()
    const followed = await runCurl(['http://x.test/r'], { location: true })
    expect(withL.map((c) => c.url)).toEqual(['http://x.test/r', 'http://x.test/f'])
    expect(followed.out).toBe('hello body')
  })
})

// Pinned against curl 8.7.1 / 8.14.1 (byte shapes captured with `cat -ve`
// against a local python http.server). Header names render lowercase in
// both hosts because fetch never exposes the wire casing, and the status
// line always says HTTP/1.1 because fetch cannot observe the version.
const RESPONSE_DUMP = 'HTTP/1.1 200 OK\r\ncontent-length: 10\r\ncontent-type: text/plain\r\n\r\n'
const HOP_DUMP = 'HTTP/1.1 302 Found\r\nlocation: /f\r\n\r\n'

describe('curl option surface (#1065)', () => {
  const original = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = original
  })

  it('long spellings reach the request', async () => {
    const calls = mockFetch('ok')
    await runCurl(['http://x.test/echo'], {
      request: 'PUT',
      header: 'X-Mirage-Test: yes',
      user_agent: 'agent/1',
    })
    expect(calls[0]?.init?.method).toBe('PUT')
    expect(calls[0]?.init?.headers).toEqual({
      'User-Agent': 'agent/1',
      Accept: '*/*',
      'X-Mirage-Test': 'yes',
    })
  })

  it('--max-time turns a stalled transfer into exit 28', async () => {
    mockStall()
    const r = await runCurl(['http://x.test/f'], { max_time: 0.05 })
    expect(r.exitCode).toBe(28)
    expect(r.out).toBe('')
    expect(r.err).toMatch(
      /^curl: \(28\) Operation timed out after \d+ milliseconds with 0 bytes received\n$/,
    )
  })

  it('-s silences the timeout message but keeps exit 28', async () => {
    mockStall()
    const r = await runCurl(['http://x.test/f'], { max_time: 0.05, silent: true })
    expect(r.exitCode).toBe(28)
    expect(r.err).toBe('')
  })

  // curl 8.7.1: `option -m: expected a positive numerical parameter`, exit
  // 2, and -s does not mute an option error.
  it('a negative --max-time is refused before any transfer', async () => {
    const calls = mockFetch('ok')
    await expect(
      runCurl(['http://x.test/f'], { max_time: -1, silent: true }),
    ).rejects.toMatchObject({
      exitCode: 2,
      message: expect.stringMatching(
        /^curl: option --max-time: expected a positive numerical parameter\n/,
      ) as string,
    })
    expect(calls).toHaveLength(0)
  })

  // curl 8.7.1 warns about two methods for one request and exits 2 before
  // any transfer; -s mutes the warning and -S does not bring it back, while
  // the option error -F adds is never muted.
  it("-I with -d is refused with curl's warning", async () => {
    const calls = mockFetch('ok')
    const r = await runCurl(['http://x.test/f'], { head: true, data: 'x' })
    expect(calls).toHaveLength(0)
    expect(r.out).toBe('')
    expect(r.exitCode).toBe(2)
    expect(r.err).toBe(
      'Warning: You can only select one HTTP request method! You asked for both POST \n' +
        'Warning: (-d, --data) and HEAD (-I, --head).\n',
    )
  })

  it('-s mutes the -I with -d warning but keeps exit 2', async () => {
    mockFetch('ok')
    const r = await runCurl(['http://x.test/f'], {
      head: true,
      data: 'x',
      silent: true,
      show_error: true,
    })
    expect(r.exitCode).toBe(2)
    expect(r.err).toBe('')
  })

  it('-I with -F adds an option error that -s never mutes', async () => {
    mockFetch('ok')
    const r = await runCurl(['http://x.test/f'], { head: true, form: 'a=b', silent: true })
    expect(r.exitCode).toBe(2)
    expect(r.err).toBe(
      "curl: option -F: is badly used here\ncurl: try 'curl --help' or 'curl --manual' for more information\n",
    )
  })

  // curl reads zero as "no limit" (curl 8.7.1: `-m 0` completes a transfer
  // that `-m .1` fails with 28), so no deadline reaches the client.
  it('--max-time 0 disables the deadline', async () => {
    vi.useFakeTimers()
    try {
      globalThis.fetch = vi.fn(
        (_url: string | URL | Request, init?: RequestInit) =>
          new Promise<Response>((resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('aborted', 'AbortError'))
            })
            setTimeout(() => {
              resolve({
                ok: true,
                status: 200,
                statusText: 'OK',
                arrayBuffer: () => Promise.resolve(ENC.encode('late').buffer),
                body: new Response('late').body,
                headers: new Headers(RESPONSE_HEADERS),
              } as unknown as Response)
            }, 60_000)
          }),
      ) as typeof fetch
      const pending = runCurl(['http://x.test/f'], { max_time: 0 })
      await vi.advanceTimersByTimeAsync(60_000)
      const r = await pending
      expect(r.exitCode).toBe(0)
      expect(r.out).toBe('late')
    } finally {
      vi.useRealTimers()
    }
  })

  it('-v dumps the request and response headers on stderr', async () => {
    mockFetch('hello body')
    const r = await runCurl(['http://x.test/f?q=1'], { verbose: true })
    expect(r.out).toBe('hello body')
    expect(r.exitCode).toBe(0)
    const responseLines = RESPONSE_DUMP.split('\r\n').slice(0, -1)
    expect(r.err).toBe(
      '> GET /f?q=1 HTTP/1.1\r\n' +
        '> Host: x.test\r\n' +
        '> User-Agent: curl/8.14.1\r\n' +
        '> Accept: */*\r\n' +
        '> \r\n' +
        responseLines.map((line) => `< ${line}\r\n`).join(''),
    )
  })

  it('-v shows custom headers and the body headers', async () => {
    mockFetch('ok')
    const r = await runCurl(['http://x.test:8080/f'], {
      verbose: true,
      silent: true,
      request: 'POST',
      header: 'X-Test: 1',
      user_agent: 'agent/1',
      data: 'a=1',
    })
    expect(r.err.split('< ')[0]).toBe(
      '> POST /f HTTP/1.1\r\n' +
        '> Host: x.test:8080\r\n' +
        '> User-Agent: agent/1\r\n' +
        '> Accept: */*\r\n' +
        '> X-Test: 1\r\n' +
        '> Content-Length: 3\r\n' +
        '> Content-Type: application/x-www-form-urlencoded\r\n' +
        '> \r\n',
    )
  })

  it('-I prints the headers and sends HEAD', async () => {
    const calls = mockFetch('')
    const r = await runCurl(['http://x.test/f'], { head: true })
    expect(calls[0]?.init?.method).toBe('HEAD')
    expect(r.out).toBe(RESPONSE_DUMP)
    expect(r.exitCode).toBe(0)
  })

  // curl -I with an explicit -X GET still prints the headers alone (curl
  // 8.7.1): the body a GET carries is discarded, not appended.
  it('-I with -X GET sends GET and drops the body', async () => {
    const calls = mockFetch('hello body')
    const r = await runCurl(['http://x.test/f'], { head: true, request: 'GET' })
    expect(calls[0]?.init?.method).toBe('GET')
    expect(r.out).toBe(RESPONSE_DUMP)
  })

  // -d adds curl's own Content-Type to the request, and -v shows the one
  // that is sent: a -H Content-Type takes its place in the custom slot and
  // no default follows (curl 8.7.1).
  it('-d sends the form content type unless -H names one', async () => {
    const calls = mockFetch('ok')
    await runCurl(['http://x.test/f'], { data: 'a=1' })
    expect(calls[0]?.init?.headers).toEqual({
      'User-Agent': 'curl/8.14.1',
      Accept: '*/*',
      'Content-Type': 'application/x-www-form-urlencoded',
    })
    const custom = mockFetch('ok')
    const r = await runCurl(['http://x.test/f'], {
      data: '{}',
      header: 'Content-Type: application/json',
      verbose: true,
      silent: true,
    })
    expect(custom[0]?.init?.headers).toEqual({
      'User-Agent': 'curl/8.14.1',
      Accept: '*/*',
      'Content-Type': 'application/json',
    })
    expect(r.err.split('< ')[0]).toBe(
      '> POST /f HTTP/1.1\r\n' +
        '> Host: x.test\r\n' +
        '> User-Agent: curl/8.14.1\r\n' +
        '> Accept: */*\r\n' +
        '> Content-Type: application/json\r\n' +
        '> Content-Length: 2\r\n' +
        '> \r\n',
    )
  })

  it('-i prints the headers before the body', async () => {
    mockFetch('hello body')
    const r = await runCurl(['http://x.test/f'], { include: true })
    expect(r.out).toBe(`${RESPONSE_DUMP}hello body`)
  })

  it("-i with -L prints every hop's headers before the final body", async () => {
    // curl 8.7.1 `-iL`: each hop's header block, then the final body alone;
    // the redirect's own body is never written.
    mockRedirect()
    const r = await runCurl(['http://x.test/r'], { location: true, include: true })
    expect(r.out).toBe(HOP_DUMP + RESPONSE_DUMP + 'hello body')
  })

  it("-I with -L prints every hop's headers and no body", async () => {
    mockRedirect()
    const r = await runCurl(['http://x.test/r'], { location: true, head: true })
    expect(r.out).toBe(HOP_DUMP + RESPONSE_DUMP)
  })

  it('-v with -L traces each request', async () => {
    mockRedirect()
    const r = await runCurl(['http://x.test/r'], { location: true, verbose: true })
    const lines = r.err
      .split('\r\n')
      .filter((l) => l.startsWith('> GET') || l.startsWith('< HTTP/'))
    expect(lines).toEqual([
      '> GET /r HTTP/1.1',
      '< HTTP/1.1 302 Found',
      '> GET /f HTTP/1.1',
      '< HTTP/1.1 200 OK',
    ])
  })

  it('-v with -L drops the body headers after a method switch', async () => {
    // The body rode the POST; the GET a 302 turns it into carries none, so
    // its request block shows no Content-Length or Content-Type.
    const calls = mockRedirect()
    const r = await runCurl(['http://x.test/r'], { location: true, verbose: true, data: 'a=1' })
    expect(calls.map((c) => c.init?.method)).toEqual(['POST', 'GET'])
    const [first, second] = r.err.split('< HTTP/1.1')
    expect(first).toContain('> POST /r HTTP/1.1')
    expect(first).toContain('> Content-Length: 3')
    expect(second).toContain('> GET /f HTTP/1.1')
    expect(second?.split('> \r\n')[0]).not.toContain('Content-')
  })

  it('-i with -o writes headers and body to the file', async () => {
    mockFetch('hello body')
    const r = await runCurl(['http://x.test/f'], { include: true, output: '/tmp/out.txt' })
    expect(r.out).toBe('')
    expect(DEC.decode(r.writes['/tmp/out.txt'] as Uint8Array)).toBe(`${RESPONSE_DUMP}hello body`)
  })
})

// -D/--dump-header and -k/--insecure, pinned against curl 8.14.1 in
// debian:stable-slim. The header block is the one -i prints, with its
// documented divergences (lowercase sorted names, HTTP/1.1).
describe('curl -D and -k', () => {
  const original = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = original
  })

  it('-D - prints the headers before the body', async () => {
    mockFetch('hello body')
    const r = await runCurl(['http://x.test/f'], { dump_header: '-' })
    expect(r.out).toBe(`${RESPONSE_DUMP}hello body`)
    expect(r.writes).toEqual({})
  })

  it('-D FILE gets the headers and stdout the body', async () => {
    mockFetch('hello body')
    const r = await runCurl(['http://x.test/f'], { dump_header: '/tmp/h' })
    expect(r.out).toBe('hello body')
    expect(DEC.decode(r.writes['/tmp/h'] as Uint8Array)).toBe(RESPONSE_DUMP)
  })

  it('-D - with -o leaves only the headers on stdout', async () => {
    mockFetch('hello body')
    const r = await runCurl(['http://x.test/f'], { dump_header: '-', output: '/tmp/b' })
    expect(r.out).toBe(RESPONSE_DUMP)
    expect(DEC.decode(r.writes['/tmp/b'] as Uint8Array)).toBe('hello body')
  })

  it('-D and -o naming one file leave the body in it', async () => {
    mockFetch('hello body')
    const r = await runCurl(['http://x.test/f'], { dump_header: '/tmp/x', output: '/tmp/x' })
    expect(DEC.decode(r.writes['/tmp/x'] as Uint8Array)).toBe('hello body')
  })

  it.each([
    ['include', 'hello body'],
    ['head', ''],
  ])('-D - beside --%s prints each header line twice', async (flag, tail) => {
    mockFetch('hello body')
    const r = await runCurl(['http://x.test/f'], { dump_header: '-', [flag]: true })
    const lines = RESPONSE_DUMP.split('\r\n').slice(0, -1)
    expect(r.out).toBe(lines.map((line) => `${line}\r\n${line}\r\n`).join('') + tail)
  })

  it('-D - with -L dumps every hop', async () => {
    mockRedirect()
    const r = await runCurl(['http://x.test/r'], { location: true, dump_header: '-' })
    expect(r.out).toBe(HOP_DUMP + RESPONSE_DUMP + 'hello body')
  })

  it('-D - keeps the headers when -f refuses the status', async () => {
    mockFetch('not found', 404)
    const r = await runCurl(['http://x.test/missing'], {
      dump_header: '-',
      fail: true,
      silent: true,
    })
    expect(r.exitCode).toBe(22)
    expect(r.out).toBe('HTTP/1.1 404 OK\r\ncontent-length: 10\r\ncontent-type: text/plain\r\n\r\n')
  })

  it('-o reports a refused write as exit 23 with its strerror', async () => {
    mockFetch('hello body')
    const r = await runCurl(
      ['http://x.test/f'],
      { output: '/tmp/nope/out.txt' },
      enoent('/tmp/nope/out.txt'),
    )
    expect(r.exitCode).toBe(23)
    expect(r.err).toBe('curl: (23) /tmp/nope/out.txt: No such file or directory\n')
  })

  it.each(['output', 'dump_header'])(
    'a %s write error outside the fs family propagates',
    async (option) => {
      mockFetch('hello body')
      await expect(
        runCurl(['http://x.test/f'], { [option]: '/tmp/out' }, new TypeError('backend bug')),
      ).rejects.toThrow('backend bug')
    },
  )

  it('accepts --insecure', async () => {
    mockFetch('hello body')
    const r = await runCurl(['https://x.test/f'], { insecure: true })
    expect(r.exitCode).toBe(0)
    expect(r.out).toBe('hello body')
  })
})

describe('responseLines header order', () => {
  // The headers print sorted by name. GNU `sort` orders by byte, which is
  // code-point order: 'z', then U+FFFD, then U+1D11E. A `<`/`>` comparator
  // compares UTF-16 code units instead and puts the astral name second,
  // since its first unit D834 is below FFFD.
  it('sorts header names by code point, not by UTF-16 code unit', () => {
    const lines = renderResponseLines({
      status: 200,
      reason: 'OK',
      body: new Uint8Array(),
      url: 'https://example.test/',
      method: 'GET',
      headers: [
        ['x-z', '1'],
        ['x-\u{1D11E}', '2'],
        ['x-\uFFFD', '3'],
      ],
      history: [],
    })
    expect(lines[0]).toBe('HTTP/1.1 200 OK')
    expect(lines.slice(1)).toEqual(['x-z: 1', 'x-\uFFFD: 3', 'x-\u{1D11E}: 2'])
  })
})

describe('curl -b and -c', () => {
  const original = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = original
  })

  interface Hop {
    status?: number
    headers?: [string, string][]
    body?: string
  }

  // Serves `hops` one call at a time and keeps the Cookie each call sent.
  function serve(hops: Hop[]): (string | undefined)[] {
    const sent: (string | undefined)[] = []
    globalThis.fetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      sent.push((init?.headers as Record<string, string> | undefined)?.Cookie)
      const hop = hops[Math.min(sent.length - 1, hops.length - 1)] ?? {}
      return Promise.resolve(
        new Response(hop.body ?? 'ok', {
          status: hop.status ?? 200,
          statusText: hop.status === 302 ? 'Found' : 'OK',
          headers: hop.headers ?? [],
        }),
      )
    }) as typeof fetch
    return sent
  }

  // A dispatcher over `files`: reads serve them, writes land in them, and a
  // path outside them reads as missing. `refuse` fails every write.
  async function run(
    flags: Record<string, string | boolean | string[]>,
    files: Record<string, string> = {},
    refuse = false,
  ): Promise<{ out: string; err: string; exitCode: number; files: Record<string, string> }> {
    const cmd = GENERAL_CURL[0]
    if (cmd === undefined) throw new Error('curl not registered')
    const dispatch: DispatchFn = (op, path, args) => {
      if (op === 'read') {
        const text = files[path.virtual]
        if (text === undefined) return Promise.reject(enoent(path.virtual))
        return Promise.resolve([ENC.encode(text), new IOResult()])
      }
      if (refuse) return Promise.reject(enoent(path.virtual))
      files[path.virtual] = DEC.decode(args?.[0] as Uint8Array)
      return Promise.resolve([null, new IOResult()])
    }
    const result = await cmd.fn(null as never, [], ['http://127.0.0.1:8080/jar/x'], {
      stdin: null,
      flags,
      cwd: PathSpec.fromStrPath('/'),
      vfs: new Files(dispatch, null, null, { logOps: false }),
    })
    if (result === null) throw new Error('no result')
    const [out, io] = result
    return {
      out: DEC.decode(await materialize(out as Uint8Array)),
      err: await io.stderrStr(),
      exitCode: io.exitCode,
      files,
    }
  }

  const JAR =
    '# Netscape HTTP Cookie File\n' +
    '# https://curl.se/docs/http-cookies.html\n' +
    '# This file was generated by libcurl! Edit at your own risk.\n\n'

  it('-c writes what a login set, and -b sends it back', async () => {
    serve([{ headers: [['Set-Cookie', 'session=s3cr3t; Path=/; HttpOnly']] }])
    const login = await run({ cookie_jar: '/data/jar' })
    expect(login.files['/data/jar']).toBe(
      `${JAR}#HttpOnly_127.0.0.1\tFALSE\t/\tFALSE\t0\tsession\ts3cr3t\n`,
    )
    const sent = serve([{}])
    const reuse = await run({ cookie: ['/data/jar'] }, login.files)
    expect([sent, reuse.exitCode]).toEqual([['session=s3cr3t'], 0])
  })

  it('reads a missing cookie file as none and goes on', async () => {
    const sent = serve([{}])
    const r = await run({ cookie: ['/data/nope'] })
    expect([sent, r.exitCode, r.err]).toEqual([[undefined], 0, ''])
  })

  it('joins literal data with ; and lets a typed Cookie replace it', async () => {
    const sent = serve([{}])
    await run({ cookie: ['a=1', ' b=2'] })
    await run({ cookie: ['a=1'], header: ['Cookie: x=1'] })
    expect(sent).toEqual(['a=1;b=2', 'x=1'])
  })

  it('carries a cookie a redirect set when the jar is on, and none when off', async () => {
    const hops: Hop[] = [
      {
        status: 302,
        headers: [
          ['Location', '/jar/next'],
          ['Set-Cookie', 'h=1; Path=/'],
        ],
      },
      {},
    ]
    const on = serve(hops)
    await run({ location: true, cookie: [''] })
    const off = serve(hops)
    await run({ location: true })
    expect([on, off]).toEqual([
      [undefined, 'h=1'],
      [undefined, undefined],
    ])
  })

  it('-c writes the jar when the reader lets the body go', async () => {
    serve([{ body: 'body\n', headers: [['Set-Cookie', 'z=1']] }])
    const cmd = GENERAL_CURL[0]
    if (cmd === undefined) throw new Error('curl not registered')
    const files: Record<string, string> = {}
    const dispatch: DispatchFn = (_op, path, args) => {
      files[path.virtual] = DEC.decode(args?.[0] as Uint8Array)
      return Promise.resolve([null, new IOResult()])
    }
    const result = await cmd.fn(null as never, [], ['http://127.0.0.1:8080/jar/x'], {
      stdin: null,
      flags: { cookie_jar: '/data/jar' },
      cwd: PathSpec.fromStrPath('/'),
      vfs: new Files(dispatch, null, null, { logOps: false }),
    })
    if (result === null) throw new Error('no result')
    const body = (result[0] as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
    const first = await body.next()
    await body.return?.()
    expect(DEC.decode(first.value as Uint8Array)).toBe('body\n')
    expect(files['/data/jar']).toBe(`${JAR}127.0.0.1\tFALSE\t/jar/\tFALSE\t0\tz\t1\n`)
  })

  it('-c - writes the jar to stdout after the body and -w', async () => {
    serve([{ body: 'body\n', headers: [['Set-Cookie', 'z=1']] }])
    const r = await run({ cookie_jar: '-', write_out: 'W\n' })
    expect(r.out).toBe(`body\nW\n${JAR}127.0.0.1\tFALSE\t/jar/\tFALSE\t0\tz\t1\n`)
  })

  it('-v shows the jar Cookie line after Accept, per hop', async () => {
    serve([
      {
        status: 302,
        headers: [
          ['Location', '/jar/next'],
          ['Set-Cookie', 'h=1; Path=/'],
        ],
      },
      {},
    ])
    const r = await run({ location: true, verbose: true, cookie: ['y=2', ''], header: ['X-A: 1'] })
    const requests = r.err
      .split('\r\n')
      .filter((line) => line.startsWith('> ') && !line.startsWith('> Host'))
    expect(requests).toEqual([
      '> GET /jar/x HTTP/1.1',
      '> User-Agent: curl/8.14.1',
      '> Accept: */*',
      '> Cookie: y=2',
      '> X-A: 1',
      '> ',
      '> GET /jar/next HTTP/1.1',
      '> User-Agent: curl/8.14.1',
      '> Accept: */*',
      '> Cookie: h=1; y=2',
      '> X-A: 1',
      '> ',
    ])
  })

  it('-v shows a typed Cookie only on the hops it went to', async () => {
    const sent = serve([
      { status: 302, headers: [['Location', 'http://localhost:8080/jar/next']] },
      { status: 302, headers: [['Location', 'http://127.0.0.1:8080/jar/end']] },
      {},
    ])
    const r = await run({ location: true, verbose: true, header: ['Cookie: x=1'] })
    const shown = r.err
      .split('\r\n')
      .filter((line) => line.startsWith('> GET') || line.startsWith('> Cookie'))
    expect(shown).toEqual([
      '> GET /jar/x HTTP/1.1',
      '> Cookie: x=1',
      '> GET /jar/next HTTP/1.1',
      '> GET /jar/end HTTP/1.1',
      '> Cookie: x=1',
    ])
    expect(sent).toEqual(['x=1', undefined, 'x=1'])
  })

  it('saves the jar after a failed transfer and says nothing when it cannot', async () => {
    serve([{ status: 401, headers: [['Set-Cookie', 'f=1; Path=/']] }])
    const failed = await run({ fail: true, silent: true, cookie_jar: '/data/jar' })
    expect([failed.exitCode, failed.files['/data/jar']]).toEqual([
      22,
      `${JAR}127.0.0.1\tFALSE\t/\tFALSE\t0\tf\t1\n`,
    ])
    serve([{}])
    const refused = await run({ cookie_jar: '/ro/jar' }, {}, true)
    expect([refused.exitCode, refused.err, refused.out]).toEqual([0, '', 'ok'])
  })
})

// Twins of test_curl.py's workspace tests: each line runs in a workspace with
// a RAM mount at /data, and the fetch answers every request alike.
describe('curl in a workspace', () => {
  const original = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = original
  })

  function answering(body: () => BodyInit = () => 'hello body'): RequestInit[] {
    const sent: RequestInit[] = []
    globalThis.fetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      sent.push(init ?? {})
      return Promise.resolve(new Response(body(), { status: 200, headers: RESPONSE_HEADERS }))
    }) as typeof fetch
    return sent
  }

  async function shell(line: string): Promise<[string, string, number]> {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell('cd /data')
      const io = await ws.shell(line)
      return [DEC.decode(io.stdout), DEC.decode(io.stderr), io.exitCode]
    } finally {
      await ws.close()
    }
  }

  const headersOf = (init: RequestInit | undefined): Headers => new Headers(init?.headers)
  const bodyOf = (init: RequestInit | undefined): string =>
    typeof init?.body === 'string' ? init.body : DEC.decode(init?.body as Uint8Array)

  it('sends an empty header and joins a repeated name', async () => {
    // `Name;` sends the header empty, a name given twice joins its values,
    // and a line with no separator is dropped.
    const sent = answering()
    await shell("curl -s -H 'X-Empty;' -H 'X-A: 1' -H 'x-a: 2' -H 'no separator' http://x.test/")
    const headers = headersOf(sent[0])
    expect([headers.get('x-empty'), headers.get('x-a')]).toEqual(['', '1, 2'])
  })

  it.each([
    ["printf 'a=1\\nb' | curl -s -d @- http://x.test/", 'a=1b'],
    ["printf 'a=1\\nb' | curl -s --data-binary @- http://x.test/", 'a=1\nb'],
    ['curl -s -d a -d b http://x.test/', 'a&b'],
    ["curl -s -d '' -d b http://x.test/", 'b'],
    ['curl -s --data-raw @x http://x.test/', '@x'],
  ])('builds the body of %s', async (line, data) => {
    // -d strips a file's newlines and --data-binary keeps them; pieces join
    // with `&` once the body is not empty; --data-raw takes `@` as itself.
    const sent = answering()
    await shell(line)
    expect(bodyOf(sent[0])).toBe(data)
  })

  it('asks a user without a password on stderr', async () => {
    // curl reads the password from stdin, minus its last byte.
    const sent = answering()
    const [, err, status] = await shell("printf 'pw\\n' | curl -s -u user http://x.test/")
    expect(headersOf(sent[0]).get('authorization')).toBe('Basic dXNlcjpwdw==')
    expect([err, status]).toEqual(["Enter host password for user 'user':\n", 0])
  })

  it('reads a write-out template from a file', async () => {
    answering()
    const [out, , status] = await shell("echo '%{http_code}' > fmt; curl -s -w @fmt http://x.test/")
    expect([out, status]).toEqual(['hello body200\n', 0])
  })

  it('takes cookies from stdin and skips a file it cannot read', async () => {
    const sent = answering()
    await shell("printf 'x.test\\tFALSE\\t/\\tFALSE\\t0\\tk\\tv\\n' | curl -s -b - http://x.test/")
    const [, err, status] = await shell('curl -s -b nope http://x.test/')
    expect(headersOf(sent[0]).get('cookie')).toBe('k=v')
    expect([err, status]).toEqual(['', 0])
  })

  it.each([
    [new DOMException('aborted', 'AbortError'), 28],
    [new TypeError('terminated'), 7],
  ])('keeps what came of a body that breaks off (%s)', async (failure, status) => {
    // The transfer fails after the headers: what arrived is printed and the
    // failure is curl's, a timeout counting the bytes that came.
    // A pulled stream, since an errored one drops the chunks it still queues.
    answering(() => {
      let pulls = 0
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1
          if (pulls === 1) controller.enqueue(ENC.encode('part'))
          else controller.error(failure)
        },
      })
    })
    const [out, err, code] = await shell('curl -sS http://x.test/f')
    expect([out, code]).toEqual(['part', status])
    expect(err.startsWith(`curl: (${String(status)}) `)).toBe(true)
  })
})
