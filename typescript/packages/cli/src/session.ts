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

import type { Command } from 'commander'
import { makeClient } from './client.ts'
import { emit, fail, handleList, handleResponse } from './output.ts'
import { resolveWorkspace, WORKSPACE, SESSION } from './settings.ts'
import { loadProfileArgument } from './workspace.ts'

const MODES = new Set(['read', 'write', 'exec', 'r', 'rw', 'rwx'])

/**
 * Parse `-m` values like `/data:read` into a modes mapping. Modes are
 * the words ('read', 'write', 'exec') or their cumulative filesystem
 * aliases ('r', 'rw', 'rwx'). A bare prefix (no mode suffix) keeps
 * the mount's own configured mode. The mode is taken from the last
 * `:` so mount prefixes that contain colons still parse.
 */
export function parseMountModes(mounts: string[]): Record<string, string> {
  const modes: Record<string, string> = {}
  for (const item of mounts) {
    const idx = item.lastIndexOf(':')
    const mode = idx >= 0 ? item.slice(idx + 1) : ''
    if (idx >= 0 && MODES.has(mode)) {
      modes[item.slice(0, idx)] = mode
    } else {
      modes[item] = 'exec'
    }
  }
  return modes
}

interface CreateCmdOptions {
  workspace?: string
  session?: string
  mount?: string[]
  profile?: string
}

interface UpdateCmdOptions extends ActionCmdOptions {
  profile?: string
  profileFile?: string
  defaultProfile?: boolean
}

interface ActionCmdOptions {
  workspace?: string
  session: string
}

const MOUNT = [
  '-m, --mount <prefix>',
  "narrow a mount's mode for this session: '/data:read' (alias '/data:r'), " +
    "'/scratch:rw', '/bin:rwx', or a bare '/data' to keep the mount's own " +
    'mode; repeatable. This narrows only: a mount you do not name keeps its ' +
    'own mode, and keeping a session away from one is a hide in its profile',
] as const

const CREATE_PROFILE = [
  '-p, --profile <name>',
  "the profile this session runs under, by name from the workspace's profiles; " +
    'omit it to take the workspace default',
] as const

const collect = (value: string, prev: string[]): string[] => prev.concat([value])

function sessionPath(wsId: string, sessionId?: string): string {
  const base = `/v1/workspaces/${encodeURIComponent(wsId)}/sessions`
  return sessionId === undefined ? base : `${base}/${encodeURIComponent(sessionId)}`
}

async function send(method: string, path: string, body?: unknown): Promise<void> {
  const c = makeClient()
  await c.ensureRunning({ allowSpawn: false })
  const init = body === undefined ? undefined : { body: JSON.stringify(body) }
  emit(await handleResponse(await c.request(method, path, init)))
}

const ACTIONS = [
  ['delete', 'Close a session.', 'DELETE', ''],
  ['cancel', "Cancel the session's running and queued commands.", 'POST', '/cancel'],
  ['kill', "Kill the session's background jobs; the session stays open.", 'POST', '/kill'],
] as const

/** `mirage workspace session …`, taking the workspace and session as `-w` and `-s`. */
export function app(parent: Command): Command {
  const sess = parent.command('session').description('Manage workspace sessions.')

  sess
    .command('create')
    .description('Add a session to the workspace.')
    .option(...WORKSPACE)
    .option('-s, --session <id>', 'Explicit session id')
    .option(...MOUNT, collect, [] as string[])
    .option(...CREATE_PROFILE)
    .action(createCmd)

  sess
    .command('list')
    .description("List the workspace's sessions.")
    .option(...WORKSPACE)
    .action(listCmd)

  for (const [name, description, method, suffix] of ACTIONS) {
    sess
      .command(name)
      .description(description)
      .option(...WORKSPACE)
      .requiredOption(...SESSION)
      .action(actionCmd.bind(undefined, method, suffix))
  }

  sess
    .command('update')
    .description("Replace the session's profile; its cwd, env and history stay.")
    .option(...WORKSPACE)
    .requiredOption(...SESSION)
    .option('-p, --profile <name>', "Replace the live session's profile.")
    .option('--profile-file <file>', 'Replace it with this YAML/JSON profile document.')
    .option('--default-profile', 'Use the workspace default profile.')
    .action(updateCmd)
  return sess
}

async function actionCmd(method: string, suffix: string, opts: ActionCmdOptions): Promise<void> {
  const path = sessionPath(resolveWorkspace(opts.workspace), opts.session)
  await send(method, path + suffix)
}

async function createCmd(opts: CreateCmdOptions): Promise<void> {
  const wsId = resolveWorkspace(opts.workspace)
  const body: Record<string, unknown> = {}
  if (opts.session !== undefined) body.session_id = opts.session
  if (opts.mount !== undefined && opts.mount.length > 0) {
    body.mounts = parseMountModes(opts.mount)
  }
  if (opts.profile !== undefined) body.profile = opts.profile
  await send('POST', sessionPath(wsId), body)
}

async function updateCmd(opts: UpdateCmdOptions): Promise<void> {
  const wsId = resolveWorkspace(opts.workspace)
  const chosen = [
    opts.profile !== undefined,
    opts.profileFile !== undefined,
    opts.defaultProfile === true,
  ].filter(Boolean).length
  if (chosen !== 1) fail('choose --profile, --profile-file or --default-profile', 2)
  const profile =
    opts.profileFile !== undefined
      ? await loadProfileArgument(opts.profileFile)
      : (opts.profile ?? null)
  await send('PATCH', sessionPath(wsId, opts.session), { profile })
}

async function listCmd(opts: { workspace?: string }): Promise<void> {
  const wsId = resolveWorkspace(opts.workspace)
  const c = makeClient()
  await c.ensureRunning({ allowSpawn: false })
  emit(await handleList(await c.request('GET', sessionPath(wsId))))
}
