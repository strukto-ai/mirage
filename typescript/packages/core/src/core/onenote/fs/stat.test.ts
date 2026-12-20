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

import { describe, expect, it } from 'vitest'
import { OneNoteAccessor } from '../../../accessor/onenote.ts'
import { FileStat, FileType, PathSpec } from '../../../types.ts'
import { mountKey } from '../../../utils/key_prefix.ts'
import { stat } from './stat.ts'

function spec(virtual: string): PathSpec {
  return new PathSpec({ virtual, directory: virtual, vfsPath: mountKey(virtual, '/onenote') })
}

describe('onenote stat', () => {
  const accessor = new OneNoteAccessor({ accessToken: 't' })

  it('makes the root a directory', async () => {
    expect((await stat(accessor, spec('/onenote'))).type).toBe(FileType.DIRECTORY)
  })

  it('answers a listed page or folder with its row', async () => {
    const row = new FileStat({ name: 'a__0-1.html', type: FileType.FILE })
    expect(await stat(accessor, spec('/onenote/Desk/Notes/a__0-1.html'), row)).toBe(row)
    const section = new FileStat({ name: 'Notes', type: FileType.DIRECTORY })
    expect(await stat(accessor, spec('/onenote/Desk/Notes'), section)).toBe(section)
  })

  it('reports a path no listing names as absent', async () => {
    await expect(stat(accessor, spec('/onenote/Desk'), null)).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await expect(
      stat(accessor, spec('/onenote/Desk/Notes/a__0-1.html'), null),
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
