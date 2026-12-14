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

import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import type { JsonValue } from '../engine/types.ts'
import type { ResetOptions } from './run.ts'

const RESET_KEYS = new Set(['world', 'fixture', 'tenants', 'epoch', 'extras'])
const TASK_KEYS = new Set(['name', 'worlds'])

function isObject(v: JsonValue | undefined): v is Record<string, JsonValue> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

// One service's entry as a reset takes it: a string is a world's folder, an
// object what the reset takes, with a world's rows under `world`.
function resetOf(service: string, entry: string | ResetOptions): ResetOptions {
  if (typeof entry === 'string') return { world: entry }
  const unknown = Object.keys(entry).filter((key) => !RESET_KEYS.has(key))
  if (unknown.length > 0) {
    throw new Error(
      `task world ${service} takes world, fixture, tenants, epoch and extras, not ${unknown.sort().join(', ')}`,
    )
  }
  return entry
}

/**
 * One unit of work's worlds. For each service it needs, where that service's
 * world is: the path of a folder, or an object with what a run's reset takes,
 * `world` (a folder, or the rows themselves) and `tenants`, `epoch`,
 * `extras`. `Sim.attach` gives the task a run on a sim, named `name` on every
 * sim, and loads it with the task's world for that sim's service.
 */
export class Task {
  readonly name: string
  readonly worlds: Record<string, ResetOptions>

  /**
   * @param worlds each service's world.
   * @param name the name of the task's runs; a fresh one when left out.
   */
  constructor(worlds: Record<string, string | ResetOptions>, name?: string) {
    this.name = name ?? randomUUID().replaceAll('-', '')
    this.worlds = Object.fromEntries(
      Object.entries(worlds).map(([service, entry]) => [service, resetOf(service, entry)]),
    )
  }

  /**
   * The task a JSON file states, `{"name": ..., "worlds": {...}}`, `name`
   * optional. A folder it names is found from the file's own folder.
   *
   * @param path the file.
   */
  static async read(path: string): Promise<Task> {
    const raw = JSON.parse(await readFile(path, 'utf8')) as JsonValue
    if (!isObject(raw) || !isObject(raw.worlds)) {
      throw new Error(`task file ${path} must be an object with worlds`)
    }
    const unknown = Object.keys(raw).filter((key) => !TASK_KEYS.has(key))
    if (unknown.length > 0) {
      throw new Error(`task file ${path} has name and worlds, not ${unknown.sort().join(', ')}`)
    }
    if (raw.name !== undefined && typeof raw.name !== 'string') {
      throw new Error(`task file ${path} name must be a string`)
    }
    const here = dirname(resolve(path))
    const worlds: Record<string, string | ResetOptions> = {}
    for (const [service, entry] of Object.entries(raw.worlds)) {
      if (typeof entry === 'string') worlds[service] = resolve(here, entry)
      else if (isObject(entry)) {
        const reset = resetOf(service, entry as ResetOptions)
        worlds[service] =
          typeof reset.world === 'string' ? { ...reset, world: resolve(here, reset.world) } : reset
      } else throw new Error(`task file ${path} world ${service} must be a folder or an object`)
    }
    return new Task(worlds, raw.name)
  }
}
