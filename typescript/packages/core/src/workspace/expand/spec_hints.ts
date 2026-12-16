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

import { findLayout } from '../../rs/find.ts'
import { walk } from '../../commands/cli/walk.ts'
import { BUILTIN_HELP_SPECS, BUILTIN_SPECS, isSearchCommand } from '../../commands/spec/builtins.ts'
import * as constants from '../../commands/spec/constants.ts'
import { parseCommand } from '../../commands/spec/parser.ts'
import { WordKind, type CommandSpec, type ValueType } from '../../commands/spec/types.ts'
import { PathSpec } from '../../types.ts'
import { isStdin } from '../../commands/builtin/utils/stream.ts'
import { unmarkGlobs } from '../../utils/glob_walk.ts'
import { CycleError, posixNormpath } from '../../utils/path.ts'
import type { NamespaceReader } from '../dispatcher/reader.ts'
import type { MountEntry } from '../mount/mount.ts'
import type { MountRegistry } from '../mount/registry.ts'
import type { SessionAccess } from '../../view/types.ts'
import { classifyBarePath, classifyWord } from './classify/index.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.workspace.expand.spec_hints')

export type CommandGrammar =
  | { kind: 'ordinary'; spec: CommandSpec | null }
  | { kind: 'local-search'; spec: CommandSpec | null; mount: MountEntry | null }
  | { kind: 'mixed-search'; spec: CommandSpec }

/** Classify only positional search targets, keyed by their argv slot. */
export function searchTargets(
  name: string,
  spec: CommandSpec,
  argv: readonly string[],
  registry: MountRegistry,
  cwd: string,
  access?: SessionAccess,
): Map<number, PathSpec> {
  const parsed = parseCommand(spec, argv.map(unmarkGlobs), cwd, name)
  const targets = new Map<number, PathSpec>()
  argv.forEach((word, slot) => {
    if (parsed.wordKinds[slot] !== 'path' || parsed.wordRoles[slot] !== WordKind.OPERAND) return
    const path = classifyBarePath(word, registry, cwd, access)
    if (path instanceof PathSpec && path.walkError === null && !isStdin(path))
      targets.set(slot, path)
  })
  return targets
}

// Installed CLIs own their grammar. A mount command uses the selected
// invocation's spec, whether flat or a tree, so the same registration
// classifies the words and runs the command. A fallback flat command
// without declared arguments leaves path inference to the cwd/shared
// grammar; injected help/version options do not declare operand roles.
export function specForCommand(
  name: string,
  registry: MountRegistry,
  cwd: string,
  argv?: readonly string[],
  access?: SessionAccess,
  reader?: NamespaceReader,
  expanded?: ReadonlyMap<number, readonly PathSpec[]>,
): CommandGrammar {
  const install = registry.tools.get(name)
  if (install !== null) return { kind: 'ordinary', spec: install.cli.spec }
  const literal = argv?.map(unmarkGlobs)
  const mount =
    literal === undefined
      ? registry.commandMount(name, [], cwd, access)
      : registry.invocationMount(name, [], cwd, literal, access)
  const shared = BUILTIN_HELP_SPECS[name]
  const local = localSpec(name, registry, cwd, mount)
  if (
    isSearchCommand(name) &&
    shared !== undefined &&
    argv !== undefined &&
    reader !== undefined &&
    mount?.cliFor(name) == null
  ) {
    const visibleTarget = (path: PathSpec): string | null => {
      const virtual = unmarkGlobs(path.virtual)
      if (!reader.visible(virtual)) return null
      try {
        const target = posixNormpath(reader.follow(virtual))
        return reader.mountOf(target) === null ? null : target
      } catch (err) {
        if (!(err instanceof CycleError)) throw err
        logger.debug?.(`cannot determine search owner for ${virtual}: ${err.message}`)
        return null
      }
    }
    const builtin = searchTargets(name, shared, argv, registry, cwd, access)
    const owners = new Set<string>()
    for (const [slot, path] of builtin) {
      for (const target of expanded?.get(slot) ?? [path]) {
        const visible = visibleTarget(target)
        const owner = visible === null ? null : reader.mountOf(visible)
        if (owner === null) continue
        owners.add(owner)
        if (owners.size > 1) return { kind: 'mixed-search', spec: shared }
      }
    }
    const localKinds = local === null ? [] : specWordKinds(local, argv, name)
    const operands = [...builtin].flatMap(([slot, path]) => {
      const kind = localKinds[slot]
      const hintsPath =
        kind === 'path' ||
        (kind == null && classifyWord(path.rawPath, registry, cwd, access) instanceof PathSpec)
      if (!hintsPath) return []
      return (expanded?.get(slot) ?? [path]).flatMap((operand) => {
        const target = visibleTarget(operand)
        return target === null ? [] : [PathSpec.fromStrPath(target)]
      })
    })
    const selected = registry.invocationMount(name, operands, cwd, literal, access)
    return { kind: 'local-search', spec: selected?.specFor(name) ?? local, mount: selected }
  }
  return { kind: 'ordinary', spec: local }
}

function localSpec(
  name: string,
  registry: MountRegistry,
  cwd: string,
  mount: MountEntry | null,
): CommandSpec | null {
  if (mount !== null) {
    const selected = mount.specFor(name)
    if (
      selected !== null &&
      (mount.cliFor(name) !== null ||
        selected.arguments.some(
          (arg) => arg !== constants.HELP_OPTION && arg !== constants.VERSION_OPTION,
        ))
    ) {
      return selected
    }
  }
  const spec = registry.mountFor(cwd).specFor(name)
  if (spec !== null) return spec
  return BUILTIN_SPECS[name] ?? null
}

// Classify argv words into per-position operand kinds.
//
// Delegates to parseCommand so flag syntax (clusters, --flag=value,
// multiple flags, providedBy) classifies identically to dispatch. Kinds
// are positional, not value sets, so the same word can be TEXT in one slot
// and PATH in another (`grep '*.txt' *.txt`). A flag token is TEXT even
// when it carries a path (`sort -o/data/s1.txt`): the parser resolves the
// value, and the shape heuristic would read the whole word as a path
// under the cwd.
//
// parseCommand classifies ignoreTokens as TEXT itself, so there is
// nothing to override here. A by-value override used to re-null them,
// which was both redundant and position-blind: it matched an option's
// value as readily as a grammar token, so `find /d -name '!'` lost the
// TEXT the parser had correctly given the pattern.
// find's `-exec` is the one grammar a spec cannot state (an option whose
// argument is a program, up to a terminator), so its words are overridden
// to TEXT here: the rest slot would otherwise read `echo`, `{}` and `;` as
// start points. The command name is what says the words are find's. A
// command tree's words are walked first, as its line runs: the verbs and
// group options are TEXT, and the leaf's words are its grammar's, its
// undeclared dashed words operands, as a CLI leaf parses them, under the
// session environment the run walks with (`env`): a required group option it
// fills would otherwise stop the walk short of the leaf.
export function specWordKinds(
  spec: CommandSpec,
  argv: readonly string[],
  name = '',
  env?: Readonly<Record<string, string>>,
): (ValueType | null)[] {
  const literal = argv.map(unmarkGlobs)
  if (spec.subcommands.length > 0) {
    const result = walk(name, spec, literal, '/', env ?? null)
    if (result.leaf === null) return literal.map(() => 'str')
    const lead: (ValueType | null)[] = literal
      .slice(0, literal.length - result.argv.length)
      .map(() => 'str')
    return [...lead, ...parseCommand(result.leaf, [...result.argv], '/', name, env, true).wordKinds]
  }
  const kinds = [...parseCommand(spec, literal, '/', name, env).wordKinds]
  if (name === 'find') {
    for (const [start, end] of findLayout(literal).spans) {
      for (let i = start; i <= end; i++) kinds[i] = 'str'
    }
  }
  return kinds
}

// Per-position base directories for a spec that declares one. tar's -C
// is a chdir for the operands typed after it, so those words are not
// relative to the session cwd at all. The parser already walks the line
// positionally, so it is what says where each word stood; this asks it,
// and only for the one command family that can answer (null everywhere
// else, so 92 of 93 specs pay nothing). A command tree's leaf declares its
// own, so a tree is walked to the leaf first, as specWordKinds walks it.
export function specWordBases(
  spec: CommandSpec,
  argv: readonly string[],
  cwd: string,
  name = '',
  env?: Readonly<Record<string, string>>,
): (string | null)[] | null {
  const literal = argv.map(unmarkGlobs)
  if (spec.subcommands.length > 0) {
    const result = walk(name, spec, literal, cwd, env ?? null)
    if (result.leaf?.operandBase == null) return null
    const lead: (string | null)[] = literal
      .slice(0, literal.length - result.argv.length)
      .map(() => null)
    return [...lead, ...parseCommand(result.leaf, [...result.argv], cwd, name, env, true).wordBases]
  }
  if (spec.operandBase === null) return null
  return [...parseCommand(spec, literal, cwd, '', env).wordBases]
}
