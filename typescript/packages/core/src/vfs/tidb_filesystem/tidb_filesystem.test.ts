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

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { makeAccessor, serve, type FakeDrive9 } from '../../../tests/core/tidb_filesystem/drive9.ts'
import { MountMode } from '../../types.ts'
import { Workspace } from '../../workspace/workspace/workspace.ts'
import { TiDBFilesystemVFS } from './tidb_filesystem.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

let drive9: FakeDrive9
let ws: Workspace

beforeEach(async () => {
  drive9 = await serve()
  const vfs = new TiDBFilesystemVFS({ accessor: makeAccessor(drive9) })
  ws = new Workspace({ '/fs': vfs }, { mode: MountMode.WRITE })
})

afterEach(async () => {
  await ws.close()
  await drive9.close()
})

async function run(line: string): Promise<[number, string, string]> {
  const io = await ws.shell(line)
  return [io.exitCode, io.stdoutText, io.stderrText]
}

const held = (): Record<string, string> =>
  Object.fromEntries([...drive9.files].map(([path, data]) => [path, DEC.decode(data)]))

describe('TiDBFilesystemVFS', () => {
  it('writes, lists and reads', async () => {
    expect(await run('mkdir /fs/d && echo hi > /fs/d/a.txt')).toEqual([0, '', ''])
    expect(await run('ls /fs/d; cat /fs/d/a.txt')).toEqual([0, 'a.txt\nhi\n', ''])
    expect(held()).toEqual({ '/root/d/a.txt': 'hi\n' })
  })

  it('creates, appends and truncates', async () => {
    const line = 'touch /fs/a.txt && echo one >> /fs/a.txt && truncate -s 2 /fs/a.txt'
    expect(await run(line)).toEqual([0, '', ''])
    expect(held()).toEqual({ '/root/a.txt': 'on' })
  })

  it('refuses a redirect under a missing folder', async () => {
    expect(await run('echo hi > /fs/nope/a.txt')).toEqual([
      1,
      '',
      'bash: line 1: /fs/nope/a.txt: No such file or directory\n',
    ])
    expect(drive9.dirs).not.toContain('/root/nope')
  })

  it('keeps the copies of a cp apart', async () => {
    drive9.files.set('/root/a.txt', ENC.encode('one\n'))
    const line = 'cp /fs/a.txt /fs/b.txt && echo two > /fs/b.txt && cat /fs/a.txt'
    expect(await run(line)).toEqual([0, 'one\n', ''])
    expect(drive9.count('POST', '/root/b.txt?copy')).toBe(0)
  })

  it('moves a directory in one rename', async () => {
    drive9.dirs.add('/root/d')
    drive9.files.set('/root/d/f', ENC.encode('x'))
    expect(await run('mv /fs/d /fs/e')).toEqual([0, '', ''])
    expect(held()).toEqual({ '/root/e/f': 'x' })
    expect(drive9.count('POST', '/root/e?rename')).toBe(1)
  })

  it('removes a tree in one delete', async () => {
    for (const dir of ['/root/d', '/root/d/e']) drive9.dirs.add(dir)
    for (const file of ['/root/d/e/f', '/root/d/g']) drive9.files.set(file, ENC.encode('x'))
    expect(await run('rm -r /fs/d')).toEqual([0, '', ''])
    expect([...drive9.dirs]).toEqual(['/root'])
    expect(drive9.count('DELETE')).toBe(1)
  })

  it('removes a file and its empty folder', async () => {
    drive9.dirs.add('/root/d')
    drive9.files.set('/root/d/f', ENC.encode('x'))
    expect(await run('rm /fs/d/f && rmdir /fs/d')).toEqual([0, '', ''])
    expect([held(), [...drive9.dirs]]).toEqual([{}, ['/root']])
  })

  it('refuses to cat a directory', async () => {
    drive9.dirs.add('/root/d')
    expect(await run('cat /fs/d')).toEqual([1, '', 'cat: /fs/d: Is a directory\n'])
  })

  it('round-trips a large file', async () => {
    drive9.partSize = 100_000
    const line = 'seq 1 50000 > /fs/big.txt && tail -n 1 /fs/big.txt && wc -c /fs/big.txt'
    expect(await run(line)).toEqual([0, '50000\n288894 /fs/big.txt\n', ''])
    expect(drive9.count('PUT', '/s3/upload')).toBe(3)
    expect(drive9.leaked).toEqual([])
  })
})
