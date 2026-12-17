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
import { join, sep } from 'node:path'
import type { Case } from './execution.ts'

export function parseSlice(raw: string): [index: number, count: number] {
  const match = /^([0-9]+)\/([0-9]+)$/.exec(raw)
  if (match !== null && match[0] === raw) {
    const index = Number(match[1])
    const count = Number(match[2])
    if (index >= 1 && index <= count && Number.isSafeInteger(count)) return [index, count]
  }
  throw new Error('--slice takes K/N with 1 <= K <= N')
}

/** Place each target's scenario groups into slices by case count. */
export function selectSlice(root: string, cases: Case[], index: number, count: number): Case[] {
  if (count === 1) return cases
  const manifest: unknown = JSON.parse(
    readFileSync(join(root, 'ci', 'scenario_groups.json'), 'utf8'),
  )
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('scenario_groups.json must map names to source selectors')
  }
  const groups = new Map<string, string[]>()
  for (const [group, selectors] of Object.entries(manifest)) {
    if (
      group === '' ||
      !Array.isArray(selectors) ||
      selectors.length === 0 ||
      !selectors.every((s: unknown): s is string => typeof s === 'string' && s.length > 0)
    ) {
      throw new Error('scenario_groups.json must map names to source selectors')
    }
    groups.set(group, selectors)
  }

  const bySource = new Map<string, string>()
  const weights = new Map<string, Map<string, number>>()
  const grouped = cases.map((c) => {
    const source = c._source?.split(sep).join('/') ?? ''
    let name = bySource.get(source)
    if (name === undefined) {
      const matches = [...groups].filter(([, selectors]) =>
        selectors.some((s) => source === s || (s.endsWith('/') && source.startsWith(s))),
      )
      if (matches.length > 1) throw new Error(`${source} matches multiple scenario groups`)
      // Unlisted cases stay together until their state dependencies
      // have been checked and a group can be named.
      name = matches[0]?.[0] ?? ''
      bySource.set(source, name)
    }
    for (const target of new Set(c.targets)) {
      let totals = weights.get(target)
      if (totals === undefined) {
        totals = new Map()
        weights.set(target, totals)
      }
      totals.set(name, (totals.get(name) ?? 0) + 1)
    }
    return { c, name }
  })

  const selected = new Map<string, Set<string>>()
  for (const [target, totals] of weights) {
    const chosen = new Set<string>()
    const loads = Array<number>(Math.min(count, totals.size)).fill(0)
    const ordered = [...totals].sort(([name, weight], [otherName, otherWeight]) => {
      return otherWeight - weight || (name < otherName ? -1 : Number(name > otherName))
    })
    for (const [name, weight] of ordered) {
      const minimum = Math.min(...loads)
      const at = loads.indexOf(minimum)
      loads[at] = minimum + weight
      if (at + 1 === index) chosen.add(name)
    }
    selected.set(target, chosen)
  }

  return grouped.flatMap(({ c, name }) => {
    const targets = c.targets.filter((target) => selected.get(target)?.has(name))
    return targets.length > 0 ? [{ ...c, targets }] : []
  })
}

export function targetCases(
  cases: Case[],
  targetId: string,
): {
  plain: Case[]
  scenarios: Case[]
  capacity: Case[]
} {
  const plain: Case[] = []
  const scenarios: Case[] = []
  const capacity: Case[] = []
  for (const c of cases) {
    if (!c.targets.includes(targetId)) continue
    if (c.mount_capacity !== undefined) capacity.push(c)
    if (c.read !== undefined && c.scenario !== undefined) scenarios.push(c)
    if (c.read === undefined && c.mount_capacity === undefined) plain.push(c)
  }
  return { plain, scenarios, capacity }
}

export function caseIds(cases: Case[], target: string): string[] {
  const { plain, scenarios, capacity } = targetCases(cases, target)
  return [...plain, ...scenarios, ...capacity].map((c) => c.id)
}
