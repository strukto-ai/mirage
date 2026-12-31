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
import { urandom } from './os.ts'

it('fills more bytes than one call to the generator gives', () => {
  const asked = vi.spyOn(globalThis.crypto, 'getRandomValues')
  expect(urandom(65_537).length).toBe(65_537)
  expect(asked.mock.calls.map(([bytes]) => (bytes as Uint8Array).length)).toEqual([65_536, 1])
  asked.mockRestore()
  expect(urandom(0)).toEqual(new Uint8Array())
})
