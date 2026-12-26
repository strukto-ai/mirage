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

import { type CommandOutput, IOResult } from '../../../../io/types.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import { isRecord } from '../../../../utils/records.ts'
import { FormattedCommandRoot } from '../../types.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'

function compact(value: unknown, pretty = false): string {
  return JSON.stringify(
    value,
    (_key: string, item: unknown) => {
      if (!isRecord(item)) return item
      return Object.fromEntries(
        Object.keys(item)
          .sort(compareCodePoints)
          .map((k) => [k, item[k]]),
      )
    },
    pretty ? 2 : undefined,
  )
}

function cell(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (Array.isArray(value)) return value.map(cell).join(', ')
  return typeof value === 'string' ? value : compact(value)
}

function yaml(value: unknown, depth = 0): string {
  let entries: [string, unknown][]
  if (isRecord(value))
    entries = Object.keys(value)
      .sort(compareCodePoints)
      .map((k) => [k + ':', value[k]])
  else if (Array.isArray(value)) entries = value.map((v: unknown) => ['- ', v])
  else return compact(value)
  if (entries.length === 0) return compact(value)
  return entries
    .map(([label, v]) => {
      const content = yaml(v, depth + 1)
      const separator = label === '- ' || isRecord(v) || Array.isArray(v) ? '' : ' '
      return '\n' + '  '.repeat(depth) + label + separator + content
    })
    .join('')
}

function flatten(row: Record<string, unknown>, prefix = ''): Record<string, string> {
  const fields: Record<string, string> = Object.create(null) as Record<string, string>
  for (const key of Object.keys(row).sort(compareCodePoints)) {
    const item = row[key]
    if (isRecord(item)) Object.assign(fields, flatten(item, prefix + key + '.'))
    else fields[prefix + key] = cell(item)
  }
  return fields
}

function csvCell(value: string): string {
  return /[,\r\n"]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value
}

function rows(value: unknown, table: boolean, header: boolean): string {
  let list = value
  if (isRecord(value)) {
    list = Object.keys(value)
      .sort(compareCodePoints)
      .map((k) => value[k])
      .find((item) => Array.isArray(item) && item.length > 0)
    if (list === undefined && table) {
      const fields = flatten(value)
      const pad = Object.keys(fields).reduce((n, k) => Math.max(n, k.length), 0) + 2
      return Object.entries(fields)
        .map(([k, v]) => k.padEnd(pad) + v + '\n')
        .join('')
    }
  }
  if (!Array.isArray(list) || list.length === 0) return compact(value)
  if (!table && !isRecord(list[0])) {
    return list
      .map(
        (row: unknown) =>
          (Array.isArray(row) ? row : [row]).map(cell).map(csvCell).join(',') + '\n',
      )
      .join('')
  }
  const data: Record<string, unknown>[] = list.map((row: unknown) => {
    const item = isRecord(row) ? row : { '': row }
    return table ? flatten(item) : item
  })
  const keys = [...new Set(data.flatMap((row) => Object.keys(row).sort(compareCodePoints)))]
  const cells = data.map((row) => keys.map((k) => cell(Object.hasOwn(row, k) ? row[k] : null)))
  if (!table)
    return [...(header ? [keys] : []), ...cells]
      .map((row) => row.map(csvCell).join(',') + '\n')
      .join('')
  const widths = keys.map((k, i) =>
    cells.reduce((n, row) => Math.max(n, row[i]?.length ?? 0), k.length),
  )
  if (header)
    cells.unshift(
      keys,
      widths.map((n) => '─'.repeat(n)),
    )
  return cells.map((row) => row.map((s, i) => s.padEnd(widths[i] ?? 0)).join('  ') + '\n').join('')
}

export function outputFormat(name: string): [string, IOResult] {
  let fmt = name.toLowerCase()
  if (fmt === 'yml') fmt = 'yaml'
  if (['json', 'table', 'yaml', 'csv'].includes(fmt)) return [fmt, new IOResult()]
  const warning = `warning: unknown output format '${fmt}'; falling back to json (valid options: json, table, yaml, csv)\n`
  return ['json', new IOResult({ stderr: encodeText(warning) })]
}

/** Format a raw API reply or a download receipt. */
export function render(value: unknown, fmt = 'json', paged = false, first = true): Uint8Array {
  let text: string
  if (fmt === 'csv' || fmt === 'table') text = rows(value, fmt === 'table', first)
  else if (fmt === 'yaml') text = (paged ? '---\n' : '') + yaml(value)
  else text = paged ? compact(value) : compact(value, true)
  return encodeText(text + '\n')
}

export function validationError(message: string): CommandOutput {
  return [
    render({ error: { code: 400, message, reason: 'validationError' } }),
    new IOResult({ exitCode: 3, stderr: encodeText(`error[validation]: ${message}\n`) }),
  ]
}

export class GwsCommandRoot extends FormattedCommandRoot {
  override formatError(name: string, argv: readonly string[], message: string): CommandOutput {
    const [service, verb] = argv
    const group = this.subcommands.find((child) => child.name === service)
    if (service?.startsWith('-'))
      message = `No service specified. Usage: ${name} <service> <resource> [sub-resource] <method> [flags]`
    else if (service !== undefined && group === undefined)
      message = `Unknown service '${service}'. Known services: ${this.subcommands.map((child) => child.name).join(', ')}.`
    else if (service !== undefined) {
      message = message.replace(`\nUsage: ${name} ${service} `, () => `\nUsage: ${name} `)
      if (verb !== undefined && group?.subcommands.some((child) => child.name === '+' + verb))
        message = message.replace(
          '\n\nUsage:',
          `\n\n  tip: a similar subcommand exists: '+${verb}'\n\nUsage:`,
        )
    }
    return validationError(message)
  }
}
