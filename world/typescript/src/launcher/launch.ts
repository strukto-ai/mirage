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

import { resolve } from 'node:path'
import type { Announce, JsonValue } from '../engine/index.ts'
import { LaunchAbortedError, SimworldError } from '../engine/errors.ts'
import { knownSims, loadService, portOf } from './registry.ts'
import type { Instance, Service } from './registry.ts'

// ONE process hosting several sims, each on its OWN port.
//
// The merge is of PROCESSES, not of URLs. Every sim keeps its own listener and
// answers the vendor's own absolute paths at its own root, so a client cannot
// tell a launched sim from one served alone. Putting them all behind one port
// with a path prefix per sim would be the other design, and it is not this
// one: a client SDK joins `/repos/o/r` against its base URL, and the standard
// join DISCARDS a path component, so the prefix would vanish silently and the
// request would land on whichever sim owns that path. The engine already pays
// that tax once for `/_run/<id>` -- `ctx.runPrefix` exists so handlers can put
// the prefix back onto links they mint -- and a second prefix would mean every
// mint site carrying two, forever.
//
// What this buys is the launch: one node startup instead of N, one stream of
// announce lines instead of N log files each polled by its own loop, and ports
// that can be left at 0 for the OS to choose rather than written down by hand.
// What it costs is fault isolation: an unhandled rejection here takes down
// every sim in the process, where N processes lose only one. That trade is
// why this is opt-in and why `serve` still starts one sim alone.

// The config is a MAP keyed by an instance name, not a list of service names,
// because the same sim runs twice at once: CI serves github seeded `cli` for
// the gh battery and github seeded `empty` for the events battery. The key names
// the instance, `sim` names which one to build when the two differ, and
// `token` renames the announce line so the second instance does not overwrite
// the first's environment variable. `fixtureRoot` is the folder that instance
// reads its fixtures from; an entry that names none takes the launch's own.
interface Spec {
  sim?: string
  fixture?: string
  fixtureRoot?: string
  port?: number
  token?: string
  [extra: string]: JsonValue | undefined
}

function specOf(raw: JsonValue, name: string): Spec {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new SimworldError(`${name}: each entry must be an object, got ${JSON.stringify(raw)}`)
  }
  return raw as Spec
}

function str(spec: Spec, key: string): string | undefined {
  const v = spec[key]
  if (v === undefined) return undefined
  if (typeof v !== 'string') throw new SimworldError(`${key} must be a string`)
  return v
}

// All-or-nothing. A config naming ten sims where the seventh is misspelled
// used to leave six of them listening with nobody holding a handle to close
// them: the caller sees only the exception, so the sockets and their SQLite
// pools survive until the process dies. That reads as a port already in use on
// the next attempt, which is a long way from the typo that caused it.
//
// `announce` is called for each sim THE MOMENT it is up, not once the whole
// fleet is. The sims start one at a time, so a startup that stalls on the
// seventh has six announce lines in the log and the config order names the
// seventh; announcing at the end left CI with sixty seconds of empty log and
// nothing to say which sim it was waiting on.
function reportFailure(label: string, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err)
  process.stderr.write(`simworld launch: ${label}: ${message}\n`)
}

export function raceAbort<T>(
  work: Promise<T>,
  signal: AbortSignal,
  onLate?: (value: T) => Promise<void> | void,
): Promise<T> {
  if (signal.aborted) {
    void work.then(
      (value) =>
        Promise.resolve(onLate?.(value)).catch((err: unknown) => {
          reportFailure('late cleanup failed', err)
        }),
      (err: unknown) => {
        reportFailure('aborted startup rejected', err)
      },
    )
    return Promise.reject(new LaunchAbortedError())
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      reject(new LaunchAbortedError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        if (settled) {
          void Promise.resolve(onLate?.(value)).catch((err: unknown) => {
            reportFailure('late cleanup failed', err)
          })
          return
        }
        settled = true
        resolve(value)
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort)
        if (settled) {
          reportFailure('aborted startup rejected', err)
          return
        }
        settled = true
        reject(err instanceof Error ? err : new Error(String(err)))
      },
    )
  })
}

export async function launch(
  config: Record<string, JsonValue>,
  announce: (a: Announce) => void = () => {},
  fixtureRoot?: string,
  signal?: AbortSignal,
): Promise<Instance[]> {
  const out: Instance[] = []
  try {
    return await launchAll(config, out, announce, fixtureRoot, signal)
  } catch (e) {
    const results = await Promise.allSettled(out.map((inst) => inst.close()))
    for (const result of results) {
      if (result.status === 'rejected') {
        reportFailure('close failed during rollback', result.reason)
      }
    }
    throw e
  }
}

async function launchAll(
  config: Record<string, JsonValue>,
  out: Instance[],
  announce: (a: Announce) => void,
  fixtureRoot: string | undefined,
  signal: AbortSignal | undefined,
): Promise<Instance[]> {
  const named: { name: string; spec: Spec; which: string }[] = []
  for (const [name, raw] of Object.entries(config)) {
    // JSON has no comments and this config has three pinned ports that need a
    // stated reason, so a leading underscore marks a key that is prose. It is
    // the ONLY key that is skipped: every other name the registry does not know
    // is still a hard failure, because "silently ignored" is the behaviour this
    // launcher exists to not have.
    if (name.startsWith('_')) continue
    const spec = specOf(raw, name)
    const which = str(spec, 'sim') ?? name
    if (!knownSims().includes(which)) {
      throw new SimworldError(`${name}: no sim named ${which}. Known: ${knownSims().join(', ')}`)
    }
    named.push({ name, spec, which })
  }
  const chosen: { spec: Spec; service: Service }[] = []
  for (const { spec, which } of named) {
    if (signal?.aborted) throw new LaunchAbortedError()
    const load = loadService(which)
    const service = signal === undefined ? await load : await raceAbort(load, signal)
    chosen.push({ spec, service })
  }
  for (const { spec, service } of chosen) {
    if (signal?.aborted) throw new LaunchAbortedError()
    const root = str(spec, 'fixtureRoot') ?? fixtureRoot
    // Started one at a time rather than in parallel. Seeding writes SQLite, and
    // a failure has to name the sim that caused it: Promise.all would report
    // the first rejection with nine other startups still in flight.
    const starting = service.launch({
      port: portOf(spec as Record<string, JsonValue>, 'port'),
      fixture: str(spec, 'fixture'),
      fixtureRoot: root === undefined ? undefined : resolve(root),
      token: str(spec, 'token'),
      extras: spec as Record<string, JsonValue>,
    })
    const inst =
      signal === undefined
        ? await starting
        : await raceAbort(starting, signal, (late) => late.close())
    out.push(inst)
    for (const a of inst.announces) announce(a)
  }
  // A config naming nothing is a broken config, not a healthy empty fleet:
  // returning [] would announce no URL lines and wait for a signal, turning
  // a malformed file into a startup timeout instead of an error.
  if (out.length === 0) {
    throw new SimworldError('the config names no sims: every key is prose or the file is empty')
  }
  return out
}
