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

import { describe, expect, it, vi } from 'vitest'
import type * as ClientModule from '../../../../core/google/client.ts'

vi.mock('../../../../core/google/client.ts', async () => {
  const actual = await vi.importActual<typeof ClientModule>('../../../../core/google/client.ts')
  return {
    ...actual,
    googleGet: vi.fn(),
    googleGetStream: vi.fn(),
    googleRequest: vi.fn(),
    googlePatch: vi.fn(),
  }
})

import * as client from '../../../../core/google/client.ts'
import type { Action } from '../../../../policy/index.ts'
import type { CommandContext } from '../../../../policy/types.ts'
import { MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { MemoryExhausted } from '../../../../io/errors.ts'
import { MemoryBudget, runWithMemory } from '../../../../io/memory.ts'
import { materialize } from '../../../../io/types.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import type { GoogleConfig } from '../../../../core/google/config.ts'
import { ToolRegistry } from '../../../../workspace/tools/registry.ts'
import { cliSpecFor } from '../../specs.ts'
import { outputFormat, render } from './format.ts'
import { fillPath, runGwsMethod } from './api.ts'
import { GWS, googleApiClient } from './index.ts'
import '../../../../clis/gws.ts'
import { GWS_METHODS } from './methods.ts'
import { context } from '../../../../../tests/workspace/fixtures/context.ts'
import { GoogleApiError } from '../../../../core/google/errors.ts'

const DEC = new TextDecoder()

const METHODS = new Map(GWS_METHODS.map((m) => [`${m.service}.${m.resource}.${m.method}`, m]))

const CLIENT = googleApiClient({ clientId: 'cid', refreshToken: 'rt' })

function method(key: string) {
  const m = METHODS.get(key)
  if (m === undefined) throw new Error(`no method ${key}`)
  return m
}

function leaf(...path: string[]) {
  let node = GWS.spec
  for (const name of path) {
    const child = node.subcommands.find((c) => c.name === name)
    if (child === undefined) throw new Error(`no subcommand ${name}`)
    node = child
  }
  return node
}

describe('gws tree', () => {
  it('lists every service and registers itself', () => {
    expect(GWS.spec.subcommands.map((g) => g.name)).toEqual([
      'drive',
      'sheets',
      'docs',
      'slides',
      'calendar',
      'forms',
      'people',
      'gmail',
    ])
    expect(cliSpecFor('gws')).toBe(GWS)
  })

  it('nests passthroughs by discovery resource', () => {
    expect(leaf('drive', 'files').subcommands.map((v) => v.name)).toEqual([
      'list',
      'get',
      'create',
      'update',
      'copy',
      'delete',
      'export',
    ])
    expect(leaf('sheets', 'spreadsheets', 'values').subcommands.map((v) => v.name)).toEqual([
      'get',
      'update',
      'append',
      'clear',
      'batchGet',
      'batchUpdate',
      'batchClear',
    ])
    expect(leaf('slides').subcommands.map((v) => v.name)).toEqual(['presentations'])
    expect(leaf('slides', 'presentations').subcommands.map((v) => v.name)).toEqual([
      'get',
      'create',
      'batchUpdate',
    ])
    expect(leaf('drive', 'permissions').subcommands.map((v) => v.name)).toEqual([
      'create',
      'list',
      'delete',
    ])
    expect(leaf('gmail', 'users', 'messages').subcommands.map((v) => v.name)).toEqual([
      'list',
      'get',
      'send',
      'trash',
      'batchModify',
      'modify',
      'untrash',
      'attachments',
    ])
    expect(leaf('gmail', 'users', 'threads').subcommands.map((v) => v.name)).toEqual([
      'get',
      'list',
      'modify',
      'trash',
      'untrash',
    ])
    expect(
      GWS.handlers[['gmail', 'users', 'messages', 'attachments', 'get'].join(' ')]?.fn,
    ).not.toBeNull()
  })

  it('uses the upstream plus marker for helpers', () => {
    expect(
      leaf('gmail')
        .subcommands.slice(-6)
        .map((v) => v.name),
    ).toEqual(['+send', '+read', '+reply', '+reply-all', '+forward', '+triage'])
    expect(
      leaf('sheets')
        .subcommands.slice(-2)
        .map((v) => v.name),
    ).toEqual(['+read', '+append'])
    expect(GWS.handlers['sheets write']).toBeUndefined()
    expect(GWS.handlers['gmail send']).toBeUndefined()
    expect(GWS.handlers[['docs', '+write'].join(' ')]?.write).toBe(true)
    expect(GWS.handlers[['drive', 'files', 'list'].join(' ')]?.write).toBe(false)
    expect(GWS.handlers[['slides', 'presentations', 'get'].join(' ')]?.write).toBe(false)
    expect(GWS.handlers[['slides', 'presentations', 'create'].join(' ')]?.write).toBe(true)
    expect(GWS.handlers[['slides', 'presentations', 'batchUpdate'].join(' ')]?.write).toBe(true)
    expect(GWS.handlers[['drive', 'files', 'delete'].join(' ')]?.write).toBe(true)
    expect(GWS.handlers[['drive', 'permissions', 'list'].join(' ')]?.write).toBe(false)
    expect(GWS.handlers[['drive', 'permissions', 'create'].join(' ')]?.write).toBe(true)
    expect(GWS.handlers[['drive', 'permissions', 'delete'].join(' ')]?.write).toBe(true)
    expect(GWS.handlers[['gmail', 'users', 'messages', 'trash'].join(' ')]?.write).toBe(true)
  })

  it('nests calendar passthroughs by discovery resource', () => {
    expect(leaf('calendar').subcommands.map((v) => v.name)).toEqual([
      'calendarList',
      'calendars',
      'events',
      'freebusy',
      'settings',
    ])
    expect(leaf('calendar', 'events').subcommands.map((v) => v.name)).toEqual([
      'list',
      'get',
      'insert',
      'patch',
      'update',
      'delete',
    ])
    expect(GWS.handlers[['calendar', 'events', 'list'].join(' ')]?.write).toBe(false)
    expect(GWS.handlers[['calendar', 'events', 'insert'].join(' ')]?.write).toBe(true)
    expect(GWS.handlers[['calendar', 'events', 'delete'].join(' ')]?.write).toBe(true)
    // freebusy.query is a POST that mutates nothing, but write follows the
    // HTTP verb everywhere else in the tree and a second rule would be worse.
    expect(GWS.handlers[['calendar', 'freebusy', 'query'].join(' ')]?.write).toBe(true)
  })

  it('nests people passthroughs by discovery resource', () => {
    expect(leaf('people').subcommands.map((v) => v.name)).toEqual([
      'people',
      'otherContacts',
      'contactGroups',
    ])
    expect(leaf('people', 'people', 'connections').subcommands.map((v) => v.name)).toEqual(['list'])
    expect(GWS.handlers['people people searchContacts']?.write).toBe(false)
    expect(GWS.handlers['people people updateContact']?.write).toBe(true)
  })

  it('nests forms passthroughs by discovery resource', () => {
    expect(leaf('forms').subcommands.map((v) => v.name)).toEqual(['forms'])
    expect(leaf('forms', 'forms').subcommands.map((v) => v.name)).toEqual([
      'create',
      'get',
      'batchUpdate',
      'responses',
    ])
    expect(leaf('forms', 'forms', 'responses').subcommands.map((v) => v.name)).toEqual([
      'list',
      'get',
    ])
    expect(GWS.handlers[['forms', 'forms', 'get'].join(' ')]?.write).toBe(false)
    expect(GWS.handlers[['forms', 'forms', 'create'].join(' ')]?.write).toBe(true)
  })

  it('accepts and preserves a refreshFn callback at install time', () => {
    const refreshFn = () => Promise.resolve({ accessToken: 'a', expiresIn: 60 })
    const install = new ToolRegistry().install('gws', GWS, {
      clientId: 'cid',
      refreshToken: 'rt',
      refreshFn,
    })
    expect((install.config as GoogleConfig).refreshFn).toBe(refreshFn)
  })
})

describe('gws api passthrough', () => {
  it.each([
    [{ files: [] }, 'csv', '{"files":[]}\n'],
    [
      { appProperties: { 'a: b': 'v', true: 's', empty: {} } },
      'yaml',
      '\nappProperties:\n  a: b: "v"\n  empty:{}\n  true: "s"\n',
    ],
    [{ files: [] }, 'yaml', '\nfiles:[]\n'],
    [{ files: [] }, 'table', 'files  \n\n'],
    [
      {
        values: [
          ['a', 'b'],
          [1, 2],
        ],
      },
      'csv',
      'a,b\n1,2\n\n',
    ],
    [
      {
        values: [
          ['a', 'b'],
          [1, 2],
        ],
      },
      'table',
      '    \n────\na, b\n1, 2\n\n',
    ],
    [{ items: ['one', 'two'] }, 'csv', 'one\ntwo\n\n'],
  ] as const)('formats %j as %s', (data, fmt, expected) => {
    expect(DEC.decode(render(data, fmt))).toBe(expected)
  })

  it('uses each CSV page’s own fields like gws', async () => {
    vi.mocked(client.googleGet)
      .mockReset()
      .mockResolvedValueOnce({ files: [{ fileExtension: 'txt', id: 'a' }], nextPageToken: 'next' })
      .mockResolvedValueOnce({ files: [{ id: 'b' }] })
    const flags = { page_all: true, page_delay: '0', format: 'csv' }
    const result = await runGwsMethod(
      method('drive.files.list'),
      CLIENT,
      [],
      [],
      context({ flags }),
    )
    if (result === null) throw new Error('expected result')
    expect(result[1].exitCode).toBe(0)
    expect(DEC.decode(await materialize(result[0]))).toBe('fileExtension,id\ntxt,a\n\nb\n\n')
  })

  it('preserves document and header boundaries for paged formats', () => {
    expect(DEC.decode(render([{ id: 'b' }], 'table', true, false))).toBe('b \n\n')
    expect(DEC.decode(render({ files: [] }, 'yaml', true, false))).toBe('---\n\nfiles:[]\n')
  })

  it('fillPath percent-encodes a reserved character', () => {
    // A Google holiday calendar id carries '#', which opens a URL fragment:
    // unencoded, the request reached /calendars/en.usa and 404'd.
    const [path, query] = fillPath('/calendars/{calendarId}/events', {
      calendarId: 'en.usa#holiday@group.v.calendar.google.com',
    })
    expect(path).toBe('/calendars/en.usa%23holiday%40group.v.calendar.google.com/events')
    expect(query).toEqual({})
    expect(fillPath('/files/{fileId}', { fileId: '1AbC-_dEf' })[0]).toBe('/files/1AbC-_dEf')
  })

  it('fillPath keeps the slashes of a resource name', () => {
    expect(fillPath('/{+resourceName}/connections', { resourceName: 'people/me' })[0]).toBe(
      '/people/me/connections',
    )
    expect(fillPath('/{+resourceName}', { resourceName: 'people/c#1' })[0]).toBe('/people/c%231')
    expect(() => fillPath('/{+resourceName}', { resourceName: 'people/../files' })).toThrow(
      "Resource name must not contain path traversal ('..') segments: people/../files",
    )
  })

  it('sends an array parameter once per value', async () => {
    vi.mocked(client.googleGet).mockReset().mockResolvedValue({ responses: [] })
    await runGwsMethod(
      method('people.people.getBatchGet'),
      CLIENT,
      [],
      [],
      context({
        flags: { params: '{"resourceNames": ["people/c1", "people/c2"], "personFields": "names"}' },
      }),
    )
    const call = vi.mocked(client.googleGet).mock.calls.at(-1)
    expect(call?.[1]).toMatch(
      /\/v1\/people:batchGet\?resourceNames=people%2Fc1&resourceNames=people%2Fc2$/,
    )
    expect(call?.[2]).toEqual({ personFields: 'names' })
  })

  it('fillPath substitutes and leaves query params', () => {
    const [path, query] = fillPath('/files/{fileId}/permissions', { fileId: 'f1', pageSize: 5 })
    expect(path).toBe('/files/f1/permissions')
    expect(query).toEqual({ pageSize: 5 })
    expect(() => fillPath('/files/{fileId}', {})).toThrow('path parameter fileId is missing')
  })

  it('documents get hits the docs api', async () => {
    vi.mocked(client.googleGet).mockResolvedValue({ documentId: 'd1', title: 'T' })
    const result = await runGwsMethod(
      method('docs.documents.get'),
      CLIENT,
      [],
      [],
      context({ flags: { params: '{"documentId": "d1"}' } }),
    )
    if (result === null) throw new Error('expected result')
    const [out, io] = result
    expect(io.exitCode).toBe(0)
    expect(JSON.parse(DEC.decode(out as Uint8Array))).toEqual({ documentId: 'd1', title: 'T' })
    const url = vi.mocked(client.googleGet).mock.calls.at(-1)?.[1]
    expect(url).toMatch(/\/v1\/documents\/d1$/)
  })

  it('files list follows nextPageToken with --page-all', async () => {
    vi.mocked(client.googleGet)
      .mockReset()
      .mockResolvedValueOnce({ files: [{ id: 'a' }], nextPageToken: 't1' })
      .mockResolvedValueOnce({ files: [{ id: 'b' }], nextPageToken: 't2' })
      .mockResolvedValueOnce({ files: [{ id: 'c' }] })
    const result = await runGwsMethod(
      method('drive.files.list'),
      CLIENT,
      [],
      [],
      context({ flags: { page_all: true, page_delay: '0' } }),
    )
    if (result === null) throw new Error('expected result')
    expect(result[1].exitCode).toBe(0)
    const calls = vi.mocked(client.googleGet).mock.calls
    expect(calls.length).toBe(3)
    expect(calls.map((c) => (c[2] as Record<string, string> | undefined)?.pageToken)).toEqual([
      undefined,
      't1',
      't2',
    ])
    const lines = DEC.decode(result[0] as Uint8Array)
      .trimEnd()
      .split('\n')
    expect(lines.map((l) => (JSON.parse(l) as { files: { id: string }[] }).files[0]?.id)).toEqual([
      'a',
      'b',
      'c',
    ])
  })

  it('stops paging on a token it has already followed', async () => {
    vi.mocked(client.googleGet)
      .mockReset()
      .mockResolvedValueOnce({ files: [{ id: 'a' }], nextPageToken: 't1' })
      .mockResolvedValueOnce({ files: [{ id: 'b' }], nextPageToken: 't1' })
      .mockResolvedValueOnce({ files: [{ id: 'c' }] })
    const result = await runGwsMethod(
      method('drive.files.list'),
      CLIENT,
      [],
      [],
      context({ flags: { page_all: true, page_delay: '0' } }),
    )
    if (result === null) throw new Error('expected result')
    expect(vi.mocked(client.googleGet).mock.calls.length).toBe(2)
    const [out, io] = result
    expect([io.exitCode, DEC.decode(await materialize(io.stderr))]).toEqual([
      1,
      'gws: next page repeats t1\n',
    ])
    const lines = DEC.decode(out as Uint8Array)
      .trimEnd()
      .split('\n')
    expect(lines.map((l) => (JSON.parse(l) as { files: { id: string }[] }).files[0]?.id)).toEqual([
      'a',
      'b',
    ])
  })

  it('holds its pages to the workspace budget', async () => {
    let n = 0
    vi.mocked(client.googleGet)
      .mockReset()
      .mockImplementation(() => {
        n += 1
        return Promise.resolve({ files: [{ id: 'x'.repeat(600) }], nextPageToken: `t${String(n)}` })
      })
    await expect(
      runWithMemory(new MemoryBudget(2000, () => 0), () =>
        runGwsMethod(
          method('drive.files.list'),
          CLIENT,
          [],
          [],
          context({ flags: { page_all: true, page_delay: '0' } }),
        ),
      ),
    ).rejects.toThrow(MemoryExhausted)
    expect(n).toBeLessThan(10)
  })

  it('stops paging on the page token it was given', async () => {
    vi.mocked(client.googleGet).mockReset().mockResolvedValue({ files: [], nextPageToken: 't1' })
    const result = await runGwsMethod(
      method('drive.files.list'),
      CLIENT,
      [],
      [],
      context({ flags: { page_all: true, page_delay: '0', params: '{"pageToken": "t1"}' } }),
    )
    if (result === null) throw new Error('expected result')
    expect(vi.mocked(client.googleGet).mock.calls.length).toBe(1)
    expect([result[1].exitCode, DEC.decode(await materialize(result[1].stderr))]).toEqual([
      1,
      'gws: next page repeats t1\n',
    ])
  })

  it('keeps a single page that fits the room exactly', async () => {
    vi.mocked(client.googleGet).mockReset().mockResolvedValue({})
    const result = await runWithMemory(new MemoryBudget(3, () => 0), () =>
      runGwsMethod(method('drive.files.list'), CLIENT, [], [], context()),
    )
    if (result === null) throw new Error('expected result')
    expect([result[1].exitCode, DEC.decode(result[0] as Uint8Array)]).toEqual([0, '{}\n'])
  })

  it('multi-page output is newline-terminated NDJSON', async () => {
    vi.mocked(client.googleGet)
      .mockReset()
      .mockResolvedValueOnce({ files: [], nextPageToken: 't1' })
      .mockResolvedValueOnce({ files: [] })
    const result = await runGwsMethod(
      method('drive.files.list'),
      CLIENT,
      [],
      [],
      context({ flags: { page_all: true, page_delay: '0' } }),
    )
    if (result === null) throw new Error('expected result')
    expect(DEC.decode(result[0] as Uint8Array)).toBe(
      '{"files":[],"nextPageToken":"t1"}\n{"files":[]}\n',
    )
  })

  it('single-page output is pretty JSON', async () => {
    vi.mocked(client.googleGet).mockReset().mockResolvedValue({ files: [] })
    const result = await runGwsMethod(method('drive.files.list'), CLIENT, [], [], context())
    if (result === null) throw new Error('expected result')
    expect(DEC.decode(result[0] as Uint8Array)).toBe('{\n  "files": []\n}\n')
  })

  it('--page-limit stops early', async () => {
    vi.mocked(client.googleGet)
      .mockReset()
      .mockResolvedValueOnce({ files: [], nextPageToken: 't1' })
      .mockResolvedValueOnce({ files: [], nextPageToken: 't2' })
      .mockResolvedValueOnce({ files: [] })
    const result = await runGwsMethod(
      method('drive.files.list'),
      CLIENT,
      [],
      [],
      context({ flags: { page_all: true, page_delay: '0', page_limit: '2' } }),
    )
    if (result === null) throw new Error('expected result')
    expect(vi.mocked(client.googleGet).mock.calls.length).toBe(2)
    expect(
      DEC.decode(result[0] as Uint8Array)
        .trimEnd()
        .split('\n').length,
    ).toBe(2)
  })

  // Non-ASCII digits are rejected too, so the flag accepts exactly what
  // Python's isascii() + isdigit() accepts.
  it.each(['x', '-1', '1.5', '١٢', '²'])('rejects --page-limit %s', async (raw) => {
    const result = await runGwsMethod(
      method('drive.files.list'),
      CLIENT,
      [],
      [],
      context({ flags: { page_limit: raw } }),
    )
    if (result === null) throw new Error('expected result')
    expect(result[1].exitCode).toBe(3)
    expect(JSON.parse(DEC.decode(result[0] as Uint8Array))).toMatchObject({
      error: { reason: 'validationError' },
    })
  })

  it.each(['18446744073709551616', '100000000000000000000'])(
    'returns a validation error for --page-delay overflow %s',
    async (raw) => {
      const result = await runGwsMethod(
        method('drive.files.list'),
        CLIENT,
        [],
        [],
        context({ flags: { page_delay: raw } }),
      )
      if (result === null) throw new Error('expected result')
      expect(result[1].exitCode).toBe(3)
      expect(DEC.decode(result[0] as Uint8Array)).toContain('--page-delay <MS>')
      expect(DEC.decode(result[0] as Uint8Array)).toContain('number too large')
    },
  )

  it('caps --page-all at ten pages by default', async () => {
    let i = 0
    const get = vi
      .mocked(client.googleGet)
      .mockReset()
      .mockImplementation(() => Promise.resolve({ files: [], nextPageToken: String(++i) }))
    const result = await runGwsMethod(
      method('drive.files.list'),
      CLIENT,
      [],
      [],
      context({ flags: { page_all: true, page_delay: '0' } }),
    )
    if (result === null) throw new Error('expected result')
    expect(result[1].exitCode).toBe(0)
    expect(get).toHaveBeenCalledTimes(10)
    expect(
      DEC.decode(result[0] as Uint8Array)
        .trimEnd()
        .split('\n'),
    ).toHaveLength(10)
  })

  it('previews a write without creating a file', async () => {
    const post = vi.mocked(client.googleRequest).mockReset()
    const result = await runGwsMethod(
      method('drive.files.create'),
      CLIENT,
      [],
      [],
      context({ flags: { dry_run: true, json: '{}' } }),
    )
    if (result === null) throw new Error('expected result')
    expect(result[1].exitCode).toBe(0)
    expect(JSON.parse(DEC.decode(result[0] as Uint8Array))).toMatchObject({
      body: {},
      method: 'POST',
      dry_run: true,
    })
    expect(post).not.toHaveBeenCalled()
  })

  it.each([
    ['csv', 'id,name,owner,ts\n123,"Alpha, new","{""name"":""x""}",\n456,Beta,,true\n\n'],
    [
      'yaml',
      '\nfiles:\n  - \n    id: "123"\n    name: "Alpha, new"\n    owner:\n      name: "x"\n  - \n    id: "456"\n    name: "Beta"\n    ts: true\nnextPageToken: "z"\n',
    ],
    [
      'table',
      'id   name        owner.name  ts  \n───  ──────────  ──────────  ────\n123  Alpha, new  x               \n456  Beta                    true\n\n',
    ],
  ])('matches gws list output for %s', async (format, expected) => {
    const data = {
      files: [
        { name: 'Alpha, new', id: '123', owner: { name: 'x' } },
        { name: 'Beta', id: '456', ts: true },
      ],
      nextPageToken: 'z',
    }
    vi.mocked(client.googleGet).mockReset().mockResolvedValue(data)
    const result = await runGwsMethod(
      method('drive.files.list'),
      CLIENT,
      [],
      [],
      context({ flags: { format } }),
    )
    if (result === null) throw new Error('expected result')
    expect(result[1].exitCode).toBe(0)
    expect(DEC.decode(result[0] as Uint8Array)).toEqual(expected)
  })

  it.each([
    ['YML', 'yaml'],
    ['Csv', 'csv'],
  ])('accepts the %s format alias for previews', async (name, fmt) => {
    const result = await runGwsMethod(
      method('drive.files.list'),
      CLIENT,
      [],
      [],
      context({ flags: { format: name, dry_run: true } }),
    )
    if (result === null) throw new Error('expected result')
    expect(await result[1].stderrStr()).toBe('')
    expect(result[0]).toEqual(
      render(
        {
          dry_run: true,
          body: null,
          method: 'GET',
          is_multipart_upload: false,
          query_params: [],
          url: 'https://www.googleapis.com/drive/v3/files',
        },
        fmt,
      ),
    )
  })

  it('preserves raw bytes in the format warning', () => {
    const [fmt, io] = outputFormat('\udcff')
    expect(fmt).toBe('json')
    expect(io.stderr).toEqual(
      encodeText(
        "warning: unknown output format '\udcff'; falling back to json (valid options: json, table, yaml, csv)\n",
      ),
    )
  })

  it('prints the format warning before a validation error', async () => {
    const result = await runGwsMethod(
      method('drive.files.list'),
      CLIENT,
      [],
      [],
      context({ flags: { format: 'BAD', params: 'notjson' } }),
    )
    if (result === null) throw new Error('expected result')
    expect(result[1].exitCode).toBe(3)
    expect(await result[1].stderrStr()).toBe(
      "warning: unknown output format 'bad'; falling back to json (valid options: json, table, yaml, csv)\n" +
        'error[validation]: Invalid --params JSON: expected ident at line 1 column 2\n',
    )
  })

  it('files delete outputs nothing', async () => {
    vi.mocked(client.googleRequest).mockResolvedValue(undefined)
    const result = await runGwsMethod(
      method('drive.files.delete'),
      CLIENT,
      [],
      [],
      context({ flags: { params: '{"fileId": "f1"}' } }),
    )
    if (result === null) throw new Error('expected result')
    expect(result[0]).toBeNull()
    expect(result[1].exitCode).toBe(0)
  })

  it('runs a passthrough through its installed handler, a delete as a write', async () => {
    vi.mocked(client.googleRequest).mockResolvedValue(undefined)
    const handler = GWS.handlers['drive files delete']
    if (handler?.fn == null) throw new Error('no drive files delete handler')
    const result = await handler.fn(
      CLIENT,
      [],
      [],
      context({ flags: { params: '{"fileId": "f1"}' } }),
    )
    if (result === null) throw new Error('expected result')
    expect([result[0], result[1].exitCode, handler.write]).toEqual([null, 0, true])
  })

  it('files create requires a body', async () => {
    const result = await runGwsMethod(method('drive.files.create'), CLIENT, [], [], context())
    if (result === null) throw new Error('expected result')
    expect(result[1].exitCode).toBe(2)
  })

  it('malformed --json is a validation error', async () => {
    const result = await runGwsMethod(
      method('drive.files.create'),
      CLIENT,
      [],
      [],
      context({ flags: { json: '{not json' } }),
    )
    if (result === null) throw new Error('expected result')
    expect(result[1].exitCode).toBe(3)
    expect(DEC.decode(result[1].stderr as Uint8Array)).toBe(
      'error[validation]: Invalid --json body: key must be a string at line 1 column 2\n',
    )
  })

  it('requires a JSON object for a request body', async () => {
    const result = await runGwsMethod(
      method('drive.files.create'),
      CLIENT,
      [],
      [],
      context({ flags: { json: '[1]' } }),
    )
    if (result === null) throw new Error('expected result')
    expect(result[1].exitCode).toBe(3)
    expect(DEC.decode(result[1].stderr as Uint8Array)).toBe(
      'error[validation]: Request body failed schema validation:\n- $: Expected object\n',
    )
  })

  it('reports missing path parameters as validation errors', async () => {
    const result = await runGwsMethod(
      method('docs.documents.get'),
      CLIENT,
      [],
      [],
      context({ flags: { params: '{}' } }),
    )
    if (result === null) throw new Error('expected result')
    expect(result[1].exitCode).toBe(3)
    expect(DEC.decode(result[0] as Uint8Array)).toContain('path parameter documentId is missing')
  })

  // Twin of test_paging_stops_on_an_empty_page_token.
  it('stops paging on an empty page token', async () => {
    vi.mocked(client.googleGet)
      .mockReset()
      .mockResolvedValueOnce({ files: [{ id: 'a' }], nextPageToken: '' })
    const result = await runGwsMethod(
      method('drive.files.list'),
      CLIENT,
      [],
      [],
      context({ flags: { page_all: true, page_delay: '0' } }),
    )
    if (result === null) throw new Error('expected result')
    expect(result[1].exitCode).toBe(0)
    expect(vi.mocked(client.googleGet).mock.calls.length).toBe(1)
  })

  it('permissions create posts the body', async () => {
    vi.mocked(client.googleRequest).mockResolvedValue({ id: 'p1' })
    const result = await runGwsMethod(
      method('drive.permissions.create'),
      CLIENT,
      [],
      [],
      context({
        flags: { params: '{"fileId": "f1"}', json: '{"role": "reader", "type": "anyone"}' },
      }),
    )
    if (result === null) throw new Error('expected result')
    expect(JSON.parse(DEC.decode(result[0] as Uint8Array))).toEqual({ id: 'p1' })
    const call = vi.mocked(client.googleRequest).mock.calls.at(-1)
    expect(call?.[2]).toMatch(/\/files\/f1\/permissions$/)
    expect(call?.[3]?.json).toEqual({ role: 'reader', type: 'anyone' })
  })

  it('previews an encoded export with sorted query parameters without a workspace', async () => {
    const flags = {
      dry_run: true,
      output: 'test.pdf',
      params: '{"fileId":"a-b","mimeType":"application/pdf","fields":"id"}',
    }
    const exportMethod = method('drive.files.export')
    const result = await runGwsMethod(exportMethod, CLIENT, [], [], context({ flags }))
    if (result === null) throw new Error('expected result')
    expect(result[1].exitCode).toBe(0)
    const preview = JSON.parse(DEC.decode(result[0] as Uint8Array)) as {
      url: string
      query_params: string[][]
    }
    expect(preview.url).toMatch(/\/files\/a%2Db\/export$/)
    expect(preview.query_params).toEqual([
      ['fields', 'id'],
      ['mimeType', 'application/pdf'],
    ])
    flags.dry_run = false
    await expect(runGwsMethod(exportMethod, CLIENT, [], [], context({ flags }))).rejects.toThrow(
      'gws download needs a workspace',
    )
  })

  it('requires a MIME type to export', async () => {
    const result = await runGwsMethod(
      method('drive.files.export'),
      CLIENT,
      [],
      [],
      context({ flags: { params: '{"fileId":"f1"}' } }),
    )
    if (result === null) throw new Error('expected result')
    expect(result[1].exitCode).toBe(3)
    expect(JSON.parse(DEC.decode(result[0] as Uint8Array))).toMatchObject({
      error: { reason: 'validationError' },
    })
  })

  it('keeps the first page and token by default', async () => {
    const page = { files: [], nextPageToken: 'second' }
    vi.mocked(client.googleGet).mockReset().mockResolvedValue(page)
    const result = await runGwsMethod(method('drive.files.list'), CLIENT, [], [], context())
    if (result === null) throw new Error('expected result')
    expect(JSON.parse(DEC.decode(result[0] as Uint8Array))).toEqual(page)
    expect(vi.mocked(client.googleGet)).toHaveBeenCalledTimes(1)
  })

  // Twin of test_a_write_asking_for_media_is_still_sent.
  it('still sends a write that asks for media', async () => {
    vi.mocked(client.googleGetStream).mockReset()
    vi.mocked(client.googleRequest).mockReset().mockResolvedValue({ id: 'f1' })
    const flags = { params: '{"fileId": "f1", "alt": "media"}', json: '{"name": "renamed.pdf"}' }
    await runGwsMethod(method('drive.files.update'), CLIENT, [], [], context({ flags }))
    expect(vi.mocked(client.googleGetStream)).not.toHaveBeenCalled()
    const call = vi.mocked(client.googleRequest).mock.calls.at(-1)
    expect([call?.[1], call?.[3]?.json]).toEqual(['PATCH', { name: 'renamed.pdf' }])
  })

  it.each([true, false])(
    'streams the response to a file and closes it (media=%s)',
    async (media) => {
      const events: string[] = []
      vi.mocked(client.googleGetStream)
        .mockReset()
        .mockImplementation(async function* (_tm, url, onResponse) {
          events.push(url)
          onResponse?.({ 'content-type': 'application/pdf' })
          try {
            yield await Promise.resolve(new TextEncoder().encode('%PDF'))
            yield new TextEncoder().encode('-1.4')
          } finally {
            events.push('closed')
          }
        })
      const flags: Record<string, string> = media
        ? { params: '{"fileId":"f1","alt":"media"}' }
        : { params: '{"fileId":"f1","mimeType":"application/pdf"}', output: 'custom.pdf' }
      const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
      try {
        const result = await runGwsMethod(
          method(media ? 'drive.files.get' : 'drive.files.export'),
          CLIENT,
          [],
          [],
          context({ vfs: ws.vfs, flags }),
        )
        if (result === null) throw new Error('expected result')
        expect(result[1].exitCode).toBe(0)
        expect(
          events[0]?.endsWith(
            media ? '/files/f1?alt=media' : '/files/f1/export?mimeType=application%2Fpdf',
          ),
        ).toBe(true)
        expect(events.slice(1)).toEqual(['closed'])
        const name = media ? 'download.pdf' : '/custom.pdf'
        expect(JSON.parse(DEC.decode(result[0] as Uint8Array))).toEqual({
          bytes: 8,
          mimeType: 'application/pdf',
          saved_file: name,
          status: 'success',
        })
        expect(DEC.decode(await ws.vfs.read(media ? '/download.pdf' : name))).toBe('%PDF-1.4')
      } finally {
        await ws.close()
      }
    },
  )
  it.each([
    [null, '{"z":1}', '{\n  "z": 1\n}\n'],
    ['application/json', '{"z":1}', '{\n  "z": 1\n}\n'],
    ['application/json', 'oops', 'oops\n'],
    ['application/json', '', ''],
  ] as const)('keeps a JSON response on stdout (%j, %j)', async (mime, data, expected) => {
    vi.mocked(client.googleGetStream)
      .mockReset()
      .mockImplementation(async function* (_tm, _url, onResponse) {
        onResponse?.(mime === null ? {} : { 'content-type': mime })
        if (data) yield await Promise.resolve(new TextEncoder().encode(data))
      })
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const flags = { params: '{"fileId":"f","alt":"media"}', output: 'unused.json' }
      const result = await runGwsMethod(
        method('drive.files.get'),
        CLIENT,
        [],
        [],
        context({ vfs: ws.vfs, flags }),
      )
      if (result === null) throw new Error('expected result')
      expect(result[1].exitCode).toBe(0)
      expect(DEC.decode((result[0] as Uint8Array | null) ?? undefined)).toEqual(expected)
      expect((await ws.shell('test ! -e /unused.json')).exitCode).toBe(0)
    } finally {
      await ws.close()
    }
  })

  it.each([
    ['missing/out.pdf', 5, 'internalError'],
    ['bad\nfile', 3, 'validationError'],
    ['same.pdf', 1, 'notFound'],
  ] as const)('returns a structured error for %j', async (output, code, reason) => {
    vi.mocked(client.googleGetStream)
      .mockReset()
      .mockImplementation(async function* (_tm, _url, onResponse) {
        if (code === 1) throw new GoogleApiError('File not found', 404, 'notFound')
        onResponse?.({ 'content-type': 'application/pdf' })
        yield await Promise.resolve(new TextEncoder().encode('%PDF'))
      })
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell('echo keep > /same.pdf')
      const flags = { params: '{"fileId":"f","mimeType":"application/pdf"}', output }
      const result = await runGwsMethod(
        method('drive.files.export'),
        CLIENT,
        [],
        [],
        context({ vfs: ws.vfs, flags }),
      )
      if (result === null) throw new Error('expected result')
      expect(result[1].exitCode).toBe(code)
      expect(JSON.parse(DEC.decode(result[0] as Uint8Array))).toMatchObject({ error: { reason } })
      expect(DEC.decode(await ws.vfs.read('/same.pdf'))).toBe('keep\n')
    } finally {
      await ws.close()
    }
  })
})

it.each([
  ['--bad', 'No service specified. Usage: office <service>'],
  ['typo', "Unknown service 'typo'. Known services: drive, sheets"],
  ['gmail send', "a similar subcommand exists: '+send'"],
  ['gmail +read --bad', 'Usage: office +read [OPTIONS] --id <ID>'],
  ['gmail +read --id m --format bad', 'possible values: text, json'],
  [
    'sheets +append --spreadsheet s --dry-run --values x --values y',
    "the argument '--values <VALUES>' cannot be used multiple times",
  ],
  ['docs +write --document d --text text stray --dry-run', "unexpected argument 'stray' found"],
  ["drive files list --params '[]'", 'Invalid --params JSON: expected a map'],
])('reports the same validation error on both streams for %s', async (args, detail) => {
  const ws = new Workspace({})
  ws.registerCli('office', GWS, { accessToken: 'fixture' })
  try {
    const result = await ws.shell(`office ${args}`)
    expect(result.exitCode).toBe(3)
    const { error } = JSON.parse(result.stdoutText) as { error: { message: string } }
    expect(error).toMatchObject({ code: 400, reason: 'validationError' })
    expect(error.message).toContain(detail)
    expect(result.stderrText).toBe(`error[validation]: ${error.message}\n`)
  } finally {
    await ws.close()
  }
})

it.each([
  `delete --params '{"fileId":"a"}' stray`,
  `delete --params '{"fileId":"a"}' --params '{"fileId":"b"}'`,
  `create --json '{}' --json '{}'`,
])('refuses invalid write arguments before dispatch for %s', async (args) => {
  const request = vi.mocked(client.googleRequest).mockReset()
  const ws = new Workspace({})
  ws.registerCli('gws', GWS, { accessToken: 'fixture' })
  try {
    const result = await ws.shell(`gws drive files ${args}`)
    expect(request).not.toHaveBeenCalled()
    expect(result.exitCode).toBe(3)
    const { error } = JSON.parse(result.stdoutText) as {
      error: { message: string; reason: string }
    }
    expect(error.reason).toBe('validationError')
    expect(error.message).toContain('Usage: gws files ')
    expect(result.stderrText).toBe(`error[validation]: ${error.message}\n`)
  } finally {
    await ws.close()
  }
})

describe('gws downloads through the shell', () => {
  const exportCmd = `gws drive files export --params '{"fileId":"f","mimeType":"application/pdf"}'`

  it('blocks implicit and explicit downloads under a read-only command policy', async () => {
    const stream = vi.mocked(client.googleGetStream).mockReset()
    const get = vi.mocked(client.googleGet).mockReset().mockResolvedValue({})
    const ws = new Workspace(
      { '/': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        policies: [
          {
            preCommand: (ctx: CommandContext): Action | null =>
              ctx.write === true ? { kind: 'deny', reason: 'read only' } : null,
          },
        ],
      },
    )
    ws.registerCli('gws', GWS, { accessToken: 'fixture' })
    const media = `gws drive files get --params='{"alt":"media","fileId":"f"}'`
    try {
      for (const line of [exportCmd, exportCmd + ' -o saved', media, media + ' --output saved']) {
        const result = await ws.shell(line)
        expect(result.exitCode).toBe(126)
        expect(result.stderrText).toContain('Permission denied')
      }
      expect(stream).not.toHaveBeenCalled()
      expect(get).not.toHaveBeenCalled()
      expect((await ws.shell(exportCmd + ' --dry-run')).exitCode).toBe(0)
      const meta = `gws drive files get --params '{"fileId":"f"}' -o unused`
      expect((await ws.shell(meta)).exitCode).toBe(0)
      expect(get).toHaveBeenCalledTimes(1)
      expect((await ws.shell('gws drive files list')).exitCode).toBe(0)
      expect((await ws.shell('gws drive files list --params bad')).exitCode).not.toBe(0)
      expect(get).toHaveBeenCalledTimes(2)
      expect(stream).not.toHaveBeenCalled()
    } finally {
      await ws.close()
    }
  })

  it.each([
    [' -o link', '/work/link', '/other/keep.pdf'],
    [' -o link', '/work/link', '/work/keep.pdf'],
    [' -o link/../keep.pdf', '/work/link', '/other/sub'],
    ['', '/work/download.pdf', '/other/keep.pdf'],
  ] as const)(
    'refuses a redirected download %s via %s to %s',
    async (output, link, replacement) => {
      const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
      ws.registerCli('gws', GWS, { accessToken: 'fixture' })
      vi.mocked(client.googleGetStream)
        .mockReset()
        .mockImplementation(async function* (_tm, _url, onResponse) {
          await ws.vfs.unlink(link)
          await ws.vfs.symlink(link, replacement)
          onResponse?.({ 'content-type': 'application/pdf' })
          yield new TextEncoder().encode('new')
        })
      try {
        const setup = await ws.shell(
          'mkdir -p /work/inner/sub /other/sub && cd /work && echo original > inside.pdf && echo keep > keep.pdf && echo outside > /other/keep.pdf',
        )
        expect(setup.exitCode).toBe(0)
        await ws.vfs.symlink(link, output.includes('..') ? '/work/inner/sub' : '/work/inside.pdf')
        const result = await ws.shell(exportCmd + output)
        expect(result.exitCode).toBe(5)
        expect(result.stdoutText).toContain('Permission denied')
        expect(DEC.decode(await ws.vfs.read('/work/inside.pdf'))).toBe('original\n')
        expect(DEC.decode(await ws.vfs.read('/work/keep.pdf'))).toBe('keep\n')
        expect(DEC.decode(await ws.vfs.read('/other/keep.pdf'))).toBe('outside\n')
      } finally {
        await ws.close()
      }
    },
  )

  it('preserves output path checks and follows links before dotdot', async () => {
    vi.mocked(client.googleGetStream)
      .mockReset()
      .mockImplementation(async function* (_tm, _url, onResponse) {
        onResponse?.({ 'content-type': 'application/pdf' })
        yield await Promise.resolve(new TextEncoder().encode('new'))
      })
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    ws.registerCli('gws', GWS, { accessToken: 'fixture' })
    try {
      const setup = await ws.shell(
        'mkdir -p /work/sub/dir /else/dir && cd /work && ln -s /work/sub/dir link && ln -s /else/dir out && echo keep > saved',
      )
      expect(setup.exitCode).toBe(0)
      for (const path of ['missing/../saved', 'saved/', "''"]) {
        expect((await ws.shell(`${exportCmd} -o ${path}`)).exitCode).toBe(5)
      }
      expect((await ws.shell(`${exportCmd} -o out/../saved`)).exitCode).toBe(3)
      expect(DEC.decode(await ws.vfs.read('/work/saved'))).toBe('keep\n')
      expect((await ws.shell('test ! -e /else/saved')).exitCode).toBe(0)
      const result = await ws.shell(`${exportCmd} -o link/../saved`)
      expect(result.exitCode).toBe(0)
      expect(JSON.parse(result.stdoutText)).toMatchObject({ saved_file: '/work/sub/saved' })
      expect(DEC.decode(await ws.vfs.read('/work/sub/saved'))).toBe('new')
      expect(DEC.decode(await ws.vfs.read('/work/saved'))).toBe('keep\n')
    } finally {
      await ws.close()
    }
  })
})

describe('gws folder scope placement', () => {
  const SCOPED = googleApiClient({ clientId: 'cid', refreshToken: 'rt', folderId: 'F1' })

  it('declares shared drive support alongside an injected parent', async () => {
    vi.mocked(client.googleRequest).mockReset().mockResolvedValue({ id: 'f9' })
    await runGwsMethod(
      method('drive.files.create'),
      SCOPED,
      [],
      [],
      context({ flags: { json: '{"name": "n"}' } }),
    )
    const call = vi.mocked(client.googleRequest).mock.calls.at(-1)
    expect(call?.[3]?.json).toEqual({ name: 'n', parents: ['F1'] })
    expect(call?.[3]?.params).toEqual({ supportsAllDrives: 'true' })
  })

  it('leaves an explicit parents array a passthrough', async () => {
    vi.mocked(client.googleRequest).mockReset().mockResolvedValue({ id: 'f9' })
    await runGwsMethod(
      method('drive.files.create'),
      SCOPED,
      [],
      [],
      context({ flags: { json: '{"name": "n", "parents": ["OTHER"]}' } }),
    )
    const call = vi.mocked(client.googleRequest).mock.calls.at(-1)
    expect(call?.[3]?.json).toEqual({ name: 'n', parents: ['OTHER'] })
    expect(call?.[3]?.params).not.toHaveProperty('supportsAllDrives')
  })

  it('declares shared drive support on the relocation patch', async () => {
    vi.mocked(client.googleRequest).mockReset().mockResolvedValue({ spreadsheetId: 's1' })
    vi.mocked(client.googlePatch).mockReset().mockResolvedValue({ id: 's1' })
    await runGwsMethod(
      method('sheets.spreadsheets.create'),
      SCOPED,
      [],
      [],
      context({ flags: { json: '{"properties": {"title": "T"}}' } }),
    )
    expect(vi.mocked(client.googlePatch).mock.calls.at(-1)?.[3]).toEqual({
      addParents: 'F1',
      removeParents: 'root',
      supportsAllDrives: 'true',
    })
  })

  it("treats an explicitly empty parents array as the caller's", async () => {
    vi.mocked(client.googleRequest).mockReset().mockResolvedValue({ id: 'f9' })
    await runGwsMethod(
      method('drive.files.create'),
      SCOPED,
      [],
      [],
      context({ flags: { json: '{"name": "n", "parents": []}' } }),
    )
    const call = vi.mocked(client.googleRequest).mock.calls.at(-1)
    expect(call?.[3]?.json).toEqual({ name: 'n', parents: [] })
    expect(call?.[3]?.params).not.toHaveProperty('supportsAllDrives')
  })

  it('places nothing for an unscoped install', async () => {
    vi.mocked(client.googleRequest).mockReset().mockResolvedValue({ spreadsheetId: 's1' })
    vi.mocked(client.googlePatch).mockReset()
    await runGwsMethod(
      method('sheets.spreadsheets.create'),
      CLIENT,
      [],
      [],
      context({ flags: { json: '{"properties": {"title": "T"}}' } }),
    )
    expect(vi.mocked(client.googlePatch).mock.calls.length).toBe(0)
  })
})
