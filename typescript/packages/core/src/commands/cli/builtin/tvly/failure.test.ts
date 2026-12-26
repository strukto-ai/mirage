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
import {
  TavilyAPIError,
  TavilyKeylessLimit,
  TavilyUnanswered,
} from '../../../../core/tavily/transport.ts'
import { apiFailure, formatSeconds, keylessCapHit, keylessCapText } from './failure.ts'
import { Streams } from './output.ts'

const DEC = new TextDecoder()

function text(bytes: unknown): string {
  return bytes === undefined || bytes === null ? '' : DEC.decode(bytes as Uint8Array)
}

it.each([
  [45, '45s'],
  [90, '1m 30s'],
  [120, '2m'],
  [3660, '1h 1m'],
  [90000, '1d 1h'],
  [7200, '2h'],
  [86400, '1d'],
])('reads a retry delay of %ss the way a person reads it', (seconds, shown) => {
  expect(formatSeconds(seconds)).toBe(shown)
})

it('names the retry and how to continue past a cap', () => {
  const cap = new TavilyKeylessLimit('Daily cap reached', 429, {
    code: 'keyless_daily',
    retry_after_seconds: 90.0,
    next_actions: [
      { type: 'signup', instruction: 'Create a key' },
      'not an object',
      { type: 'bonus_credits', params: { questions: ['Why?'], credits_on_completion: 5 } },
    ],
  })
  expect(keylessCapText(cap)).toBe(
    'Tavily rate limit reached.\nDaily cap reached\n\n' +
      'Retry after: 1m 30s (90s)\n\nContinuation options:\n' +
      '  - Sign up for a Tavily API key:  https://tavily.com\n' +
      '      Create a key\n' +
      '  - Earn 5 bonus credits by answering 1 question:\n' +
      '      1. Why?\n' +
      '    POST your answers to: /v1/keyless/bonus',
  )
})

it('names a payment and credits it cannot count', () => {
  const cap = new TavilyKeylessLimit('', 429, {
    retry_after_seconds: 2.5,
    next_actions: [
      { type: 'agentic_payment', instruction: 'Pay here' },
      { type: 'agentic_payment', scheme: 'l402', resource: 'https://pay.example' },
      { type: 'bonus_credits', resource: '/bonus', params: { questions: ['One?', 2, 'Three?'] } },
    ],
  })
  // A fractional retry delay is not shown, and the last action of a kind wins.
  expect(keylessCapText(cap)).toBe(
    'Tavily rate limit reached.\n\nContinuation options:\n' +
      '  - Pay via l402 agentic payment:  https://pay.example\n' +
      '  - Earn bonus credits by answering 3 questions:\n' +
      '      1. One?\n' +
      '      3. Three?\n' +
      '    POST your answers to: /bonus',
  )
})

it('skips a bonus without questions and names a bare payment', () => {
  const cap = new TavilyKeylessLimit('Cap', 429, {
    next_actions: [
      { type: 'agentic_payment', instruction: 'Pay here' },
      { type: 'bonus_credits', params: { questions: [] } },
    ],
  })
  expect(keylessCapText(cap)).toBe(
    'Tavily rate limit reached.\nCap\n\nContinuation options:\n' +
      '  - Pay via x402 agentic payment\n' +
      '      Pay here',
  )
})

it('keeps only well-typed fields of a cap as JSON', () => {
  const cap = new TavilyKeylessLimit('Cap', 429, {
    code: 'keyless_daily',
    window: 7,
    retry_after_seconds: true,
    next_actions: [],
  })
  const [out, io] = apiFailure(new Streams(), cap, true)
  expect(io.exitCode).toBe(3)
  expect(text(out)).toBe(
    '{"error":{"code":"keyless_daily","message":"Cap","window":null,' +
      '"retry_after_seconds":null,"next_actions":[]}}\n',
  )
})

it('says a configured key lifts the cap', () => {
  const streams = new Streams()
  keylessCapHit(streams, new TavilyKeylessLimit('Daily cap reached', 429, {}))
  const [, io] = streams.result(3)
  expect(text(io.stderr)).toBe(
    '\n  > Tavily rate limit reached.\n    Daily cap reached\n\n' +
      "  Setting api_key in the tvly install's config removes this cap.\n\n",
  )
})

it.each([
  [
    new TavilyAPIError('Usage limit', 432),
    3,
    '\n  > Usage limit\n\n  Upgrade your plan at tavily.com\n\n',
  ],
  [new TavilyAPIError('Unauthorized', 401), 3, '  > Error: Unauthorized\n'],
  [new TavilyAPIError('Server', 500), 4, '  > Error: Server\n'],
  [
    new TavilyUnanswered('Request timed out after 30 seconds.'),
    4,
    '  > Error: Request timed out after 30 seconds.\n',
  ],
])('exits a failure by its class (%s)', (error, code, stderr) => {
  const [out, io] = apiFailure(new Streams(), error, false)
  expect([text(out), io.exitCode]).toEqual(['', code])
  expect(text(io.stderr)).toBe(stderr)
})

it('puts a failure on stdout as an object with --json', () => {
  const [out, io] = apiFailure(new Streams(), new TavilyAPIError('bad', 400), true)
  expect(text(out)).toBe('{"error":"bad"}\n')
  expect(io.exitCode).toBe(4)
})
