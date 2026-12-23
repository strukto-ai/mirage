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
import { onLog } from '../../test-utils.ts'
import { errorBody } from './errors.ts'

it('reads a JSON object and nothing else', () => {
  expect(errorBody('{"error": "gone"}')).toEqual({ error: 'gone' })
  expect(errorBody('[1]')).toEqual({})
  const diagnostic = vi.fn()
  const stopLog = onLog('mirage.core.api.errors', 'debug', diagnostic)
  expect(errorBody('<html>s3cret</html>')).toEqual({})
  stopLog()
  expect(diagnostic.mock.calls).toEqual([['an error body is not JSON']])
})
