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

import type { RedirectResult } from '../../../../context/session_context.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import { shellJoin } from '../../../../shell/join.ts'
import { shellVoice } from '../../../../shell/voice.ts'
import { FileType } from '../../../../types.ts'
import { resolvePath } from '../../../../utils/path.ts'
import type { NamespaceLinks } from '../../../../view/types.ts'
import { PROGRAM_LOOKUPS } from '../../../lookup/constants.ts'
import { machineAnswers } from '../../../lookup/machine/answers.ts'
import { hashing, remembered, searchPath, searchesPath, statBy } from '../../../lookup/search.ts'
import type { MountRegistry } from '../../../mount/registry.ts'
import type { SessionState } from '../../../session/session.ts'
import { visibleEnv } from '../../../session/state.ts'
import { builtinUsage, fail, written } from '../shared.ts'
import type { BuiltinCall } from '../types.ts'

const OPTIONS = 'dlprt'

/** `hash`'s refusal of its options, with its usage line. */
function refusal(why: string): RedirectResult {
  return fail('hash', `${shellVoice()}hash: ${why}\n${builtinUsage('hash')}`, 2)
}

/**
 * `hash`'s option letters, the `-p` pathname, the names and its refusal,
 * null for none: bash's getopt, where `-p` takes the rest of its word or the
 * next one.
 */
function options(
  args: readonly string[],
): [string, string | null, readonly string[], RedirectResult | null] {
  let letters = ''
  let path: string | null = null
  let at = 0
  for (; at < args.length; at += 1) {
    const word = args[at] ?? ''
    if (word === '--') {
      at += 1
      break
    }
    if (!word.startsWith('-') || word.length < 2) break
    let i = 1
    for (; i < word.length; i += 1) {
      const letter = word[i] ?? ''
      if (!OPTIONS.includes(letter)) {
        return [letters, path, [], refusal(`-${letter}: invalid option`)]
      }
      if (letter !== 'p') {
        letters += letter
        continue
      }
      const attached = word.slice(i + 1)
      if (attached !== '') path = attached
      else if (at + 1 < args.length) {
        at += 1
        path = args[at] ?? ''
      } else {
        return [letters, path, [], refusal('-p: option requires an argument')]
      }
      break
    }
  }
  return [letters, path, args.slice(at), null]
}

/** Whether `hash -p`'s pathname names a directory, which bash will not remember a command at. */
async function isDirectory(
  path: string,
  session: SessionState,
  dispatch: DispatchFn,
): Promise<boolean> {
  const found = await statBy(dispatch)(resolvePath(path, session.cwd))
  return found?.type === FileType.DIRECTORY
}

/**
 * The table as bash prints it: each command's hits and file under a header,
 * or as `hash -p` lines to read back under `-l`. bash prints its table in the
 * order of its own buckets; Mirage prints the names in the order the shell
 * remembered them.
 */
function listing(session: SessionState, reusable: boolean): [boolean, string][] {
  const table = session.commandHash
  if (reusable) {
    return [...table].map(([name, entry]) => [
      false,
      `${shellJoin(['builtin', 'hash', '-p', entry.path, name])}\n`,
    ])
  }
  if (table.size === 0) return [[false, 'hash: hash table empty\n']]
  return [
    [false, 'hits\tcommand\n'],
    ...[...table.values()].map((entry): [boolean, string] => [
      false,
      `${String(entry.hits).padStart(4)}\t${entry.path}\n`,
    ]),
  ]
}

/**
 * Run the `hash` builtin (`hash [-lr] [-p pathname] [-dt] [name ...]`):
 * bash's table of where each command name was found on PATH, which the shell
 * runs again from there without searching.
 *
 * `-r` forgets every name first. Each NAME is forgotten, searched on PATH
 * and remembered with no hits yet, a function or builtin passed over and a
 * name nothing on PATH runs refused; `-p` remembers NAME at the pathname instead,
 * unchecked but for a directory. `-d` forgets each NAME and `-t` prints its
 * file (with the name, for several), each look-up a hit. With no NAME the
 * table prints, as `hash -p` lines under `-l`. A miss warns and exits 1, a
 * bad option exits 2. While hashing is off (`set +h`) every use is refused
 * and exits 1. Pinned against bash 5.2 on debian:stable-slim.
 *
 * A name PATH holds no file for in the workspace, which a machine runs from
 * its own PATH, is found where that machine finds it (`onMachine`) and left
 * out of the table, the machine searching for it each run. Mirrors Python's
 * `handle_hash`.
 */
export async function handleHash(
  args: readonly string[],
  session: SessionState,
  registry: MountRegistry,
  dispatch: DispatchFn,
  links: NamespaceLinks | null,
  onMachine: ((name: string) => Promise<boolean>) | null = null,
): Promise<RedirectResult> {
  const voice = `${shellVoice()}hash:`
  if (!hashing(session)) return fail('hash', `${voice} hashing disabled\n`)
  const [letters, path, names, refused] = options(args)
  if (refused !== null) return refused
  session.syncHash()
  const table = session.commandHash
  if (letters.includes('r')) table.clear()
  if (path !== null && names.length > 0) {
    if (await isDirectory(path, session, dispatch)) {
      return fail('hash', `${voice} ${path}: Is a directory\n`)
    }
    for (const name of names) table.set(name, { path, hits: 0, pastDot: false })
    return written('hash', [])
  }
  const asked = letters.replace(/[^dt]/g, '')
  if (asked !== '' && names.length === 0) {
    return fail('hash', `${voice} -${asked.slice(-1)}: option requires an argument\n`)
  }
  if (names.length === 0) {
    if (letters.includes('r')) return written('hash', [])
    return written('hash', listing(session, letters.includes('l')))
  }
  const pieces: [boolean, string][] = []
  let code = 0
  const stat = statBy(dispatch)
  for (const name of names) {
    if (asked.includes('d') && table.has(name)) {
      table.delete(name)
      continue
    }
    if (asked !== '') {
      const file = asked.includes('d')
        ? null
        : await remembered(name, session, registry, stat, links)
      if (file === null) {
        pieces.push([true, `${voice} ${name}: not found\n`])
        code = 1
        continue
      }
      pieces.push([false, `${names.length > 1 ? `${name}\t${file.path}` : file.path}\n`])
    } else if (name.includes('/') || !searchesPath(name, session, registry)) {
      continue
    } else {
      table.delete(name)
      const found = await searchPath(
        name,
        session,
        registry,
        stat,
        links,
        visibleEnv(session).PATH ?? null,
      )
      const first = found[0]
      if (first?.executable === true) {
        table.set(name, { path: first.path, hits: 0, pastDot: first.pastDot })
      } else if (first === undefined && onMachine !== null && (await onMachine(name))) {
        continue
      } else {
        pieces.push([true, `${voice} ${name}: not found\n`])
        code = 1
      }
    }
  }
  return written('hash', pieces, code)
}

/** The `hash` arm. */
export async function hashBuiltin(call: BuiltinCall): Promise<RedirectResult> {
  const session = call.context.session
  const links = call.namespace.sessionLinks(session)
  const kind = PROGRAM_LOOKUPS.get('command')?.get('-v')
  if (kind === undefined) throw new Error('no PROGRAM_LOOKUPS row for command -v')
  const onMachine = async (name: string): Promise<boolean> => {
    const answers = await machineAnswers(
      'command',
      'v',
      [name],
      kind,
      false,
      session,
      call.registry,
      links,
      call.context.frame.routing,
    )
    return answers.get(name)?.found === true
  }
  return handleHash([...call.argv.args], session, call.registry, call.dispatch, links, onMachine)
}
