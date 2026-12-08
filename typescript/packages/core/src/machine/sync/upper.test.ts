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
import { DirtyOnMachineError } from './errors.ts'
import { MachineChanges, inLowerOnly, overlaps, runLowerOnly } from './upper.ts'

describe('MachineChanges', () => {
  it('counts a marker as overlapping itself, what is under it and what is above it', () => {
    expect(overlaps('/notes/a', '/notes/a')).toBe(true)
    expect(overlaps('/notes/a/b', '/notes/a')).toBe(true)
    expect(overlaps('/notes', '/notes/a')).toBe(true)
    expect(overlaps('/', '/notes/a')).toBe(true)
    expect(overlaps('/notes/ab', '/notes/a')).toBe(false)
    expect(overlaps('/notes/b', '/notes/a')).toBe(false)
  })

  it('refuses the host a dirty path until a new layer is bound', () => {
    const changes = new MachineChanges('/notes/')
    const [epoch, covered] = changes.bind('box', 'layer-1', false)
    expect(covered).toEqual([])
    expect(changes.dirty('box', epoch, ['/notes/a'])).toEqual(['/notes/a'])
    expect(changes.holder('/notes/a/b')).toBe('box')
    expect(changes.holder('/notes/b')).toBeNull()
    expect(() => {
      changes.check('/notes')
    }).toThrow(DirtyOnMachineError)
    expect(() => {
      changes.check('/notes')
    }).toThrow(expect.objectContaining({ code: 'EBUSY', machine: 'box' }))
    changes.check('/notes/b')
    expect(changes.bind('box', 'layer-1', true)).toEqual([epoch, ['/notes/a']])
    const [fresh, none] = changes.bind('box', 'layer-2', false)
    expect([fresh !== epoch, none]).toEqual([true, []])
    expect(changes.holder('/notes/a')).toBeNull()
  })

  it('covers the mount root for a layer the host never saw that holds changes', () => {
    const changes = new MachineChanges('/notes/')
    expect(changes.bind('box', 'layer-1', true)[1]).toEqual(['/notes'])
    expect(changes.holder('/notes/anything')).toBe('box')
  })

  it('refuses a stale epoch and a path outside the mount', () => {
    const changes = new MachineChanges('/notes/')
    const [epoch] = changes.bind('box', 'layer-1', false)
    expect(() => changes.dirty('box', epoch + 1, ['/notes/a'])).toThrow(
      expect.objectContaining({ code: 'ESTALE' }),
    )
    expect(() => changes.dirty('box', epoch, ['/other/a'])).toThrow(
      expect.objectContaining({ code: 'EINVAL' }),
    )
  })

  it("lets the machine's own reads of the store pass the check", async () => {
    const changes = new MachineChanges('/notes/')
    const [epoch] = changes.bind('box', 'layer-1', false)
    changes.dirty('box', epoch, ['/notes/a'])
    const inside = await runLowerOnly(() => {
      changes.check('/notes/a')
      return Promise.resolve(inLowerOnly())
    })
    expect(inside).toBe(true)
    expect(inLowerOnly()).toBe(false)
  })
})
