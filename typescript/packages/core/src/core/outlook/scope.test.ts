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
import { globPrefixMatch } from '../../utils/path.ts'
import { SEARCHABLE, detectScope } from './scope.ts'

describe('outlook scope', () => {
  it('reads a top-level folder', () => {
    const match = detectScope('/Inbox')
    expect([match.kind, match.slots]).toEqual(['folder', { folder: 'Inbox' }])
  })

  it('stores the deepest name of a child folder', () => {
    const match = detectScope('/Inbox/Projects/Q3 Close')
    expect([match.kind, match.slots]).toEqual(['folder', { folder: 'Q3 Close' }])
  })

  it('reads a date below a folder as a day', () => {
    const match = detectScope('/Inbox/Projects/2026-01-06')
    expect([match.kind, match.slots.day]).toEqual(['day', '2026-01-06'])
  })

  it('reads a child folder named like a date with its id as a folder', () => {
    // The listing appends the id to such a folder, so it never reads as a day.
    expect(detectScope('/Inbox/2026-01-05__AAMk-1').kind).toBe('folder')
    expect(detectScope('/Inbox/2026-01-05__AAMk-1/2026-01-02').kind).toBe('day')
  })

  it('keeps a message id that holds two underscores', () => {
    const match = detectScope('/Inbox/2026-01-07/Invoice_4471__AAkALg__msg-0004=.outlook.json')
    expect(match.kind).toBe('message')
    expect(match.slots.message).toBe('Invoice_4471')
    expect(match.slots.message_id).toBe('AAkALg__msg-0004=')
  })

  it('reads a message below nested folders', () => {
    const match = detectScope('/Inbox/Projects/2026-01-06/K__id-1.outlook.json')
    expect([match.kind, match.slots.message_id]).toEqual(['message', 'id-1'])
  })

  it('reads an attachment dir and its file', () => {
    expect(detectScope('/Inbox/2026-01-05/Q2__AAkALg-1=').kind).toBe('attachment_dir')
    const match = detectScope('/Inbox/2026-01-05/Q2__AAkALg-1=/budget.csv')
    expect([match.kind, match.slots.message_id]).toEqual(['attachment', 'AAkALg-1='])
  })

  it('refuses a dot segment', () => {
    expect(detectScope('/Inbox/.hidden').kind).toBe('invalid')
  })

  it('covers messages at every folder depth and no attachment', () => {
    expect(globPrefixMatch('/Inbox/2026-01-05/a__1.outlook.json', SEARCHABLE[0] ?? '')).toBe(true)
    const deep = '/A/B/C/2026-01-05/a__1.outlook.json'
    expect(SEARCHABLE.some((g) => globPrefixMatch(deep, g))).toBe(true)
    const attachment = '/Inbox/2026-01-05/a__1/budget.csv'
    expect(SEARCHABLE.some((g) => globPrefixMatch(attachment, g))).toBe(false)
  })
})
