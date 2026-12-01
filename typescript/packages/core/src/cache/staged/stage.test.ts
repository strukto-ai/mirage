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
import { PathSpec } from '../../types.ts'
import { OwnRead } from '../types.ts'
import { Stage, StagedRoom } from './stage.ts'

const ENC = new TextEncoder()
const p = (virtual: string): PathSpec => PathSpec.fromStrPath(virtual)

describe('Stage', () => {
  it('keeps the version a held file first write was based on', () => {
    const stage = new Stage(new StagedRoom(100))
    stage.hold(p('/d/a'), '/d/', ENC.encode('one'), 'v1')
    stage.hold(p('/d/a'), '/d/', ENC.encode('two'), 'v2')
    const held = stage.held('/d/a')
    expect([new TextDecoder().decode(held?.data), held?.base]).toEqual(['two', 'v1'])
  })

  it('gives a file only appended to the version of its first whole write', () => {
    // An append depends on no version, so the whole write that follows is the
    // change the landing checks.
    const stage = new Stage(new StagedRoom(100))
    stage.hold(p('/d/log'), '/d/', ENC.encode('x'), null, null, true)
    stage.hold(p('/d/log'), '/d/', ENC.encode('whole'), OwnRead.ABSENT)
    const held = stage.held('/d/log')
    expect([held?.appended, held?.base]).toEqual([false, OwnRead.ABSENT])
  })

  it('shares one room between units and refuses a write past it with EDQUOT', () => {
    const room = new StagedRoom(10)
    const first = new Stage(room)
    const second = new Stage(room)
    first.hold(p('/d/a'), '/d/', ENC.encode('123456'), null)
    expect(() => {
      second.hold(p('/d/b'), '/d/', ENC.encode('12345'), null)
    }).toThrow(expect.objectContaining({ code: 'EDQUOT' }))
    second.hold(p('/d/b'), '/d/', ENC.encode('1234'), null)
    expect(room.held).toBe(10)
  })

  it('charges a rewrite of a held file only what it grows by', () => {
    const room = new StagedRoom(10)
    const stage = new Stage(room)
    stage.hold(p('/d/a'), '/d/', ENC.encode('12345678'), null)
    stage.hold(p('/d/a'), '/d/', ENC.encode('1234567890'), null)
    stage.hold(p('/d/a'), '/d/', ENC.encode('12'), null)
    expect(room.held).toBe(2)
  })

  it('gives the room of released files back', () => {
    const room = new StagedRoom(10)
    const stage = new Stage(room)
    stage.hold(p('/d/a'), '/d/', ENC.encode('12345'), null)
    stage.release(stage.files())
    expect([room.held, stage.size]).toEqual([0, 0])
  })

  it('keeps a file held again after a landing took it', () => {
    // A landing takes a snapshot of the files; one the unit writes again while
    // it lands is the newer write, which stays for the next landing.
    const room = new StagedRoom(100)
    const stage = new Stage(room)
    stage.hold(p('/d/a'), '/d/', ENC.encode('old'), null)
    const taken = stage.files()
    stage.hold(p('/d/a'), '/d/', ENC.encode('newer'), null)
    stage.release(taken)
    expect(new TextDecoder().decode(stage.held('/d/a')?.data)).toBe('newer')
    expect(room.held).toBe(5)
  })

  it('drops everything and ends the unit', () => {
    const room = new StagedRoom(100)
    const stage = new Stage(room)
    stage.hold(p('/d/a'), '/d/', ENC.encode('abc'), null)
    stage.drop()
    expect([stage.open, stage.size, room.held]).toEqual([false, 0, 0])
  })

  it('finds held files by place', () => {
    const stage = new Stage(new StagedRoom(100))
    for (const virtual of ['/d/a', '/d/sub/b', '/d/subway', '/e/c'])
      stage.hold(p(virtual), '/', ENC.encode('x'), null)
    expect(stage.under('/d/sub').map((held) => held.path.virtual)).toEqual(['/d/sub/b'])
    expect(stage.namesIn('/d').sort()).toEqual(['/d/a', '/d/subway'])
    expect(stage.namesIn('/d/sub/')).toEqual(['/d/sub/b'])
  })
})

describe('Stage room and turns', () => {
  it('refuses a resize past the room left before its bytes are made', () => {
    // What the file holds now is given back first, and nothing is held.
    const room = new StagedRoom(10)
    const stage = new Stage(room)
    stage.hold(p('/d/a'), '/d/', ENC.encode('123456'), null)
    stage.ensureRoom(p('/d/a'), 10)
    expect(() => { stage.ensureRoom(p('/d/a'), 11); }).toThrow(
      expect.objectContaining({ code: 'EDQUOT' }),
    )
    expect(() => { stage.ensureRoom(p('/d/b'), 5); }).toThrow(
      expect.objectContaining({ code: 'EDQUOT' }),
    )
    expect(room.held).toBe(6)
  })

  it('has writes of one held file take turns', async () => {
    const stage = new Stage(new StagedRoom(100))
    const order: string[] = []
    const write = (name: string, path: string): Promise<void> =>
      stage.writing(path, async () => {
        order.push(`${name}+`)
        await new Promise((resolve) => setTimeout(resolve, 0))
        order.push(`${name}-`)
      })
    await Promise.all([write('a', '/d/f'), write('b', '/d/f')])
    expect(order).toEqual(['a+', 'a-', 'b+', 'b-'])
    order.length = 0
    await Promise.all([write('a', '/d/f'), write('b', '/d/g')])
    expect(order).toEqual(['a+', 'b+', 'a-', 'b-'])
  })
})
