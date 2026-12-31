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

import { abortable, hasAborted, makeAbortError } from '../../stdlib/asyncio.ts'

/** A module, or a function that hands one over synchronously on first use. */
export type ModuleSource = WebAssembly.Module | (() => WebAssembly.Module)

/**
 * What the import of a module used on demand gives: the module its host
 * compiled, or Node's loader, whose callers share one compilation.
 */
export type OnDemandSource = WebAssembly.Module | (() => Promise<WebAssembly.Module>)

/** The module a synchronous source holds. */
export function compileSync(source: ModuleSource): WebAssembly.Module {
  return source instanceof WebAssembly.Module ? source : source()
}

/**
 * The module an on-demand `#mirage-*-wasm` import gives. An abort ends only
 * this wait: the compilation goes on for whoever else needs it.
 */
export async function loadModule(
  load: () => Promise<{ default: OnDemandSource }>,
  signal?: AbortSignal,
): Promise<WebAssembly.Module> {
  if (hasAborted(signal)) throw makeAbortError(signal)
  const loading = load().then(({ default: source }) =>
    source instanceof WebAssembly.Module ? source : source(),
  )
  const module = await abortable(loading, signal)
  if (hasAborted(signal)) throw makeAbortError(signal)
  return module
}
