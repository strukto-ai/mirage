import { afterEach, describe, expect, it, vi } from 'vitest'
import type * as Client from './transport.ts'

vi.mock('./transport.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof Client>()),
  dropboxRpc: vi.fn(),
  dropboxDownload: vi.fn(),
  dropboxDownloadStream: vi.fn(),
  dropboxUpload: vi.fn(),
}))

import { DropboxClient } from './client.ts'
import { FileStat, FileType, PathSpec } from '../../types.ts'
import * as transport from './transport.ts'
import { copy } from './fs/copy.ts'
import { mkdir } from './fs/mkdir.ts'
import { read, readStream } from './fs/read.ts'
import { readdir, readTree } from './fs/readdir.ts'
import { rename } from './fs/rename.ts'
import { rmR } from './fs/rm.ts'
import { rmdir } from './fs/rmdir.ts'
import { stat } from './fs/stat.ts'
import { unlink } from './fs/unlink.ts'
import { replace, write } from './fs/write.ts'
import { ABSENT_WRITE } from '../../cache/types.ts'
import { checkPath } from './paths.ts'
import { commandScope } from '../../cache/index/scope.ts'
import { DropboxApiError } from './errors.ts'

const OPERATIONS = [
  'stat',
  'readdir',
  'read',
  'readStream',
  'write',
  'mkdir',
  'unlink',
  'rmdir',
  'rmR',
  'readTree',
  'copy_source',
  'copy_destination',
  'rename_source',
  'rename_destination',
] as const

afterEach(() => {
  vi.resetAllMocks()
})

describe('case-aliased ancestors', () => {
  it.each(OPERATIONS)('refuses %s before content or mutation I/O', async (operation) => {
    const touched: string[] = []
    vi.mocked(transport.dropboxRpc).mockImplementation((_tm, endpoint, body) => {
      if (endpoint !== '/files/get_metadata') {
        touched.push(endpoint)
        throw new Error('aliased operand reached ' + endpoint)
      }
      const key = (body as { path: string }).path.replace(/^\//, '')
      const name = key.slice(key.lastIndexOf('/') + 1)
      return Promise.resolve({
        '.tag': key.toLowerCase() === 'vault' ? 'folder' : 'file',
        name: key.toLowerCase() === 'vault' ? 'vault' : name,
        size: 6,
      })
    })
    vi.mocked(transport.dropboxDownload).mockResolvedValue([
      new TextEncoder().encode('secret'),
      null,
    ])
    vi.mocked(transport.dropboxDownloadStream).mockImplementation(async function* () {
      touched.push('download')
      yield await Promise.resolve(new TextEncoder().encode('secret'))
    })
    const client = new DropboxClient({ tokenManager: {} as Client.DropboxTokenManager })
    const path = PathSpec.fromStrPath('/Vault/secret.txt')
    const publicPath = PathSpec.fromStrPath('/public.txt')
    const entry = new FileStat({ name: 'secret.txt', type: FileType.FILE, size: 6 })
    const run = async () => {
      if (operation === 'readStream') {
        for await (const chunk of readStream(client, path, entry)) {
          touched.push(`bytes:${String(chunk.byteLength)}`)
        }
      } else if (operation === 'read') {
        await read(client, path, undefined, entry)
      } else if (operation === 'write') {
        await write(client, path, new TextEncoder().encode('changed'))
      } else if (operation.startsWith('copy_') || operation.startsWith('rename_')) {
        const fn = operation.startsWith('copy_') ? copy : rename
        await fn(
          client,
          operation.endsWith('_source') ? path : publicPath,
          operation.endsWith('_destination') ? path : publicPath,
        )
      } else {
        const ops = { stat, readdir, mkdir, unlink, rmdir, rmR, readTree }
        await ops[operation as keyof typeof ops](client, path)
      }
    }
    await expect(run()).rejects.toMatchObject({ code: 'ENOENT' })
    expect(touched).toEqual([])
    expect(transport.dropboxDownload).not.toHaveBeenCalled()
    expect(transport.dropboxUpload).not.toHaveBeenCalled()
  })
})

it('does not reinterpret an alias as a create', async () => {
  vi.mocked(transport.dropboxRpc).mockResolvedValue({ '.tag': 'file', name: 'secret.txt' })
  const client = new DropboxClient({ tokenManager: {} as Client.DropboxTokenManager })
  await expect(
    replace(client, {
      path: PathSpec.fromStrPath('/SECRET.txt'),
      body: new TextEncoder().encode('changed'),
      condition: ABSENT_WRITE,
    }),
  ).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each(['exact', 'missing', 'refused', 'root'])(
  'resolves %s without losing error or root semantics',
  async (slot) => {
    const asked: string[] = []
    const refusal = new DropboxApiError('refused', 403, 'access_denied')
    vi.mocked(transport.dropboxRpc).mockImplementation((_tm, _endpoint, body) => {
      const path = (body as { path: string }).path
      asked.push(path)
      if (slot === 'refused') throw refusal
      if (slot === 'missing' && path.endsWith('/new'))
        throw new DropboxApiError('missing', 409, 'path/not_found/...')
      return Promise.resolve({ '.tag': 'folder', name: path.slice(path.lastIndexOf('/') + 1) })
    })
    const client = new DropboxClient({
      tokenManager: {} as Client.DropboxTokenManager,
      rootPath: '/Configured/Root',
    })
    const path = PathSpec.fromStrPath(
      slot === 'root' ? '/' : '/vault/' + (slot === 'missing' ? 'new/child' : 'secret.txt'),
    )
    if (slot === 'refused') await expect(checkPath(client, path)).rejects.toBe(refusal)
    else expect((await checkPath(client, path)) === null).toBe(['missing', 'root'].includes(slot))
    expect(asked).toHaveLength(slot === 'root' ? 0 : slot === 'refused' ? 1 : 2)
    expect(asked.every((path) => path.startsWith('/Configured/Root/vault'))).toBe(true)
  },
)

// Twin of test_a_command_asks_for_each_folder_above_its_files_once: within one
// command, the folders above two files of one directory are asked about once;
// each file is asked about every time, since its entry is the answer. "Docs"
// only matches the folder "docs" without regard to case, so it is no folder
// the command found and is asked about, and refused. A read the command
// streams runs as its output is pulled, after the command's scope has closed,
// and still shares them. A later command proves its folders again.
it('asks a command for each folder above its files once', async () => {
  const asked: string[] = []
  vi.mocked(transport.dropboxRpc).mockImplementation((_tm, _endpoint, body) => {
    const path = (body as { path: string }).path
    asked.push(path)
    const name = path.slice(path.lastIndexOf('/') + 1)
    return Promise.resolve({
      '.tag': name.includes('.') ? 'file' : 'folder',
      name: name.toLowerCase() === 'docs' ? 'docs' : name,
    })
  })
  const client = new DropboxClient({ tokenManager: {} as Client.DropboxTokenManager })
  let pull: () => void = () => undefined
  const pulled = new Promise<void>((resolve) => {
    pull = resolve
  })
  const late = await commandScope(async () => {
    await checkPath(client, PathSpec.fromStrPath('/docs/sub/a.txt'))
    await checkPath(client, PathSpec.fromStrPath('/docs/sub/b.txt'))
    await expect(checkPath(client, PathSpec.fromStrPath('/Docs/sub/c.txt'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    return {
      streamed: pulled.then(() => checkPath(client, PathSpec.fromStrPath('/docs/sub/d.txt'))),
    }
  })
  pull()
  await late.streamed
  expect(asked).toEqual([
    '/docs',
    '/docs/sub',
    '/docs/sub/a.txt',
    '/docs/sub/b.txt',
    '/Docs',
    '/docs/sub/d.txt',
  ])
  asked.length = 0
  await commandScope(() => checkPath(client, PathSpec.fromStrPath('/docs/sub/a.txt')))
  expect(asked).toEqual(['/docs', '/docs/sub', '/docs/sub/a.txt'])
})
