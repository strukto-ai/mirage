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

import { readdirSync, readFileSync } from 'node:fs'
import ts from 'typescript'
import { expect, it, vi } from 'vitest'
import { compileSync, loadModule, type OnDemandSource } from './module.ts'

const EMPTY = new WebAssembly.Module(Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0))
function imported(source: OnDemandSource): () => Promise<{ default: OnDemandSource }> {
  return () => Promise.resolve({ default: source })
}

it('takes a synchronous source as a module or a function', () => {
  expect(compileSync(EMPTY)).toBe(EMPTY)
  expect(compileSync(() => EMPTY)).toBe(EMPTY)
})

it('takes an on-demand source as a module or a loader', async () => {
  expect(await loadModule(imported(EMPTY))).toBe(EMPTY)
  expect(await loadModule(imported(() => Promise.resolve(EMPTY)))).toBe(EMPTY)
})

it('imports nothing for a command already aborted', async () => {
  const load = vi.fn(imported(EMPTY))
  await expect(loadModule(load, AbortSignal.abort('stop'))).rejects.toMatchObject({
    name: 'AbortError',
    cause: 'stop',
  })
  expect(load).not.toHaveBeenCalled()
})

it('ends only the aborted wait on a shared compilation', async () => {
  let arrive = (_module: WebAssembly.Module): void => undefined
  const compiling = new Promise<WebAssembly.Module>((resolve) => {
    arrive = resolve
  })
  const load = imported(() => compiling)
  const controller = new AbortController()
  const stopped = loadModule(load, controller.signal)
  const kept = loadModule(load, new AbortController().signal)
  controller.abort('stop')
  await expect(stopped).rejects.toMatchObject({ name: 'AbortError', cause: 'stop' })
  arrive(EMPTY)
  expect(await kept).toBe(EMPTY)
})

it('hands on a failed load', async () => {
  const load = imported(() => Promise.reject(new Error('read refused')))
  await expect(loadModule(load, new AbortController().signal)).rejects.toThrow('read refused')
})

// Catch a new command that bypasses the embedded loaders, even if none of
// the command smoke tests exercise it. Guest programs compile separately.
function bypassesLoader(file: string, source: string): boolean {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  function visit(node: ts.Node): true | undefined {
    if (ts.isNewExpression(node) || ts.isCallExpression(node)) {
      const callee = node.expression.getText(tree).replaceAll(/\s/g, '')
      if (callee === 'WebAssembly.Module') return true
      if (
        /^WebAssembly\.(compile|instantiate)(Streaming)?$/.test(callee) &&
        !file.startsWith('runtime/wasm/') &&
        !['rs/wasm/stream_module.ts', 'rs/wasm/nfs_server.ts'].includes(file)
      )
        return true
    }
    if (ts.isStringLiteralLike(node)) {
      if (node.text.includes('generated/mirage_')) return true
      if (/^#mirage-[\w-]+-wasm$/.test(node.text)) {
        if (node.text === '#mirage-rs-wasm')
          return file === 'rs/wasm/stream_module.ts' ? undefined : true
        if (node.text === '#mirage-shell-wasm')
          return file === 'rs/wasm/shell_module.ts' ? undefined : true
        const imported = node.parent
        if (
          !ts.isCallExpression(imported) ||
          imported.expression.kind !== ts.SyntaxKind.ImportKeyword
        )
          return true
        if (!ts.isArrowFunction(imported.parent)) return true
        const owner = imported.parent.parent
        const loads = ts.isCallExpression(owner) || ts.isNewExpression(owner)
        if (!loads || !/^(loadModule|OnDemand\w+)$/.test(owner.expression.getText(tree)))
          return true
      }
    }
    return ts.forEachChild(node, visit)
  }
  return visit(tree) === true
}

it('detects direct compilation and asset imports in a new command', () => {
  for (const source of [
    'new WebAssembly.Module(bytes)',
    'WebAssembly.compile(bytes)',
    "import module from '#mirage-next-wasm'",
    "import('../generated/mirage_next.node.js')",
  ])
    expect(bypassesLoader('commands/new.ts', source)).toBe(true)
})

it('keeps embedded module loading with its owners', () => {
  const root = new URL('../..', import.meta.url)
  const direct: string[] = []
  for (const entry of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    const file = entry.replaceAll('\\', '/')
    if (!file.endsWith('.ts') || /\.(test|d)\.ts$/.test(file)) continue
    const text = readFileSync(new URL(file, root), 'utf8')
    if (/WebAssembly|#mirage-|generated\/mirage_/.test(text) && bypassesLoader(file, text))
      direct.push(file)
  }
  expect(direct).toEqual([])
})
