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

/** Nodes a document's aliases may add, each read as a copy of the node it names. */
export const MAX_EXPANDED = 1_000_000

const EXPANDS = `the document's aliases add more than ${String(MAX_EXPANDED)} nodes`
const RECURSIVE = 'an alias names a node that holds it'

/** What parseYamlWith reads of a parsed document, as the yaml package's `Document` has it. */
export interface YamlDocument {
  readonly errors: readonly Error[]
  readonly contents: unknown
  toJS: (options: { maxAliasCount: number }) => unknown
}

/**
 * The yaml package's functions parseYamlWith reads a document with, handed in
 * by a host so core carries no YAML parser. Described by shape, so each
 * host's own copy of the package fits.
 */
export interface YamlParser<D extends YamlDocument> {
  parseDocument: (text: string) => D
  isAlias: (node: unknown) => node is { resolve: (doc: D) => unknown }
  isMap: (node: unknown) => node is { items: readonly { key: unknown; value: unknown }[] }
  isSeq: (node: unknown) => node is { items: readonly unknown[] }
}

/**
 * Refuse a document whose aliases, each read as a copy of the node it names,
 * add more than MAX_EXPANDED nodes to the ones it holds, or whose alias names
 * a node that holds it. A block reused many times adds little, as a generated
 * OpenAPI spec reuses one security block per operation, and a large document
 * with no alias adds none; an anchor of anchors (billion laughs) grows by a
 * factor per level. `partsOf` lists a node's parts, each alias already read
 * as the node it names; a node with none is a leaf.
 */
export function checkExpansion<T>(root: T, partsOf: (node: T) => readonly T[]): void {
  const sizes = new Map<T, number>()
  const opened = new Set<T>()
  const stack: [T, boolean][] = [[root, false]]
  for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
    const [node, closing] = top
    if (closing) {
      opened.delete(node)
      let size = 1
      for (const part of partsOf(node)) size += sizes.get(part) ?? 1
      sizes.set(node, size)
    } else if (opened.has(node)) {
      throw new Error(RECURSIVE)
    } else if (!sizes.has(node)) {
      opened.add(node)
      stack.push([node, true])
      for (const part of partsOf(node)) stack.push([part, false])
    }
  }
  if ((sizes.get(root) ?? 1) - sizes.size > MAX_EXPANDED) throw new Error(EXPANDS)
}

/**
 * Parse YAML text with the yaml package a host hands in, refusing a document
 * whose aliases expand too far (checkExpansion), and read every alias as the
 * value it names. The first error the parser reports is thrown.
 */
export function parseYamlWith<D extends YamlDocument>(yaml: YamlParser<D>, text: string): unknown {
  const doc = yaml.parseDocument(text)
  const [error] = doc.errors
  if (error !== undefined) throw error
  const real = (node: unknown): unknown => (yaml.isAlias(node) ? node.resolve(doc) : node)
  checkExpansion<unknown>(doc.contents, (node) => {
    if (yaml.isMap(node))
      return node.items.flatMap((pair) => [real(pair.key), real(pair.value) ?? pair])
    if (yaml.isSeq(node)) return node.items.map(real)
    return []
  })
  return doc.toJS({ maxAliasCount: -1 })
}
