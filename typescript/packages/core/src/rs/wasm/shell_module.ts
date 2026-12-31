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

import MIRAGE_SHELL_WASM from '#mirage-shell-wasm'
import { getLogger } from '../../utils/log.ts'
import { compileSync } from './module.ts'

const logger = getLogger('mirage.rs.wasm.shell_module')

/** The raw ABI mirage-shell-wasm exports (`rust/shell-wasm/src/lib.rs`). */
export interface ShellExports {
  readonly memory: WebAssembly.Memory
  mirage_rs_args(len: number): number
  mirage_rs_shell_parse(len: number, aliasesLen: number, extglob: number): number
  mirage_rs_shell_start(len: number, aliasesLen: number, extglob: number): number
  mirage_rs_shell_advance(handle: number): number
  mirage_rs_shell_cancel(handle: number): void
  mirage_rs_shell_table(): number
  mirage_rs_shell_error_at(): number
  mirage_rs_shell_status(): number
  mirage_rs_shell_reads_on(): number
  mirage_rs_shell_words(
    handle: number,
    what: number,
    headLen: number,
    first: number,
    utf8: number,
    rows: number,
  ): number
  mirage_rs_shell_message(): number
  mirage_rs_shell_message_len(): number
  mirage_rs_shell_reread(handle: number, index: number): number
  mirage_rs_shell_reread_lines(): number
  mirage_rs_shell_names(): number
  mirage_rs_shell_names_len(): number
  mirage_rs_shell_extras(): number
  mirage_rs_shell_extras_len(): number
  mirage_rs_shell_text(): number
  mirage_rs_shell_text_len(): number
  mirage_rs_shell_tree(): number
  mirage_rs_shell_drop_tree(handle: number): void
  mirage_rs_engine(len: number): number
  mirage_rs_engine_output(): number
  mirage_rs_engine_output_len(): number
  mirage_rs_engine_release(): void
  mirage_rs_namespace_nodes(handle: number, count: number, len: number): number
  mirage_rs_namespace_reply(): number
  mirage_rs_namespace_walk(handle: number, later: number, len: number): number
  mirage_rs_namespace_stat(handle: number, len: number): number
  mirage_rs_namespace_tree(handle: number, count: number, len: number): number
  mirage_rs_ram_index_reply(): number
  mirage_rs_ram_index_get(handle: number, len: number): number
  mirage_rs_ram_index_stat(handle: number, len: number): number
  mirage_rs_ram_index_listing(handle: number, len: number): number
  mirage_rs_ram_index_set_dir(handle: number, len: number): number
  mirage_rs_ram_index_list(handle: number, len: number): number
  mirage_rs_ram_index_tree(handle: number, len: number): number
  mirage_rs_ram_index_observe(handle: number, len: number): number
  mirage_rs_ram_index_rows(handle: number, len: number): number
}

const decoder = new TextDecoder()
let exports: ShellExports | undefined
/** Every node kind the parser gives, and whether it is a named one. */
export let kinds: readonly (readonly [string, boolean])[] = []
/** Every field a child can have in its parent. */
export let fields: readonly string[] = []

// Each call into the instance may grow its memory, which detaches the old
// buffer: a view is taken only after the calls that fill it.
export function bytesAt(wasm: ShellExports, ptr: number, len: number): Uint8Array {
  return new Uint8Array(wasm.memory.buffer, ptr, len)
}

// The id sources shells draw `$RANDOM`'s first seeds from, by the number the
// engine holds each under until the last shell drawing from it goes.
const idSources = new Map<number, () => number>()
let nextSource = 0

export function idSource(ids: () => number): number {
  nextSource += 1
  idSources.set(nextSource, ids)
  return nextSource
}

/** The ids a source hands out, 0 once it threw: a seed is no failure. */
function drawId(source: number): number {
  try {
    return (idSources.get(source)?.() ?? 0) >>> 0
  } catch (error) {
    logger.debug?.(`id source failed, seeding from 0: ${String(error)}`)
    return 0
  }
}

// One instance of the shell module (`#mirage-shell-wasm`: the parser and the
// evaluator, small enough to instantiate synchronously anywhere) holds every
// parse tree and every session's shell for the process's life, so it is never
// swapped for a fresh one.
export function instance(): ShellExports {
  if (exports === undefined) {
    const imports = {
      mirage: {
        mirage_ids: drawId,
        mirage_ids_release: (source: number) => {
          idSources.delete(source)
        },
      },
    }
    const wasm = new WebAssembly.Instance(compileSync(MIRAGE_SHELL_WASM), imports)
      .exports as unknown as ShellExports
    if (kinds.length === 0) {
      const ptr = wasm.mirage_rs_shell_names()
      const names = decoder.decode(bytesAt(wasm, ptr, wasm.mirage_rs_shell_names_len())).split('\0')
      const end = names.indexOf('')
      kinds = names.slice(0, end).map((name) => [name.slice(1), name.startsWith('1')] as const)
      fields = names.slice(end + 1, -1)
    }
    exports = wasm
  }
  return exports
}
