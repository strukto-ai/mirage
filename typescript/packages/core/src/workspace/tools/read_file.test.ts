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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ContentType, FileStat, FileType, MountMode } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Workspace } from '../workspace/workspace.ts'
import { mediaOf, readWorkspaceFile } from './read_file.ts'

const ENC = new TextEncoder()
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1,
  0, 0, 0, 1, 8, 2, 0, 0, 0,
])
const PDF = ENC.encode('%PDF-1.4\n')
const ELF = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, ...new Array<number>(57).fill(0)])

let ws: Workspace

beforeEach(() => {
  ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
})

afterEach(async () => {
  vi.restoreAllMocks()
  await ws.close()
})

describe('readWorkspaceFile', () => {
  it.each([
    // The extension decides, whatever the bytes say.
    ['/a.json', ENC.encode('{}'), 'text', 'application/json'],
    ['/a.JSONL', ENC.encode('{}\n'), 'text', 'application/json'],
    ['/a.svg', ENC.encode('<svg/>'), 'text', 'image/svg+xml'],
    ['/a.py', PNG, 'text', 'text/plain'],
    ['/a.png', ENC.encode('not a png'), 'image', 'image/png'],
    ['/a.pdf', PDF, 'file', 'application/pdf'],
    ['/a.bin', ENC.encode('text'), 'binary', 'application/octet-stream'],
    // A name with none is read as `file -i` reads its bytes.
    ['/d.x/plain', ENC.encode('hello\n'), 'text', 'text/plain'],
    ['/script', ENC.encode('#!/bin/sh\necho hi\n'), 'text', 'text/plain'],
    ['/object', ENC.encode('{"a": 1}\n'), 'text', 'application/json'],
    ['/empty', new Uint8Array(), 'text', 'text/plain'],
    ['/picture', PNG, 'image', 'image/png'],
    ['/paper', PDF, 'file', 'application/pdf'],
    ['/program', ELF, 'binary', 'application/octet-stream'],
  ])('reads %s as its name or its bytes say', async (path, data, kind, mimeType) => {
    await ws.vfs.mkdir('/d.x')
    await ws.vfs.write(path, data)
    const found = await readWorkspaceFile(ws.vfs, path)
    expect(found).toMatchObject({ path, kind, mimeType, bytes: data.byteLength })
  })

  it.each([
    [ContentType.CSV, 'text', 'text/csv'],
    [ContentType.PDF, 'file', 'application/pdf'],
    [ContentType.ZIP, 'binary', 'application/octet-stream'],
    [ContentType.BINARY, 'text', 'text/plain'],
  ])('takes the content hint %s of a mount over the bytes', async (content, kind, mimeType) => {
    await ws.vfs.write('/rows', 'a,b\n')
    vi.spyOn(ws.vfs, 'stat').mockResolvedValue(
      new FileStat({ name: 'rows', type: FileType.FILE, content }),
    )
    expect(await readWorkspaceFile(ws.vfs, '/rows')).toMatchObject({ kind, mimeType })
  })

  it('reads through the reader given, and says how to inspect a binary', async () => {
    await ws.vfs.write('/a.txt', 'stored')
    const reader = (): Promise<Uint8Array> => Promise.resolve(ENC.encode('read'))
    expect(await readWorkspaceFile(ws.vfs, '/a.txt', reader)).toMatchObject({ content: 'read' })
    await ws.vfs.write('/a.bin', ELF)
    expect(await readWorkspaceFile(ws.vfs, '/a.bin')).toMatchObject({
      note:
        'Binary file /a.bin (application/octet-stream, 64 bytes). ' +
        'Use the shell tool with commands such as head, file, wc and od to inspect it.',
    })
  })

  it('refuses a directory', async () => {
    await ws.vfs.mkdir('/d')
    await expect(readWorkspaceFile(ws.vfs, '/d')).rejects.toThrow(
      'Cannot read directory as a file: /d',
    )
  })
})

describe('mediaOf', () => {
  it.each([
    ['/a.png', ENC.encode('x'), 'image', 'image/png', undefined],
    ['/d/picture', PNG, 'image', 'image/png', undefined],
    ['/d/paper', PDF, 'file', 'application/pdf', 'paper'],
    ['paper', PDF, 'file', 'application/pdf', 'paper'],
    ['/d.x/', PDF, 'file', 'application/pdf', 'file'],
  ])('takes %s as media', (path, data, kind, mimeType, filename) => {
    const found = mediaOf(path, data)
    expect(found).toMatchObject({ path, kind, mimeType, data })
    expect(found?.kind === 'file' ? found.filename : undefined).toBe(filename)
  })

  it.each([
    ['/a.txt', PNG],
    ['/a.csv', PNG],
    ['/plain', ENC.encode('hello\n')],
    ['/program', ELF],
  ])('leaves %s to the text read', (path, data) => {
    expect(mediaOf(path, data)).toBeUndefined()
  })
})
