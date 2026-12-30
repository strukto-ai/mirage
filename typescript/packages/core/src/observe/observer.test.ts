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

import {
  context,
  ROOT_CONTEXT,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Link,
  type Span,
  type SpanContext,
  type SpanOptions,
  type SpanStatus,
  type Tracer,
} from '@opentelemetry/api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bearerConfig, servedMcp } from '../../tests/fixtures/mcp_server.ts'
import { HISTORY_MAX_RECORDS } from '../execution/constants.ts'
import { IOResult } from '../io/types.ts'
import { CHECK_MARK, RUN_PID_MARK, isRun } from '../machine/constants.ts'
import { MachineHandle } from '../machine/handle.ts'
import { Runtime } from '../runtime/base.ts'
import { LINE_EXECUTOR, type LineExecutorMixin } from '../runtime/mixin.ts'
import { MontyRuntime } from '../runtime/python/monty/index.ts'
import type { RunResult } from '../runtime/types.ts'
import { Tool } from '../tools/base.ts'
import type { Policy } from '../policy/base.ts'
import { type JsonValue, MountMode, PathSpec } from '../types.ts'
import type { Process } from '../execution/process/types.ts'
import { LineId, MachineName, ProcessId } from '../execution/types.ts'
import { ABORT_JOIN_MS } from '../utils/constants.ts'
import { createAsyncContext } from '../utils/async_context.ts'
import { ManualClock } from '../utils/clock.ts'
import { LogEntry } from './log_entry.ts'
import {
  TRACE_CONTENT_ENV,
  TRACE_CONTENT_MAX_BYTES,
  TRACE_CONTENT_MAX_BYTES_ENV,
  EVENT_COMMAND,
} from './constants.ts'
import { Observer } from './observer.ts'
import { OpRecord } from './record.ts'
import { RAMObserverStore } from './store.ts'
import { RouteError } from '../runtime/routing/index.ts'
import { RAMVFS } from '../vfs/ram/ram.ts'
import { Workspace } from '../workspace/workspace/workspace.ts'
import { toolInput, toolOutput } from '../workspace/tools/functions.ts'
import { onLog } from '../test-utils.ts'

const NEW_YEAR = 1_609_459_200

/** Take every span the observer starts, its name and attributes. Mirrors Python's `_exported`. */
interface Seen {
  name: string
  ends: number
  attributes: Attributes
  startTime: unknown
  end?: unknown
  status?: SpanStatus
  parent: SpanContext | undefined
  context: SpanContext
  links: Link[]
}

/**
 * Record each span the observer starts: its attributes, those it sets
 * later included, its start and end, its own context and the span it is
 * under.
 */
function exported(): Seen[] {
  const spans: Seen[] = []
  const fake = {
    startSpan(name: string, options: SpanOptions = {}, ctx: Context = context.active()) {
      const parent = trace.getSpanContext(ctx)
      const seen: Seen = {
        name,
        ends: 0,
        attributes: { ...(options.attributes ?? {}) },
        startTime: options.startTime,
        parent,
        context: {
          traceId: parent?.traceId ?? String(spans.length + 1).padStart(32, '0'),
          spanId: String(spans.length + 1).padStart(16, '0'),
          traceFlags: 1,
        },
        links: [],
      }
      spans.push(seen)
      const span = {
        isRecording: () => true,
        setAttribute: (key: string, value: Attributes[string]) => {
          seen.attributes[key] = value
          return span
        },
        setStatus: (status: SpanStatus) => {
          seen.status = status
          return span
        },
        end: (time?: unknown) => {
          seen.ends += 1
          seen.end = time
        },
        addLink: (link: Link) => {
          seen.links.push(link)
          return span
        },
        spanContext: () => seen.context,
      }
      return span as unknown as Span
    },
  } as unknown as Tracer
  trace.setGlobalTracerProvider({ getTracer: () => fake })
  return spans
}

/** Supply the async context manager an application normally registers with its SDK. */
function traceContexts(): void {
  const storage = createAsyncContext<Context>()
  context.setGlobalContextManager({
    active: () => storage.getStore() ?? ROOT_CONTEXT,
    with(ctx, fn, thisArg, ...args) {
      return storage.run(ctx, () => fn.apply(thisArg, args)) as ReturnType<typeof fn>
    },
    bind: (_ctx, target) => target,
    enable() {
      return this
    },
    disable() {
      return this
    },
  })
}

/** A postExecute policy that lets every line's output through. */
class SeesOutput implements Policy {
  postExecute(): null {
    return null
  }
}

function logEntry(o: Observer, entry: LogEntry): Promise<void> {
  return (o as unknown as { log: (e: LogEntry) => Promise<void> }).log(entry)
}

function logCommand(o: Observer, command: string, session: string, ts: number): Promise<void> {
  return logEntry(
    o,
    new LogEntry({
      type: EVENT_COMMAND,
      session,
      timestamp: Math.round(ts * 1000),
      command,
      exitCode: 0,
    }),
  )
}

function readOp(path: string, timestamp: number): OpRecord {
  return new OpRecord({ op: 'read', path, source: 'ram', bytes: 1, timestamp, durationMs: 1 })
}

function decode(b: Uint8Array | undefined): string {
  return b === undefined ? '' : new TextDecoder().decode(b)
}

/** A span's kind and the command it stands for. Mirrors Python's `_span_name`. */
function spanName(s: Seen): string {
  return `${s.name} ${String(s.attributes['process.command_line'] ?? s.attributes['mirage.command'])}`
}

/** The machine a span names: its type, name and provider id. */
function spanMachine(span: Seen | undefined): unknown[] {
  return [
    span?.attributes['mirage.machine.type'],
    span?.attributes['mirage.machine.name'],
    span?.attributes['mirage.machine.id'],
  ]
}

describe('shell span propagation', () => {
  beforeEach(traceContexts)
  afterEach(() => {
    trace.disable()
    context.disable()
  })

  it('counts only top-level fields and text bytes in tool metadata', () => {
    const spans = exported()
    const tracer = trace.getTracer('test')
    for (const [value, kind] of [
      [[{ 'private-key': 'private-value' }], 'array'],
      [false, 'boolean'],
      [3, 'number'],
      [null, 'null'],
      ['', 'text'],
      ['é'.repeat(8193), 'text'],
    ] satisfies [JsonValue, string][]) {
      const span = tracer.startSpan('tool.call')
      toolInput(span, { 'private-input': value })
      toolOutput(span, value)
      span.end()
      expect(spans.at(-1)?.attributes).toEqual({
        'mirage.tool.input_count': 1,
        'mirage.tool.output_kind': kind,
        ...(typeof value === 'string'
          ? { 'mirage.tool.output_bytes': new TextEncoder().encode(value).length }
          : {}),
      })
    }
  })

  it('wraps direct and named builtins once and keeps file paths private', async () => {
    const spans = exported()
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    const parent = trace.getTracer('test').startSpan('agent')
    try {
      await context.with(trace.setSpan(context.active(), parent), async () => {
        await ws.tools.list()
        expect(await ws.tools.search('private-query')).toEqual([])
        expect((await ws.tools.write('/private-path', 'private-text')).isError).toBeFalsy()
        expect((await ws.tools.call('read', { path: '/private-missing' })).isError).toBe(true)
        expect((await ws.tools.shell('echo hello')).isError).toBeFalsy()
        await expect(ws.tools.call('private-unknown', {})).rejects.toThrow()
        expect(trace.getActiveSpan()).toBe(parent)
      })
    } finally {
      parent.end()
      await ws.close()
    }
    const calls = spans.filter((s) => s.name === 'tool.call')
    const search = spans.find((s) => s.name === 'tool.search')
    expect(search?.attributes['mirage.search.candidate_count']).toBe(0)
    expect(search?.parent).toEqual(parent.spanContext())
    expect(spans.find((s) => s.name === 'tool.list')?.parent).toEqual(parent.spanContext())
    expect(calls.map((s) => s.attributes['mirage.tool.name'])).toEqual(['write', 'read', 'shell'])
    for (const call of calls) {
      expect(call.parent).toEqual(parent.spanContext())
      expect(call.attributes['mirage.tool.kind']).toBe('builtin')
    }
    expect(calls[1]?.status?.code).toBe(SpanStatusCode.ERROR)
    expect(calls[1]?.attributes['mirage.operation.failed']).toBe(true)
    expect(calls[2]?.attributes['mirage.tool.output_kind']).toBe('text')
    expect(calls[2]?.attributes['mirage.tool.output_bytes']).toBe(6)
    expect(calls[2]?.attributes['mirage.tool.input_count']).toBeUndefined()
    expect(spans.find((s) => s.name === 'vfs.write')?.parent).toEqual(calls[0]?.context)
    const shell = spans.find((s) => s.name === 'shell')
    expect(shell?.parent).toEqual(calls[2]?.context)
    expect(shell?.attributes['mirage.command']).toBe('echo hello')
    expect(JSON.stringify(spans)).not.toContain('private-')
  })

  it('parents Monty host work without exporting payloads', async () => {
    const spans = exported()
    const tracer = trace.getTracer('test')
    class Echo extends Tool {
      override readonly write = false
      override execute(...args: string[]): Promise<string> {
        tracer.startSpan('downstream').end()
        return Promise.resolve(args.join(' '))
      }
    }
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
    )
    const caller = tracer.startSpan('caller')
    try {
      await ws.addTools({ repeat: new Echo({ interfaces: { mcp: true } }) })
      const session = await ws.session('agent')
      const [hit] = await session.tools.search('repeat', { mcp: true })
      if (!hit?.mcp) throw new Error('missing tool')
      const name = hit.mcp
      await context.with(trace.setSpan(context.active(), caller), async () => {
        const direct = await session.tools.call(name, { args: ['private-é', '🦊'] })
        expect(direct.content[0]?.text).toBe('private-é 🦊')
        const result = await session.tools.codeTool()?.execute({
          code:
            'await tool_search(query="private-search", limit=1)\n' +
            'answer = await mcp__repeat__repeat(args=["private-code"])\nprint(answer["content"][0]["text"])',
        })
        expect(result?.content[0]?.text).toBe('private-code\n')
        expect(trace.getActiveSpan()).toBe(caller)
      })
    } finally {
      caller.end()
      await ws.close()
    }
    const calls = spans.filter((s) => s.name === 'tool.call')
    expect(calls).toHaveLength(3)
    const [first, search, nested] = calls
    const program = spans.find((s) => s.name === 'code.execute')
    const [directLine, codeLine] = spans.filter((s) => s.name === 'shell')
    const [one, two] = spans.filter((s) => s.name === 'downstream')
    expect(first?.parent).toEqual(caller.spanContext())
    expect(program?.parent).toEqual(caller.spanContext())
    expect(directLine?.parent).toEqual(first?.context)
    expect(one?.parent).toEqual(directLine?.context)
    expect(codeLine?.parent).toEqual(program?.context)
    expect(search?.parent).toEqual(codeLine?.context)
    expect(nested?.parent).toEqual(codeLine?.context)
    expect(two?.parent).toEqual(nested?.context)
    expect(first?.attributes).toMatchObject({
      'mirage.tool.input_count': 1,
      'mirage.tool.output_kind': 'text',
      'mirage.tool.output_bytes': 15,
    })
    expect(search?.attributes).toMatchObject({
      'mirage.tool.name': 'tool_search',
      'mirage.tool.input_count': 2,
      'mirage.tool.output_kind': 'object',
    })
    expect(search?.attributes['mirage.tool.output_bytes']).toBeUndefined()
    expect(program?.attributes).toMatchObject({
      'mirage.runtime': 'monty',
      'mirage.tool.input_count': 1,
      'mirage.tool.output_bytes': 13,
    })
    expect(nested?.attributes).toMatchObject({
      'mirage.tool.kind': 'host',
      'mirage.tool.input_count': 1,
      'mirage.tool.output_kind': 'object',
      'mirage.tool.source': 'repeat',
      'mirage.tool.read_only': true,
      'mirage.session.id': 'agent',
    })
    expect(nested?.attributes['mirage.tool.output_bytes']).toBeUndefined()
    expect(JSON.stringify(spans)).not.toContain('private-')
    expect(spans.every((s) => !('process.command_line' in s.attributes))).toBe(true)
  })

  it('keeps public code dispatch and scopes the input count to the named call', async () => {
    const spans = exported()
    const ws = new Workspace({}, { mode: MountMode.EXEC, machines: [new MontyRuntime()] })
    const direct = ws.tools.codeExecute.bind(ws.tools)
    const dispatch = vi.spyOn(ws.tools, 'codeExecute')
    const shell = ws.shell.bind(ws)
    vi.spyOn(ws, 'shell').mockImplementationOnce(async (command, options) => {
      expect((await direct('monty', 'print(2)')).content[0]?.text).toBe('2\n')
      return shell(command, options)
    })
    try {
      const signal = new AbortController().signal
      const result = await ws.tools.call(
        'code_execute',
        { runtime: 'monty', code: 'print(1)' },
        signal,
      )
      expect(result.content[0]?.text).toBe('1\n')
      expect(dispatch).toHaveBeenCalledExactlyOnceWith('monty', 'print(1)', signal)
      expect((await direct('monty', 'print(3)')).content[0]?.text).toBe('3\n')
    } finally {
      await ws.close()
    }
    const programs = spans.filter((s) => s.name === 'code.execute')
    expect(programs.map((s) => s.attributes['mirage.tool.input_count'])).toEqual([
      2,
      undefined,
      undefined,
    ])
    expect(programs[1]?.parent).toEqual(programs[0]?.context)
  })

  it('marks direct and guest MCP errors even when the program handles them', async () => {
    const spans = exported()
    const mcp = await servedMcp()
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
    )
    try {
      await ws.registerMcp('fruit', bearerConfig(mcp))
      expect((await ws.tools.mcp.get('fail_always')?.execute({}))?.isError).toBe(true)
      const result = await ws.tools.codeExecute('monty', 'await mcp__fruit__fail_always()')
      expect(result.isError).toBeFalsy()
      expect((await ws.tools.codeExecute('monty', '1 / 0')).isError).toBe(true)
      const calls = spans.filter((s) => s.name === 'tool.call')
      expect(calls).toHaveLength(2)
      const remote = spans.filter((s) => s.name === 'mcp.call')
      expect(remote.map((s) => s.parent)).toEqual(calls.map((s) => s.context))
      for (const call of calls) {
        expect(call.attributes['mirage.tool.kind']).toBe('mcp')
        expect(call.attributes['mirage.tool.source']).toBe('fruit')
        expect(call.attributes['mirage.tool.input_count']).toBe(0)
        expect(call.status?.code).toBe(SpanStatusCode.ERROR)
        expect(call.attributes['mirage.operation.failed']).toBe(true)
      }
      const [ok, failed] = spans.filter((s) => s.name === 'code.execute')
      expect(ok?.status?.code).not.toBe(SpanStatusCode.ERROR)
      expect(failed?.status?.code).toBe(SpanStatusCode.ERROR)
      expect(JSON.stringify(spans)).not.toContain('boom')
    } finally {
      await ws.close()
      await mcp.close()
    }
  })

  it('parents pipelines and jobs under the entry that launched them', async () => {
    const spans = exported()
    const source = 'echo first\necho two | cat\nsleep 30 &'
    const ws = new Workspace({ '/': new RAMVFS() })
    try {
      const result = await ws.shell(source)
      expect(result.exitCode).toBe(0)
      expect((await ws.shell('kill %1; wait')).exitCode).toBe(0)
      const [first, pipe, launch] = spans.filter((s) => s.name === 'shell')
      const jobs = spans.filter((s) => s.name === 'job')
      expect(jobs).toHaveLength(1)
      const processes = new Map(
        spans
          .filter((s) => s.name === 'process')
          .map((s) => [s.attributes['process.command_line'], s]),
      )
      expect(result.spanContext).toEqual(first?.context)
      expect(processes.get(source)?.parent).toEqual(first?.context)
      for (const child of [processes.get('echo two'), processes.get('cat')]) {
        expect(child?.parent).toEqual(pipe?.context)
        expect(child?.attributes['mirage.line.id']).toBe(pipe?.attributes['mirage.line.id'])
        expect(child?.attributes['process.parent_pid']).toBe(
          processes.get(source)?.attributes['process.pid'],
        )
      }
      expect(jobs[0]?.parent).toEqual(launch?.context)
      expect(processes.get('sleep 30')?.parent).toEqual(jobs[0]?.context)
      for (const child of [jobs[0], processes.get('sleep 30')])
        expect(child?.attributes['mirage.line.id']).toBe(launch?.attributes['mirage.line.id'])
      expect(trace.getActiveSpan()).toBeUndefined()
    } finally {
      await ws.close()
    }
  })

  it("inherits each caller and parents downstream work under each entry's span", async () => {
    const spans = exported()
    const tracer = trace.getTracer('test')
    let release!: () => void
    const both = new Promise<void>((resolve) => {
      release = resolve
    })
    let pending = 2
    const watch: Policy = {
      async preVfs(ctx) {
        if (ctx.call.name === 'mkdir') {
          if (ctx.path.virtual === '/one' || ctx.path.virtual === '/other') {
            if (--pending === 0) release()
            await both
          }
          tracer.startSpan(ctx.path.virtual).end()
        }
        return null
      },
    }
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE, policies: [watch] })
    ws.createSession('other')
    const run = async (sessionId: string, line: string): Promise<SpanContext | undefined> => {
      const parent = tracer.startSpan(sessionId)
      return context.with(trace.setSpan(context.active(), parent), async () => {
        try {
          let result
          if (sessionId === 'other') {
            const execution = await ws.shell(line, { sessionId, stream: true })
            for await (const event of execution.events) expect(event.data.byteLength).toBe(0)
            result = await execution.wait()
          } else {
            result = await ws.shell(line, { sessionId })
          }
          expect(trace.getActiveSpan()).toBe(parent)
          expect(result.exitCode).toBe(0)
          return result.spanContext
        } finally {
          parent.end()
        }
      })
    }
    try {
      const [first, other] = await Promise.all([
        run(ws.defaultSessionId, "mkdir /one\ntrap 'mkdir /two' ERR; false; true"),
        run('other', 'mkdir /other'),
      ])
      expect(trace.getActiveSpan()).toBeUndefined()
      const shells = spans.filter((s) => s.name === 'shell')
      expect(shells).toHaveLength(3)
      const byName = new Map(spans.map((s) => [s.name, s]))
      for (const shell of shells) {
        const session = String(shell.attributes['mirage.session.id'])
        const command = String(shell.attributes['mirage.command'])
        const path = command.startsWith('trap ') ? '/two' : command.slice('mkdir '.length)
        expect(shell.parent).toEqual(byName.get(session)?.context)
        expect(byName.get(path)?.parent).toEqual(shell.context)
        expect(ws.observer.lineSpan(String(shell.attributes['mirage.line.id']))).toBeUndefined()
        if (path !== '/two') expect(shell.context).toEqual(session === 'other' ? other : first)
      }
    } finally {
      await ws.close()
    }
  })

  it('runs a whole-line runtime under the typed span', async () => {
    const spans = exported()
    class Box extends Runtime implements LineExecutorMixin {
      readonly name = 'box'
      readonly [LINE_EXECUTOR] = true as const

      runLine(): Promise<RunResult> {
        trace.getTracer('test').startSpan('inside').end()
        return Promise.resolve({ exitCode: 0 })
      }
    }
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new Box({ captures: ['@line'] })] },
    )
    try {
      const result = await ws.shell('echo one\necho two')
      const shells = spans.filter((s) => s.name === 'shell')
      expect(shells).toHaveLength(1)
      expect(result.spanContext).toEqual(shells[0]?.context)
      expect(spans.find((s) => s.name === 'inside')?.parent).toEqual(result.spanContext)
      const caller = trace.getTracer('test').startSpan('caller')
      const unrecorded = await context.with(trace.setSpan(context.active(), caller), () =>
        ws.shell('echo three', { record: false }),
      )
      caller.end()
      expect(unrecorded.spanContext).toBeUndefined()
      const latest = spans.filter((s) => s.name === 'inside')
      expect(latest).toHaveLength(2)
      expect(latest.at(-1)?.parent).toEqual(caller.spanContext())
    } finally {
      await ws.close()
    }
  })

  it('does not report the caller as a shell span without a tracer provider', async () => {
    const ws = new Workspace({ '/': new RAMVFS() })
    const parent = trace.setSpanContext(context.active(), {
      traceId: '1'.repeat(32),
      spanId: '2'.repeat(16),
      traceFlags: 1,
    })
    try {
      const result = await context.with(parent, () => ws.shell('echo hi'))
      expect(result.spanContext).toBeUndefined()
    } finally {
      await ws.close()
    }
  })

  it('keeps the first context after a long line evicts its early entries', async () => {
    const spans = exported()
    const ws = new Workspace({ '/': new RAMVFS() })
    try {
      const result = await ws.shell(' \n'.repeat(HISTORY_MAX_RECORDS) + 'true')
      const shells = spans.filter((s) => s.name === 'shell')
      expect(shells).toHaveLength(HISTORY_MAX_RECORDS + 1)
      expect(result.spanContext).toEqual(shells[0]?.context)
    } finally {
      await ws.close()
    }
  })
})

describe('Observer', () => {
  afterEach(() => {
    trace.disable()
  })

  it('logOp writes one JSONL line under the UTC-date folder', async () => {
    const store = new RAMObserverStore()
    const o = new Observer(store, new ManualClock(NEW_YEAR))
    const rec = new OpRecord({
      op: 'read',
      path: '/data/f.csv',
      source: 's3',
      bytes: 100,
      timestamp: NEW_YEAR * 1000,
      durationMs: 5,
    })
    await o.logOp(rec, 'sess-1')
    const parsed = JSON.parse(decode(store.files.get('/2021-01-01/sess-1.jsonl')).trim()) as Record<
      string,
      unknown
    >
    expect(parsed.type).toBe('vfs')
    expect(parsed.session).toBe('sess-1')
    expect(parsed.vfs).toBe('read')
  })

  it('writes a line as its command, then its result', async () => {
    const store = new RAMObserverStore()
    const clock = new ManualClock(NEW_YEAR + 1.5)
    const o = new Observer(store, clock)
    await o.logCommand('ls /data', 'sess-1', undefined, 'L')
    clock.advance(2)
    const io = new IOResult({
      stdout: new TextEncoder().encode('file.csv\n'),
      stderr: new TextEncoder().encode('ls: warn\n'),
      exitCode: 1,
    })
    await o.logResult(io, [], 'sess-1', undefined, 'L')
    const [command, result] = decode(store.files.get('/2021-01-01/sess-1.jsonl'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(command).toEqual({
      type: 'command',
      session: 'sess-1',
      timestamp: 1_609_459_201_500,
      id: 'L',
      command: 'ls /data',
    })
    expect(result).toEqual({
      type: 'result',
      session: 'sess-1',
      timestamp: 1_609_459_203_500,
      parent: 'L',
      duration_ms: 2000,
      exit_code: 1,
      stdout: 'file.csv\n',
      stderr: 'ls: warn\n',
    })
  })

  it('lists a line once its result is in', async () => {
    const o = new Observer()
    await o.logCommand('sleep 1', 's1', undefined, 'L')
    expect(await o.sessionCommandEvents('s1')).toEqual([])
    expect(await o.commandEvents()).toEqual([])
    await o.logResult(new IOResult(), [], 's1', undefined, 'L')
    expect((await o.sessionCommandEvents('s1')).map((e) => e.command)).toEqual(['sleep 1'])
    expect((await o.commandEvents()).map((e) => e.command)).toEqual(['sleep 1'])
  })

  it('appends the ops and result of a line together', async () => {
    const store = new RAMObserverStore()
    const o = new Observer(store, new ManualClock(NEW_YEAR))
    await o.logCommand('cat /a /b', 's', undefined, 'L')
    const append = vi.spyOn(store, 'append')
    const start = NEW_YEAR * 1000
    const records = [readOp('/a', start + 2), readOp('/b', start + 1)]

    await o.logResult(
      new IOResult({ stdout: new TextEncoder().encode('ab') }),
      records,
      's',
      undefined,
      'L',
    )

    expect(append.mock.calls.map(([path]) => path)).toEqual(['/2021-01-01/s.jsonl'])
    const events = (await o.events('s')).slice(1)
    expect(events.map((e) => [e.type, e.parent, e.timestamp])).toEqual([
      ['vfs', 'L', start + 2],
      ['vfs', 'L', start + 2],
      ['result', 'L', start + 2],
    ])
    expect(events.slice(0, 2).map((e) => e.path)).toEqual(['/a', '/b'])
    expect(events.at(-1)?.stdout).toBe('ab')
  })

  it.each(['command', 'ops', 'result', 'final'])(
    'ends the span once on a failed %s append',
    async (during) => {
      const spans = exported()
      const store = new RAMObserverStore()
      const clock = new ManualClock(NEW_YEAR - 1)
      const o = new Observer(store, clock)
      const failure = new Error('private store failure')
      if (during !== 'command') await o.logCommand('cat /a', 's', undefined, 'L')
      vi.spyOn(store, 'append').mockRejectedValue(failure)
      if (during === 'command') {
        await expect(o.logCommand('cat /a', 's', undefined, 'L')).rejects.toBe(failure)
      } else {
        const midnight = NEW_YEAR * 1000
        const records = [readOp('/a', midnight - 1)]
        if (during === 'ops') records.push(readOp('/b', midnight))
        if (during !== 'final') clock.advance(1)
        await expect(o.logResult(new IOResult(), records, 's', undefined, 'L')).rejects.toBe(
          failure,
        )
      }
      await o.logResult(new IOResult(), [], 's', undefined, 'L')
      expect(o.lineSpan('L')).toBeUndefined()
      expect(spans).toHaveLength(1)
      expect(spans[0]).toMatchObject({
        name: 'shell',
        ends: 1,
        status: { code: SpanStatusCode.ERROR },
      })
      expect(JSON.stringify(spans)).not.toContain(failure.message)
    },
  )

  it('ends the shell when the policy aborts the invocation', async () => {
    const spans = exported()
    const stop = new AbortController()
    const ws = new Workspace(
      {},
      {
        policies: [
          {
            preExecute() {
              stop.abort()
              return null
            },
          },
        ],
      },
    )
    try {
      await expect(ws.shell('echo ok', { signal: stop.signal })).rejects.toMatchObject({
        name: 'AbortError',
      })
    } finally {
      await ws.close()
    }
    const shells = spans.filter((s) => s.name === 'shell')
    expect(shells).toHaveLength(1)
    expect(shells[0]?.ends).toBe(1)
    expect(ws.observer.lineSpan(String(shells[0]?.attributes['mirage.line.id']))).toBeUndefined()
  })

  it('ends a pending entry once even when its append resolves after cancellation', async () => {
    const spans = exported()
    const store = new RAMObserverStore()
    const o = new Observer(store, new ManualClock(NEW_YEAR))
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    vi.spyOn(store, 'append').mockReturnValueOnce(pending)
    const writing = o.logCommand('cat /a', 's', undefined, 'L.1')
    o.abortLine('L')
    release()
    await writing
    await o.logResult(new IOResult(), [], 's', undefined, 'L.1')
    expect(o.lineSpan('L.1')).toBeUndefined()
    expect(spans).toHaveLength(1)
    expect(spans[0]).toMatchObject({
      name: 'shell',
      ends: 1,
      status: { code: SpanStatusCode.ERROR },
    })
  })

  it('joins a streamed shell and its job on close', async () => {
    const spans = exported()
    const ws = new Workspace({})
    try {
      expect((await ws.shell('echo >')).exitCode).toBe(2)
      const execution = await ws.shell('sleep 60 & echo ready; sleep 60', { stream: true })
      const event = await execution.events[Symbol.asyncIterator]().next()
      expect(event.done ? undefined : event.value.data).toEqual(new TextEncoder().encode('ready\n'))
    } finally {
      await ws.close()
    }
    const shells = spans.filter((s) => s.name === 'shell')
    expect(shells).toHaveLength(2)
    expect(shells[0]?.attributes['mirage.exit_code']).toBe(2)
    expect(spans.filter((s) => s.name === 'job')).toHaveLength(1)
    expect(spans.every((s) => s.ends === 1)).toBe(true)
  })

  it('keeps the ops and ends the span when an output stream fails', async () => {
    const spans = exported()
    const store = new RAMObserverStore()
    const clock = new ManualClock(NEW_YEAR)
    const o = new Observer(store, clock)
    await o.logCommand('cat /a /b', 's', undefined, 'L')
    const append = vi.spyOn(store, 'append')
    const stamp = NEW_YEAR * 1000
    const records = [readOp('/a', stamp), readOp('/b', stamp)]
    const failure = new Error('failed to read output')

    async function* stdout() {
      yield new TextEncoder().encode('a')
      clock.advance(0.25)
      await Promise.reject(failure)
    }

    await expect(
      o.logResult(new IOResult({ stdout: stdout() }), records, 's', undefined, 'L'),
    ).rejects.toBe(failure)

    expect(spans).toHaveLength(1)
    const [shell] = spans
    expect(shell?.name).toBe('shell')
    expect(shell?.end).toBe(stamp + 250)
    expect(shell?.status?.code).toBe(SpanStatusCode.ERROR)
    expect(shell?.attributes['mirage.operation.failed']).toBe(true)
    expect(shell?.attributes['mirage.duration_ms']).toBe(250)
    for (const key of ['mirage.exit_code', 'mirage.stdout', 'mirage.stderr']) {
      expect(shell?.attributes[key]).toBeUndefined()
    }
    expect(JSON.stringify(shell)).not.toContain(failure.message)
    expect(append).toHaveBeenCalledTimes(1)
    const events = await o.events('s')
    expect(events.map((event) => event.type)).toEqual(['command', 'vfs', 'vfs'])
    expect(events.slice(1).map((event) => event.path)).toEqual(['/a', '/b'])
  })

  it('reports the stream error when appending its operations stalls', async () => {
    const store = new RAMObserverStore()
    const o = new Observer(store, new ManualClock(NEW_YEAR))
    const failure = new Error('failed to read output')
    const appendFailure = new Error('failed to append operations')
    const append = vi.spyOn(store, 'append').mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          setTimeout(() => {
            reject(appendFailure)
          }, ABORT_JOIN_MS * 2)
        }),
    )
    const debug = vi.fn()
    const rejected = vi.fn<(error: unknown) => void>()

    async function* stdout() {
      yield new TextEncoder().encode('a')
      await Promise.reject(failure)
    }

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const stopLog = onLog('mirage.observe.observer', 'debug', debug)
    try {
      void o
        .logResult(new IOResult({ stdout: stdout() }), [readOp('/a', NEW_YEAR * 1000)], 's')
        .catch(rejected)

      await vi.advanceTimersByTimeAsync(ABORT_JOIN_MS)
      expect(append).toHaveBeenCalledTimes(1)
      expect(rejected.mock.calls[0]?.[0]).toBe(failure)

      await vi.advanceTimersByTimeAsync(ABORT_JOIN_MS)
      expect(debug).toHaveBeenCalledWith(expect.stringContaining(appendFailure.message))
      expect(append).toHaveBeenCalledTimes(1)
    } finally {
      stopLog()
      vi.useRealTimers()
    }
  })

  it('drains a late cleanup append before restoring history', async () => {
    const store = new RAMObserverStore()
    const o = new Observer(store, new ManualClock(NEW_YEAR))
    await o.logCommandText('saved', 's')
    const snapshot = await o.events('s')
    const failure = new Error('failed to read output')
    let release = (): void => undefined
    const stalled = new Promise<void>((resolve) => {
      release = resolve
    })
    const persist = store.append.bind(store)
    const append = vi.spyOn(store, 'append').mockImplementationOnce(async (path, data) => {
      await stalled
      await persist(path, data)
    })

    async function* stdout() {
      yield new TextEncoder().encode('a')
      await Promise.reject(failure)
    }

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const result = expect(
        o.logResult(new IOResult({ stdout: stdout() }), [readOp('/old', NEW_YEAR * 1000)], 's'),
      ).rejects.toBe(failure)
      await vi.advanceTimersByTimeAsync(ABORT_JOIN_MS)
      await result

      const restore = o.loadEvents(snapshot)
      await vi.advanceTimersByTimeAsync(0)
      release()
      await Promise.all([restore, append.mock.results[0]?.value])
      expect(await o.events('s')).toEqual(snapshot)
    } finally {
      release()
      vi.useRealTimers()
    }
  })

  it('batches entries by their stamped UTC day', async () => {
    const store = new RAMObserverStore()
    const o = new Observer(store, new ManualClock(NEW_YEAR - 1))
    await o.logCommand('cat /a /b /c', 's', undefined, 'L')
    const midnight = NEW_YEAR * 1000
    const records = [
      readOp('/a', midnight - 2000),
      readOp('/b', midnight),
      readOp('/c', midnight - 1),
    ]
    const persist = store.append.bind(store)
    const append = vi.spyOn(store, 'append').mockImplementationOnce(async (path, data) => {
      await persist(path, data)
      await o.logOp(readOp('/other', midnight + 1), 's')
    })

    await o.logResult(new IOResult(), records, 's', undefined, 'L')

    expect(append.mock.calls.map(([path]) => path)).toEqual([
      '/2020-12-31/s.jsonl',
      '/2021-01-01/s.jsonl',
      '/2021-01-01/s.jsonl',
    ])
    const events = (await o.events('s')).slice(1)
    expect(events.map((e) => [e.path, e.timestamp])).toEqual([
      ['/a', midnight - 1000],
      ['/other', midnight + 1],
      ['/b', midnight + 1],
      ['/c', midnight + 1],
      [undefined, midnight + 1],
    ])
    expect(append.mock.calls.map(([, data]) => decode(data).split('\n').length - 1)).toEqual([
      1, 1, 3,
    ])
  })

  it('keeps complete JSONL lines within the append byte limit', async () => {
    const store = new RAMObserverStore()
    const o = new Observer(store, new ManualClock(NEW_YEAR))
    await o.logCommand('cat files', 's', undefined, 'L')
    const append = vi.spyOn(store, 'append')
    const limit = 1024 * 1024
    const wide = `/${'é'.repeat(180_000)}`
    const paths = [wide, wide, wide, `/${'x'.repeat(limit)}`]
    const records = paths.map((path) => readOp(path, NEW_YEAR * 1000))

    await o.logResult(new IOResult(), records, 's', undefined, 'L')

    const chunks = append.mock.calls.map(([, data]) => data)
    expect(chunks.map((chunk) => decode(chunk).split('\n').length - 1)).toEqual([2, 1, 1, 1])
    expect(chunks.map((chunk) => chunk.byteLength <= limit)).toEqual([true, true, false, true])
    const events = (await o.events('s')).slice(1)
    expect(events.slice(0, -1).map((e) => e.path)).toEqual(paths)
    expect(events.at(-1)?.type).toBe('result')
  })

  // Twin of test_a_long_line_lets_the_loop_run_while_it_logs.
  it('lets the loop run while it logs a long line', async () => {
    const o = new Observer(new RAMObserverStore(), new ManualClock(NEW_YEAR))
    const rec = new OpRecord({
      op: 'read',
      path: '/f',
      source: 'ram',
      bytes: 1,
      timestamp: NEW_YEAR * 1000,
      durationMs: 1,
    })
    let turned = false
    setTimeout(() => {
      turned = true
    }, 0)
    await o.logResult(new IOResult(), new Array<OpRecord>(10_000).fill(rec), 's')
    expect(turned).toBe(true)
  })

  it('appends successive entries', async () => {
    const store = new RAMObserverStore()
    const o = new Observer(store, new ManualClock(NEW_YEAR))
    for (let i = 0; i < 3; i++) {
      const rec = new OpRecord({
        op: 'read',
        path: `/f${String(i)}`,
        source: 's3',
        bytes: i,
        timestamp: NEW_YEAR * 1000 + i,
        durationMs: 1,
      })
      await o.logOp(rec, 's')
    }
    const lines = decode(store.files.get('/2021-01-01/s.jsonl')).trim().split('\n')
    expect(lines).toHaveLength(3)
  })

  it('defaults to a RAM store', () => {
    const o = new Observer()
    expect(o.store).toBeInstanceOf(RAMObserverStore)
  })

  it('logClear appends a tombstone', async () => {
    const o = new Observer()
    await o.logClear('s1')
    const events = await o.events()
    const last = events[events.length - 1]
    expect(last?.type).toBe('clear')
    expect(last?.session).toBe('s1')
  })

  it('commandEvents spans all sessions in timestamp order', async () => {
    const o = new Observer()
    await logCommand(o, 'ls /a', 's2', 1.0)
    await logCommand(o, 'ls /b', 's1', 2.0)
    const op = new OpRecord({
      op: 'read',
      path: '/f',
      source: 'ram',
      bytes: 0,
      timestamp: 1500,
      durationMs: 1,
    })
    await o.logOp(op, 's1')
    const events = await o.commandEvents()
    expect(events.map((e) => e.command)).toEqual(['ls /a', 'ls /b'])
    expect(events.every((e) => e.type === 'command')).toBe(true)
  })

  it('same-timestamp entries keep append order', async () => {
    const o = new Observer()
    await logCommand(o, 'first', 's1', 1.0)
    await logCommand(o, 'second', 's1', 1.0)
    await logCommand(o, 'third', 's1', 1.0)
    const events = await o.sessionCommandEvents('s1')
    expect(events.map((e) => e.command)).toEqual(['first', 'second', 'third'])
  })

  it('sessionCommandEvents respects the last clear', async () => {
    const o = new Observer()
    await logCommand(o, 'cmd A', 's1', 1.0)
    await o.logClear('s1')
    await logCommand(o, 'cmd B', 's1', 2.0)
    await logCommand(o, 'cmd C', 's2', 3.0)
    expect((await o.sessionCommandEvents('s1')).map((e) => e.command)).toEqual(['cmd B'])
    expect((await o.sessionCommandEvents('s2')).map((e) => e.command)).toEqual(['cmd C'])
  })

  it('loadEvents restores and resumes', async () => {
    const o = new Observer()
    await logCommand(o, 'old', 's1', 1.0)
    const events = await o.events()
    const restored = new Observer()
    await restored.loadEvents(events)
    await logCommand(restored, 'new', 's1', 2.0)
    expect((await restored.commandEvents()).map((e) => e.command)).toEqual(['old', 'new'])
  })

  it('logCommandText appends a single entry', async () => {
    const o = new Observer()
    await o.logCommandText('a b c', 's1')
    const events = await o.sessionCommandEvents('s1')
    expect(events.map((e) => e.command)).toEqual(['a b c'])
    expect(events[0]).not.toHaveProperty('id')
  })

  it('delete removes an entry and renumbers', async () => {
    const o = new Observer()
    await logCommand(o, 'one', 's1', 1.0)
    await logCommand(o, 'two', 's1', 2.0)
    await logCommand(o, 'three', 's1', 3.0)
    await o.logDelete('s1', await o.sessionCommandEvents('s1'), 1)
    expect((await o.sessionCommandEvents('s1')).map((e) => e.command)).toEqual(['one', 'three'])
  })

  it('a delete keeps its entry when older lines go', async () => {
    const store = new RAMObserverStore()
    const o = new Observer(store)
    await logCommand(o, 'one', 's1', 1.0)
    await logCommand(o, 'two', 's1', 2.0)
    await logCommand(o, 'three', 's1', 3.0)
    await o.logDelete('s1', await o.sessionCommandEvents('s1'), 1)
    for (const [path, data] of store.files) {
      store.files.set(path, data.subarray(data.indexOf(0x0a) + 1))
      break
    }
    expect((await o.sessionCommandEvents('s1')).map((e) => e.command)).toEqual(['three'])
  })

  it('a delete takes the copy it names', async () => {
    const o = new Observer()
    await logCommand(o, 'a', 's1', 1.0)
    await logCommand(o, 'b', 's1', 1.0)
    await logCommand(o, 'a', 's1', 1.0)
    await o.logDelete('s1', await o.sessionCommandEvents('s1'), 2)
    expect((await o.sessionCommandEvents('s1')).map((e) => e.command)).toEqual(['a', 'b'])
  })

  it('delete applies at its issue-time position', async () => {
    const o = new Observer()
    await logCommand(o, 'one', 's1', 1.0)
    await o.logDelete('s1', await o.sessionCommandEvents('s1'), 0)
    await logCommand(o, 'two', 's1', 2.0)
    expect((await o.sessionCommandEvents('s1')).map((e) => e.command)).toEqual(['two'])
  })

  it('clear discards earlier deletes', async () => {
    const o = new Observer()
    await logCommand(o, 'one', 's1', 1.0)
    await o.logDelete('s1', await o.sessionCommandEvents('s1'), 0)
    await o.logClear('s1')
    await logCommand(o, 'two', 's1', 2.0)
    expect((await o.sessionCommandEvents('s1')).map((e) => e.command)).toEqual(['two'])
  })

  it('loadEvents rewinds the pre-restore timeline', async () => {
    const src = new Observer()
    await logCommand(src, 'snap-cmd', 'snap', 2.0)
    const snapshotEvents = await src.events()
    const o = new Observer()
    await logCommand(o, 'old-live', 'live', 1.0)
    await o.loadEvents(snapshotEvents)
    expect((await o.commandEvents()).map((e) => e.command)).toEqual(['snap-cmd'])
    expect(new Set((await o.events()).map((e) => e.session))).toEqual(new Set(['snap']))
  })

  it('loadEvents with an empty snapshot still clears', async () => {
    const o = new Observer()
    await logCommand(o, 'old', 's1', 1.0)
    await o.loadEvents([])
    expect(await o.events()).toEqual([])
  })

  it('loadEvents skips foreign-format entries', async () => {
    const o = new Observer()
    const foreign = {
      command: 'cat /a | wc -l',
      stdout: '5\n',
      tree: { command: 'cat /a | wc -l', children: [] },
      session_id: 'default',
    }
    const native = { type: EVENT_COMMAND, session: 's1', command: 'echo hi' }
    await o.loadEvents([foreign, native])
    expect((await o.commandEvents()).map((e) => e.command)).toEqual(['echo hi'])
  })
})

describe('a clock behind stored history', () => {
  it('does not reorder a stored log', async () => {
    const store = new RAMObserverStore()
    const first = new Observer(store, new ManualClock(NEW_YEAR))
    await first.logCommandText('a', 's')
    await first.logCommandText('b', 's')
    const reopened = new Observer(store, new ManualClock())
    await reopened.logDelete('s', await reopened.sessionCommandEvents('s'), 0)
    expect((await reopened.sessionCommandEvents('s')).map((e) => e.command)).toEqual(['b'])
    await reopened.logClear('s')
    await reopened.logCommandText('c', 's')
    expect((await reopened.sessionCommandEvents('s')).map((e) => e.command)).toEqual(['c'])
    expect((await reopened.events()).map((e) => e.type)).toEqual([
      'command',
      'command',
      'delete',
      'clear',
      'command',
    ])
    expect([...store.files.keys()]).toEqual(['/2021-01-01/s.jsonl'])
  })

  it('does not reorder a restored log', async () => {
    const restored = new Observer(undefined, new ManualClock())
    await restored.loadEvents([
      { type: 'command', session: 's', timestamp: NEW_YEAR * 1000, command: 'a', exit_code: 0 },
    ])
    await restored.logClear('s')
    expect(await restored.sessionCommandEvents('s')).toEqual([])
  })

  it('reads only the entry session for the floor', async () => {
    class NoScanStore extends RAMObserverStore {
      override readAll(): Promise<Map<string, Uint8Array>> {
        return Promise.reject(new Error("read every session's history"))
      }
    }
    const store = new NoScanStore()
    const first = new Observer(store, new ManualClock(NEW_YEAR))
    await first.logCommandText('a', 's')
    await first.logCommandText('x', 't')
    const reopened = new Observer(store, new ManualClock())
    await reopened.logClear('s')
    expect(await reopened.sessionCommandEvents('s')).toEqual([])
    expect((await reopened.sessionCommandEvents('t')).map((e) => e.command)).toEqual(['x'])
  })

  it('sets no floor for an empty history', async () => {
    const o = new Observer(undefined, new ManualClock(-1))
    await o.logCommandText('a', 's')
    expect((await o.events()).map((e) => e.timestamp)).toEqual([-1000])
  })
})

describe('a damaged history file', () => {
  // A tracer provider registers once until it is disabled.
  afterEach(() => {
    trace.disable()
    vi.unstubAllEnvs()
  })

  it('costs only the torn line and the entry appended onto it', async () => {
    const store = new RAMObserverStore()
    const o = new Observer(store, new ManualClock(NEW_YEAR))
    await logCommand(o, 'first', 's1', NEW_YEAR)
    const [path = ''] = [...store.files.keys()]
    const torn = new TextEncoder().encode(
      '{"type": "command", "session": "s1", "command": "caf\u00e9',
    )
    await store.append(path, torn.slice(0, -1))
    await logCommand(o, 'second', 's1', NEW_YEAR + 1)
    await logCommand(o, 'third', 's1', NEW_YEAR + 2)
    const printed = vi.spyOn(console, 'debug')
    const debug = vi.fn()
    let stopLog = (): void => undefined
    try {
      const shown = await o.sessionCommandEvents('s1')
      expect(shown.map((e) => e.command)).toEqual(['first', 'third'])
      stopLog = onLog('mirage.observe.observer', 'debug', debug)
      const every = await o.commandEvents()
      expect(every.map((e) => e.command)).toEqual(['first', 'third'])
      expect(printed).not.toHaveBeenCalled()
      expect(debug).toHaveBeenCalledWith(
        expect.stringContaining(`skipping unparseable history line in ${path}`),
      )
    } finally {
      stopLog()
      printed.mockRestore()
    }
  })

  it('keeps an entry whose command holds a line separator', async () => {
    const store = new RAMObserverStore()
    const o = new Observer(store, new ManualClock(NEW_YEAR))
    await logCommand(o, 'first', 's1', NEW_YEAR)
    const [path = ''] = [...store.files.keys()]
    const raw =
      '{"type": "command", "session": "s1", "timestamp": 1609459201000, "command": "a\u2028b\u0085c"}\n'
    await store.append(path, new TextEncoder().encode(raw))
    const shown = await o.sessionCommandEvents('s1')
    expect(shown.map((e) => e.command)).toEqual(['first', 'a\u2028b\u0085c'])
  })

  it('names one flat log for each session id', async () => {
    const store = new RAMObserverStore()
    const o = new Observer(store, new ManualClock(NEW_YEAR))
    for (const session of ['s1', 'team/s1', '../x']) {
      await o.logCommandText(`echo ${session}`, session)
    }
    expect([...store.files.keys()].sort()).toEqual([
      '/2021-01-01/..%2Fx.jsonl',
      '/2021-01-01/s1.jsonl',
      '/2021-01-01/team%2Fs1.jsonl',
    ])
    expect((await o.sessionCommandEvents('s1')).map((e) => e.command)).toEqual(['echo s1'])
  })

  it('files a long session id under a bounded name', async () => {
    const store = new RAMObserverStore()
    const o = new Observer(store, new ManualClock(NEW_YEAR))
    const [long, longer] = ['\u00e9'.repeat(50), '\u00e9'.repeat(51)]
    for (const session of [long, longer]) {
      await o.logCommandText(`echo ${String(session.length)}`, session)
    }
    const names = [...store.files.keys()].map((key) => key.split('/').at(-1) ?? '')
    expect(names).toHaveLength(2)
    expect(names.every((name) => new TextEncoder().encode(name).length <= 255)).toBe(true)
    expect((await o.sessionCommandEvents(long)).map((e) => e.command)).toEqual(['echo 50'])
  })

  it('exports vfs spans for a result without a line', async () => {
    const spans = exported()
    const store = new RAMObserverStore()
    const append = vi.spyOn(store, 'append')
    const o = new Observer(store, new ManualClock(NEW_YEAR))
    const rec = readOp('/a', NEW_YEAR * 1000)

    await o.logResult(new IOResult(), [rec, rec], 's')

    expect(append).toHaveBeenCalledTimes(1)
    expect(spans.map((span) => span.name)).toEqual(['vfs.read', 'vfs.read'])
  })

  it('sends a finished line as one span its vfs calls stay out of', async () => {
    const spans = exported()
    const clock = new ManualClock(NEW_YEAR)
    const o = new Observer(new RAMObserverStore(), clock, 'w')
    const start = NEW_YEAR * 1000
    const rec = new OpRecord({
      op: 'read',
      path: '/d/a',
      source: 's3',
      bytes: 6,
      timestamp: start + 5,
      durationMs: 12,
    })
    await o.logCommand('cat /d/a', 's1', '/d', 'L')
    clock.advance(1)
    const io = new IOResult({
      stdout: new TextEncoder().encode('x'.repeat(20000)),
      stderr: new TextEncoder().encode('cat: /d/b: No such file\n'),
      exitCode: 1,
    })
    // The line ends in another cwd; the span keeps the one it started in.
    await o.logResult(io, [rec], 's1', '/', 'L')
    expect(spans).toHaveLength(1)
    const [line] = spans
    expect([line?.name, line?.attributes, line?.startTime, line?.end]).toEqual([
      'shell',
      {
        'mirage.line.id': 'L',
        'mirage.session.id': 's1',
        'mirage.command': 'cat /d/a',
        'mirage.vfs.calls': 1,
        'mirage.vfs.bytes': 6,
        'mirage.exit_code': 1,
        'mirage.timestamp': start,
        'mirage.duration_ms': 1000,
        'mirage.stdout': 'x'.repeat(TRACE_CONTENT_MAX_BYTES),
        'mirage.stderr': 'cat: /d/b: No such file\n',
        'mirage.workspace.id': 'w',
        'mirage.cwd': '/d',
      },
      start,
      start + 1000,
    ])
    // The history keeps the call, and its own, shorter cut.
    const events = await o.events()
    expect(events.filter((e) => e.type === 'vfs').map((e) => e.path)).toEqual(['/d/a'])
    const results = events.filter((e) => e.type === 'result')
    expect(results.map((e) => String(e.stdout).length)).toEqual([4096])
  })

  it('cuts span output at the bytes it is told to', async () => {
    vi.stubEnv(TRACE_CONTENT_MAX_BYTES_ENV, '5')
    const spans = exported()
    const o = new Observer(new RAMObserverStore(), new ManualClock(NEW_YEAR))
    await o.logCommand('echo', 's1', '/', 'L')
    // Two bytes a character: five bytes end inside the third, which is
    // left out rather than shown as U+FFFD.
    const io = new IOResult({ stdout: new TextEncoder().encode('ééé') })
    await o.logResult(io, [], 's1', '/', 'L')
    expect(spans[0]?.attributes['mirage.stdout']).toBe('éé')
  })

  it('keeps span output that is not UTF-8 within its bytes', async () => {
    const spans = exported()
    const o = new Observer(new RAMObserverStore(), new ManualClock(NEW_YEAR))
    await o.logCommand('cat blob', 's1', '/', 'L')
    // Each byte reads as U+FFFD, three bytes in UTF-8.
    const io = new IOResult({ stdout: new Uint8Array(TRACE_CONTENT_MAX_BYTES).fill(0xff) })
    await o.logResult(io, [], 's1', '/', 'L')
    expect(spans[0]?.attributes['mirage.stdout']).toBe(
      '\ufffd'.repeat(Math.floor(TRACE_CONTENT_MAX_BYTES / 3)),
    )
  })

  it('keeps the cwd a line was given on its span', async () => {
    const spans = exported()
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    let history: Awaited<ReturnType<Workspace['history']>>
    try {
      // A postExecute policy has the line recorded whole, as one entry.
      ws.policies.add(new SeesOutput())
      await ws.shell('pwd', { cwd: '/data' })
      history = await ws.history()
    } finally {
      await ws.close()
    }
    const lines = spans.filter((s) => s.name === 'shell')
    expect(lines.map((s) => s.attributes['mirage.cwd'])).toEqual(['/data'])
    expect(history.map((e) => e.cwd)).toEqual(['/data', '/data'])
  })

  it('takes output past the terminal chunk into its span', async () => {
    vi.stubEnv(TRACE_CONTENT_MAX_BYTES_ENV, '20000')
    const spans = exported()
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    let history: Awaited<ReturnType<Workspace['history']>>
    try {
      await ws.shell('seq 1 10000')
      history = await ws.history()
    } finally {
      await ws.close()
    }
    const lines = spans.filter((s) => s.name === 'shell')
    expect(lines.map((s) => String(s.attributes['mirage.stdout']).length)).toEqual([20000])
    // The history keeps its own cut.
    const results = history.filter((e) => e.type === 'result')
    expect(results.map((e) => String(e.stdout).length)).toEqual([4096])
  })

  it('keeps output out of spans when told to', async () => {
    vi.stubEnv(TRACE_CONTENT_ENV, 'false')
    const spans = exported()
    const o = new Observer(new RAMObserverStore(), new ManualClock(NEW_YEAR), 'w')
    const rec = new OpRecord({
      op: 'read',
      path: '/d/a',
      source: 's3',
      bytes: 6,
      timestamp: NEW_YEAR * 1000,
      durationMs: 1,
    })
    await o.logCommand('cat /d/a', 's1', '/d', 'L')
    const io = new IOResult({ stdout: new TextEncoder().encode('secret\n') })
    await o.logResult(io, [rec], 's1', '/d', 'L')
    expect(spans.map((s) => [s.name, s.attributes])).toEqual([
      [
        'shell',
        {
          'mirage.line.id': 'L',
          'mirage.session.id': 's1',
          'mirage.command': 'cat /d/a',
          'mirage.vfs.calls': 1,
          'mirage.vfs.bytes': 6,
          'mirage.exit_code': 0,
          'mirage.timestamp': NEW_YEAR * 1000,
          'mirage.duration_ms': 0,
          'mirage.workspace.id': 'w',
          'mirage.cwd': '/d',
        },
      ],
    ])
    // The history itself still keeps the output.
    const results = (await o.events()).filter((e) => e.type === 'result')
    expect(results.map((e) => e.stdout)).toEqual(['secret\n'])
  })

  it('lists lines in the order they ended, each ended once', async () => {
    const clock = new ManualClock(NEW_YEAR)
    const o = new Observer(new RAMObserverStore(), clock)
    await o.logCommand('sleep 9', 's1', undefined, 'slow')
    clock.advance(1)
    await o.logCommand('echo quick', 's2', undefined, 'quick')
    clock.advance(1)
    await o.logResult(new IOResult(), [], 's2', undefined, 'quick')
    clock.advance(1)
    await o.logResult(new IOResult(), [], 's1', undefined, 'slow')
    await o.logResult(new IOResult(), [], 's1', undefined, 'slow')
    expect((await o.commandEvents()).map((e) => e.command)).toEqual(['echo quick', 'sleep 9'])
    const results = (await o.events()).filter((e) => e.type === 'result')
    expect(results.map((e) => [e.parent, e.duration_ms])).toEqual([
      ['quick', 1000],
      ['slow', 3000],
    ])
  })
})

// A line whose route is refused still ends its span, as its history ends
// its entry.
it('ends the span of a line whose route is refused', async () => {
  const spans = exported()
  const ws = new Workspace({ '/data': new RAMVFS() })
  try {
    await expect(ws.shell('echo hi', { machine: 'nope' })).rejects.toBeInstanceOf(RouteError)
    const [command] = spans.filter((s) => s.name === 'shell')
    expect(command?.end).toBeDefined()
    expect(command?.attributes['mirage.exit_code']).not.toBe(0)
  } finally {
    await ws.close()
    trace.disable()
  }
})

// A job and each process a line ran are spans of their own once they end,
// named by their line, session, workspace, machine and cwd: the line's own
// process under the line's span, the job under it and the job's process
// under the job.
it('sends an ended job and process as spans', async () => {
  const spans = exported()
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('sleep 30 & kill %1; wait')
    const [line] = await ws.lines()
    const [job] = spans.filter((s) => s.name === 'job')
    expect([
      job?.attributes['mirage.job.number'],
      job?.attributes['mirage.command'],
      job?.attributes['mirage.line.id'],
    ]).toEqual([1, 'sleep 30', line?.id.value])
    const [sleep] = spans.filter(
      (s) => s.name === 'process' && s.attributes['process.command_line'] === 'sleep 30',
    )
    expect(sleep?.attributes['process.exit.code']).toBe(143)
    expect(sleep?.attributes['mirage.signal']).toBe(15)
    expect(sleep?.attributes['mirage.line.id']).toBe(line?.id.value)
    expect(sleep?.attributes['mirage.session.id']).toBe(line?.sessionId)
    expect(sleep?.attributes['mirage.cwd']).toBe('/')
    const machine = ws.processTable.machine
    expect(sleep?.attributes['host.name']).toBe(machine.name)
    expect(spanMachine(sleep)).toEqual(['host', machine.name, machine.name])
    const [command] = spans.filter((s) => s.name === 'shell')
    expect(command?.attributes['mirage.line.id']).toBe(line?.id.value)
    expect(command?.attributes['host.name']).toBe(machine.name)
    expect(command?.attributes['mirage.machine.ids']).toBeUndefined()
    const [shell] = spans.filter(
      (s) =>
        s.name === 'process' && s.attributes['process.command_line'] === 'sleep 30 & kill %1; wait',
    )
    expect(shell?.parent).toEqual(command?.context)
    expect(job?.parent).toEqual(shell?.context)
    expect(sleep?.parent).toEqual(job?.context)
    expect(job?.attributes['process.pid']).toBe(sleep?.attributes['process.pid'])
    expect(job?.attributes['host.name']).toBe(machine.name)
    expect(spanMachine(job)).toEqual(['host', machine.name, machine.name])
    expect(job?.attributes['mirage.cwd']).toBe('/')
  } finally {
    await ws.close()
    trace.disable()
  }
})

const ENC = new TextEncoder()

class Box extends MachineHandle {
  static override readonly provider = 'box'

  override get instance(): string {
    return `box-${this.name}`
  }

  connect(): Promise<void> {
    return Promise.resolve()
  }

  protected override async execArgv(
    argv: readonly string[],
    _stdin: unknown,
    _env: unknown,
    _cwd: string,
    output: (data: Uint8Array) => Promise<void>,
    errors: (data: Uint8Array) => Promise<void>,
  ): Promise<RunResult> {
    if (isRun(argv)) await errors(new Uint8Array([...RUN_PID_MARK, ...ENC.encode('812 99\n')]))
    await output(ENC.encode(`${CHECK_MARK}\n`))
    return { exitCode: 0 }
  }
}

// Each job and process span names where its work ran, by the machine's
// provider, its name and what its provider calls it, and `host.name` the host
// running Mirage.
it("names the machine a span's work ran on", async () => {
  const spans = exported()
  const ws = new Workspace(
    { '/': new RAMVFS() },
    {
      mode: MountMode.EXEC,
      machines: { a: new Box('a', { captures: ['train'] }) },
    },
  )
  try {
    await ws.shell('train 1 & wait')
    await ws.shell('echo hi')
    await ws.shell('echo a\ntrain 2')
    const name = ws.processTable.machine.name
    expect(
      spans.filter((s) => s.name === 'shell').map((s) => s.attributes['mirage.machine.ids']),
    ).toEqual([undefined, undefined, undefined, undefined])
    const ran = spans
      .filter((s) => s.name === 'job' || s.name === 'process')
      .map((s) => [
        s.name,
        s.attributes['process.command_line'] ?? s.attributes['mirage.command'],
        s.attributes['mirage.machine.type'],
        s.attributes['mirage.machine.name'],
        s.attributes['mirage.machine.id'],
        s.attributes['host.name'],
      ])
      .sort()
    const pids = new Map(
      spans
        .filter((s) => s.name === 'process')
        .map((s) => [
          s.attributes['process.command_line'],
          [s.attributes['process.pid'], s.attributes['mirage.process.pid']],
        ]),
    )
    expect(pids.get('train 2')?.[0]).toBe(812)
    expect(pids.get('train 2')?.[1]).not.toBe(812)
    expect(pids.get('echo hi')?.[0]).toBe(pids.get('echo hi')?.[1])
    expect(ran).toEqual([
      ['job', 'train 1', 'box', 'a', 'box-a', name],
      ['process', 'echo a\ntrain 2', 'host', name, name, name],
      ['process', 'echo hi', 'host', name, name, name],
      ['process', 'train 1 & wait', 'host', name, name, name],
      ['process', 'train 1', 'box', 'a', 'box-a', name],
      ['process', 'train 2', 'box', 'a', 'box-a', name],
    ])
  } finally {
    await ws.close()
    trace.disable()
  }
})

// A line nobody traces leaves the process records unread.
it('reads no process records for a line nobody traces', async () => {
  trace.disable()
  let reads = 0
  const obs = new Observer(undefined, undefined, undefined, undefined, () => {
    reads += 1
    return []
  })
  await obs.logCommand('true', 's', undefined, 'line_1')
  await obs.logResult(new IOResult({ exitCode: 0 }), [], 's', undefined, 'line_1')
  expect(reads).toBe(0)
})

// A process started under a parent that is stopping, as a killed job's
// child still finishing, still goes under that parent's span.
it('puts a child of a stopping parent under it', async () => {
  const spans = exported()
  const base = {
    sessionId: 's',
    line: new LineId('line_1'),
    group: 10,
    cwd: PathSpec.fromStrPath('/'),
    machinePid: null,
    signal: null,
    error: null,
    ancestors: [],
  }
  const shell: Process = {
    ...base,
    id: new ProcessId('w', 10),
    parent: null,
    command: '(train) &',
    machine: new MachineName('host', 'h'),
    startedAt: 1,
    program: false,
    state: 'stopping',
    endedAt: null,
    exit: null,
  }
  const child: Process = {
    ...base,
    id: new ProcessId('w', 11),
    parent: 10,
    command: 'train',
    stdin: 12,
    machine: new MachineName('box', 'a'),
    startedAt: 2,
    program: true,
    state: 'exited',
    endedAt: 3,
    exit: 143,
  }
  try {
    const stale = { ...child, id: new ProcessId('w', 12), command: 'old writer' }
    const obs = new Observer(undefined, undefined, undefined, undefined, () => [
      shell,
      child,
      stale,
    ])
    await obs.logCommand('(train) &', 's', undefined, 'line_1')
    obs.traceProcess(child)
    obs.traceProcess(child)
    obs.traceProcess({ ...shell, state: 'exited', endedAt: 4, exit: 143 })
    await obs.logResult(new IOResult({ exitCode: 143 }), [], 's', undefined, 'line_1')
    expect(spans).toHaveLength(3)
    const named = new Map(
      spans.map((s) => [(s.attributes['process.command_line'] as string | undefined) ?? s.name, s]),
    )
    expect(named.get('train')?.links).toEqual([])
    expect(named.get('train')?.parent).toEqual(named.get('(train) &')?.context)
    expect(named.get('(train) &')?.parent).toEqual(named.get('shell')?.context)
  } finally {
    trace.disable()
  }
})

// A job started inside a background subshell lives in that subshell's job
// list; its process still goes under its job, and the job under the
// subshell.
it("puts a nested job's process under its job", async () => {
  const spans = exported()
  const ws = new Workspace(
    { '/': new RAMVFS() },
    {
      mode: MountMode.EXEC,
      machines: { a: new Box('a', { captures: ['train'] }) },
    },
  )
  try {
    await ws.shell('(train 1 & wait) & wait')
  } finally {
    await ws.close()
    trace.disable()
  }
  const byId = new Map(spans.map((s) => [s.context.spanId, s]))
  let span = spans.find((s) => spanName(s) === 'process train 1')
  const chain: string[] = []
  while (span?.parent !== undefined && byId.has(span.parent.spanId)) {
    span = byId.get(span.parent.spanId)
    if (span !== undefined) chain.push(spanName(span))
  }
  expect(chain).toEqual([
    'job train 1',
    'process (train 1 & wait)',
    'job ( train 1 & wait )',
    'process (train 1 & wait) & wait',
    'shell (train 1 & wait) & wait',
  ])
})

// A process links to each it read from, `mirage.input` naming where: its
// stdin, the `/dev/fd` path a `<( )` gave it, or its arguments.
it('links a process to each it read from', async () => {
  const spans = exported()
  const ws = new Workspace(
    { '/': new RAMVFS() },
    {
      mode: MountMode.EXEC,
      machines: { a: new Box('a', { captures: ['train'] }) },
    },
  )
  try {
    await ws.shell('train 1 | train 2')
    await ws.shell('train 3 <(train 4); true')
    await ws.shell('train 5 "$(train 6)"; true')
  } finally {
    await ws.close()
    trace.disable()
  }
  const byId = new Map(spans.map((s) => [s.context.spanId, s]))
  const links = spans
    .flatMap((s) =>
      s.links.map((link) => [
        spanName(s),
        link.attributes?.['mirage.input'],
        spanName(byId.get(link.context.spanId) ?? s),
      ]),
    )
    .sort()
  expect(links).toEqual([
    ['process train 2', 'stdin', 'process train 1'],
    ['process train 3 /dev/fd/63', '/dev/fd/63', 'process train 4'],
    [`process train 5 ${CHECK_MARK}`, 'argv', 'process train 6'],
  ])
})

it('preserves VFS results and spans if the observer cannot append', async () => {
  const spans = exported()
  const observe = new RAMObserverStore()
  vi.spyOn(observe, 'append').mockRejectedValue(new Error('secret-store-path'))
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE, observe })
  const debug = vi.fn()
  const stopLog = onLog('mirage.workspace.files', 'debug', debug)
  try {
    await ws.vfs.write('/data/a.txt', 'hello')
    expect(await ws.vfs.exists('/data/a.txt')).toBe(true)
    expect(await ws.vfs.isFile('/data/a.txt')).toBe(true)
    expect(await ws.vfs.isDir('/data')).toBe(true)
    const stream = await ws.vfs.read('/data/a.txt', { stream: true })
    let got = ''
    for await (const chunk of stream) got += new TextDecoder().decode(chunk)
    expect(got).toBe('hello')
  } finally {
    stopLog()
    trace.disable()
    await ws.close()
  }
  expect(spans.filter((s) => s.name === 'vfs.write')).toHaveLength(1)
  expect(spans.filter((s) => s.name === 'vfs.read')).toHaveLength(1)
  expect(debug).toHaveBeenCalledWith('failed to record VFS operation')
  expect(debug.mock.calls.flat().join(' ')).not.toContain('secret-store-path')
})

// A call the caller makes to a mount itself is a `vfs.<call>` span of its own;
// a typed line is a `shell` span whose calls to mounts send none.
it('sends a call made through vfs as a span, and none for a line', async () => {
  const spans = exported()
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.vfs.write('/data/a.txt', new TextEncoder().encode('hello'))
    expect(spans.map((s) => s.name)).toEqual(['vfs.write'])
    const stream = await ws.vfs.read('/data/a.txt', { stream: true })
    let got = ''
    for await (const chunk of stream) got += new TextDecoder().decode(chunk)
    expect(got).toBe('hello')
    expect(spans.map((s) => s.name)).toEqual(['vfs.write', 'vfs.read'])
    expect(spans.every((s) => s.end !== undefined)).toBe(true)
    await ws.shell('wc -l /data/a.txt')
  } finally {
    await ws.close()
    trace.disable()
  }
  expect(spans.map((s) => s.name).sort()).toEqual(['process', 'shell', 'vfs.read', 'vfs.write'])
  const read = spans.find((s) => s.name === 'vfs.read')
  expect(read?.parent).toBeUndefined()
  expect([
    read?.attributes['mirage.vfs.path'],
    read?.attributes['mirage.vfs.source'],
    read?.attributes['mirage.vfs.bytes'],
  ]).toEqual(['/data/a.txt', 'ram', 5])
})
