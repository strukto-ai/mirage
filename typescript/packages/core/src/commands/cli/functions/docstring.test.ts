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
import { cleaned, described } from './docstring.ts'

describe('cleaned', () => {
  // What inspect.cleandoc answers for each; the Python twin asks it.
  it.each([
    ['One line.', 'One line.'],
    [
      '   Leading space.\n    Then indented.\n      Deeper.\n',
      'Leading space.\nThen indented.\n  Deeper.',
    ],
    ['\n\n  First after blanks.\n\n  Body.\n\n\n', 'First after blanks.\n\nBody.'],
    ['Tabs.\n\tOne tab.\n\t\tTwo tabs.', 'Tabs.\nOne tab.\n        Two tabs.'],
    ['Trailing spaces stay.  \n    line   \n      \n', 'Trailing spaces stay.  \nline   \n  '],
    ['Mixed\n   three\n  two\n    four', 'Mixed\n three\ntwo\n  four'],
    ['Wide 　 space.\n　 next', 'Wide 　 space.\nnext'],
    ['', ''],
  ])('cleans %j as inspect.cleandoc does', (doc, clean) => {
    expect(cleaned(doc)).toBe(clean)
  })
})

const DOC = `Price a shipment.

A second paragraph.

Usage:
\`quote --weight 2\`

Args:
    weight: Kilograms.
    service (str): standard or express,
        whichever the sender picked.
    note: Free text.

        Its second paragraph.
Keyword Args:
    express: Rush it.

Returns:
    dict: the price.
    weight: not a parameter here.`

describe('described', () => {
  it("reads a docstring's description and its parameter sections", () => {
    const [description, notes] = described(DOC)
    expect(description).toBe(
      'Price a shipment.\n\nA second paragraph.\n\nUsage:\n`quote --weight 2`',
    )
    expect(Object.fromEntries(notes)).toEqual({
      weight: 'Kilograms.',
      service: 'standard or express, whichever the sender picked.',
      note: 'Free text. Its second paragraph.',
      express: 'Rush it.',
    })
  })

  it.each(['Args', 'Arguments', 'Parameters', 'Params', 'Other Parameters', 'args'])(
    'opens a parameter section at %s:',
    (title) => {
      const [, notes] = described(`Do it.\n\n${title}:\n    x: The thing.`)
      expect(Object.fromEntries(notes)).toEqual({ x: 'The thing.' })
    },
  )

  it('reads a title on the last line as text', () => {
    const [description, notes] = described('Do it.\n\nArgs:')
    expect(description).toBe('Do it.\n\nArgs:')
    expect(notes.size).toBe(0)
  })

  it('reads a title with no indented block under it as text', () => {
    const [description, notes] = described('Do it.\n\nArgs:\nx: not an entry.')
    expect(description).toBe('Do it.\n\nArgs:\nx: not an entry.')
    expect(notes.size).toBe(0)
  })

  it("sets a section's entries at its first line's indentation", () => {
    const [, notes] = described(
      'Do it.\n\nArgs:\n    x (int): One.\n      y: still x.\n    *rest: Extra.',
    )
    expect(Object.fromEntries(notes)).toEqual({ x: 'One. y: still x.', '*rest': 'Extra.' })
  })
})
