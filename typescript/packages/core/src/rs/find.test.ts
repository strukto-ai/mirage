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
import { evaluate, treeHasAction } from '../core/generic/find_eval.ts'
import { UsageError } from '../commands/errors.ts'
import { ageBounds, mtimeBounds, nextMidnight, parseFind, parseFindExpression } from './find.ts'
import { UTC_ZONE } from '../stdlib/zoneinfo.ts'

describe('parseFindExpression', () => {
  it('negation', () => {
    expect(parseFindExpression(['-not', '-name', '*.txt']).tree).toEqual({
      op: 'not',
      kid: { op: 'name', pattern: '*.txt', icase: false },
    })
    expect(parseFindExpression(['!', '-name', 'x']).tree).toEqual({
      op: 'not',
      kid: { op: 'name', pattern: 'x', icase: false },
    })
  })

  it('or', () => {
    expect(parseFindExpression(['-name', 'a', '-o', '-name', 'b']).tree).toEqual({
      op: 'or',
      kids: [
        { op: 'name', pattern: 'a', icase: false },
        { op: 'name', pattern: 'b', icase: false },
      ],
    })
  })

  it('or lower precedence than implicit and', () => {
    expect(parseFindExpression(['-name', 'a', '-o', '-name', 'b', '-name', 'c']).tree).toEqual({
      op: 'or',
      kids: [
        { op: 'name', pattern: 'a', icase: false },
        {
          op: 'and',
          kids: [
            { op: 'name', pattern: 'b', icase: false },
            { op: 'name', pattern: 'c', icase: false },
          ],
        },
      ],
    })
  })

  it('grouping', () => {
    expect(
      parseFindExpression(['(', '-name', 'a', '-o', '-name', 'b', ')', '-type', 'f']).tree,
    ).toEqual({
      op: 'and',
      kids: [
        {
          op: 'or',
          kids: [
            { op: 'name', pattern: 'a', icase: false },
            { op: 'name', pattern: 'b', icase: false },
          ],
        },
        { op: 'type', kind: 'f' },
      ],
    })
  })

  it('globals extracted', () => {
    const e = parseFindExpression(['-maxdepth', '2', '-mindepth', '1', '-name', 'x'])
    expect(e.maxDepth).toBe(2)
    expect(e.minDepth).toBe(1)
    expect(
      evaluate(
        e.tree,
        { key: '/x', name: 'x', kind: 'f', depth: 1 },
        { reached: [], pruned: false, deferred: [] },
      ),
    ).toBe(true)
    expect(
      evaluate(
        e.tree,
        { key: '/y', name: 'y', kind: 'f', depth: 1 },
        { reached: [], pruned: false, deferred: [] },
      ),
    ).toBe(false)
  })

  it('depthFirst is -depth or -delete', () => {
    expect(parseFindExpression(['-depth']).depthFirst).toBe(true)
    expect(parseFindExpression(['-delete']).depthFirst).toBe(true)
    expect(parseFindExpression(['-print']).depthFirst).toBe(false)
  })

  it('size extracted as global', () => {
    const e = parseFindExpression(['-size', '+50c'])
    expect(e.minSize).toBe(51)
    expect(e.maxSize).toBeNull()
  })

  it('size bounds follow GNU strictness', () => {
    let e = parseFindExpression(['-size', '+0c'])
    expect([e.minSize, e.maxSize]).toEqual([1, null])
    e = parseFindExpression(['-size', '-2c'])
    expect([e.minSize, e.maxSize]).toEqual([null, 1])
    e = parseFindExpression(['-size', '2c'])
    expect([e.minSize, e.maxSize]).toEqual([2, 2])
  })

  it('mtime bounds count whole days like GNU', () => {
    // GNU drops the fraction of a day, so +N needs N+1 whole days.
    const now = 1_000_000
    const day = 86400
    expect(mtimeBounds('+', 0, now)).toEqual([null, now - day])
    expect(mtimeBounds('+', 7, now)).toEqual([null, now - 8 * day])
    expect(mtimeBounds('=', 1, now)).toEqual([now - 2 * day, now - day])
    expect(mtimeBounds('-', 1, now)).toEqual([now - day, null])
  })

  it('intersects top-level windows and leaves them open under -o', () => {
    // GNU: every test in the implicit -a chain must hold, so `-newermt a
    // -newermt b` keeps what is newer than both and `-mtime +2 -mtime -1`
    // keeps nothing; a test under -o leaves the window open.
    const later = parseFindExpression(['-newermt', '2021-06-01']).mtimeMin
    for (const order of [
      ['2020-06-01', '2021-06-01'],
      ['2021-06-01', '2020-06-01'],
    ]) {
      const e = parseFindExpression(['-newermt', order[0] ?? '', '-newermt', order[1] ?? ''])
      expect([e.mtimeMin, e.mtimeMax]).toEqual([later, null])
    }
    const empty = parseFindExpression(['-mtime', '+2', '-mtime', '-1'])
    expect(empty.mtimeMin).not.toBeNull()
    expect(empty.mtimeMax).not.toBeNull()
    expect(empty.mtimeMin ?? 0).toBeGreaterThan(empty.mtimeMax ?? 0)
    const both = parseFindExpression(['-mtime', '-1', '-mtime', '-3'])
    const either = parseFindExpression(['-mtime', '-1', '-o', '-mtime', '-3'])
    expect(both.mtimeMin).not.toBeNull()
    expect(both.mtimeMax).toBeNull()
    expect([either.mtimeMin, either.mtimeMax]).toEqual([null, null])
  })

  it('narrows the window only by top-level time tests', () => {
    // A test under -o or ! need not hold for a match, so it
    // leaves the window alone and the tree decides it per entry.
    let e = parseFindExpression(['-mtime', '+0', '-o', '-mtime', '-1'])
    expect([e.mtimeMin, e.mtimeMax]).toEqual([null, null])
    e = parseFindExpression(['-mtime', '-1'])
    expect(e.mtimeMin).not.toBeNull()
    expect(e.mtimeMax).toBeNull()
    e = parseFindExpression(['-mtime', '1', '-o', '-mtime', '3'])
    expect([e.mtimeMin, e.mtimeMax]).toEqual([null, null])
    e = parseFindExpression(['-mtime', '+0', '-o', '-name', 'x'])
    expect([e.mtimeMin, e.mtimeMax]).toEqual([null, null])
    const alone = parseFindExpression(['-mtime', '+2'])
    e = parseFindExpression(['-mtime', '+2', '-a', '(', '-mtime', '1', '-o', '-name', 'x', ')'])
    expect(e.mtimeMin).toBeNull()
    expect(Math.abs((e.mtimeMax ?? 0) - (alone.mtimeMax ?? 0))).toBeLessThan(2)
  })

  it('size rounds up to the unit like GNU', () => {
    // GNU -size -1k keeps only empty files; 1k keeps 1..1024 bytes;
    // +1k excludes a file of exactly 1024 bytes.
    let e = parseFindExpression(['-size', '-1k'])
    expect([e.minSize, e.maxSize]).toEqual([null, 0])
    e = parseFindExpression(['-size', '1k'])
    expect([e.minSize, e.maxSize]).toEqual([1, 1024])
    e = parseFindExpression(['-size', '+1k'])
    expect([e.minSize, e.maxSize]).toEqual([1025, null])
  })

  it('a bare -size number counts 512-byte blocks', () => {
    // GNU: a bare -size N is N 512-byte blocks, so -2 keeps a 4-byte
    // file and 1 keeps 1..512 bytes.
    let e = parseFindExpression(['-size', '-2'])
    expect([e.minSize, e.maxSize]).toEqual([null, 512])
    e = parseFindExpression(['-size', '1'])
    expect([e.minSize, e.maxSize]).toEqual([1, 512])
    e = parseFindExpression(['-size', '+1'])
    expect([e.minSize, e.maxSize]).toEqual([513, null])
    e = parseFindExpression(['-size', '0'])
    expect([e.minSize, e.maxSize]).toEqual([-511, 0])
  })

  it.each([
    ['2b', [513, 1024]],
    ['-2b', [null, 512]],
    ['2w', [3, 4]],
    ['-3w', [null, 4]],
    ['+1w', [3, null]],
    ['++1', [513, null]],
    ['-+1', [null, 0]],
  ])('reads -size %s in block and word units', (spec, bounds) => {
    const e = parseFindExpression(['-size', spec])
    expect([e.minSize, e.maxSize]).toEqual(bounds)
  })

  it.each([
    ['18446744073709551615c', 18446744073709551615n],
    ['18446744073709551615', 18446744073709551615n * 512n],
    ['18446744073709551615G', 18446744073709551615n * 1024n ** 3n],
  ])('takes -size %s, since GNU bounds the number alone', (spec, bound) => {
    expect(parseFindExpression(['-size', spec]).maxSize).toBe(Number(bound))
  })

  it.each([
    ['', 'find: invalid null argument to -size'],
    ['+', "find: invalid -size type `+'"],
    ['5x', "find: invalid -size type `x'"],
    ['5K', "find: invalid -size type `K'"],
    ['5 ', "find: invalid -size type ` '"],
    ['k', "find: Invalid argument `k' to -size"],
    ['5kk', "find: Invalid argument `5kk' to -size"],
    ['1.5', "find: Invalid argument `1.5' to -size"],
    ['+-1', "find: Invalid argument `+-1' to -size"],
    ['12ab', "find: Invalid argument `12ab' to -size"],
    ['18446744073709551616c', "find: Invalid argument `18446744073709551616c' to -size"],
    ['18446744073709551616G', "find: Invalid argument `18446744073709551616G' to -size"],
    ['+18446744073709551616', "find: Invalid argument `+18446744073709551616' to -size"],
    [' 18446744073709551616', "find: Invalid argument ` 18446744073709551616' to -size"],
  ])('refuses -size %j in GNU wording', (spec, message) => {
    expect(() => parseFindExpression(['-size', spec])).toThrow(new UsageError(message, 1))
  })

  it('empty expression is true', () => {
    expect(parseFindExpression([]).tree).toEqual({ op: 'true' })
  })

  it('throws on unknown / unbalanced', () => {
    expect(() => parseFindExpression(['-bogus'])).toThrow(UsageError)
    expect(() => parseFindExpression(['(', '-name', 'a'])).toThrow(UsageError)
  })

  it('lets one -exec end any arm and refuses what could run twice or differ', () => {
    expect(parseFindExpression(['-type', 'f', '-exec', 'echo', '{}', ';']).actions).toHaveLength(1)
    const oneArm = parseFindExpression(['-name', 'a', '-o', '-exec', 'echo', '{}', ';'])
    expect(oneArm.actions).toEqual([{ kind: 'exec', argv: ['echo', '{}'], batch: false }])
    expect(oneArm.tree).toEqual({
      op: 'or',
      kids: [
        { op: 'name', pattern: 'a', icase: false },
        { op: 'action', kind: 'exec', index: 0 },
      ],
    })
    expect(parseFindExpression(['(', '-exec', 'false', ';', ')']).tree).toEqual({
      op: 'action',
      kind: 'exec',
      index: 0,
    })
    const cases: [string[], string][] = [
      [['!', '-exec', 'false', ';'], 'find: -exec is not supported under !'],
      [['!', '(', '-name', 'a', '-exec', 'true', ';', ')'], 'find: -exec is not supported under !'],
      [
        ['-exec', 'false', '{}', ';', '-o', '-print'],
        'find: -exec must end the expression under -o, ! or parentheses',
      ],
      [
        ['-name', 'a', '-exec', 'true', ';', '-o', '-exec', 'false', ';'],
        'find: -exec must end the expression under -o, ! or parentheses',
      ],
      [
        ['-type', 'd', '-exec', 'false', '{}', ';', '-o', '-prune'],
        'find: -exec must end the expression under -o, ! or parentheses',
      ],
      [
        ['-exec', 'echo', '{}', ';', '-o', '-exec', 'echo', '{}', ';'],
        'find: -exec must end the expression under -o, ! or parentheses',
      ],
      [
        ['(', '-name', 'a', '-exec', 'echo', '{}', ';', ')', '-o', '-name', 'b'],
        'find: -exec must end the expression under -o, ! or parentheses',
      ],
      [
        ['-exec', 'true', ';', '-prune'],
        'find: -prune is not supported after an -exec that runs per entry',
      ],
    ]
    for (const [tokens, message] of cases) {
      expect(() => parseFindExpression(tokens)).toThrow(message)
    }
  })

  it('a state test is refused past an -o a removed entry can reach', () => {
    // A -delete that removed the entry can leave its own -o term false, and
    // the next term's test would read the entry as it was.
    const afterDelete = "find: only a test of an entry's name or type is supported after -delete"
    for (const line of [
      '-delete -false -o -empty -print',
      '! -delete -o -empty -print',
      '! -delete -empty',
      '-delete -name x -o -size 0 -delete',
      '( -delete -o -print ) -name x -o -empty',
      '-delete -delete -o -empty -print',
    ]) {
      expect(() => parseFindExpression(line.split(' ')), line).toThrow(afterDelete)
    }
    // A -delete that fails is false and changes nothing, so what find goes
    // on to reads the entry as the walk did.
    const stands: [string, number][] = [
      ['-delete -o -empty -print', 2],
      ['-name a -delete -o -empty -delete', 2],
      ['-name a -delete -print -o -empty -print', 3],
      ['-type f -delete -print -o -type d -print', 3],
      ['-delete -false -o -name a -print', 2],
      ['! -delete -print', 2],
      ['-maxdepth 0 -delete -o -print', 2],
    ]
    for (const [line, actions] of stands) {
      expect(parseFindExpression(line.split(' ')).actions, line).toHaveLength(actions)
    }
  })

  it('a batched -exec is true whatever the command exits', () => {
    // GNU: `-exec ... {} +` always returns true, so the next arm never sees
    // a row through it and the executor's late status is harmless.
    expect(parseFindExpression(['-exec', 'echo', '{}', '+']).tree).toEqual({
      op: 'action',
      kind: 'exec',
      batch: true,
      index: 0,
    })
    expect(
      parseFindExpression(['-type', 'd', '-exec', 'echo', '{}', '+', '-o', '-prune']).tree,
    ).toEqual({
      op: 'or',
      kids: [
        {
          op: 'and',
          kids: [
            { op: 'type', kind: 'd' },
            { op: 'action', kind: 'exec', batch: true, index: 0 },
          ],
        },
        { op: 'prune' },
      ],
    })
  })

  it('throws UsageError on invalid numeric / size args', () => {
    expect(() => parseFindExpression(['-maxdepth', 'abc'])).toThrow(UsageError)
    expect(() => parseFindExpression(['-mindepth', 'x'])).toThrow(UsageError)
    expect(() => parseFindExpression(['-size', ''])).toThrow(UsageError)
    expect(() => parseFindExpression(['-size', 'abc'])).toThrow(UsageError)
    expect(() => parseFindExpression(['-mtime', ''])).toThrow(UsageError)
  })

  it('refuses trailing garbage after the digits', () => {
    expect(() => parseFindExpression(['-maxdepth', '12abc'])).toThrow(UsageError)
    expect(() => parseFindExpression(['-mindepth', '2x'])).toThrow(UsageError)
    expect(() => parseFindExpression(['-size', '12ab'])).toThrow(UsageError)
    expect(() => parseFindExpression(['-mtime', '3x'])).toThrow(UsageError)
  })

  it('throws on unsupported predicates', () => {
    expect(() => parseFindExpression(['-nam', 'x'])).toThrow('unknown predicate')
  })

  it('accepts valid -type letters and rejects invalid ones', () => {
    for (const t of ['b', 'c', 'd', 'p', 'f', 'l', 's']) {
      expect(parseFindExpression(['-type', t]).tree).toEqual({ op: 'type', kind: t })
    }
    for (const bad of ['x', 'z', 'dir']) {
      expect(() => parseFindExpression(['-type', bad])).toThrow(UsageError)
    }
  })

  it('throws (not stack-overflow) on deeply nested expressions', () => {
    const open: string[] = Array.from({ length: 500 }, () => '(')
    const close: string[] = Array.from({ length: 500 }, () => ')')
    expect(() => parseFindExpression([...open, '-name', 'x', ...close])).toThrow(UsageError)
    const nots: string[] = Array.from({ length: 500 }, () => '-not')
    expect(() => parseFindExpression([...nots, '-name', 'x'])).toThrow(UsageError)
  })

  // GNU findutils 4.10.0, pinned on debian:stable-slim. Reachable only
  // since `!` became an expression token: a dangling `!` used to be a start
  // point, so find printed the whole tree and blamed a missing path.
  it('names the operator a line left without a right-hand side', () => {
    const cases: [string[], string][] = [
      [['!'], '!'],
      [['-not'], '-not'],
      [['-name', 'a', '!'], '!'],
      [['-name', 'a', '-not'], '-not'],
      [['!', '!'], '!'],
      [['-name', 'a', '-a'], '-a'],
      [['-name', 'a', '-and'], '-and'],
      [['-name', 'a', '-o'], '-o'],
      [['-name', 'a', '-or'], '-or'],
    ]
    for (const [toks, op] of cases) {
      expect(() => parseFindExpression(toks)).toThrow(`find: expected an expression after '${op}'`)
    }
  })

  it('names both sides when a ) closes the empty slot', () => {
    const cases: [string[], string][] = [
      [['(', '!', ')'], '!'],
      [['(', '-not', ')'], '-not'],
      [['(', '-name', 'a', '-a', ')'], '-a'],
      [['(', '-name', 'a', '-and', ')'], '-and'],
      [['(', '-name', 'a', '-o', ')'], '-o'],
      [['(', '-name', 'a', '-or', ')'], '-or'],
    ]
    for (const [toks, op] of cases) {
      expect(() => parseFindExpression(toks)).toThrow(
        `find: expected an expression between '${op}' and ')'`,
      )
    }
  })
})

describe('find -printf compiling', () => {
  it('carries the format, its compiled parts and its warnings on the action', () => {
    const expr = parseFindExpression(['-printf', '%p\\t%s\\q'])
    expect(expr.actions).toEqual([
      {
        kind: 'printf',
        format: '%p\\t%s\\q',
        parts: [{ dir: 'p' }, { lit: '\t' }, { dir: 's' }, { lit: '\\q' }],
        stat: true,
      },
    ])
    expect(expr.warnings).toEqual(["find: warning: unrecognized escape `\\q'"])
  })
})

describe('-newermt GNU dates', () => {
  it.each([
    ['yesterday', 86400],
    ['24 hours ago', 86400],
    ['now', 0],
  ] as const)('accepts %s', (operand, seconds) => {
    const before = Date.now() / 1000
    const expr = parseFindExpression(['-newermt', operand])
    expect(expr.mtimeMin).toBeGreaterThanOrEqual(before - seconds)
    expect(expr.mtimeMin).toBeLessThanOrEqual(Date.now() / 1000 - seconds + 0.001)
  })
  it('accepts epoch timestamps', () => {
    const expr = parseFindExpression(['-newermt', '@1700000000'])
    expect(expr.mtimeMin).toBeGreaterThan(1700000000)
    expect(expr.mtimeMin).toBeLessThan(1700000000.001)
  })
})

describe('tests after actions', () => {
  const ACTIONS = [
    ['-exec', 'echo', '{}', ';'],
    ['-exec', 'echo', '{}', '+'],
    ['-print'],
    ['-delete'],
    ['-printf', '%p'],
  ]
  const TESTS = [
    ['-name', '*.txt'],
    ['-type', 'f'],
    ['-size', '+1c'],
    ['-newermt', 'yesterday'],
    ['-newer', 'ref'],
    ['-empty'],
  ]
  // The actions that can change the entry they run on, and the tests no
  // action changes the answer of.
  const changing = (action: string[]): boolean =>
    action[0] === '-delete' || (action[0] === '-exec' && action.at(-1) === ';')
  const named = (test: string[]): boolean => test[0] === '-name' || test[0] === '-type'

  // The walk answers a test before any action runs, where find stats the
  // entry afresh, so such a test would read what a command or a -delete has
  // since changed.
  for (const action of ACTIONS.filter(changing)) {
    const after = action[0] === '-delete' ? '-delete' : 'an -exec that runs per entry'
    it.each(TESTS.filter((test) => !named(test)).map((test) => [test]))(
      `refuses a test of an entry's state after ${action.join(' ')}`,
      (test) => {
        expect(() => parseFindExpression([...action, ...test])).toThrow(
          `find: only a test of an entry's name or type is supported after ${after}`,
        )
      },
    )
  }

  // A row that reached the action is kept whatever the later test says, so
  // that test narrows neither the size window nor the time window.
  for (const action of ACTIONS) {
    it.each(TESTS.filter((test) => !changing(action) || named(test)).map((test) => [test]))(
      `keeps a later test in the tree after ${action.join(' ')}`,
      (test) => {
        const expr = parseFindExpression([...action, ...test])
        expect(expr.tree.op).toBe('and')
        const kids = expr.tree.op === 'and' ? expr.tree.kids : []
        expect(kids).toHaveLength(2)
        expect(kids[0]?.op).toBe('action')
        expect([expr.minSize, expr.maxSize, expr.mtimeMin, expr.mtimeMax]).toEqual([
          null,
          null,
          null,
          null,
        ])
      },
    )
  }

  it('lets a test before the first action still bound every row', () => {
    const before = parseFindExpression([
      '-size',
      '+1c',
      '-newermt',
      '@100',
      '-print',
      '-size',
      '-9c',
    ])
    expect([before.minSize, before.maxSize]).toEqual([2, null])
    expect(before.mtimeMin).not.toBeNull()
    const nested = parseFindExpression(['(', '-name', 'a', '-print', ')', '-size', '+1c'])
    expect(nested.minSize).toBeNull()
  })
})

describe('action placement', () => {
  // The tree decides per entry which actions it reaches; the executor then
  // runs those on the row, each named by its place in the list.
  for (const action of [['-print'], ['-print0'], ['-ls'], ['-delete']]) {
    it.each([
      [...action, '-o', '-name', 'keep'],
      ['-name', 'keep', '-o', ...action],
      ['(', ...action, ')'],
    ])(`lets ${action[0] ?? ''} end an arm: %j`, (...tokens) => {
      const expr = parseFindExpression(tokens)
      expect(treeHasAction(expr.tree)).toBe(true)
      expect(expr.actions).toEqual([{ kind: (action[0] ?? '').slice(1) }])
    })
    it(`allows ${action[0] ?? ''} after grouped tests`, () => {
      expect(() =>
        parseFindExpression(['(', '-name', 'a', '-o', '-name', 'b', ')', ...action]),
      ).not.toThrow()
    })
  }

  it('gives each action its place where it was typed', () => {
    const expr = parseFindExpression(['-name', 'a', '-print', '-o', '-name', 'b', '-print'])
    expect(expr.tree).toEqual({
      op: 'or',
      kids: [
        {
          op: 'and',
          kids: [
            { op: 'name', pattern: 'a', icase: false },
            { op: 'action', kind: 'print', index: 0 },
          ],
        },
        {
          op: 'and',
          kids: [
            { op: 'name', pattern: 'b', icase: false },
            { op: 'action', kind: 'print', index: 1 },
          ],
        },
      ],
    })
    expect(expr.actions).toEqual([{ kind: 'print' }, { kind: 'print' }])
    const cases: [string[], string[]][] = [
      [
        ['-name', 'a', '-print', '-o', '-name', 'b', '-print0'],
        ['print', 'print0'],
      ],
      [
        ['(', '-name', 'a', '-print', ')', '-print'],
        ['print', 'print'],
      ],
      [['!', '-print'], ['print']],
      [['!', '(', '-name', 'a', '-print', ')'], ['print']],
      [['-name', 'a', '-o', '-print', '-name', 'b'], ['print']],
      [['-name', 'a', '-o', '-print', '-prune'], ['print']],
      [
        ['-print', '-o', '-delete'],
        ['print', 'delete'],
      ],
    ]
    for (const [tokens, kinds] of cases) {
      expect(parseFindExpression(tokens).actions.map((action) => action.kind)).toEqual(kinds)
    }
  })
})

// GNU runs both actions on every row the tests keep; the -o sits in a test, so
// no action is under it and the chain runs in order.
it.each([
  '! ( -name a -o -name b ) -print -ls',
  '-type f ( -name a -o ( -name b -o -name c ) ) -print0 -print',
])('an -o among tests keeps the action chain: %s', (line) => {
  expect(parseFindExpression(line.split(' ')).actions).toHaveLength(2)
})

describe('time tests keep their place in the tree', () => {
  it('-newermt before -prune sits before it', () => {
    const expr = parseFindExpression(['-newermt', '2010-01-01', '-prune'])
    expect(expr.mtimeMin).not.toBeNull()
    expect(expr.tree).toEqual({
      op: 'and',
      kids: [{ op: 'mtime', lo: expr.mtimeMin, hi: expr.mtimeMax }, { op: 'prune' }],
    })
  })

  it('-mtime after -prune sits after it', () => {
    const expr = parseFindExpression(['-prune', '-mtime', '+3650'])
    expect(expr.mtimeMax).not.toBeNull()
    expect(expr.tree).toEqual({
      op: 'and',
      kids: [{ op: 'prune' }, { op: 'mtime', lo: expr.mtimeMin, hi: expr.mtimeMax }],
    })
  })

  // -newer stays a plain true until the executor resolves it into
  // -newermt, since only the dispatcher can stat the reference.
  it('-newer stays true until the executor resolves it', () => {
    const expr = parseFindExpression(['-newer', 'ref', '-prune'])
    expect(expr.tree).toEqual({
      op: 'and',
      kids: [{ op: 'true' }, { op: 'prune' }],
    })
    expect(expr.newer).toEqual(['ref'])
  })
})

describe('-prune', () => {
  it('is a tree node the -o short-circuits past the print for', () => {
    const expr = parseFindExpression(['-path', './skip', '-prune', '-o', '-type', 'f', '-print'])
    expect(expr.tree).toEqual({
      op: 'or',
      kids: [
        {
          op: 'and',
          kids: [{ op: 'path', pattern: './skip' }, { op: 'prune' }],
        },
        {
          op: 'and',
          kids: [
            { op: 'type', kind: 'f' },
            { op: 'action', kind: 'print', index: 0 },
          ],
        },
      ],
    })
    expect(expr.actions).toEqual([{ kind: 'print' }])
    expect(expr.depthFirst).toBe(false)
  })

  it('is inert under an explicit -depth', () => {
    const expr = parseFindExpression([
      '-depth',
      '-path',
      './skip',
      '-prune',
      '-o',
      '-type',
      'f',
      '-print',
    ])
    expect(expr.tree).toEqual({
      op: 'or',
      kids: [
        { op: 'and', kids: [{ op: 'true' }, { op: 'path', pattern: './skip' }, { op: 'true' }] },
        {
          op: 'and',
          kids: [
            { op: 'type', kind: 'f' },
            { op: 'action', kind: 'print', index: 0 },
          ],
        },
      ],
    })
    expect(expr.depthFirst).toBe(true)
  })

  // GNU findutils 4.10.0, pinned on debian:stable-slim.
  it('with -delete is GNU refusal unless -depth is spelled out', () => {
    expect(() =>
      parseFindExpression(['-path', './skip', '-prune', '-o', '-name', '*.tmp', '-delete']),
    ).toThrow(
      'find: The -delete action automatically turns on -depth, but -prune does nothing when ' +
        '-depth is in effect.  If you want to carry on anyway, just explicitly use the -depth option.',
    )
    const expr = parseFindExpression([
      '-depth',
      '-path',
      './skip',
      '-prune',
      '-o',
      '-name',
      '*.tmp',
      '-delete',
    ])
    expect(expr.actions).toEqual([{ kind: 'delete' }])
  })
})

it.each([
  '2026-02-31',
  '2025-02-29',
  '2026-04-31',
  '2026-00-01',
  '2026-13-01',
  '2026-01-00',
  '2026-01-32',
  '2026-02-31T12:00:00Z',
  '2026-02-31 1 day',
  '2026-01-01T24:00:00',
  '2026-01-01T12:60:00',
])('rejects invalid calendar fields: %s', (value) => {
  expect(() => parseFindExpression(['-newermt', value])).toThrow('I cannot figure out')
})

it.each([
  [
    ['-newer', 'ref', '-o', '-name', 'keep'],
    'find: -newer is supported only in a top-level -a chain, not under -o, ! or parentheses',
  ],
  [
    ['-name', 'keep', '-o', '-newer', 'ref'],
    'find: -newer is supported only in a top-level -a chain, not under -o, ! or parentheses',
  ],
  [
    ['!', '-newer', 'ref'],
    'find: -newer is supported only in a top-level -a chain, not under -o, ! or parentheses',
  ],
  [
    ['(', '-newer', 'ref', ')'],
    'find: -newer is supported only in a top-level -a chain, not under -o, ! or parentheses',
  ],
  [
    ['-newermt', '2000-01-01', '-o', '-name', 'keep'],
    'find: -newermt is supported only in a top-level -a chain, not under -o, ! or parentheses',
  ],
  [
    ['-name', 'keep', '-o', '-newermt', '2000-01-01'],
    'find: -newermt is supported only in a top-level -a chain, not under -o, ! or parentheses',
  ],
  [
    ['!', '-newermt', '2000-01-01'],
    'find: -newermt is supported only in a top-level -a chain, not under -o, ! or parentheses',
  ],
  [
    ['(', '-newermt', '2000-01-01', ')'],
    'find: -newermt is supported only in a top-level -a chain, not under -o, ! or parentheses',
  ],
])('refuses detached newer tests: %s', (tokens, message) => {
  expect(() => parseFindExpression(tokens)).toThrow(message)
})

const IDS = { users: { root: 0, bob: 1000 }, groups: { root: 0 }, uid: 1000, gid: 1000 }

describe('the tests and actions find gained', () => {
  it('binds the new tests to their nodes', () => {
    const expr = parseFind([
      '-regex',
      'a.*',
      '-ilname',
      'x',
      '-xtype',
      'l',
      '-perm',
      '/u=x',
      '-links',
      '+1',
      '-user',
      'bob',
      '-nogroup',
      '-writable',
      '-ipath',
      'D*',
      '-quit',
    ]).bind([], undefined, { LC_ALL: 'C.UTF-8' }, IDS)
    expect(expr.tree).toEqual({
      op: 'and',
      kids: [
        {
          op: 'regex',
          pattern: 'a.*',
          icase: false,
          dialect: 'emacs',
          extended: false,
          utf8: true,
          hits: new Map(),
        },
        { op: 'lname', pattern: 'x', icase: true },
        { op: 'xtype', kind: 'l' },
        { op: 'perm', mode: 0o100, bits: 'any' },
        { op: 'count', field: 'links', cmp: '+', count: 1, ids: IDS },
        { op: 'owner', id: 1000, group: false, ids: IDS },
        { op: 'nouser', group: true, ids: IDS },
        { op: 'access', mode: 'w' },
        { op: 'path', pattern: 'D*', icase: true },
        { op: 'quit', fired: [] },
      ],
    })
    expect(expr.actions).toEqual([])
  })

  it('reads -user as a name, then a number with an optional plus', () => {
    for (const [text, uid] of [
      ['bob', 1000],
      ['+0', 0],
      ['4242', 4242],
    ] as const) {
      const expr = parseFind(['-user', text]).bind([], undefined, null, IDS)
      expect(expr.tree).toEqual({ op: 'owner', id: uid, group: false, ids: IDS })
    }
    for (const text of ['toString', '__proto__', '++5']) {
      expect(() => parseFind(['-user', text]).bind([], undefined, null, IDS)).toThrow(UsageError)
    }
    const plus = { users: { '+42': 1000 }, groups: { '+42': 1000 }, uid: 1000, gid: 1000 }
    for (const test of ['-user', '-group']) {
      const expr = parseFind([test, '+42']).bind([], undefined, null, plus)
      expect(expr.tree).toEqual({ op: 'owner', id: 42, group: test === '-group', ids: plus })
    }
  })

  it('carries the file and directory of an action', () => {
    const expr = parseFindExpression([
      '-execdir',
      'echo',
      '{}',
      '+',
      '-fprintf',
      'out',
      '%p',
      '-fprint',
      'out',
    ])
    expect(expr.actions[0]).toEqual({
      kind: 'exec',
      argv: ['echo', '{}'],
      batch: true,
      inDir: true,
    })
    expect(expr.actions[1]).toMatchObject({ kind: 'printf', file: 'out' })
    expect(expr.files).toEqual(['out'])
    const listed = parseFindExpression(['-follow', '-files0-from', 'list'])
    expect([listed.follow, listed.files0From]).toEqual([true, 'list'])
  })

  it('rounds a minute count up', () => {
    const now = 10_000
    const [lo, hi] = ageBounds('=', 2, true, now)
    expect(lo).toBe(now - 120)
    expect(hi !== null && hi > now - 61 && hi < now - 60).toBe(true)
    const [, plus] = ageBounds('+', 2, true, now)
    expect(plus !== null && plus > now - 121 && plus < now - 120).toBe(true)
    const [less] = ageBounds('-', 1.5, true, now)
    expect(less !== null && less > now - 90 && less < now - 89).toBe(true)
    expect(ageBounds('=', 1, false, now)).toEqual(mtimeBounds('=', 1, now))
  })

  it('narrows the window by the modification time alone', () => {
    const expr = parseFindExpression(['-amin', '-5', '-mmin', '-10'])
    expect(
      expr.tree.op === 'and' &&
        expr.tree.kids.map((kid) => kid.op === 'mtime' && (kid.field ?? 'm')),
    ).toEqual(['a', 'm'])
    expect(expr.mtimeMin).not.toBeNull()
    const onlyAccess = parseFindExpression(['-atime', '1'])
    expect([onlyAccess.mtimeMin, onlyAccess.mtimeMax]).toEqual([null, null])
  })

  it('measures -daystart from the midnight ending today', () => {
    const now = Date.UTC(2024, 2, 9, 15, 30) / 1000
    const midnight = Date.UTC(2024, 2, 10) / 1000
    expect(nextMidnight(now, UTC_ZONE)).toBe(midnight)
    const expr = parseFind(['-daystart', '-mtime', '0']).bind([], now, { TZ: 'UTC' })
    expect(expr.mtimeMax).toBe(midnight)
  })

  it('stops the reading at a batched command wider than the line', () => {
    // findutils 4.10 refuses it while it parses: the references and
    // warnings typed before it are read, the words after it are not.
    const fit = 'find: cannot fit single argument within argument list size limit'
    const batch = ['-exec', 'echo', 'aaaa', '{}', '+']
    expect(parseFind(batch, false, 10).refusal()).toBeNull()
    expect(parseFind(batch).refusal()).toBeNull()
    expect(parseFind(['-exec', 'echo', 'aaaa', '{}', ';'], false, 1).refusal()).toBeNull()
    const parsed = parseFind(
      ['-newer', 'r', '-printf', '\\q', ...batch, '-newer', 's', '-bogus'],
      false,
      9,
    )
    expect(parsed.refusal()).toEqual(
      new UsageError(`find: warning: unrecognized escape \`\\q'\n${fit}`, 1),
    )
    expect(parsed.refusal()?.exitCode).toBe(1)
    expect(parsed.newer).toEqual(['r'])
  })
})
