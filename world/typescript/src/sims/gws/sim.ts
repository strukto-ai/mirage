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

import { parseConfig, route as engineRoute, schemaBeside } from '../../engine/index.ts'
import type { Ctx, Sim, SimConfig, Route } from '../../engine/index.ts'
import { calendarRoutes } from './calendar/routes.ts'
import { docsRoutes } from './docs/routes.ts'
import { driveRoutes } from './drive/routes.ts'
import { formsRoutes } from './forms/routes.ts'
import { peopleRoutes } from './people/routes.ts'
import { gmailRoutes } from './gmail/routes.ts'
import { sheetsRoutes } from './sheets/routes.ts'
import { slidesRoutes } from './slides/routes.ts'
import { applyExtras } from './seed.ts'
import { dropTenants, prepareRows } from './store/cache.ts'
import { loadState, refuseUnreadable } from './store/load.ts'
import { saveState } from './store/save.ts'
import { googleError, header, noRoute, ok, unauthenticated } from './wire/reply.ts'
import { route } from './wire/route.ts'
import type { RouteOpts } from './wire/route.ts'
import { refreshToken, refreshTokenReadsBody } from './wire/token.ts'

export const GWS_DEFAULT_PORT = 19999

// `tenantKind: 'pk-column'` is what buys the two things a run-only sim cannot
// have: a /reset SCOPED to the tenants it names, so two hosts sharing one
// server stop deleting each other's world, and a fresh run served by COPYING an
// already-seeded template rather than reseeding from scratch.
//
// A plain credential selects the default tenant. The engine's opt-in
// runTokenPattern can carry a separate run and tenant in the refresh token;
// /token preserves that credential for the subsequent bearer requests.
//
// The config sets no `mintSharing`: gws mints through its own persisted Counter
// rows, because the engine's Minter lives in memory and would restart at zero
// inside a template copy whose rows already used the ids.
export const gwsConfig: SimConfig = parseConfig({
  service: 'gws',
  schema: schemaBeside(import.meta.url),
  defaultPort: GWS_DEFAULT_PORT,
  tenantKind: 'pk-column',
})

// A path no route matched, answered in google's error envelope rather than the
// engine's. The engine's own `unrouted` is one shape across every sim, which is what
// a caller diffing two of them wants; here it would be the SECOND shape gws
// gives for the same condition, because a path that matches a route whose
// in-segment verb suffix is not one gws serves is already answered by
// `unknownRoute` from inside the handler. One sim, one 404.
//
// It is a route rather than a hook because the engine has no hook, and it is
// declared LAST so every real route wins. The stderr line is the engine's own,
// written here because reaching this route means the engine's `unrouted` -- which
// is what normally writes it, and what CI greps for -- was never called.
function catchAllRoutes(): Route[] {
  const REST: RouteOpts = { classes: { rest: 'rest' } }
  return ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((method) =>
    route(method, '/:rest', (ctx) => noRoute(method, ctx.url.pathname), REST),
  )
}

// The fixture's credential. It is a bearer as it is, and outside credential
// routing it is the one refresh token /token exchanges.
const FIXTURE_TOKEN = 'gws-integ-token'

function credentialKey(ctx: Ctx, token: string): string {
  return JSON.stringify([ctx.run, ctx.tenant, token])
}

// The sim OAuth exchange every google client makes before its first call.
// Google exchanges only a refresh token it issued, and so does this: the
// fixture credential, or under credential routing a credential that names its
// own run. Anything else is `invalid_grant`. Exchanging whatever arrived made
// the check on every other route a formality, since a caller that was never
// given a token could mint one here and read the fixture's data with it.
function tokenRoutes(issued: Set<string>, runTokenPattern: string): Route[] {
  const routed = runTokenPattern === '' ? null : new RegExp(runTokenPattern)
  return [
    engineRoute('POST', '/token', (ctx) => {
      const token = refreshToken(ctx.headers, ctx.url, ctx.body)
      if (token === undefined || token.trim() === '') {
        return { status: 400, body: { error: 'invalid_request' } }
      }
      if (token !== FIXTURE_TOKEN && routed?.exec(token)?.groups?.run === undefined) {
        return { status: 400, body: { error: 'invalid_grant', error_description: 'Bad Request' } }
      }
      issued.add(credentialKey(ctx, token))
      return ok({
        access_token: token,
        expires_in: 3600,
        token_type: 'Bearer',
      })
    }),
  ]
}

// What this sim does NOT model, kept with the route list because a caller
// reading a 404 needs it: every line below is a deliberate simplification, not
// a bug to report against mirage.
//
// Simplified, all deterministic so both language runners see byte-identical
// responses:
//   - ids and timestamps are counters over a fixed clock, not random
//   - `fields` masks are read by Drive, Docs, Sheets and Calendar, and ignored
//     elsewhere
//   - an edit shows at once, where live Drive took seconds to show one
//   - sheets formulas support literals, A1 cell/range references, + - * / ^ %
//     & and comparisons, SUM/AVERAGE/MIN/MAX/COUNT/ROUND/IF; other syntax
//     reports an explicit error. Array formulas are not modeled.
//   - text typed into a sheet is read as in en_US, the locale of every one
//     here. A cell a world seeds reads only as a plain number, a boolean,
//     a formula or text
//   - files.list paginates on pageSize/pageToken; the token is the next
//     item's index, so pages are stable for a fixed query
//   - a file open to a domain, or to anyone, is found by all its searches, as
//     `allowFileDiscovery` lets it be; and everyone's My Drive has every top
//     folder they may see
//   - a mail sent with a key naming a person reaches each recipient the world
//     holds a mailbox for. Another address bounces only where the world holds
//     others of that domain, gmail.com aside; no mail is marked important,
//     filtered or sorted by its content
//   - a thread id the mailbox lacks answers 404 however it is spelled. Gmail
//     answers 400 to one that is not hexadecimal, but a world names its own
//   - a key naming no person sends mail that reaches no one
//   - Gmail search matches whole words, not their stems, and knows no AROUND,
//     size or list operators
//   - a mail sent adds nobody to Other contacts, and the directory is open to
//     every asker, whatever their domain
//   - another person's Other contacts and account profile are missing, as their
//     contacts are on live Google; live, neither of the two was tried
//   - a guess, not tried on live Google: somebody no row describes has a people/me
//     of their address and name
//   - an event repeats daily, weekly, monthly or yearly, as in Calendar, and
//     BYHOUR, BYMINUTE and BYSECOND change nothing
//   - an instance its series no longer has is there again, as the series has it,
//     once the series' rule reaches it again
//   - Calendar makes a Meet conference at once; a calendar list or settings sync
//     token is dead once anything in the list changed
//   - an event reaches the calendar and mailbox of a guest the world holds, and
//     nobody else's. A world may seed an organizer's event without its guests'
//     copies, and a write to it then makes one only for a guest it adds. An
//     import reaches nobody, and a move mails nobody
//   - Calendar's mail has no HTML and no text/calendar part: the invitation is
//     the attached `invite.ics`, which names a zone and does not define it. A
//     guest of one instance alone is not mailed about a write to its series, and
//     nobody is reminded of anything
//   - guesses about calendars, not tried on live Calendar: what a sharing rule
//     for a domain or for everybody gives (here access, and no entry in a list),
//     and the refusal to delete a person's own calendar
//   - guesses about events, not tried either: guests' copies of an event on a
//     calendar that is cleared (here cancelled, as when it is deleted), an answer
//     to a series where another guest answered one instance, and one who declined
//     named again without an answer (here asked again)
//   - guesses about Calendar's mail: whose name an answer has that somebody else
//     gave for the guest, "Tentatively Accepted" and its text, and the zone where
//     neither the reader's calendar nor the writer's is in UTC (the reader's)
//   - the mail about a series names its first day, where Calendar's names the rule
//     ("Weekly from 11pm to 12am on Tuesday, Thursday 4 times")
//   - live, a guest gets their copy some seconds after the invitation, here at once
//   - of one person's two events of one id, on two of their calendars, a guest has
//     the first, where live Calendar gives them the last
//   - a guest who adds others to their copy adds nobody, whatever
//     `guestsCanInviteOthers` says, and an event's `source` is on no guest's copy
//     but on every other reading of it
//   - a sync does not say that a day a guest had changed is gone, where its
//     series moved onto their calendar
//   - a deleted calendar is gone at once, where live Calendar could still read
//     one just deleted and refused a second deletion as a 400
//   - a rule sent to one instance of a series is left out, a calendar has no
//     event labels, and an event's reminders stay in the order they were sent,
//     where Calendar has an order of its own
//   - Calendar does not read `originalStart` of instances, the colors of
//     `colorRgbFormat`, If-Match, If-None-Match, an event's label or
//     `privateCopy`, `showOwnOrganizationOnly`, or free/busy's
//     `groupExpansionMax` and `calendarExpansionMax`
//
// Known-absent surface, listed so a 404 here reads as "not built yet" rather
// than "mirage sent the wrong request":
//   - Gmail beyond labels list/get/create/patch/update/delete, the profile,
//     history.list, threads list/get/modify/trash/untrash, messages
//     list/get/insert/send/trash/untrash/modify/batchModify/delete and drafts
//     list/get/create/update/delete/send
//   - spreadsheets.getByDataFilter; the Sheets requests `UNMODELED` lists
//     (copyPaste, mergeCells, charts, ...) are refused as unsupported
//   - Docs requests that need document structure beyond a text body
//     (insertTable, insertInlineImage, updateParagraphStyle, bullets) and
//     replaceAllText's searchByRegex; each is refused by name. A document has no
//     headings or bookmarks to link to
//   - Drive makes a document only of text, and refuses the Markdown, HTML and Office
//     files, and the CSV for a sheet, that live Drive converts
//   - an export shows no text style, and a document made of an uploaded text does
//     not spell out the default style of each stretch, as live Docs does
//   - a document exports as text, Markdown and PDF, not as HTML or an Office file,
//     and lists no revisions
//   - documents.get answers no `documentStyle` or `namedStyles`, and a target
//     revision merges nothing: the batch applies to the latest text
//   - Slides presentations.pages.getThumbnail, and the shape/table/image
//     geometry requests
//   - Page has no pageType
//   - Calendar events.quickAdd, the watch calls, and sharing with a group's members
//   - People sync tokens, photos, batch writes and domain contacts; a search
//     needs no warmup request
//
// Faithful behaviours that matter to the backends, so they are not
// simplifications to "fix": Drive allows duplicate sibling names, folder
// deletes are recursive, creating a file with a google-apps MIME type
// auto-creates the linked Docs/Sheets/Slides resource (and vice versa), every
// content write of a file that is no Google document records a revision that
// /revisions can list and serve, Gmail
// messages.insert honors internalDateSource=dateHeader, messages.trash swaps
// INBOX for TRASH, Sheets keeps a declared grid per tab beside the sparse cell
// map so an insert or append grows rowCount, object ids are unique across a
// whole presentation so duplicating a slide re-keys its elements, and
// replaceAllText is case-INSENSITIVE unless matchCase is set, in both Docs and
// Slides, and in Docs accent-insensitive even then.
//
// One list: the API-prefixed surfaces first, then Drive, then the editors.
// Order only matters inside a surface, and each module states its own.
export function gwsRoutes(runTokenPattern = gwsConfig.runTokenPattern): Route[] {
  // The fixed fixture token and tokens exchanged on this server are the sim's
  // credentials. Tenant selectors choose data; they never authorize a request.
  // Each routes() call belongs to one runtime, with exchanges scoped by run
  // and tenant so a token issued in one world cannot open another. The routes
  // cannot see the runtime's config, so a caller that starts the sim with a
  // run-token pattern of its own passes the same pattern here.
  const issued = new Set<string>()
  const apiRoutes = [
    ...gmailRoutes(),
    ...calendarRoutes(),
    ...formsRoutes(),
    ...peopleRoutes(),
    ...driveRoutes(),
    ...docsRoutes(),
    ...sheetsRoutes(),
    ...slidesRoutes(),
    ...catchAllRoutes(),
  ]
  return [
    ...tokenRoutes(issued, runTokenPattern),
    ...apiRoutes.map((r): Route => ({
      ...r,
      handler: (ctx) => {
        const auth = header(ctx.headers, 'authorization')
        if (auth === '') {
          return googleError(403, "Method doesn't allow unregistered callers.", 'PERMISSION_DENIED')
        }
        const token = /^Bearer\s+(\S+)$/i.exec(auth)?.[1]
        if (
          token === undefined ||
          (token !== FIXTURE_TOKEN && !issued.has(credentialKey(ctx, token)))
        ) {
          return unauthenticated()
        }
        return r.handler(ctx)
      },
    })),
  ]
}

// The base world is fixture rows; only the two states no API call can produce
// ride /reset, as `extras`. The epoch is written into the Meta row here rather
// than left to the first request, because every row this seed creates is
// stamped with it and a seed that guessed would put the template's timestamps
// an unbounded distance from the run's.
export const gwsSim: Sim = {
  config: gwsConfig,
  routes: gwsRoutes,
  requestToken: refreshToken,
  requestTokenReadsBody: refreshTokenReadsBody,
  afterRows: async (sql, tenant, written) => {
    refuseUnreadable(sql, tenant, written.counts)
    // Rows a rows call wrote leave the cached world stale, as a reset does.
    if (!written.reset) {
      dropTenants(sql, [tenant])
      return
    }
    const { extras, epoch } = written
    const st = await loadState(sql, tenant, epoch === undefined ? undefined : Date.parse(epoch))
    applyExtras(st, extras)
    await saveState(sql, tenant, st)
  },
  // Restore canonical Drive sequences before `/snapshot`, `/clone` or `/_world/rows`.
  beforeSqlRead: prepareRows,
  // The one thing that changes a tenant's rows with no route involved. It
  // runs BESIDE a reset's `afterRows`, which reaches the rows directly and so
  // keeps the seed reading the file it just wrote rather than the world this
  // drops.
  afterReset: dropTenants,
}
