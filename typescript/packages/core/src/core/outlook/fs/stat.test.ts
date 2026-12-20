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
import { OutlookAccessor } from '../../../accessor/outlook.ts'
import { FileStat, FileType, PathSpec } from '../../../types.ts'
import { mountKey } from '../../../utils/key_prefix.ts'
import { stat } from './stat.ts'

function spec(virtual: string): PathSpec {
  return new PathSpec({ virtual, directory: virtual, vfsPath: mountKey(virtual, '/outlook') })
}

const INBOX = new FileStat({
  name: 'Inbox',
  type: FileType.DIRECTORY,
  extra: { folder_id: 'AAMkFolder-Inbox==', child_folders: 2 },
})

describe('outlook stat', () => {
  const accessor = new OutlookAccessor({ accessToken: 't' })

  it('makes any well-formed day under a folder a directory carrying the folder', async () => {
    // A date filter answers for any day, so the day exists whether or not
    // the recent window named it.
    const row = await stat(accessor, spec('/outlook/Inbox/2026-01-06'), null, INBOX)
    expect(row.type).toBe(FileType.DIRECTORY)
    expect(row.extra.folder_id).toBe('AAMkFolder-Inbox==')
  })

  it('reports a day under no folder as absent', async () => {
    await expect(
      stat(accessor, spec('/outlook/Outbox/2026-01-06'), null, null),
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('answers a listed message with its row', async () => {
    const row = new FileStat({ name: 'a__1.outlook.json', type: FileType.FILE, size: 42 })
    expect(await stat(accessor, spec('/outlook/Inbox/2026-01-06/a__1.outlook.json'), row)).toBe(row)
  })
})
