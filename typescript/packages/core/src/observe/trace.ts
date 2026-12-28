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
  metrics,
  trace,
  SpanStatusCode,
  type Attributes,
  type Counter,
  type Histogram,
  type MeterProvider,
  type Span,
} from '@opentelemetry/api'
import { asyncContextIsolatesTasks, createAsyncContext } from '../utils/async_context.ts'
import type { Clock } from '../utils/clock.ts'
import { getLogger } from '../utils/log.ts'
import { TRACER_NAME } from './constants.ts'

const logger = getLogger('mirage.observe.trace')

// A browser's live frames are shared by all tasks. Use the workspace's
// observer as the owner: two workspaces can have identical public ids.
export const privateScope = {
  sessions: new WeakMap<WeakKey, WeakKey>(),
  active: createAsyncContext<WeakKey | null>(),
}

/** A nested line in this operation may contain generated code or tool arguments. */
export function privateOperation(observer?: WeakKey): boolean {
  if (asyncContextIsolatesTasks || observer === undefined)
    return privateScope.active.getStore() !== undefined
  return privateScope.active.liveStores().some((owner) => owner === null || owner === observer)
}

/** Record a failure without quoting input or exception text. */
export function failOperation(span: Span): void {
  span.setAttribute('mirage.operation.failed', true)
  span.setStatus({ code: SpanStatusCode.ERROR })
}

/** Parent an operation's work, recording only its fixed name, safe metadata and outcome. */
export async function operationSpan<T>(
  name: string,
  attributes: Attributes,
  run: (span: Span) => Promise<T>,
  observer?: WeakKey | null,
): Promise<T> {
  const span = trace.getTracer(TRACER_NAME).startSpan(name, { attributes })
  const active = trace.setSpan(context.active(), span)
  const guarded =
    name === 'code.execute' || (name === 'tool.call' && attributes['mirage.tool.name'] !== 'shell')
  const invoke = () => context.with(active, run, undefined, span)
  try {
    if (!guarded) return await invoke()
    return await privateScope.active.run(
      asyncContextIsolatesTasks ? null : (observer ?? null),
      invoke,
    )
  } catch (error) {
    failOperation(span)
    throw error
  } finally {
    span.end()
  }
}

// An application can install its provider after the first call. Do not
// keep using the API's no-op instruments once that happens.
const instruments = (() => {
  let cached: { provider: MeterProvider; count: Counter; duration: Histogram } | undefined

  return () => {
    const provider = metrics.getMeterProvider()
    if (cached?.provider !== provider) {
      const meter = provider.getMeter(TRACER_NAME)
      cached = {
        provider,
        count: meter.createCounter('mirage.operation.count', { unit: '{operation}' }),
        duration: meter.createHistogram('mirage.operation.duration', {
          unit: 's',
          // Default SDK buckets group subsecond calls together.
          advice: {
            explicitBucketBoundaries: [
              0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60,
            ],
          },
        }),
      }
    }
    return cached
  }
})()

/** Measure the outcome independently of span sampling and of any nested calls. */
export function toolSpan<T>(
  clock: Clock,
  name: 'tool.call' | 'code.execute',
  attributes: Attributes,
  run: (span: Span, fail: () => void) => Promise<T>,
  observer?: WeakKey | null,
): Promise<T> {
  // Some hosts restrict environment access or provide non-string bindings.
  // A missing or inaccessible opt-in must never block the tool itself.
  let flag: string | undefined
  try {
    const proc = (globalThis as { process?: { env?: { MIRAGE_TOOL_METRICS?: unknown } } }).process
    const value = proc?.env?.MIRAGE_TOOL_METRICS
    if (typeof value === 'string') flag = value.trim().toLowerCase()
  } catch {
    logger.debug?.('Could not read MIRAGE_TOOL_METRICS')
  }
  if (
    (flag !== '1' && flag !== 'true') ||
    !['tool.call', 'code.execute'].includes(name) ||
    (attributes['mirage.tool.kind'] === 'builtin' &&
      ['code_wait', 'tool_search', 'tools_list', 'tools_search'].includes(
        String(attributes['mirage.tool.name']),
      ))
  ) {
    return operationSpan(
      name,
      attributes,
      (span) =>
        run(span, () => {
          failOperation(span)
        }),
      observer,
    )
  }

  return operationSpan(
    name,
    attributes,
    async (span) => {
      const started = clock.monotonic()
      let failed = false
      const fail = () => {
        failed = true
        failOperation(span)
      }
      try {
        return await run(span, fail)
      } catch (error) {
        failed = true
        throw error
      } finally {
        // Span attributes can contain identifiers. Only use bounded labels here.
        const labels = { operation: name, outcome: failed ? 'error' : 'success' }
        const elapsed = clock.monotonic() - started
        try {
          const { count, duration } = instruments()
          count.add(1, labels)
          duration.record(elapsed, labels)
        } catch {
          logger.debug?.('Could not record tool metrics')
        }
      }
    },
    observer,
  )
}
