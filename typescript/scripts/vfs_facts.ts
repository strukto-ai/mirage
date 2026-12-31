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

import { ListingVersion } from '@struktoai/mirage-core'
import { existsSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'

// Capability values and the functions a class defines are read from the
// source rather than from a live object on purpose. Python can introspect
// its VFS classes because the values are class attributes, but the
// typescript twins are instance fields, so the only way to observe them
// at runtime is to construct the VFS, which can initiate network I/O.
// A generator that reaches the network produces a
// different spec depending on who runs it, so the values come from the
// declarations instead.

// What a declaration slot can be read as: a numeric or boolean literal,
// null, or a string -- which covers both a named constant reported by its
// name and a slot declared with no initializer at all.
type CapabilityValue = number | boolean | string | null

const CAPABILITY_FIELDS = [
  'indexTtl',
  'cachesReads',
  'readRevalidatable',
  'supportsSnapshot',
  'sizesAlwaysKnown',
  'listingVersion',
  'readsRanges',
  'local',
  'wholeWordSearch',
] as const

// The functions a backend may define, as VFS declares them. Which ones
// a class overrides decides what its mount and its commands can do.
const VFS_FUNCTIONS = new Set([
  'readdir',
  'read',
  'stat',
  'exists',
  'firstLines',
  'lastLines',
  'lineCount',
  'checksum',
  'follow',
  'readTree',
  'batchRead',
  'write',
  'append',
  'pwrite',
  'create',
  'mkdir',
  'unlink',
  'rmdir',
  'rmR',
  'rename',
  'copy',
  'copyFrom',
  'dirCopy',
  'truncate',
  'setattr',
  'filesContaining',
  'linesContaining',
  'beforeFullWalk',
  'isMounted',
])

const BASE_CLASS = 'VFS'

export interface Capabilities {
  index_ttl: number | string
  caches_reads: boolean | string
  read_revalidatable: boolean | string
  supports_snapshot: boolean | string
  sizes_always_known: boolean | string
  listing_version: string
  storage_location: boolean
  capacity: boolean
  has_vfs_md: boolean
  functions: string[]
  reads_ranges: boolean | string
  local: boolean | string
  whole_word_search: boolean | string
}

interface ClassInfo {
  decl: ts.ClassDeclaration
  source: ts.SourceFile
  parent: string | undefined
}

function snake(name: string): string {
  return name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)
}

export function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(file, ts.sys.readFile(file) ?? '', ts.ScriptTarget.ESNext, true)
}

function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = resolve(dir, entry.name)
    if (entry.isDirectory()) out.push(...sourceFiles(path))
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) out.push(path)
  }
  return out
}

// The literal a capability field is initialized with. Anything computed
// is reported verbatim as `<expr:Kind>` so the parity gate shows a real
// mismatch instead of a plausible-looking default: a value this cannot
// read is a value it must not guess.
function literalValue(node: ts.Expression | undefined): CapabilityValue {
  if (node === undefined) return '<declared, no initializer>'
  if (node.kind === ts.SyntaxKind.NullKeyword) return null
  if (ts.isNumericLiteral(node)) return Number(node.text.replaceAll('_', ''))
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false
  if (ts.isPrefixUnaryExpression(node) && ts.isNumericLiteral(node.operand)) {
    const value = Number(node.operand.text.replaceAll('_', ''))
    return node.operator === ts.SyntaxKind.MinusToken ? -value : value
  }
  // `ListingVersion.MOUNT` reads as its wire value, the string python's
  // StrEnum dumps; a member the enum lacks falls through to the marker.
  if (
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'ListingVersion' &&
    Object.hasOwn(ListingVersion, node.name.text)
  ) {
    return ListingVersion[node.name.text as keyof typeof ListingVersion]
  }
  return `<expr:${ts.SyntaxKind[node.kind]}>`
}

function heritageName(decl: ts.ClassDeclaration): string | undefined {
  for (const clause of decl.heritageClauses ?? []) {
    if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue
    const expr = clause.types[0]?.expression
    if (expr !== undefined && ts.isIdentifier(expr)) return expr.text
  }
  return undefined
}

/**
 * Every registry name's capability values for one variant, read from the
 * class the entry constructs; null for a name whose entry builds none. A
 * name whose class cannot be resolved is a hard error: a missing row would
 * read as "no divergence here" in the parity gate. `scripts/gen-specs.ts`
 * dumps this, and the capability tests read it live.
 *
 * Args:
 *   packagesRoot: absolute path to `typescript/packages`.
 *   pkgs: the packages the variant scans, its own package last.
 */
export function registryCapabilities(
  packagesRoot: string,
  pkgs: readonly string[],
): Record<string, Capabilities | null> {
  const classes = collectClasses(packagesRoot, pkgs)
  const variant = pkgs[pkgs.length - 1] as string
  const names = registryClasses(
    resolve(packagesRoot, variant, 'src', 'vfs', 'registry.ts'),
    packagesRoot,
  )
  const out: Record<string, Capabilities | null> = {}
  for (const [vfs, className] of names) {
    out[vfs] = className === null ? null : capabilitiesOf(className, classes)
  }
  return out
}

/**
 * Resolve VFS declarations through their modules and import aliases.
 * Shared implementations and host wrappers can use the same class name.
 */
function classResolver(packagesRoot: string): (file: string, name: string) => string | undefined {
  const sources = new Map<string, ts.SourceFile>()
  const find = (file: string, name: string, seen: Set<string>): string | undefined => {
    const key = `${file}#${name}`
    if (seen.has(key)) throw new Error(`cyclic VFS class reference: ${key}`)
    const next = new Set([...seen, key])
    let source = sources.get(file)
    if (source === undefined) {
      source = parse(file)
      sources.set(file, source)
    }
    for (const statement of source.statements) {
      if (ts.isClassDeclaration(statement) && statement.name?.text === name) return key
    }
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
        const bindings = statement.importClause?.namedBindings
        if (bindings === undefined || !ts.isNamedImports(bindings)) continue
        const binding = bindings.elements.find((entry) => entry.name.text === name)
        if (binding === undefined) continue
        const target = moduleFile(file, statement.moduleSpecifier.text, packagesRoot)
        return target === undefined
          ? undefined
          : find(target, (binding.propertyName ?? binding.name).text, next)
      }
      if (ts.isExportDeclaration(statement)) {
        const target =
          statement.moduleSpecifier !== undefined && ts.isStringLiteral(statement.moduleSpecifier)
            ? moduleFile(file, statement.moduleSpecifier.text, packagesRoot)
            : file
        if (target === undefined) continue
        if (statement.exportClause === undefined) {
          const found = find(target, name, next)
          if (found !== undefined) return found
        } else if (ts.isNamedExports(statement.exportClause)) {
          const binding = statement.exportClause.elements.find((entry) => entry.name.text === name)
          if (binding !== undefined)
            return find(target, (binding.propertyName ?? binding.name).text, next)
        }
      }
    }
    return undefined
  }
  return (file, name) => find(file, name, new Set())
}

export function collectClasses(
  packagesRoot: string,
  pkgs: readonly string[],
): Map<string, ClassInfo> {
  const out = new Map<string, ClassInfo>()
  const reference = classResolver(packagesRoot)
  for (const pkg of pkgs) {
    for (const file of sourceFiles(resolve(packagesRoot, pkg, 'src', 'vfs'))) {
      const source = parse(file)
      ts.forEachChild(source, (node) => {
        if (!ts.isClassDeclaration(node) || node.name === undefined) return
        const name = `${file}#${node.name.text}`
        const seen = out.get(name)
        if (seen !== undefined) {
          throw new Error(`duplicate VFS declaration ${name}`)
        }
        const parent = heritageName(node)
        const parentKey =
          parent === undefined ? undefined : (reference(file, parent) ?? `${file}#${parent}`)
        out.set(name, { decl: node, source, parent: parentKey })
      })
    }
  }
  return out
}

function chain(className: string, classes: Map<string, ClassInfo>): ClassInfo[] {
  const out: ClassInfo[] = []
  const seen = new Set<string>()
  let name: string | undefined = className
  while (name !== undefined && !seen.has(name)) {
    seen.add(name)
    const info: ClassInfo | undefined = classes.get(name)
    if (info === undefined) throw new Error(`cannot resolve VFS ancestor ${name}`)
    out.push(info)
    name = info.parent
  }
  return out
}

function declaresMethod(info: ClassInfo, name: string): boolean {
  return info.decl.members.some(
    (m) =>
      (ts.isMethodDeclaration(m) || ts.isPropertyDeclaration(m)) &&
      m.name.getText(info.source) === name,
  )
}

function isEmptyString(node: ts.Expression): boolean {
  return ts.isStringLiteralLike(node) && node.text === ''
}

// Whether the class's constructor assigns `this.<name>` a value other than
// the empty string. A VFS.md text that embeds the mount prefix is built there,
// so its field is declared with no initializer.
function assignsInConstructor(info: ClassInfo, name: string): boolean {
  let found = false
  const visit = (node: ts.Node): void => {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      node.left.expression.kind === ts.SyntaxKind.ThisKeyword &&
      node.left.name.text === name &&
      !isEmptyString(node.right)
    ) {
      found = true
    }
    ts.forEachChild(node, visit)
  }
  for (const member of info.decl.members) {
    if (ts.isConstructorDeclaration(member) && member.body !== undefined) visit(member.body)
  }
  return found
}

/**
 * Whether a class on the extends chain gives a text slot a value.
 *
 * The nearest declaration decides, as it does at runtime: an initializer
 * other than `''`, a getter, or a bare declaration its constructor fills.
 * `VFS` declares the slot without a value: its constructor only
 * forwards what a table-built driver passes in, which no static read can
 * see, so reaching the base means the class gives none, and VFS.md then
 * shows no layout for its mounts.
 *
 * Args:
 *   ancestry: the class and its ancestors, nearest first.
 *   name: the instance field to read.
 */
function givesText(ancestry: readonly ClassInfo[], name: string): boolean {
  for (const info of ancestry) {
    if (info.decl.name?.text === BASE_CLASS) return false
    for (const member of info.decl.members) {
      if (member.name?.getText(info.source) !== name) continue
      if (ts.isGetAccessorDeclaration(member)) return true
      if (!ts.isPropertyDeclaration(member)) continue
      if (member.initializer !== undefined) return !isEmptyString(member.initializer)
      return assignsInConstructor(info, name)
    }
  }
  return false
}

/**
 * One class's capability values, resolved up its extends chain.
 *
 * The three boolean capabilities default to false on `VFS`, as
 * `indexTtl` defaults to 600, and the walk reads the nearest
 * declaration up the chain, so a class that declares none of them
 * reports the base's false.
 *
 * Args:
 *   className: the class the registry constructs.
 *   classes: every reachable VFS class, from `collectClasses`.
 */
export function capabilitiesOf(className: string, classes: Map<string, ClassInfo>): Capabilities {
  const ancestry = chain(className, classes)
  if (ancestry.length === 0) throw new Error(`no source declaration for VFS class ${className}`)
  const values: Record<string, CapabilityValue> = {}
  for (const info of ancestry) {
    for (const member of info.decl.members) {
      if (!ts.isPropertyDeclaration(member)) continue
      const name = member.name.getText(info.source)
      if (!(CAPABILITY_FIELDS as readonly string[]).includes(name)) continue
      if (name in values) continue
      const init = member.initializer
      const value = literalValue(init)
      values[name] =
        init !== undefined && ts.isIdentifier(init) && typeof value === 'string'
          ? (resolveIdentifier(info.source, init.text) ?? value)
          : value
    }
  }
  const overrides = ancestry.filter((info) => info.decl.name?.text !== BASE_CLASS)
  const functions = new Set<string>()
  for (const info of overrides) {
    for (const member of info.decl.members) {
      if (!ts.isMethodDeclaration(member)) continue
      if (member.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword) === true) continue
      const name = member.name.getText(info.source)
      if (VFS_FUNCTIONS.has(name)) functions.add(snake(name))
    }
  }
  return {
    index_ttl: numericCapability(values, 'indexTtl', 600, className),
    caches_reads: booleanCapability(values, 'cachesReads', false, className),
    read_revalidatable: booleanCapability(values, 'readRevalidatable', false, className),
    supports_snapshot: booleanCapability(values, 'supportsSnapshot', false, className),
    sizes_always_known: booleanCapability(values, 'sizesAlwaysKnown', false, className),
    listing_version: stringCapability(values, 'listingVersion', className),
    storage_location: overrides.some((info) => declaresMethod(info, 'storageLocation')),
    capacity: overrides.some((info) => declaresMethod(info, 'capacity')),
    has_vfs_md: givesText(ancestry, 'vfsMd'),
    functions: [...functions].sort(compareCodePoints),
    reads_ranges: booleanCapability(values, 'readsRanges', false, className),
    local: booleanCapability(values, 'local', false, className),
    whole_word_search: booleanCapability(values, 'wholeWordSearch', false, className),
  }
}

// A capability slot holds a literal, a named constant reported by its name,
// or the placeholder for a slot declared without an initializer -- so a
// string is always a legal reading, and only a number where a boolean belongs
// (or the reverse) is wrong. Refuse it here rather than emit it: a miscoerced
// value surfaces downstream as an unexplained `check_spec_parity.py` mismatch
// against Python, where nothing names the class that declared it.
function numericCapability(
  values: Record<string, CapabilityValue>,
  name: string,
  fallback: number,
  className: string,
): number | string {
  const value = values[name]
  if (value === undefined) return fallback
  if (typeof value === 'boolean' || value === null) {
    throw new Error(`${className}.${name} is ${String(value)}, expected a number`)
  }
  return value
}

function booleanCapability(
  values: Record<string, CapabilityValue>,
  name: string,
  fallback: boolean,
  className: string,
): boolean | string {
  const value = values[name]
  if (value === undefined) return fallback
  if (typeof value === 'number' || value === null) {
    throw new Error(`${className}.${name} is ${String(value)}, expected a boolean`)
  }
  return value
}

// A slot with no default of its own: VFS declares it, so every chain
// reaches a value, and anything but a string is a misread.
function stringCapability(
  values: Record<string, CapabilityValue>,
  name: string,
  className: string,
): string {
  const value = values[name]
  if (typeof value !== 'string') {
    throw new Error(`${className}.${name} is ${String(value)}, expected a string`)
  }
  return value
}

// The value of a named constant a slot was set to, followed one import
// hop: reporting the name instead of its value would make the two languages
// differ on a value they agree about.
function resolveIdentifier(source: ts.SourceFile, name: string): CapabilityValue | undefined {
  for (const statement of source.statements) {
    if (ts.isVariableStatement(statement)) {
      for (const decl of statement.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === name)
          return literalValue(decl.initializer)
      }
    }
    if (!ts.isImportDeclaration(statement)) continue
    const bindings = statement.importClause?.namedBindings
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue
    if (!bindings.elements.some((el) => el.name.text === name)) continue
    const specifier = (statement.moduleSpecifier as ts.StringLiteral).text
    if (!specifier.startsWith('.')) continue
    const target = resolve(source.fileName, '..', specifier)
    if (!existsSync(target)) continue
    for (const inner of parse(target).statements) {
      if (!ts.isVariableStatement(inner)) continue
      for (const decl of inner.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === name)
          return literalValue(decl.initializer)
      }
    }
  }
  return undefined
}

// Whether a registry factory exists only to explain that this runtime
// cannot serve the backend: it throws, or hands back a rejected promise,
// without constructing anything.
function refuses(node: ts.Node): boolean {
  let found = false
  const scan = (child: ts.Node): void => {
    if (ts.isThrowStatement(child)) found = true
    if (
      ts.isPropertyAccessExpression(child) &&
      child.name.text === 'reject' &&
      ts.isIdentifier(child.expression) &&
      child.expression.text === 'Promise'
    ) {
      found = true
    }
    ts.forEachChild(child, scan)
  }
  scan(node)
  return found
}

/**
 * The registry file and table a `...REGISTRY` spread in a host's table
 * reads from: node and browser lay their own entries over core's, and node
 * and cloudflare over core's `DIRECT_REGISTRY` too.
 */
function spreadRegistry(
  source: ts.SourceFile,
  prop: ts.SpreadAssignment,
  packagesRoot: string,
): { file: string; table: string } {
  const local = prop.expression.getText(source)
  const origin = ts.isIdentifier(prop.expression)
    ? importOrigin(source, local, packagesRoot)
    : undefined
  if (origin === undefined || !origin.exported.endsWith('REGISTRY')) {
    throw new Error(`${source.fileName}: cannot follow the spread of ${local} in REGISTRY`)
  }
  return { file: origin.file, table: origin.exported }
}

/**
 * Registry name to the class its factory constructs.
 *
 * Read from `registry.ts` rather than guessed from directory names: the
 * S3-compatible entries and the HuggingFace variants each map several
 * names onto classes whose directories do not match, and a guess that
 * lands on the wrong class would report capabilities for a backend the
 * user never mounts.
 *
 * Args:
 *   registryFile: absolute path to the variant's `VFS/registry.ts`.
 *   table: the table in it to read.
 */
export function registryClasses(
  registryFile: string,
  packagesRoot: string,
  table = 'REGISTRY',
): Map<string, string | null> {
  const source = parse(registryFile)
  const reference = classResolver(packagesRoot)
  const out = new Map<string, string | null>()
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === table &&
      node.initializer !== undefined &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      for (const prop of node.initializer.properties) {
        if (ts.isSpreadAssignment(prop)) {
          const spread = spreadRegistry(source, prop, packagesRoot)
          for (const [name, cls] of registryClasses(spread.file, packagesRoot, spread.table))
            out.set(name, cls)
          continue
        }
        if (!ts.isPropertyAssignment(prop)) continue
        const name = prop.name.getText(source).replace(/^['"]|['"]$/g, '')
        const classes = new Set<string>()
        const imports = new Map<string, { file: string; name: string }>()
        const scan = (child: ts.Node): void => {
          if (
            ts.isVariableDeclaration(child) &&
            ts.isObjectBindingPattern(child.name) &&
            child.initializer !== undefined
          ) {
            const value = ts.isAwaitExpression(child.initializer)
              ? child.initializer.expression
              : child.initializer
            if (
              ts.isCallExpression(value) &&
              value.expression.kind === ts.SyntaxKind.ImportKeyword
            ) {
              const specifier = value.arguments[0]
              if (specifier !== undefined && ts.isStringLiteral(specifier)) {
                const file = moduleFile(registryFile, specifier.text, packagesRoot)
                if (file !== undefined)
                  for (const binding of child.name.elements) {
                    if (ts.isIdentifier(binding.name))
                      imports.set(binding.name.text, {
                        file,
                        name: (binding.propertyName ?? binding.name).getText(source),
                      })
                  }
              }
            }
          }
          if (ts.isNewExpression(child) && ts.isIdentifier(child.expression)) {
            classes.add(child.expression.text)
          }
          // Async factories such as DatabricksVolumeVFS.create never appear under `new`.
          if (
            ts.isPropertyAccessExpression(child) &&
            child.name.text === 'create' &&
            ts.isIdentifier(child.expression)
          ) {
            classes.add(child.expression.text)
          }
          ts.forEachChild(child, scan)
        }
        scan(prop.initializer)
        const vfsClasses = [
          ...new Set(
            [...classes].flatMap((name) => {
              const imported = imports.get(name)
              const found =
                imported === undefined
                  ? reference(registryFile, name)
                  : reference(imported.file, imported.name)
              if (found === undefined && name.endsWith('VFS'))
                throw new Error(`${registryFile}: cannot resolve VFS class ${name}`)
              return found?.endsWith('VFS') === true ? [found] : []
            }),
          ),
        ]
        if (vfsClasses.length === 0 && refuses(prop.initializer)) {
          // Registered so the name resolves and the error explains why,
          // but there is no class to read capabilities from — the browser
          // does this for email (raw TCP).
          out.set(name, null)
          continue
        }
        if (vfsClasses.length !== 1) {
          throw new Error(
            `registry entry ${name} constructs ${vfsClasses.length} VFS classes ` +
              `(${vfsClasses.join(', ') || 'none'}); the capability dump needs exactly one`,
          )
        }
        out.set(name, vfsClasses[0] as string)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  if (out.size === 0) throw new Error(`no REGISTRY object literal found in ${registryFile}`)
  return out
}

// ---------------------------------------------------------------------------
// Config field sets: what a mount can be told.
//
// Python dumps its pydantic wire names off the model. TypeScript's twin is
// the zod schema each registry entry parses its config with, and it is read
// from the source rather than observed, for the same reason capabilities
// are: constructing a VFS to reach one is not inert. The walk follows
// exactly the forms the config modules use -- the schema itself, a function
// whose body parses with one, a re-export of either -- and the renames the
// schema registers in `FIELD_NORMALIZERS`, and throws on any other form, so
// a new one fails the dump rather than emitting a row that reads as "no
// divergence here".
// ---------------------------------------------------------------------------

export interface ConfigFacts {
  fields: Record<string, { required: boolean }>
  rename: Record<string, string>
  validates: boolean
}

// One schema field as written: the expression that declares it, resolved
// through a const or a factory parameter, and the scope it is read in.
export interface FieldShape {
  required: boolean
  expr: ts.Expression | undefined
  source: ts.SourceFile
  env: Env
  // The declaration this one replaces through `.extend()` or after a
  // spread, whose description it keeps when it gives none of its own.
  overrides?: FieldShape | undefined
}

export interface ConfigShape {
  fields: Record<string, FieldShape>
  rename: Record<string, string>
  validates: boolean
}

const CONFIG_PARSER = 'parseConfigWithSchema'
const FIELD_REGISTRY = 'FIELD_NORMALIZERS'
const CONFIG_RE = /Config$/

export interface Bound {
  expr: ts.Expression
  source: ts.SourceFile
}
export type Env = Map<string, Bound>

export function moduleFile(
  fromFile: string,
  specifier: string,
  packagesRoot: string,
): string | undefined {
  if (specifier.startsWith('.')) {
    const file = resolve(fromFile, '..', specifier)
    return existsSync(file) ? file : undefined
  }
  const m = /^@struktoai\/mirage-(core|node|browser)\/(.+)$/.exec(specifier)
  if (m === null) return undefined
  const file = resolve(packagesRoot, m[1] as string, 'src', `${m[2] as string}.ts`)
  return existsSync(file) ? file : undefined
}

// The schema (or schema-parsing function) a registry entry imports, and the
// module it imports it from.
function registryConfigs(
  registryFile: string,
  packagesRoot: string,
  table = 'REGISTRY',
): Map<string, { file: string; name: string } | null> {
  const source = parse(registryFile)
  const out = new Map<string, { file: string; name: string } | null>()
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === table &&
      node.initializer !== undefined &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      for (const prop of node.initializer.properties) {
        if (ts.isSpreadAssignment(prop)) {
          const spread = spreadRegistry(source, prop, packagesRoot)
          for (const [name, config] of registryConfigs(spread.file, packagesRoot, spread.table))
            out.set(name, config)
          continue
        }
        if (!ts.isPropertyAssignment(prop)) continue
        const name = prop.name.getText(source).replace(/^['"]|['"]$/g, '')
        let found: { file: string; name: string } | null = null
        const scan = (child: ts.Node): void => {
          // `const { XConfig } = await import('...')`
          if (
            ts.isVariableDeclaration(child) &&
            ts.isObjectBindingPattern(child.name) &&
            child.initializer !== undefined &&
            ts.isAwaitExpression(child.initializer) &&
            ts.isCallExpression(child.initializer.expression) &&
            child.initializer.expression.expression.kind === ts.SyntaxKind.ImportKeyword
          ) {
            const spec = child.initializer.expression.arguments[0]
            for (const el of child.name.elements) {
              const local = el.name.getText(source)
              if (!CONFIG_RE.test(local) || spec === undefined || !ts.isStringLiteral(spec)) {
                continue
              }
              const file = moduleFile(registryFile, spec.text, packagesRoot)
              if (file === undefined) {
                throw new Error(
                  `registry entry ${name} imports ${spec.text}, which does not resolve`,
                )
              }
              found = { file, name: (el.propertyName ?? el.name).getText(source) }
            }
          }
          ts.forEachChild(child, scan)
        }
        scan(prop.initializer)
        out.set(name, found)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return out
}

// The file a local name was imported from, and the name it has there,
// following both relative specifiers and the `@struktoai/mirage-core/...`
// subpaths the node and browser packages use.
function importOrigin(
  source: ts.SourceFile,
  local: string,
  packagesRoot: string,
): { file: string; exported: string } | undefined {
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue
    const bindings = statement.importClause?.namedBindings
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue
    for (const element of bindings.elements) {
      if (element.name.text !== local) continue
      const specifier = (statement.moduleSpecifier as ts.StringLiteral).text
      const file = moduleFile(source.fileName, specifier, packagesRoot)
      if (file === undefined) return undefined
      return { file, exported: (element.propertyName ?? element.name).text }
    }
  }
  return undefined
}

function topLevelConst(source: ts.SourceFile, name: string): ts.Expression | undefined {
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const decl of statement.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.name.text === name) return decl.initializer
    }
  }
  return undefined
}

function topLevelFunction(
  source: ts.SourceFile,
  name: string,
): ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression | undefined {
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) return statement
  }
  const init = topLevelConst(source, name)
  if (init !== undefined && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) return init
  return undefined
}

// A re-export (`export { a as b } from './x.ts'`) naming `name`, if any.
function reExportOf(
  source: ts.SourceFile,
  name: string,
  packagesRoot: string,
): { file: string; name: string } | undefined {
  for (const statement of source.statements) {
    if (!ts.isExportDeclaration(statement) || statement.moduleSpecifier === undefined) continue
    const clause = statement.exportClause
    if (clause === undefined || !ts.isNamedExports(clause)) continue
    for (const el of clause.elements) {
      if (el.name.text !== name) continue
      const spec = (statement.moduleSpecifier as ts.StringLiteral).text
      const file = moduleFile(source.fileName, spec, packagesRoot)
      if (file === undefined)
        throw new Error(`${source.fileName} re-exports from ${spec}, which does not resolve`)
      return { file, name: (el.propertyName ?? el.name).text }
    }
  }
  return undefined
}

// Where an identifier is declared: the enclosing env (a factory's parameter
// bound at its call site), a top-level const in this file, or the file it
// was imported from.
function bindingOf(
  name: string,
  source: ts.SourceFile,
  env: Env,
  packagesRoot: string,
): Bound | undefined {
  const bound = env.get(name)
  if (bound !== undefined) return bound
  const local = topLevelConst(source, name)
  if (local !== undefined) return { expr: local, source }
  const origin = importOrigin(source, name, packagesRoot)
  if (origin !== undefined) {
    const imported = parse(origin.file)
    const expr = topLevelConst(imported, origin.exported)
    if (expr !== undefined) return { expr, source: imported }
  }
  return undefined
}

function propertyKey(prop: ts.ObjectLiteralElementLike, source: ts.SourceFile): string | undefined {
  return prop.name?.getText(source).replace(/^['"]|['"]$/g, '')
}

const OPTIONAL_RE = /\.optional\(\)|\.default\(|\.nullish\(\)/

// The field set of a schema expression, following the forms in use.
function shapeOf(
  expr: ts.Expression,
  source: ts.SourceFile,
  env: Env,
  packagesRoot: string,
  label: string,
): Record<string, FieldShape> {
  if (ts.isParenthesizedExpression(expr))
    return shapeOf(expr.expression, source, env, packagesRoot, label)
  if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'shape')
    return shapeOf(expr.expression, source, env, packagesRoot, label)
  if (ts.isIdentifier(expr)) {
    const bound = bindingOf(expr.text, source, env, packagesRoot)
    if (bound === undefined)
      throw new Error(`${label}: cannot resolve schema identifier ${expr.text}`)
    return shapeOf(bound.expr, bound.source, env, packagesRoot, label)
  }
  if (ts.isObjectLiteralExpression(expr))
    return shapeOfLiteral(expr, source, env, packagesRoot, label)
  if (ts.isCallExpression(expr)) {
    const callee = expr.expression
    if (ts.isPropertyAccessExpression(callee)) {
      const method = callee.name.text
      if (
        method === 'assign' &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === 'Object'
      ) {
        const target = expr.arguments[0]
        if (target === undefined) throw new Error(`${label}: Object.assign() needs a target`)
        return shapeOf(target, source, env, packagesRoot, label)
      }
      if (
        ['object', 'strictObject', 'looseObject'].includes(method) &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === 'z'
      ) {
        const arg = expr.arguments[0]
        if (arg === undefined || !ts.isObjectLiteralExpression(arg)) {
          throw new Error(`${label}: z.${method}() without an object literal`)
        }
        return shapeOfLiteral(arg, source, env, packagesRoot, label)
      }
      if (method === 'extend' || method === 'safeExtend') {
        const base = shapeOf(callee.expression, source, env, packagesRoot, label)
        const arg = expr.arguments[0]
        if (arg === undefined || !ts.isObjectLiteralExpression(arg)) {
          throw new Error(`${label}: .${method}() without an object literal`)
        }
        const own = shapeOfLiteral(arg, source, env, packagesRoot, label)
        for (const [key, field] of Object.entries(own)) field.overrides = base[key]
        return { ...base, ...own }
      }
      // .refine / .superRefine / .strict / .describe / .meta keep the shape.
      return shapeOf(callee.expression, source, env, packagesRoot, label)
    }
    if (ts.isIdentifier(callee)) {
      // A schema-building helper such as `aliasSchema(extra)`: its
      // return expression, with its parameters bound to this call's
      // arguments.
      const fn = resolveFunction(callee.text, source, packagesRoot)
      if (fn === undefined) throw new Error(`${label}: cannot resolve schema helper ${callee.text}`)
      const inner = helperEnv(fn, expr.arguments, source, env, packagesRoot)
      const returned = returnExpression(fn.decl)
      if (returned === undefined) throw new Error(`${label}: helper ${callee.text} has no return`)
      return shapeOf(returned, fn.source, inner, packagesRoot, label)
    }
  }
  throw new Error(`${label}: unsupported schema expression ${expr.getText(source).slice(0, 60)}`)
}

function shapeOfLiteral(
  literal: ts.ObjectLiteralExpression,
  source: ts.SourceFile,
  env: Env,
  packagesRoot: string,
  label: string,
): Record<string, FieldShape> {
  const out: Record<string, FieldShape> = {}
  for (const prop of literal.properties) {
    if (ts.isSpreadAssignment(prop)) {
      for (const [key, field] of Object.entries(
        shapeOf(prop.expression, source, env, packagesRoot, label),
      )) {
        field.overrides ??= out[key]
        out[key] = field
      }
      continue
    }
    const key = propertyKey(prop, source)
    if (key === undefined) continue
    if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) continue
    const initializer = ts.isPropertyAssignment(prop) ? prop.initializer : prop.name
    const field = declaration(initializer, source, env, packagesRoot)
    out[key] = {
      required: field === undefined || !OPTIONAL_RE.test(field.expr.getText(field.source)),
      expr: field?.expr,
      source: field?.source ?? source,
      env,
      overrides: out[key],
    }
  }
  return out
}

// A field's initializer with any bare identifier followed to the
// expression it names, so `token: tokenSchema` reads as `tokenSchema`'s
// declaration.
function declaration(
  expr: ts.Expression,
  source: ts.SourceFile,
  env: Env,
  packagesRoot: string,
  depth = 0,
): Bound | undefined {
  if (!ts.isIdentifier(expr) || depth > 6) return { expr, source }
  const bound = bindingOf(expr.text, source, env, packagesRoot)
  return bound === undefined
    ? undefined
    : declaration(bound.expr, bound.source, env, packagesRoot, depth + 1)
}

export interface FieldDoc {
  description: string | undefined
  default: string | undefined
  secret: boolean
}

const SECRET_HELPERS = new Set(['secretStr', 'secretSchema'])

/**
 * What a schema field says about itself: `.describe()` or a `description`
 * in `.meta()`, a `.default()` or a `default` in `.meta()` (an annotation
 * for the field a resolver fills in, as JSON Schema's `default` is), and
 * whether it carries the secret marker the redactor reads. The chain is
 * read from the outside in, so the call applied last wins, and a helper
 * that builds the field is followed to the expression it returns.
 *
 * Args:
 *   field: the field as `configShapes` found it.
 *   packagesRoot: absolute path to `typescript/packages`.
 */
export function fieldDoc(field: FieldShape, packagesRoot: string): FieldDoc {
  const doc: FieldDoc = { description: undefined, default: undefined, secret: false }
  // A default reads as the value it holds, whatever module names it.
  const held = (value: ts.Expression, at: ts.SourceFile): string => {
    const found = declaration(value, at, field.env, packagesRoot)
    return found === undefined ? value.getText(at) : found.expr.getText(found.source)
  }
  let node = field.expr
  let source = field.source
  for (let step = 0; node !== undefined && step < 64; step++) {
    if (ts.isParenthesizedExpression(node)) {
      node = node.expression
      continue
    }
    if (ts.isIdentifier(node)) {
      const bound = bindingOf(node.text, source, field.env, packagesRoot)
      if (bound === undefined) break
      node = bound.expr
      source = bound.source
      continue
    }
    if (!ts.isCallExpression(node)) break
    const callee = node.expression
    const arg = node.arguments[0]
    if (ts.isIdentifier(callee)) {
      if (SECRET_HELPERS.has(callee.text)) doc.secret = true
      if (callee.text === 'secretSchema' && arg !== undefined) {
        node = arg
        continue
      }
      const fn = resolveFunction(callee.text, source, packagesRoot)
      if (fn === undefined) break
      node = returnExpression(fn.decl)
      source = fn.source
      continue
    }
    if (!ts.isPropertyAccessExpression(callee)) break
    const method = callee.name.text
    if (method === 'describe' && arg !== undefined && ts.isStringLiteralLike(arg))
      doc.description ??= arg.text
    if (method === 'default' && arg !== undefined) doc.default ??= held(arg, source)
    const meta =
      method === 'meta' && arg !== undefined
        ? declaration(arg, source, field.env, packagesRoot)
        : undefined
    if (meta !== undefined && ts.isObjectLiteralExpression(meta.expr)) {
      for (const prop of meta.expr.properties) {
        if (!ts.isPropertyAssignment(prop)) continue
        const key = propertyKey(prop, meta.source)
        if (key === 'description' && ts.isStringLiteralLike(prop.initializer))
          doc.description ??= prop.initializer.text
        if (key === 'default') doc.default ??= held(prop.initializer, meta.source)
      }
    }
    node = callee.expression
  }
  if (doc.description === undefined && field.overrides !== undefined)
    doc.description = fieldDoc(field.overrides, packagesRoot).description
  return doc
}

const ZOD_KINDS: Record<string, string> = {
  string: 'string',
  url: 'string',
  email: 'string',
  number: 'number',
  int: 'number',
  bigint: 'number',
  boolean: 'boolean',
  object: 'object',
  record: 'object',
  map: 'object',
  function: 'function',
  any: 'any',
  unknown: 'any',
  date: 'Date',
}

/**
 * A schema field's type as a reader writes it: `string`, `number[]`, an
 * enum as its values. The chain is followed inward past `.optional()`,
 * `.describe()` and the like to the `z.<kind>()` call that builds it, and
 * a helper is followed to the expression it returns. An unknown shape is
 * an empty string.
 *
 * Args:
 *   field: the field as `configShapes` found it.
 *   packagesRoot: absolute path to `typescript/packages`.
 */
export function fieldType(field: FieldShape, packagesRoot: string): string {
  return typeOf(field.expr, field.source, field.env, packagesRoot, 0)
}

function typeOf(
  start: ts.Expression | undefined,
  startSource: ts.SourceFile,
  env: Env,
  packagesRoot: string,
  depth: number,
): string {
  let node = start
  let source = startSource
  for (let step = 0; node !== undefined && step < 64 && depth < 8; step++) {
    if (ts.isParenthesizedExpression(node)) {
      node = node.expression
      continue
    }
    if (ts.isIdentifier(node)) {
      const bound = bindingOf(node.text, source, env, packagesRoot)
      if (bound === undefined) return ''
      node = bound.expr
      source = bound.source
      continue
    }
    if (!ts.isCallExpression(node)) return ''
    const callee = node.expression
    const args = node.arguments
    if (ts.isIdentifier(callee)) {
      if (callee.text === 'secretStr') return 'string'
      if (callee.text === 'secretSchema' && args[0] !== undefined) {
        node = args[0]
        continue
      }
      const fn = resolveFunction(callee.text, source, packagesRoot)
      if (fn === undefined) return ''
      node = returnExpression(fn.decl)
      source = fn.source
      continue
    }
    if (!ts.isPropertyAccessExpression(callee)) return ''
    const method = callee.name.text
    if (ts.isIdentifier(callee.expression) && callee.expression.text === 'z') {
      const inner = (i: number): string => typeOf(args[i], source, env, packagesRoot, depth + 1)
      if (method === 'array') {
        const item = inner(0)
        return item === '' ? 'array' : item.includes(' ') ? `(${item})[]` : `${item}[]`
      }
      if (method === 'enum' && args[0] !== undefined && ts.isArrayLiteralExpression(args[0]))
        return args[0].elements.map((e) => e.getText(source)).join(' | ')
      if (method === 'literal' && args[0] !== undefined)
        return ts.isArrayLiteralExpression(args[0])
          ? args[0].elements.map((e) => e.getText(source)).join(' | ')
          : args[0].getText(source)
      if (method === 'custom') {
        const kind = args[0]?.getText(source).match(/typeof \w+ === '(\w+)'/)?.[1]
        return kind === undefined ? '' : (ZOD_KINDS[kind] ?? '')
      }
      if (method === 'union' && args[0] !== undefined && ts.isArrayLiteralExpression(args[0])) {
        const parts = args[0].elements.map((e) => typeOf(e, source, env, packagesRoot, depth + 1))
        return [...new Set(parts.filter((p) => p !== ''))].join(' | ')
      }
      return ZOD_KINDS[method] ?? ''
    }
    node = callee.expression
  }
  return ''
}

function resolveFunction(
  name: string,
  source: ts.SourceFile,
  packagesRoot: string,
):
  | {
      decl: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression
      source: ts.SourceFile
    }
  | undefined {
  const local = topLevelFunction(source, name)
  if (local !== undefined) return { decl: local, source }
  const origin = importOrigin(source, name, packagesRoot)
  if (origin === undefined) return undefined
  const imported = parse(origin.file)
  const decl = topLevelFunction(imported, origin.exported)
  return decl === undefined ? undefined : { decl, source: imported }
}

function helperEnv(
  fn: {
    decl: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression
    source: ts.SourceFile
  },
  args: readonly ts.Expression[],
  source: ts.SourceFile,
  env: Env,
  packagesRoot: string,
): Env {
  const inner: Env = new Map(env)
  fn.decl.parameters.forEach((param, i) => {
    const arg = args[i]
    if (arg !== undefined && ts.isIdentifier(param.name))
      inner.set(param.name.text, { expr: arg, source })
  })
  if (fn.decl.body === undefined || !ts.isBlock(fn.decl.body)) return inner
  for (const statement of fn.decl.body.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const decl of statement.declarationList.declarations) {
      if (decl.initializer === undefined) continue
      if (ts.isIdentifier(decl.name)) {
        inner.set(decl.name.text, { expr: decl.initializer, source: fn.source })
      } else if (ts.isObjectBindingPattern(decl.name)) {
        const bound = declaration(decl.initializer, fn.source, inner, packagesRoot)
        if (bound === undefined || !ts.isObjectLiteralExpression(bound.expr)) continue
        for (const element of decl.name.elements) {
          if (!ts.isIdentifier(element.name) || element.dotDotDotToken !== undefined) continue
          const name = (element.propertyName ?? element.name).getText(fn.source)
          const property = bound.expr.properties.find(
            (prop) => propertyKey(prop, bound.source) === name,
          )
          if (property !== undefined && ts.isPropertyAssignment(property))
            inner.set(element.name.text, { expr: property.initializer, source: bound.source })
        }
      }
    }
  }
  return inner
}

function returnExpression(
  fn: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression,
): ts.Expression | undefined {
  if (ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) return fn.body
  let found: ts.Expression | undefined
  const visit = (node: ts.Node): void => {
    if (ts.isReturnStatement(node) && node.expression !== undefined && found === undefined) {
      found = node.expression
    }
    if (!ts.isFunctionLike(node) || node === fn) ts.forEachChild(node, visit)
  }
  if (fn.body !== undefined) visit(fn.body)
  return found
}

// The `rename` map of a normalizer, resolved through any const or spread.
function renameOf(
  expr: ts.Expression | undefined,
  source: ts.SourceFile,
  env: Env,
  packagesRoot: string,
  label: string,
): Record<string, string> {
  if (expr === undefined) return {}
  if (ts.isIdentifier(expr)) {
    const bound = bindingOf(expr.text, source, env, packagesRoot)
    if (bound === undefined) throw new Error(`${label}: cannot resolve normalizer ${expr.text}`)
    return renameOf(bound.expr, bound.source, env, packagesRoot, label)
  }
  if (!ts.isObjectLiteralExpression(expr)) {
    throw new Error(
      `${label}: unsupported normalizer expression ${expr.getText(source).slice(0, 60)}`,
    )
  }
  // Either the normalizer literal (`{ rename: {...}, aliases: {...} }`) or,
  // one level down, the rename map itself. A literal with aliases alone
  // renames nothing: its values are maps, not field names.
  const renameProp = expr.properties.find(
    (p) => ts.isPropertyAssignment(p) && propertyKey(p, source) === 'rename',
  )
  if (renameProp !== undefined && ts.isPropertyAssignment(renameProp)) {
    return renameOf(renameProp.initializer, source, env, packagesRoot, label)
  }
  const out: Record<string, string> = {}
  for (const prop of expr.properties) {
    if (ts.isSpreadAssignment(prop)) {
      Object.assign(out, renameOf(prop.expression, source, env, packagesRoot, label))
      continue
    }
    const key = propertyKey(prop, source)
    if (key === undefined || !ts.isPropertyAssignment(prop)) continue
    if (ts.isStringLiteral(prop.initializer)) out[key] = prop.initializer.text
  }
  return out
}

// The `parseConfigWithSchema(schema, input)` call inside a body.
function configCall(body: ts.Node): ts.CallExpression | undefined {
  let found: ts.CallExpression | undefined
  const visit = (node: ts.Node): void => {
    if (
      found === undefined &&
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === CONFIG_PARSER
    ) {
      found = node
    }
    ts.forEachChild(node, visit)
  }
  visit(body)
  return found
}

// The normalizer a schema registers through `.register(FIELD_NORMALIZERS,
// normalizer)`, past any registration in another registry. A `.extend()`
// builds a new schema that does not inherit the registration, as in zod,
// so the walk stops there.
function registeredNormalizer(
  expr: ts.Expression,
  source: ts.SourceFile,
  env: Env,
  packagesRoot: string,
  label: string,
): (Bound & { env: Env }) | undefined {
  if (ts.isParenthesizedExpression(expr))
    return registeredNormalizer(expr.expression, source, env, packagesRoot, label)
  if (ts.isIdentifier(expr)) {
    const bound = bindingOf(expr.text, source, env, packagesRoot)
    if (bound === undefined) throw new Error(`${label}: cannot resolve schema ${expr.text}`)
    return registeredNormalizer(bound.expr, bound.source, env, packagesRoot, label)
  }
  if (!ts.isCallExpression(expr)) return undefined
  const callee = expr.expression
  if (ts.isPropertyAccessExpression(callee)) {
    const method = callee.name.text
    if (
      method === 'assign' &&
      ts.isIdentifier(callee.expression) &&
      callee.expression.text === 'Object'
    ) {
      const target = expr.arguments[0]
      if (target === undefined) throw new Error(`${label}: Object.assign() needs a target`)
      return registeredNormalizer(target, source, env, packagesRoot, label)
    }
    const [registry, normalizer] = expr.arguments
    if (
      method === 'register' &&
      registry !== undefined &&
      ts.isIdentifier(registry) &&
      registry.text === FIELD_REGISTRY &&
      normalizer !== undefined
    )
      return { expr: normalizer, source, env }
    if (['extend', 'safeExtend', 'object', 'strictObject', 'looseObject'].includes(method))
      return undefined
    return registeredNormalizer(callee.expression, source, env, packagesRoot, label)
  }
  if (ts.isIdentifier(callee)) {
    const fn = resolveFunction(callee.text, source, packagesRoot)
    const returned = fn === undefined ? undefined : returnExpression(fn.decl)
    if (fn === undefined || returned === undefined) return undefined
    const inner = helperEnv(fn, expr.arguments, source, env, packagesRoot)
    return registeredNormalizer(returned, fn.source, inner, packagesRoot, label)
  }
  return undefined
}

export function factsOfSchema(
  schema: ts.Expression,
  source: ts.SourceFile,
  env: Env,
  packagesRoot: string,
  label: string,
): ConfigShape {
  const normalizer = registeredNormalizer(schema, source, env, packagesRoot, label)
  return {
    fields: shapeOf(schema, source, env, packagesRoot, label),
    rename:
      normalizer === undefined
        ? {}
        : renameOf(normalizer.expr, normalizer.source, normalizer.env, packagesRoot, label),
    validates: true,
  }
}

// The facts behind one registry import: a schema, or a function that parses
// with one.
function factsOfConfig(
  file: string,
  name: string,
  packagesRoot: string,
  label: string,
  depth = 0,
): ConfigShape {
  if (depth > 6) throw new Error(`${label}: config resolution did not converge at ${name}`)
  const source = parse(file)
  const reExport = reExportOf(source, name, packagesRoot)
  if (reExport !== undefined)
    return factsOfConfig(reExport.file, reExport.name, packagesRoot, label, depth + 1)
  const fn = topLevelFunction(source, name)
  if (fn !== undefined) {
    const call = fn.body === undefined ? undefined : configCall(fn.body)
    const schema = call?.arguments[0]
    if (schema === undefined) return { fields: {}, rename: {}, validates: false }
    return factsOfSchema(schema, source, new Map(), packagesRoot, label)
  }
  const bound = bindingOf(name, source, new Map(), packagesRoot)
  if (bound === undefined) throw new Error(`${label}: no declaration of ${name} in ${file}`)
  return factsOfSchema(bound.expr, bound.source, new Map(), packagesRoot, label)
}

/**
 * Per registry name, the config field set behind its schema.
 *
 * Args:
 *   registryFile: absolute path to the variant's `VFS/registry.ts`.
 *   packagesRoot: absolute path to `typescript/packages`.
 *
 * A name whose factory imports no config schema (ram, disk, redis take raw
 * kwargs, as their python twins do) dumps null.
 */
// Codepoint compare, not `localeCompare` and not the default comparator:
// python's `sorted` and `json.dumps(sort_keys=True)` order by code point,
// so `scripts/gen_specs.py` and this generator must use the same rule or
// the two spec trees a human diffs carry ordering noise on top of real
// drift. `localeCompare` with no locale argument also reads the runtime's
// ICU data, which makes pre-commit's Spec drift step machine-dependent.
// Inlined rather than imported from `@struktoai/mirage-core/stdlib/str`
// because a script runs before any package is built.
function compareCodePoints(a: string, b: string): number {
  if (a === b) return 0
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    const aPoint = a.codePointAt(i) ?? 0
    const bPoint = b.codePointAt(j) ?? 0
    if (aPoint !== bPoint) return aPoint - bPoint
    i += aPoint > 0xffff ? 2 : 1
    j += bPoint > 0xffff ? 2 : 1
  }
  return a.length - i - (b.length - j)
}

export function configShapes(
  registryFile: string,
  packagesRoot: string,
): Record<string, ConfigShape | null> {
  const out: Record<string, ConfigShape | null> = {}
  const entries = registryConfigs(registryFile, packagesRoot)
  for (const [vfs, config] of [...entries].sort(([a], [b]) => compareCodePoints(a, b))) {
    out[vfs] =
      config === null
        ? null
        : factsOfConfig(config.file, config.name, packagesRoot, `configs[${vfs}]`)
  }
  return out
}

export function configFacts(
  registryFile: string,
  packagesRoot: string,
): Record<string, ConfigFacts | null> {
  const out: Record<string, ConfigFacts | null> = {}
  for (const [vfs, shape] of Object.entries(configShapes(registryFile, packagesRoot))) {
    out[vfs] =
      shape === null
        ? null
        : {
            fields: Object.fromEntries(
              Object.entries(shape.fields).map(([key, field]) => [
                key,
                { required: field.required },
              ]),
            ),
            rename: shape.rename,
            validates: shape.validates,
          }
  }
  return out
}
