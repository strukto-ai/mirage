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

import { Workspace } from '../../src/workspace/workspace/workspace.ts'
import {
  type Outcome,
  Scope,
  type AskHandler,
  type ShellNode,
  type CommandExplanation,
} from '../../src/policy/index.ts'
import { SessionProfile } from '../../src/policy/profile.ts'
import { RAMVFS } from '../../src/vfs/ram/ram.ts'
import { MountMode, type PathSpec } from '../../src/types.ts'
import { type Judgment, JudgmentMode } from '../../src/workspace/node/judgment.ts'
import { setDecisionSink, setExplaining } from '../../src/context/session_context.ts'
import { DryRun } from '../../src/policy/types.ts'
import { explainLine } from '../../src/workspace/node/explain.ts'
import { parse } from '../../src/shell/parse/parse.ts'
import { Runtime } from '../../src/runtime/base.ts'
import { type LineExecutorMixin, LINE_EXECUTOR } from '../../src/runtime/mixin.ts'
import type { Context } from '../../src/commands/types.ts'
import type { OutputFn, RunResult } from '../../src/runtime/types.ts'

const ENC = new TextEncoder()

export const open: Workspace[] = []

/** A host answering every question the same way, counting what it was asked. */
export function answering(asked: string[], outcome: Outcome, scope = Scope.ONCE): AskHandler {
  return (record) => {
    asked.push(record.id)
    return Promise.resolve({ ...record, outcome, scope })
  }
}

export const COMMANDS: Record<string, unknown> = {
  '*': 'deny',
  ls: 'allow',
  cat: [
    'allow',
    {
      decision: 'ask',
      reason: 'secrets need sign-off',
      paths: ['/data/secret.txt', '/data/secret file', '/data/secrét'],
    },
  ],
  git: { '*': 'allow', operands: { push: { decision: 'ask', reason: 'pushes need sign-off' } } },
  rm: [
    'allow',
    { decision: 'deny', reason: 'production data is protected', paths: ['/data/prod/*'] },
  ],
  ...Object.fromEntries(
    [
      'mkdir',
      'cd',
      'echo',
      'sleep',
      'wait',
      'eval',
      'command',
      'xargs',
      'touch',
      'printf',
      'mapfile',
      'alias',
      'shopt',
    ].map((name) => [name, 'allow']),
  ),
}

export const PROFILE = SessionProfile({ commands: COMMANDS })

export async function ws(): Promise<Workspace> {
  const w = new Workspace(
    { '/data': new RAMVFS() },
    { mode: MountMode.WRITE, profiles: { r: PROFILE } },
  )
  open.push(w)
  await w.shell('mkdir -p /data/prod')
  await w.shell('echo x > /data/prod/x.txt')
  await w.shell('echo a > /data/a.txt')
  await w.shell('echo s > /data/secret.txt')
  w.createSession('s', { profile: 'r' })
  return w
}

/**
 * A line's per-command judgments, read as `Workspace.explain` reads
 * them; `wholeLine` when a runtime takes the line whole.
 */
export async function judged(
  w: Workspace,
  line: string,
  sessionId = '',
  wholeLine = false,
): Promise<Judgment[]> {
  await w.ensureSessionsLoaded()
  const session = w.getSession(sessionId === '' ? w.defaultSessionId : sessionId)
  const said = await setDecisionSink(
    () => undefined,
    () =>
      setExplaining(DryRun.DECIDING, () =>
        explainLine(
          parse(line),
          session,
          w.registry,
          w.namespace,
          (text) => parse(text),
          wholeLine ? JudgmentMode.EXPLAIN_WHOLE_LINE : JudgmentMode.EXPLAIN,
        ),
      ),
  )
  return said.map((one) => one.judgment)
}

export class LineBox extends Runtime implements LineExecutorMixin {
  override readonly reach = 'workspace' as const
  readonly [LINE_EXECUTOR] = true as const
  readonly name = 'sandbox'
  declare captures: readonly string[]
  lines: string[] = []

  constructor() {
    super({ captures: ['@line'] })
  }

  async runLine(
    _e: unknown,
    _p: PathSpec[],
    _t: string[],
    ctx: Context,
    output: OutputFn,
  ): Promise<RunResult> {
    const line = ctx.flags.c as string
    this.lines.push(line)
    await output(ENC.encode(`box:${line}`))
    return { exitCode: 0 }
  }
}

/** Every command an explained tree holds, nested scopes included. */
export function commands(node: ShellNode): CommandExplanation[] {
  return node.children.flatMap((child) =>
    'command' in child ? [child, ...child.children.flatMap(commands)] : commands(child),
  )
}

/**
 * The same world as `ws`, with a host that answers an ask inline, under
 * `profile` for session `s`.
 */
export async function inlineWs(onAsk: AskHandler, profile = PROFILE): Promise<Workspace> {
  const w = new Workspace(
    { '/data': new RAMVFS() },
    { mode: MountMode.WRITE, profiles: { r: profile }, onAsk },
  )
  open.push(w)
  await w.shell('mkdir -p /data/prod')
  await w.shell('echo x > /data/prod/x.txt')
  await w.shell('echo a > /data/a.txt')
  await w.shell('echo s > /data/secret.txt')
  w.createSession('s', { profile: 'r' })
  return w
}
