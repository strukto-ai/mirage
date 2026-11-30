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
import { ContentType } from '../../types.ts'
import { detectScope } from './scope.ts'

describe('onenote scope', () => {
  it('classifies the root and any run of folders', () => {
    expect(detectScope('/').kind).toBe('root')
    expect(detectScope('/Research Desk').kind).toBe('folder')
    expect(detectScope('/Research Desk/Archive/Q4/Close').kind).toBe('folder')
  })

  it('makes an html file below a folder a page', () => {
    const match = detectScope('/Research Desk/Standards/Naming__0-a!1-02.html')
    expect(match.kind).toBe('page')
    expect(match.slots.page).toBe('Naming')
    expect(match.slots.page_id).toBe('0-a!1-02')
    expect(match.scope?.filetype).toBe(ContentType.TEXT)
  })

  it('splits a page id holding a double underscore on the first', () => {
    const match = detectScope('/Falcon/Open/Open_items__0-falcon__open!1-09.html')
    expect(match.slots.page).toBe('Open_items')
    expect(match.slots.page_id).toBe('0-falcon__open!1-09')
  })

  it('reads an html name without an id as a folder', () => {
    expect(detectScope('/Research Desk/notes.html').kind).toBe('folder')
  })

  it('reports a hidden segment invalid', () => {
    expect(detectScope('/Research Desk/.cache').kind).toBe('invalid')
  })
})
