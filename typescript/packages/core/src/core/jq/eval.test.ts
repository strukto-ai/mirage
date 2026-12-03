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

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { Engine, localZone, readFrames, type Ending } from './eval.ts'

/**
 * Every output of a jq program on one value, run to its end in mirage-rs's
 * jq_eval with no input left to read. Throws jq's refusal of the program, or
 * the error that ended the run.
 */
async function jqEval(obj: unknown, expr: string): Promise<unknown[]> {
  const engine = await Engine.open(expr, '{}', 'UTC')
  const ending: Ending = { stop: null }
  const outputs: unknown[] = []
  try {
    for await (const text of engine.run(JSON.stringify(obj), ending)) {
      outputs.push(JSON.parse(text))
    }
  } finally {
    await engine.close()
  }
  if (ending.stop?.kind === 'error') throw new Error(ending.stop.text)
  return outputs
}

/**
 * Evaluate expr and return its single output.
 *
 * jqEval keeps every output, so a program that emits one value still comes
 * back as a one-element list. Tests of single-valued programs go through
 * here, which asserts the arity instead of assuming it.
 */
async function evalOne(obj: unknown, expr: string): Promise<unknown> {
  const outputs = await jqEval(obj, expr)
  expect(outputs).toHaveLength(1)
  return outputs[0]
}

type JqCase = [name: string, program: string, input: unknown, outputs: unknown[] | null]

const cases = JSON.parse(
  readFileSync(
    new URL('../../../../../../integ/fixtures/commands/jq.json', import.meta.url),
    'utf8',
  ),
) as JqCase[]

it.each(cases)('%s: %s', async (_name, program, input, outputs) => {
  const result = jqEval(input, program)
  if (outputs === null) await expect(result).rejects.toThrow()
  else expect(await result).toEqual(outputs)
})

describe('jq eval — user expressions that broke the homegrown parser', () => {
  const slidesDoc = () => ({
    title: 'Deck',
    slides: [
      {
        objectId: 's1',
        pageElements: [
          {
            shape: {
              shapeType: 'TITLE',
              text: {
                textElements: [
                  { textRun: { content: 'Hello ' } },
                  { paragraphMarker: {} },
                  { textRun: { content: 'world' } },
                ],
              },
            },
          },
        ],
      },
      {
        objectId: 's2',
        pageElements: [
          {
            shape: {
              shapeType: 'TEXT_BOX',
              text: {
                textElements: [{ textRun: { content: 'Bye' } }],
              },
            },
          },
        ],
      },
    ],
  })

  it('flat select(.textRun != null) then join', async () => {
    const expr =
      '[.slides[].pageElements[].shape.text.textElements[] | select(.textRun != null) | .textRun.content] | join("")'
    expect(await evalOne(slidesDoc(), expr)).toBe('Hello worldBye')
  })

  it('per-slide [content] then join, collected', async () => {
    const expr =
      '[.slides[] | [.pageElements[].shape.text.textElements[].textRun.content] | join("")]'
    expect(await evalOne(slidesDoc(), expr)).toEqual(['Hello world', 'Bye'])
  })

  it('full slides summary object with nested constructions', async () => {
    const expr =
      '{title: .title, slideCount: (.slides | length), slides: [.slides[] | {objectId, elements: [.pageElements[] | select(.shape != null) | {type: .shape.shapeType, text: [.shape.text.textElements[].textRun.content] | join("")}]}]}'
    expect(await evalOne(slidesDoc(), expr)).toEqual({
      title: 'Deck',
      slideCount: 2,
      slides: [
        {
          objectId: 's1',
          elements: [{ type: 'TITLE', text: 'Hello world' }],
        },
        {
          objectId: 's2',
          elements: [{ type: 'TEXT_BOX', text: 'Bye' }],
        },
      ],
    })
  })
})

const ENC = new TextEncoder()

function frame(tag: number, payload: string | Uint8Array): Uint8Array {
  const body = typeof payload === 'string' ? ENC.encode(payload) : payload
  const out = new Uint8Array(5 + body.length)
  out[0] = tag
  new DataView(out.buffer).setUint32(1, body.length, true)
  out.set(body, 5)
  return out
}

describe('the engine gh --jq runs', () => {
  it('folds frames into outputs and the stop that ended the run', () => {
    const outputs: Uint8Array[] = []
    const wire = new Uint8Array([
      ...frame(1, '1'),
      ...frame(4, '["DEBUG:",1]'),
      ...frame(1, '2'),
      ...frame(5, 'x'),
      ...frame(2, new Uint8Array([0, ...ENC.encode('{}')])),
    ])
    expect(readFrames(wire, outputs)).toEqual({
      kind: 'error',
      text: '{}',
      string: false,
      own: false,
    })
    expect(outputs).toEqual([ENC.encode('1'), ENC.encode('2')])
    expect(readFrames(frame(2, new Uint8Array([3, ...ENC.encode('x')])), [])).toEqual({
      kind: 'error',
      text: 'x',
      string: true,
      own: true,
    })
    expect(readFrames(frame(3, '{"message":"bye","string":true,"code":3.0}'), [])).toEqual({
      kind: 'halt',
      message: 'bye',
      string: true,
      code: 3,
    })
    expect(() => readFrames(frame(9, ''), [])).toThrow()
  })

  it("reads the zone from the session's TZ, else UTC", () => {
    const saved = process.env.TZ
    process.env.TZ = 'EST5EDT'
    try {
      expect(localZone({ TZ: ':Asia/Tokyo' })).toBe(':Asia/Tokyo')
      expect(localZone({ TZ: '' })).toBe('')
      expect(localZone({})).toBe('UTC')
      expect(localZone(undefined)).toBe('UTC')
    } finally {
      if (saved === undefined) delete process.env.TZ
      else process.env.TZ = saved
    }
  })

  it('finds no more input and drops what debug and stderr write', async () => {
    const engine = await Engine.open('(1 | debug), ("x" | stderr), try input catch .', '{}', 'UTC')
    const ending: Ending = { stop: null }
    const outputs: string[] = []
    try {
      for await (const text of engine.run('null', ending)) outputs.push(text)
    } finally {
      await engine.close()
    }
    expect(outputs).toEqual(['1', '"x"', '"break"'])
    expect(ending.stop).toBeNull()
  })

  it('cancels a run its reader stops, so the next can begin', async () => {
    const engine = await Engine.open('., until(false; .)', '{}', 'UTC')
    try {
      for (const doc of ['1', '2']) {
        const values = engine.run(doc, { stop: null })
        expect((await values.next()).value).toBe(doc)
        await values.return()
      }
    } finally {
      await engine.close()
    }
  })

  it("refuses a program with jq's report", async () => {
    await expect(Engine.open('if', '{}', 'UTC')).rejects.toThrow(/\njq: 1 compile error$/)
    await expect(Engine.open('import "a" as a; .', '{}', 'UTC')).rejects.toThrow(
      /^jq: error: module not found: a\n\njq: 1 compile error$/,
    )
  })
})
