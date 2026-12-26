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

import { DropboxApiError } from './transport.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DropboxTokenManager,
  dropboxDownload,
  dropboxDownloadStream,
  dropboxRpc,
  dropboxUpload,
} from './transport.ts'
import type { ByteWindow } from '../../utils/ranges.ts'
import { endlessBody } from '../../test-utils.ts'

const BODY = '0123456789'

function tokenManager(): DropboxTokenManager {
  return new DropboxTokenManager({
    clientId: 'c',
    clientSecret: 's',
    refreshToken: 'r',
    refreshFn: () => Promise.resolve({ accessToken: 'tok', expiresIn: 3600 }),
  })
}

function respond(
  status: number,
  body: string,
  headers: Record<string, string> = {},
): typeof globalThis.fetch {
  return vi.fn<typeof globalThis.fetch>(() =>
    Promise.resolve(new Response(body, { status, headers })),
  )
}

async function download(
  status: number,
  body: string,
  window?: ByteWindow,
): Promise<{ out: Uint8Array; sent: Record<string, string> }> {
  const fetch = respond(status, body)
  vi.stubGlobal('fetch', fetch)
  const [out] = await dropboxDownload(tokenManager(), '/a.txt', window)
  const init = vi.mocked(fetch).mock.calls[0]?.[1]
  return { out, sent: (init?.headers ?? {}) as Record<string, string> }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('DropboxTokenManager', () => {
  it('uses an access token as is, with no refresh', async () => {
    const refreshFn = vi.fn()
    const tm = new DropboxTokenManager({ accessToken: 'tok', refreshFn })
    await expect(tm.getToken()).resolves.toBe('tok')
    expect(refreshFn).not.toHaveBeenCalled()
  })

  it('refuses a config with neither an access token nor a refresh login', () => {
    expect(() => new DropboxTokenManager({ accessToken: '', clientId: 'c' })).toThrow(
      'provide accessToken',
    )
  })
})

describe('dropboxDownload', () => {
  it('sends the window as a Range header', async () => {
    const { sent } = await download(206, '234', { offset: 2, size: 3 })
    expect(sent.Range).toBe('bytes=2-4')
  })

  it('trusts a 206 body as already the window', async () => {
    const { out } = await download(206, '234', { offset: 2, size: 3 })
    expect(new TextDecoder().decode(out)).toBe('234')
  })

  // RFC 9110 lets a server answer a Range request with the whole
  // representation. Before this was handled the caller got every byte for
  // what it asked to be a window.
  it('slices locally when the server ignores the range', async () => {
    const { out } = await download(200, BODY, { offset: 2, size: 3 })
    expect(new TextDecoder().decode(out)).toBe('234')
  })

  it('sends no Range and reads whole when no window is asked for', async () => {
    const { out, sent } = await download(200, BODY)
    expect(new TextDecoder().decode(out)).toBe(BODY)
    expect(sent.Range).toBeUndefined()
  })
})

const RESULT = JSON.stringify({ name: 'a.txt', content_hash: 'abc123' })

describe('dropboxDownload result header', () => {
  it.each([
    ['whole', 200, undefined, { 'Dropbox-API-Result': RESULT }, RESULT],
    ['ranged', 206, { offset: 2, size: 3 }, { 'Dropbox-API-Result': RESULT }, RESULT],
    ['absent', 200, undefined, {}, null],
  ] as const)(
    'hands back its Dropbox-API-Result (%s)',
    async (_id, status, window, headers, want) => {
      vi.stubGlobal('fetch', respond(status, '234', headers))
      const [, result] = await dropboxDownload(tokenManager(), '/a.txt', window)
      expect(result).toBe(want)
    },
  )
})

function refuse(): void {
  throw new Error('refused')
}

describe('dropboxDownloadStream', () => {
  // A plain lower-cased record, as bytes_response hands its own, before the
  // first chunk, so a consumer that stops early still leaves the read stamped.
  it('hands its response headers to onResponse', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(new Response('hello', { headers: { 'Dropbox-API-Result': RESULT } })),
      ),
    )
    const events: (Record<string, string> | string)[] = []
    for await (const c of dropboxDownloadStream(tokenManager(), '/a.txt', (h) => events.push(h))) {
      events.push(new TextDecoder().decode(c))
    }
    expect(events[0] instanceof Headers).toBe(false)
    expect((events[0] as Record<string, string>)['dropbox-api-result']).toBe(RESULT)
    expect(events.slice(1)).toEqual(['hello'])
  })

  it('cancels the body when its reader stops early', async () => {
    const { body, cancelled } = endlessBody()
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(body)))
    for await (const chunk of dropboxDownloadStream(tokenManager(), '/a.txt')) {
      expect(chunk.length).toBe(4)
      break
    }
    expect(cancelled()).toBe(true)
  })

  // A caller that refuses the response from its headers (a name in another
  // case) must not leave the body holding the connection.
  // A cancel that fails is logged; the caller still sees why the read failed.
  it.each([false, true])(
    'cancels the body when onResponse throws (cancel fails: %s)',
    async (fails) => {
      let cancelled = false
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true
          if (fails) throw new Error('cancel failed')
        },
      })
      vi.stubGlobal(
        'fetch',
        vi.fn(() => Promise.resolve(new Response(body))),
      )
      const stream = dropboxDownloadStream(tokenManager(), '/a.txt', refuse)
      await expect(stream[Symbol.asyncIterator]().next()).rejects.toThrow('refused')
      expect(cancelled).toBe(true)
    },
  )
})

describe('dropboxRpc', () => {
  it.each([
    ['null', 'null'],
    ['number', '{"error_summary":5}'],
    ['not-object', '["path/not_found/.."]'],
    ['not-json', 'oops'],
  ])('leaves the summary empty for a 409 body without one (%s)', async (_id, body) => {
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(body, { status: 409 })))
    await expect(dropboxRpc(tokenManager(), '/files/get_metadata', {})).rejects.toMatchObject({
      status: 409,
      summary: '',
    })
  })
})

describe('dropboxUpload', () => {
  async function upload(body: string, contentType: string): Promise<unknown> {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(
        new Response(body, { status: 200, headers: { 'Content-Type': contentType } }),
      ),
    )
    return dropboxUpload(tokenManager(), '/a.txt', new TextEncoder().encode('hello'))
  }

  it('hands back the stored file metadata', async () => {
    const entry = { '.tag': 'file', name: 'a.txt', size: 5, content_hash: 'h5' }
    expect(await upload(JSON.stringify(entry), 'application/json')).toEqual(entry)
  })

  it('hands a non-JSON body back unchecked, without raising', async () => {
    // The upload has landed; an unreadable reply must not raise. The
    // writer's uploadToken reads it as no metadata.
    expect(await upload('not json', 'text/plain')).toBe('not json')
  })
})

const MIB = 1024 * 1024

async function* pieces(data: Uint8Array): AsyncIterable<Uint8Array> {
  for (let at = 0; at < data.length; at += MIB)
    yield await Promise.resolve(data.subarray(at, at + MIB))
}

// Dropbox's files/upload takes up to 150 MB (its API docs, not probed); past
// 8 MiB an upload takes a session, from bytes or a stream alike.
it.each(
  [false, true].flatMap((streamed) => [8 * MIB, 8 * MIB + 1].map((size) => [streamed, size])),
)(
  'a dropbox upload takes a session only past 8 MiB (streamed %s, %i bytes)',
  async (streamed, size) => {
    const urls: string[] = []
    const bodies: unknown[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        await Promise.resolve()
        urls.push(url)
        bodies.push(init.body)
        if (url.endsWith('/start')) return Response.json({ session_id: 's' })
        if (url.endsWith('/append_v2')) return Response.json(null)
        return Response.json({ name: 'file' })
      }),
    )
    const payload = new Uint8Array(size as number).fill(120)
    expect(
      await dropboxUpload(tokenManager(), '/file', streamed === true ? pieces(payload) : payload),
    ).toEqual({ name: 'file' })
    const base = 'https://content.dropboxapi.com/2/files'
    if ((size as number) <= 8 * MIB) {
      expect(urls).toEqual([`${base}/upload`])
      expect(Buffer.compare(bodies[0] as Uint8Array, payload)).toBe(0)
    } else expect(urls).toEqual([`${base}/upload_session/start`, `${base}/upload_session/finish`])
  },
)

// A producer that writes into the buffer it handed on once pulled again:
// `aaaa`, then the same buffer as `bbbb`. A Node Buffer as well as a plain
// array, since `Buffer.slice` shares the memory it slices.
async function* reused(buf: Uint8Array): AsyncGenerator<Uint8Array> {
  yield await Promise.resolve(buf.fill(97))
  yield buf.fill(98)
}

const REUSED: [string, () => Uint8Array][] = [
  ['an array', () => new Uint8Array(4)],
  ['a Buffer', () => Buffer.alloc(4)],
]

it.each(REUSED)(
  'keeps each piece as it was pulled from %s it writes into again',
  async (_kind, made) => {
    const bodies: Uint8Array[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        await Promise.resolve()
        bodies.push(init.body as Uint8Array)
        return Response.json({ name: 'file' })
      }),
    )
    await dropboxUpload(tokenManager(), '/file', reused(made()))
    expect(new TextDecoder().decode(bodies[0])).toBe('aaaabbbb')
  },
)

it('a session upload hands a non-JSON finish back, as files/upload does', async () => {
  // The file has landed; an unreadable reply must not raise.
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      await Promise.resolve()
      if (url.endsWith('/start')) return Response.json({ session_id: 's' })
      if (url.endsWith('/append_v2')) return Response.json(null)
      return new Response('not json', { status: 200, headers: { 'Content-Type': 'text/plain' } })
    }),
  )
  expect(await dropboxUpload(tokenManager(), '/file', new Uint8Array(8 * MIB + 1))).toBe('not json')
})

// The first chunk opens the session, each later full one appends at the
// offset sent so far, and the tail finishes it under the commit.
it.each([
  [false, true],
  [false, false],
  [true, true],
])(
  'upload sessions chunk and preserve conditional commit (failure %s, streamed %s)',
  async (fail, streamed) => {
    const requests: { url: string; init: RequestInit }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        await Promise.resolve()
        requests.push({ url, init })
        if (url.endsWith('/start')) return Response.json({ session_id: 'session' })
        if (url.endsWith('/finish'))
          return Response.json(fail ? { error_summary: 'path/conflict' } : { name: 'file' }, {
            status: fail ? 409 : 200,
          })
        return Response.json(null)
      }),
    )
    // Each chunk distinct, so one sent from the wrong offset differs.
    const payload = new Uint8Array(16 * MIB + 7)
    payload.fill(97, 0, 8 * MIB)
    payload.fill(98, 8 * MIB, 16 * MIB)
    payload.set(new TextEncoder().encode('abcdefg'), 16 * MIB)
    const data = streamed ? pieces(payload) : payload
    const uploading = dropboxUpload(tokenManager(), '/file', data, 'rev1')
    if (fail) await expect(uploading).rejects.toBeInstanceOf(DropboxApiError)
    else expect(await uploading).toEqual({ name: 'file' })
    const sent = (step: string): { url: string; init: RequestInit }[] =>
      requests.filter((r) => r.url.endsWith(`/upload_session/${step}`))
    expect(['start', 'append_v2', 'finish'].map((step) => sent(step).length)).toEqual([1, 1, 1])
    const body = (step: string): Uint8Array => sent(step)[0]?.init.body as Uint8Array
    const arg = (step: string): { cursor: unknown; commit: { mode: unknown } } =>
      JSON.parse(new Headers(sent(step)[0]?.init.headers).get('Dropbox-API-Arg') ?? '{}') as {
        cursor: unknown
        commit: { mode: unknown }
      }
    expect(Buffer.compare(body('start'), payload.subarray(0, 8 * MIB))).toBe(0)
    expect(Buffer.compare(body('append_v2'), payload.subarray(8 * MIB, 16 * MIB))).toBe(0)
    expect(Buffer.compare(body('finish'), payload.subarray(16 * MIB))).toBe(0)
    expect(arg('append_v2').cursor).toEqual({ session_id: 'session', offset: 8 * MIB })
    expect(arg('finish').cursor).toEqual({ session_id: 'session', offset: 16 * MIB })
    expect(arg('finish').commit.mode).toEqual({ '.tag': 'update', update: 'rev1' })
  },
)
