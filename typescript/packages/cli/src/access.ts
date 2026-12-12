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
import { type DaemonClient, makeClient } from './client.ts'
import { emit, errorMessage, fail, formatTable, handleResponse } from './output.ts'
import { header } from './settings.ts'

/** A member of a terminal's team, and what they run as in it. */
export interface Member {
  user_id: string
  email: string
  name: string | null
  role: string
  full: boolean
  profile: string | null
  given: boolean
}

/** Who in a terminal's team runs as which of its profiles. */
export interface Access {
  profiles: string[]
  default_profile: string | null
  can_manage: boolean
  items: Member[]
}

/**
 * What a member runs as: `admin` (no profile, no limits), a profile, or
 * `none`. One given none runs as the terminal's default, marked so, or has
 * none, but for its creator, an admin then; in a terminal without profiles
 * every member is an admin.
 */
export function accessLabel(member: Member, access: Access, creator: string | null): string {
  if (access.profiles.length === 0 || member.full) return 'admin'
  if (member.given && member.profile !== null) return member.profile
  if (access.default_profile !== null) return `${access.default_profile} (default)`
  return member.user_id === creator ? 'admin' : 'none'
}

function formatAccess(access: Access, creator: string | null): string {
  const table = formatTable(
    ['MEMBER', 'NAME', 'ROLE', 'ACCESS'],
    access.items.map((m) => [m.email, m.name ?? '', m.role, accessLabel(m, access, creator)]),
  )
  const profiles = access.profiles.length > 0 ? access.profiles.join(', ') : '-'
  return `${table}\n\nprofiles: ${profiles}\ndefault: ${access.default_profile ?? 'none'}`
}

/**
 * Exit with a refusal's reason, and who may change access: the terminal's
 * creator and the team's owners and admins, logged in as themselves.
 */
async function refused(r: Response, terminal: string): Promise<never> {
  return fail(
    `error 403: ${errorMessage(await r.text())}\n` +
      `only ${terminal}'s creator and the team's owners and admins change its access, ` +
      'logged in with `mirage login`; an API key cannot',
    2,
  )
}

/**
 * The terminal's access and its creator. A server that holds the terminal
 * but answers no access, as a local daemon does, has no per-member access.
 */
async function accessOf(
  c: DaemonClient,
  terminal: string,
): Promise<{ access: Access; creator: string | null }> {
  const route = `/v1/workspaces/${encodeURIComponent(terminal)}`
  const [r, found] = await Promise.all([
    c.request('GET', `${route}/access`),
    c.request('GET', route),
  ])
  if (r.status === 403) await refused(r, terminal)
  if (r.status === 404) {
    if (found.ok) fail(`${c.settings.url} has no per-member access`, 2)
    await handleResponse(found)
  }
  if (!r.ok) await handleResponse(r)
  const access = (await r.json()) as Access
  const created = found.ok ? ((await found.json()) as { created_by?: unknown }).created_by : null
  return { access, creator: typeof created === 'string' ? created : null }
}

/** The member of the terminal's team that `member` names, by email or user ID. */
function memberOf(access: Access, member: string, terminal: string): Member {
  const email = member.toLowerCase()
  const found = access.items.find((m) => m.user_id === member || m.email.toLowerCase() === email)
  if (found === undefined) {
    fail(`no member '${member}' in ${terminal}'s team; run \`mirage access list ${terminal}\``, 2)
  }
  return found
}

async function listCmd(terminal: string): Promise<void> {
  const c = makeClient()
  await c.ensureRunning({ allowSpawn: false })
  const { access, creator } = await accessOf(c, terminal)
  emit(access, (a) => formatAccess(a, creator))
}

async function setCmd(
  terminal: string,
  member: string,
  opts: { profile?: string; admin?: boolean },
): Promise<void> {
  if ((opts.profile !== undefined) === (opts.admin === true))
    fail('give --profile NAME or --admin', 2)
  const c = makeClient()
  await c.ensureRunning({ allowSpawn: false })
  const { access } = await accessOf(c, terminal)
  const user = memberOf(access, member, terminal).user_id
  if (opts.profile !== undefined && !access.profiles.includes(opts.profile)) {
    const known = access.profiles.length > 0 ? access.profiles.join(', ') : 'none'
    fail(`${terminal} has no profile '${opts.profile}'; its profiles: ${known}`, 2)
  }
  const body = opts.profile !== undefined ? { profile: opts.profile } : { full: true }
  const r = await c.request(
    'PUT',
    `/v1/workspaces/${encodeURIComponent(terminal)}/access/${encodeURIComponent(user)}`,
    { body: JSON.stringify(body) },
  )
  if (r.status === 403) await refused(r, terminal)
  const given = (await handleResponse(r)) as { profile?: string | null }
  header(`access set in ${terminal}`)
  emit(given, () =>
    typeof given.profile === 'string'
      ? `${member} runs as ${given.profile} in ${terminal}.`
      : `${member} has admin access to ${terminal}.`,
  )
}

async function rmCmd(terminal: string, member: string): Promise<void> {
  const c = makeClient()
  await c.ensureRunning({ allowSpawn: false })
  const { access, creator } = await accessOf(c, terminal)
  const found = memberOf(access, member, terminal)
  const r = await c.request(
    'DELETE',
    `/v1/workspaces/${encodeURIComponent(terminal)}/access/${encodeURIComponent(found.user_id)}`,
  )
  if (r.status === 403) await refused(r, terminal)
  await handleResponse(r)
  header(`access removed in ${terminal}`)
  const now = accessLabel({ ...found, full: false, profile: null, given: false }, access, creator)
  emit({ user_id: found.user_id }, () => {
    if (now === 'none') return `${member} has no access to ${terminal} now.`
    if (now === 'admin') return `${member} has admin access to ${terminal} now.`
    return `${member} runs as ${now} in ${terminal} now.`
  })
}

/**
 * `mirage access`: who in a hosted terminal's team runs as which of its
 * profiles. Each member runs as the profile given them, as an admin with no
 * limits, or as the terminal's default when given none.
 */
export function app(program: Command): Command {
  const access = program
    .command('access')
    .description("Which of a hosted terminal's profiles each member of its team runs as.")

  access
    .command('list')
    .argument('<terminal>', 'The terminal')
    .description('List each member of the team and what they run as.')
    .action(listCmd)

  access
    .command('set')
    .argument('<terminal>', 'The terminal')
    .argument('<member>', "The member's email or user ID")
    .option('--profile <name>', 'Run as this profile')
    .option('--admin', 'Give admin access: no profile, no limits')
    .description('Give a member a profile, or admin access.')
    .action(setCmd)

  access
    .command('rm')
    .argument('<terminal>', 'The terminal')
    .argument('<member>', "The member's email or user ID")
    .description("Take back a member's own access; they run as the default again.")
    .action(rmCmd)
  return access
}
