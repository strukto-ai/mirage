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

import { readFileSync, writeFileSync, writeSync } from 'node:fs'

import type { RssProbe } from './execution.ts'

const tracing = process.execArgv.includes('--trace-wasm-compilation-times')

/** Linux's peak-RSS mark, reset to a gc'd baseline before a case and read back after it. */
export const RSS: RssProbe = {
  baseline(id) {
    if (globalThis.gc === undefined) throw new Error(`case ${id}: rss needs node --expose-gc`)
    globalThis.gc()
    const base = process.memoryUsage.rss()
    writeFileSync('/proc/self/clear_refs', '5')
    if (tracing) writeSync(1, `rss begin ${id}\n`)
    return base
  },
  peak(id) {
    const kib = /^VmHWM:\s+(\d+) kB$/m.exec(readFileSync('/proc/self/status', 'utf8'))?.[1]
    if (kib === undefined) throw new Error(`case ${id}: no VmHWM in /proc/self/status`)
    if (tracing) writeSync(1, `rss end ${id}\n`)
    return Number(kib) * 1024
  },
}
