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
import { toolReadOnly } from './annotations.ts'
import type { MCPTool } from './types.ts'

it.each<[MCPTool['annotations'], boolean]>([
  [{ readOnlyHint: true }, true],
  [{ readOnlyHint: true, destructiveHint: false }, true],
  [{ readOnlyHint: true, destructiveHint: true }, false],
  [{ readOnlyHint: false }, false],
  [{ destructiveHint: false, idempotentHint: true }, false],
  [{}, false],
  [{ readOnlyHint: 1 }, false],
  [{ readOnlyHint: true, destructiveHint: 0 }, false],
])('requires an explicit, unambiguous read-only hint in %j', (annotations, expected) => {
  const tool = { name: 'items', description: '', inputSchema: { type: 'object' }, annotations }
  expect(toolReadOnly(tool)).toBe(expected)
})
