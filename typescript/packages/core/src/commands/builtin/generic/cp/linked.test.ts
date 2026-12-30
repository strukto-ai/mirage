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

import { specOf, makePrimitive } from '../../../../../tests/fixtures/copy_strategies.ts'
import { IOResult } from '../../../../io/types.ts'
import { expect, it } from 'vitest'
import { eacces } from '../../../../errors/fs.ts'
import { cpGeneric } from './cp.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import { cpFlags } from './types.ts'

async function symbolicCopyWithStatFailure(
  failure: Error,
  links: Map<string, string>,
): Promise<IOResult> {
  const files = new Map(['/src/a-good', '/src/z-bad'].map((p) => [p, new Uint8Array()]))
  const dirs = new Set(['/src'])
  const { stat, strategy } = makePrimitive(files, dirs, {
    statFails: new Map([['/src/z-bad', failure]]),
  })
  const dispatch: DispatchFn = (op, path, _args, kwargs = {}) => {
    if (op === 'mkdir') dirs.add(path.virtual)
    else if (op === 'symlink') links.set(path.virtual, String(kwargs.target))
    else throw new Error(`unexpected op: ${op}`)
    return Promise.resolve([null, new IOResult()])
  }
  const [, io] = await cpGeneric(
    [specOf('/src'), specOf('/out')],
    stat,
    strategy,
    cpFlags({ recursive: true, link: 'symbolic' }),
    undefined,
    strategy.readdir,
    undefined,
    undefined,
    undefined,
    dispatch,
  )
  return io
}

it.each([
  [eacces('/src/z-bad'), 'Permission denied'],
  [new RangeError('malformed metadata'), 'malformed metadata'],
])('cp -Rs links later siblings after a child stat fails with %s', async (failure, message) => {
  const links = new Map<string, string>()
  const io = await symbolicCopyWithStatFailure(failure, links)
  expect(io.exitCode).toBe(1)
  expect(await io.stderrStr()).toBe(`cp: cannot stat '/src/z-bad': ${message}\n`)
  expect(links).toEqual(new Map([['/out/a-good', '/src/a-good']]))
})

it('cp -Rs stops linking on abort', async () => {
  const links = new Map<string, string>()
  const abort = new DOMException('execute aborted', 'AbortError')
  await expect(symbolicCopyWithStatFailure(abort, links)).rejects.toBe(abort)
  expect(links.size).toBe(0)
})
