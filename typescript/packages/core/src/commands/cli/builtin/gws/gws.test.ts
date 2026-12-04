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
import { readPrefix } from '../../../../io/cooperative.ts'
import { MemoryExhausted } from '../../../../io/errors.ts'
import { MemoryBudget, runWithMemory } from '../../../../io/memory.ts'
import { materialize } from '../../../../io/types.ts'
import type { GoogleConfig } from '../../../../core/google/config.ts'
import { CLIRegistry } from '../../../../workspace/cli/registry.ts'
import { cliSpecFor } from '../../specs.ts'
import { fillPath, runGwsMethod } from './api.ts'
import { GWS, googleApiAccessor } from './index.ts'
import '../../../../clis/gws.ts'
import { GWS_METHODS } from './methods.ts'
import { context } from '../../../../../tests/workspace/fixtures/context.ts'

const DEC = new TextDecoder()

const METHODS = new Map(GWS_METHODS.map((m) => [`${m.service}.${m.resource}.${m.method}`, m]))

const ACCESSOR = googleApiAccessor({ clientId: 'cid', refreshToken: 'rt' })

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

  it('keeps the bespoke verbs without the plus marker', () => {
    expect(
      leaf('gmail')
        .subcommands.slice(-6)
        .map((v) => v.name),
    ).toEqual(['send', 'read', 'reply', 'reply-all', 'forward', 'triage'])
    expect(
      leaf('sheets')
        .subcommands.slice(-3)
        .map((v) => v.name),
    ).toEqual(['read', 'write', 'append'])
    expect(GWS.handlers[['docs', 'write'].join(' ')]?.write).toBe(true)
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
    const install = new CLIRegistry().install('gws', GWS, {
      clientId: 'cid',
      refreshToken: 'rt',
      refreshFn,
    })
    expect((install.config as GoogleConfig).refreshFn).toBe(refreshFn)
  })
})

describe('gws api passthrough', () => {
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
      ACCESSOR,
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
    expect(() => fillPath('/files/{fileId}', {})).toThrow('must contain fileId')
  })

  it('documents get hits the docs api', async () => {
    vi.mocked(client.googleGet).mockResolvedValue({ documentId: 'd1', title: 'T' })
    const result = await runGwsMethod(
      method('docs.documents.get'),
      ACCESSOR,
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

  it('files list follows nextPageToken by default', async () => {
    vi.mocked(client.googleGet)
      .mockReset()
      .mockResolvedValueOnce({ files: [{ id: 'a' }], nextPageToken: 't1' })
      .mockResolvedValueOnce({ files: [{ id: 'b' }], nextPageToken: 't2' })
      .mockResolvedValueOnce({ files: [{ id: 'c' }] })
    const result = await runGwsMethod(method('drive.files.list'), ACCESSOR, [], [], context())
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
    const result = await runGwsMethod(method('drive.files.list'), ACCESSOR, [], [], context())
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
        runGwsMethod(method('drive.files.list'), ACCESSOR, [], [], context()),
      ),
    ).rejects.toThrow(MemoryExhausted)
    expect(n).toBeLessThan(10)
  })

  it('stops paging on the page token it was given', async () => {
    vi.mocked(client.googleGet).mockReset().mockResolvedValue({ files: [], nextPageToken: 't1' })
    const result = await runGwsMethod(
      method('drive.files.list'),
      ACCESSOR,
      [],
      [],
      context({ flags: { params: '{"pageToken": "t1"}' } }),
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
    const result = await runWithMemory(new MemoryBudget(2, () => 0), () =>
      runGwsMethod(method('drive.files.list'), ACCESSOR, [], [], context()),
    )
    if (result === null) throw new Error('expected result')
    expect([result[1].exitCode, DEC.decode(result[0] as Uint8Array)]).toEqual([0, '{}'])
  })

  it('multi-page output is newline-terminated NDJSON', async () => {
    vi.mocked(client.googleGet)
      .mockReset()
      .mockResolvedValueOnce({ files: [], nextPageToken: 't1' })
      .mockResolvedValueOnce({ files: [] })
    const result = await runGwsMethod(method('drive.files.list'), ACCESSOR, [], [], context())
    if (result === null) throw new Error('expected result')
    expect(DEC.decode(result[0] as Uint8Array)).toBe(
      '{"files":[],"nextPageToken":"t1"}\n{"files":[]}\n',
    )
  })

  it('single-page output has no trailing newline', async () => {
    vi.mocked(client.googleGet).mockReset().mockResolvedValue({ files: [] })
    const result = await runGwsMethod(method('drive.files.list'), ACCESSOR, [], [], context())
    if (result === null) throw new Error('expected result')
    expect(DEC.decode(result[0] as Uint8Array)).toBe('{"files":[]}')
  })

  it('--page-limit stops early', async () => {
    vi.mocked(client.googleGet)
      .mockReset()
      .mockResolvedValueOnce({ files: [], nextPageToken: 't1' })
      .mockResolvedValueOnce({ files: [], nextPageToken: 't2' })
      .mockResolvedValueOnce({ files: [] })
    const result = await runGwsMethod(
      method('drive.files.list'),
      ACCESSOR,
      [],
      [],
      context({ flags: { page_limit: '2' } }),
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
      ACCESSOR,
      [],
      [],
      context({ flags: { page_limit: raw } }),
    )
    if (result === null) throw new Error('expected result')
    expect(result[1].exitCode).toBe(2)
  })

  it('files delete outputs nothing', async () => {
    vi.mocked(client.googleRequest).mockResolvedValue(undefined)
    const result = await runGwsMethod(
      method('drive.files.delete'),
      ACCESSOR,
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
      ACCESSOR,
      [],
      [],
      context({ flags: { params: '{"fileId": "f1"}' } }),
    )
    if (result === null) throw new Error('expected result')
    expect([result[0], result[1].exitCode, handler.write]).toEqual([null, 0, true])
  })

  it('files create requires a body', async () => {
    const result = await runGwsMethod(method('drive.files.create'), ACCESSOR, [], [], context())
    if (result === null) throw new Error('expected result')
    expect(result[1].exitCode).toBe(2)
  })

  it('malformed --json is a usage error with the shared wording', async () => {
    const result = await runGwsMethod(
      method('drive.files.create'),
      ACCESSOR,
      [],
      [],
      context({ flags: { json: '{not json' } }),
    )
    if (result === null) throw new Error('expected result')
    expect(result[1].exitCode).toBe(2)
    expect(DEC.decode(result[1].stderr as Uint8Array)).toBe('--json must be valid JSON\n')
  })

  // Twin of test_a_json_flag_that_is_no_object_or_a_missing_placeholder_is_a_usage_error.
  it.each([
    ['drive.files.create', { json: '[1]' }, '--json must be a JSON object\n'],
    ['docs.documents.get', { params: '{}' }, '--params must contain documentId\n'],
  ])('%s refuses %j as a usage error', async (name, flags, stderr) => {
    const result = await runGwsMethod(method(name), ACCESSOR, [], [], context({ flags }))
    if (result === null) throw new Error('expected result')
    expect([result[1].exitCode, DEC.decode(result[1].stderr as Uint8Array)]).toEqual([2, stderr])
  })

  // Twin of test_paging_stops_on_an_empty_page_token.
  it('stops paging on an empty page token', async () => {
    vi.mocked(client.googleGet)
      .mockReset()
      .mockResolvedValueOnce({ files: [{ id: 'a' }], nextPageToken: '' })
    const result = await runGwsMethod(method('drive.files.list'), ACCESSOR, [], [], context())
    if (result === null) throw new Error('expected result')
    expect(result[1].exitCode).toBe(0)
    expect(vi.mocked(client.googleGet).mock.calls.length).toBe(1)
  })

  it('permissions create posts the body', async () => {
    vi.mocked(client.googleRequest).mockResolvedValue({ id: 'p1' })
    const result = await runGwsMethod(
      method('drive.permissions.create'),
      ACCESSOR,
      [],
      [],
      context({
        flags: { params: '{"fileId": "f1"}', json: '{"role": "reader", "type": "anyone"}' },
      }),
    )
    if (result === null) throw new Error('expected result')
    expect(DEC.decode(result[0] as Uint8Array)).toBe('{"id":"p1"}')
    const call = vi.mocked(client.googleRequest).mock.calls.at(-1)
    expect(call?.[2]).toMatch(/\/files\/f1\/permissions$/)
    expect(call?.[3]?.json).toEqual({ role: 'reader', type: 'anyone' })
  })

  // Twin of test_an_export_with_no_query_asks_the_bare_path.
  it('asks the bare path for an export with no query', async () => {
    vi.mocked(client.googleGetStream).mockReset()
    await runGwsMethod(
      method('drive.files.export'),
      ACCESSOR,
      [],
      [],
      context({ flags: { params: '{"fileId": "f1"}' } }),
    )
    expect(vi.mocked(client.googleGetStream).mock.calls[0]?.[1]).toMatch(/\/files\/f1\/export$/)
  })

  it('streams the file of a media download', async () => {
    vi.mocked(client.googleGetStream).mockReset()
    await runGwsMethod(
      method('drive.files.get'),
      ACCESSOR,
      [],
      [],
      context({ flags: { params: '{"fileId": "f1", "alt": "media"}' } }),
    )
    const url = vi.mocked(client.googleGetStream).mock.calls[0]?.[1]
    expect(url).toMatch(/\/files\/f1\?alt=media$/)
  })

  // Twin of test_a_write_asking_for_media_is_still_sent.
  it('still sends a write that asks for media', async () => {
    vi.mocked(client.googleGetStream).mockReset()
    vi.mocked(client.googleRequest).mockReset().mockResolvedValue({ id: 'f1' })
    const flags = { params: '{"fileId": "f1", "alt": "media"}', json: '{"name": "renamed.pdf"}' }
    await runGwsMethod(method('drive.files.update'), ACCESSOR, [], [], context({ flags }))
    expect(vi.mocked(client.googleGetStream)).not.toHaveBeenCalled()
    const call = vi.mocked(client.googleRequest).mock.calls.at(-1)
    expect([call?.[1], call?.[3]?.json]).toEqual(['PATCH', { name: 'renamed.pdf' }])
  })

  it.each([null, 4])('files export streams and closes after %s bytes', async (count) => {
    const events: string[] = []
    async function* exported(): AsyncGenerator<Uint8Array, void> {
      try {
        for (const part of ['%PDF', '-1.4']) {
          events.push('pull')
          yield await Promise.resolve(new TextEncoder().encode(part))
        }
      } finally {
        events.push('close')
      }
    }
    vi.mocked(client.googleGetStream).mockReturnValue(exported())
    const result = await runGwsMethod(
      method('drive.files.export'),
      ACCESSOR,
      [],
      [],
      context({ flags: { params: '{"fileId": "f1", "mimeType": "application/pdf"}' } }),
    )
    if (result?.[0] == null) throw new Error('expected output')
    expect(result[1].exitCode).toBe(0)
    expect(events).toEqual([])
    if (count === null) {
      expect(DEC.decode(await materialize(result[0]))).toBe('%PDF-1.4')
      expect(events).toEqual(['pull', 'pull', 'close'])
    } else {
      expect(DEC.decode(await readPrefix(result[0], count))).toBe('%PDF')
      expect(events).toEqual(['pull', 'close'])
    }
    const url = vi.mocked(client.googleGetStream).mock.calls.at(-1)?.[1]
    expect(url).toContain('/files/f1/export?mimeType=application%2Fpdf')
  })
})

describe('gws folder scope placement', () => {
  const SCOPED = googleApiAccessor({ clientId: 'cid', refreshToken: 'rt', folderId: 'F1' })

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
      ACCESSOR,
      [],
      [],
      context({ flags: { json: '{"properties": {"title": "T"}}' } }),
    )
    expect(vi.mocked(client.googlePatch).mock.calls.length).toBe(0)
  })
})
