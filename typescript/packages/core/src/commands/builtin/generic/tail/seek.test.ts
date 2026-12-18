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

import { expect, it } from 'vitest'
import { materialize } from '../../../../io/types.ts'
import { PathSpec } from '../../../../types.ts'
import { held, NameLost } from './seek.ts'

const DEC = new TextDecoder()

// Twin of test_each_window_of_a_redirect_reads_where_its_file_is_now: tail
// reads a redirect's windows where the descriptor's file is as each is asked,
// at its new name once the line renames it; once the line removes it, a window
// fails where it would have started, the file then the descriptor's alone.
it("reads each window of a redirect where the descriptor's file is now", async () => {
  const asked: string[] = []
  const names: (string | null)[] = ['/data/f', '/data/g', null]
  const read = async function* (p: PathSpec, _offset: number, size: number | null) {
    asked.push(p.virtual)
    yield await Promise.resolve(new Uint8Array(size ?? 0).fill(0x78))
  }
  const window = held(read, { named: () => names.shift() ?? null })
  const got: string[] = []
  for (const offset of [0, 2]) {
    got.push(DEC.decode(await materialize(window(PathSpec.fromStrPath('/data/f'), offset, 2))))
  }
  const gone = await materialize(window(PathSpec.fromStrPath('/data/f'), 4, 2)).catch(
    (err: unknown) => err,
  )
  expect(got).toEqual(['xx', 'xx'])
  expect(gone).toBeInstanceOf(NameLost)
  expect((gone as NameLost).offset).toBe(4)
  expect(asked).toEqual(['/data/f', '/data/g'])
})
