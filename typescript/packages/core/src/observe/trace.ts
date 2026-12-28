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

function metricFailure(): void {
  try {
    logger.debug?.('Could not record tool metrics')
  } catch {
    // A broken host sink cannot report its own failure.
  }
}

/** Measure the outcome independently of span sampling and of any nested calls. */
export function toolSpan<T>(
  clock: Clock,
  name: 'tool.call' | 'code.execute',
  attributes: Attributes,
  run: (span: Span, fail: () => void) => Promise<T>,
  observer?: WeakKey | null,
  guestStop?: AbortSignal,
): Promise<T> {
  let started: number | undefined
  try {
    const proc = (globalThis as { process?: { env?: { MIRAGE_TOOL_METRICS?: unknown } } }).process
    const value = proc?.env?.MIRAGE_TOOL_METRICS
    const flag = typeof value === 'string' ? value.trim().toLowerCase() : undefined
    if (
      (flag === '1' || flag === 'true') &&
      ['tool.call', 'code.execute'].includes(name) &&
      !(
        attributes['mirage.tool.kind'] === 'builtin' &&
        ['code_wait', 'tool_search', 'tools_list', 'tools_search'].includes(
          String(attributes['mirage.tool.name']),
        )
      )
    ) {
      started = clock.monotonic()
    }
  } catch {
    // Hosts can restrict environment access or supply a custom clock.
    metricFailure()
  }
  if (started === undefined) {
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
      let failed = false
      const fail = () => {
        failed = true
        failOperation(span)
      }
      // When the guest stops accepting replies, its host call may still be
      // unwinding. Record cancellation once without interrupting that cleanup.
      let recorded = false
      const finish = (error: boolean) => {
        if (recorded) return
        recorded = true
        try {
          const elapsed = clock.monotonic() - started
          const { count, duration } = instruments()
          // Span attributes can contain identifiers. Use only bounded labels.
          const labels = { operation: name, outcome: error ? 'error' : 'success' }
          count.add(1, labels)
          duration.record(elapsed, labels)
        } catch {
          metricFailure()
        }
      }
      const stopped = () => {
        finish(true)
      }
      if (guestStop?.aborted) stopped()
      else guestStop?.addEventListener('abort', stopped, { once: true })
      try {
        return await run(span, fail)
      } catch (error) {
        failed = true
        throw error
      } finally {
        guestStop?.removeEventListener('abort', stopped)
        finish(failed)
      }
    },
    observer,
  )
}
