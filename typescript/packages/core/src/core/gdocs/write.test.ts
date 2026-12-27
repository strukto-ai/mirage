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

import { expect, it, vi } from 'vitest'
import * as client from '../google/client.ts'
import { appendText } from './write.ts'

it('posts to the end of the first tab', async () => {
  const manager = { config: { apiBase: '' } } as client.TokenManager
  const post = vi.spyOn(client, 'googlePost').mockResolvedValue({ documentId: 'd1' })
  await expect(appendText(manager, 'd1', 'hello')).resolves.toEqual({ documentId: 'd1' })
  expect(post).toHaveBeenCalledExactlyOnceWith(
    manager,
    'https://docs.googleapis.com/v1/documents/d1:batchUpdate',
    { requests: [{ insertText: { text: 'hello', endOfSegmentLocation: { segmentId: '' } } }] },
  )
  post.mockRestore()
})
