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
import { IOResult } from '../../../../io/types.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import { FileStat, FileType } from '../../../../types.ts'
import { readScriptBytes } from './script.ts'

describe('readScriptBytes', () => {
  it('samples only the head bash looks at', async () => {
    // A binary check reads no more of a file than bash samples, and stops the
    // read there, however long the file is.
    const pulled: number[] = []
    async function* body(): AsyncGenerator<Uint8Array> {
      for (let index = 0; index < 100; index++) {
        pulled.push(index)
        yield await Promise.resolve(new Uint8Array(1024).fill(0x23))
      }
    }
    const dispatch: DispatchFn = (name, _path, _args, kwargs) => {
      if (name === 'stat') {
        return Promise.resolve([
          new FileStat({ name: 'big.sh', type: FileType.FILE }),
          new IOResult(),
        ])
      }
      expect(kwargs).toEqual({ stream: true })
      return Promise.resolve([body(), new IOResult()])
    }
    const head = await readScriptBytes(dispatch, '/big.sh', '/', true)
    expect(head).toEqual(new Uint8Array(80).fill(0x23))
    expect(pulled).toEqual([0])
  })
})
