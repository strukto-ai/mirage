import { expect, it } from 'vitest'
import type { Claimant, CommandContext, Deny, HandOff, Occurrence } from '../policy/types.ts'
import { ExecutionFrame } from './frame.ts'

it('forks a frame that keeps the abort signal and shares nothing else', () => {
  const frame = new ExecutionFrame()
  frame.diagnostics.push('warning')
  frame.cmdsubSeq = 3
  frame.cmdsubStatus = 1
  frame.abortSignal = new AbortController().signal
  const child = frame.fork()
  child.diagnostics.push('child')
  child.cmdsubSeq += 1
  expect(child.abortSignal).toBe(frame.abortSignal)
  expect(child.diagnostics).toEqual(['child'])
  expect([child.cmdsubSeq, child.cmdsubStatus]).toEqual([1, 0])
  expect(frame.diagnostics).toEqual(['warning'])
  expect([frame.cmdsubSeq, frame.cmdsubStatus]).toEqual([3, 1])
})

it('answers a dry gate to its own command once', () => {
  const deny: Deny = { kind: 'deny', reason: 'no' }
  const ctx = { command: '[', paths: [], argv: ['a', ']'], cwd: '/' } as unknown as CommandContext
  const answer = [ctx, deny, [deny]] as const
  const line = {} as HandOff
  const at: Claimant = { line, occurrence: { parent: null, source: '[ a ]', start: 0, end: 5 } }
  const frame = new ExecutionFrame()
  frame.dryGate = { command: ['[', 'a', ']'], claimant: at, answer: [ctx, deny, [deny]] }
  const same: Claimant = { line, occurrence: { ...at.occurrence } }
  expect(frame.takeDryGate(['[', 'a', ']'], same)).toEqual(answer)
  expect(frame.takeDryGate(['[', 'a', ']'], at)).toBeNull()
  const elsewhere: Occurrence = { parent: null, source: '[ a ]; [ a ]', start: 7, end: 12 }
  for (const [command, place] of [
    [['[', 'b', ']'], at],
    [['[', 'a', ']'], { line, occurrence: elsewhere }],
    [['[', 'a', ']'], null],
  ] as const) {
    frame.dryGate = { command: ['[', 'a', ']'], claimant: at, answer: [ctx, deny, [deny]] }
    expect(frame.takeDryGate(command, place)).toBeNull()
    expect(frame.dryGate).toBeNull()
  }
})
