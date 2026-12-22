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

import { RouteError } from '../../../engine/index.ts'
import type { Ctx, Handler, Route, Reply } from '../../../engine/index.ts'
import { refuseAccess } from '../drive/access.ts'
import { refuseMailbox } from '../gmail/access.ts'
import { dropState, flushedRows, installFlushed, withState } from '../store/cache.ts'
import { loadState } from '../store/load.ts'
import { saveState } from '../store/save.ts'
import type { GwsState } from '../store/state.ts'
import { header } from './reply.ts'

// A handler's context: the engine's, with the tenant's world as `db`.
export interface GwsCtx extends Ctx {
  db: GwsState
}

export type GwsHandler = (ctx: GwsCtx) => Promise<Reply> | Reply

// gws's own path compiler, because the engine's differs from the regexes this
// sim is a port of in two ways that are both observable.
//
// 1. The engine compiles `^...\/?$`, so every route also answers with a trailing
//    slash: `GET /drive/v3/files/` returned the whole file list where the old
//    regex (a bare `$`) answered `Unknown route`. A sim that answers a URL
//    the real API does not is a sim that hides a client bug.
// 2. Every engine parameter is `([^/]+)`, where the old sim used two classes on
//    purpose. A resource id was `[^/:]+` so that a path holding an in-segment
//    verb could never be read as an id, and only the segments that really can
//    hold a colon (an A1 range, a `<id>:batchUpdate` target) were wider. A
//    Sheets range was wider still, `(.+)`, because the range is the rest of
//    the path.
//
// So a route names the class per parameter and the default is the engine's.
export type ParamClass = 'id' | 'seg' | 'rest'

const CLASSES: Record<ParamClass, string> = {
  id: '([^/:]+)',
  seg: '([^/]+)',
  rest: '(.+)',
}

const PARAM_RE = /:([A-Za-z_][A-Za-z0-9_]*)/g
const ESCAPE_RE = /[.*+?^${}()|[\]\\]/g

// A key that ends in an address is that person's, in a world several share.
const KEY_HOLDER = /([^\s:]+@[^\s:]+)$/

export interface RouteOpts {
  write?: boolean
  /** Route mutates only Drive file tables (and optional linked editor files). */
  driveFilesOnly?: boolean
  classes?: Record<string, ParamClass>
}

// The store boundary, and the only place it exists. A handler is written
// against GwsState -- the whole tenant world in the shapes the renderers read
// -- and this is what turns one into a stored request: take the world, call,
// and on a write route flush after. Wrapping in `route()` rather than in each
// handler is what keeps the port from touching 38 call sites, and it means a
// route CANNOT forget the flush, because declaring `write: true` is the same
// act as asking for one.
//
// The world comes from `store/cache.ts` and is only read from the rows on a
// miss: SQLite stays the authority for everything that is not a request, but
// between two requests on one run nothing else can have changed the rows.
//
// A read is not flushed, so a handler on a read route must not mutate. That is
// true of every route today, and it is checked rather than trusted. Cached,
// such a mutation would survive in a world that never reaches the file, so a
// mismatch evicts as well as complaining.
function stateful(
  method: string,
  path: string,
  handler: GwsHandler,
  write: boolean,
  driveFilesOnly: boolean,
): Handler {
  return async (ctx: Ctx): Promise<Reply> => {
    const st = await withState(ctx.sql, ctx.tenant, () => loadState(ctx.sql, ctx.tenant))
    // Set beside the handler, which runs to its end before another request's.
    st.viewer = KEY_HOLDER.exec(header(ctx.headers, 'authorization'))?.[1]
    st.clock = ctx.clock.running ? ctx.clock : undefined
    const named = ctx.params.id ?? ctx.params.target ?? ''
    const refused =
      refuseAccess(st, method, path, named, write) ??
      refuseMailbox(st, method, path, ctx.params.userId ?? 'me', ctx.url.pathname)
    if (refused !== null) return refused
    const before = write ? 0 : fingerprint(st)
    try {
      const reply = await handler({ ...ctx, db: st })
      if (write) {
        const rows = await saveState(
          ctx.sql,
          ctx.tenant,
          st,
          flushedRows(ctx.sql, ctx.tenant),
          driveFilesOnly,
        )
        // The rows now say what this world says, so it becomes the cached
        // one and every load still in flight is stale; see `Cached`.
        installFlushed(ctx.sql, ctx.tenant, st, rows)
      } else if (fingerprint(st) !== before) {
        dropState(ctx.sql, ctx.tenant)
        process.stderr.write(
          `gws sim: read route advanced the clock or a mint counter and the ` +
            `advance was dropped; mark it write: true\n`,
        )
      }
      return reply
    } catch (err: unknown) {
      // A handler mutates in place, so a throw leaves a world that is partly
      // applied and was never written. That used to die with the request.
      dropState(ctx.sql, ctx.tenant)
      throw err
    }
  }
}

// Cheap proof that a read route left the world alone.
//
// The clock and the mint counters, because a handler advances them by calling
// `now()` or `nextId()` and the request still answers with the new id -- only
// the NEXT one finds it handed out twice. Every map's size rides along because
// cached, any other mutation survives too. Folded rather than summed so a `+1`
// tick and a `-1` file cannot cancel out; it cannot catch a field edited in
// place, and nothing this cheap can.
function fingerprint(st: GwsState): number {
  let h = st.ticks
  for (const n of st.counters.values()) h = (h * 31 + n) | 0
  for (const size of [
    st.files.size,
    st.drives.size,
    st.docs.size,
    st.sheets.size,
    st.presentations.size,
    ...st.allMailboxes().flatMap((box) => [box.messages.size, box.labels.size]),
    st.calendars.size,
    st.events.size,
    st.forms.size,
    st.people.size,
    st.contactGroups.size,
    st.counters.size,
  ]) {
    h = (h * 31 + size) | 0
  }
  for (const bucket of st.events.values()) h = (h * 31 + bucket.size) | 0
  return h
}

export function route(
  method: string,
  path: string,
  handler: GwsHandler,
  opts: RouteOpts = {},
): Route {
  if (!path.startsWith('/')) throw new RouteError(`route path must start with /: ${path}`)
  const params: string[] = []
  const classes = opts.classes ?? {}
  const body = path.replace(ESCAPE_RE, '\\$&').replace(PARAM_RE, (_all, name: string) => {
    params.push(name)
    return CLASSES[classes[name] ?? 'seg']
  })
  const write = opts.write === true
  const driveFilesOnly = opts.driveFilesOnly === true
  return {
    method: method.toUpperCase(),
    path,
    pattern: new RegExp(`^${body}$`),
    params,
    handler: stateful(method.toUpperCase(), path, handler, write, driveFilesOnly),
    write,
  }
}
