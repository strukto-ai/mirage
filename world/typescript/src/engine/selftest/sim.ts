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

import type { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { parseConfig } from '../config.ts'
import { schemaBeside } from '../fixture.ts'
import { route } from '../route.ts'
import type { Ctx, Route } from '../route.ts'
import { all, count, create, first, insert, remove, update } from '../sql.ts'
import type { Sim } from '../base.ts'
import type { JsonValue, Reply } from '../types.ts'

// The fixtures every engine selftest reads: this folder's own.
export const FIXTURES = fileURLToPath(new URL('./fixtures', import.meta.url))

const config = parseConfig({
  service: 'selftest',
  schema: schemaBeside(import.meta.url),
  tenantKind: 'pk-column',
  mintSharing: 'global',
  mintFormat: '{kind}_new_{n}',
})

interface CardRow {
  tenant: string
  id: string
  boardId: string
  title: string
  seq: number
  createdAt: string | null
}

function cardJson(row: CardRow): JsonValue {
  return { id: row.id, title: row.title, seq: row.seq, createdAt: row.createdAt }
}

interface BoardWithOwner {
  id: string
  name: string
  seq: number
  ownerId: string | null
  ownerName: string | null
}

function listBoards(ctx: Ctx): Reply {
  const rows = all<BoardWithOwner>(
    ctx.sql,
    'SELECT b.id, b.name, b.seq, o.id AS ownerId, o.name AS ownerName FROM Board b ' +
      'LEFT JOIN Owner o ON o.tenant = b.tenant AND o.boardId = b.id ' +
      'WHERE b.tenant = ? ORDER BY b.seq',
    ctx.tenant,
  )
  return {
    status: 200,
    body: {
      boards: rows.map((b) => ({
        id: b.id,
        name: b.name,
        seq: b.seq,
        owner: b.ownerId === null ? null : { id: b.ownerId, name: b.ownerName },
      })),
    },
  }
}

const OF_BOARD = 'tenant = ? AND boardId = ?'

// The ordering trap, both ways. `cards` reads with the explicit seq order the
// seeder stamped; `cardsNaive` is the same rows read with no ORDER BY, which
// is what every sim did before and is the thing the selftest exists to show
// is not fixture order.
function listCards(ctx: Ctx): Reply {
  const board = ctx.params.board ?? ''
  const rows = all<CardRow>(
    ctx.sql,
    `SELECT * FROM Card WHERE ${OF_BOARD} ORDER BY seq`,
    ctx.tenant,
    board,
  )
  return { status: 200, body: { cards: rows.map(cardJson) } }
}

function listCardsNaive(ctx: Ctx): Reply {
  const board = ctx.params.board ?? ''
  if (count(ctx.sql, 'Board', 'tenant = ? AND id = ?', ctx.tenant, board) === 0) {
    return { status: 404, body: { error: 'no_board' } }
  }
  const rows = all<CardRow>(ctx.sql, `SELECT * FROM Card WHERE ${OF_BOARD}`, ctx.tenant, board)
  return { status: 200, body: { cards: rows.map(cardJson) } }
}

function cardOf(ctx: Ctx, id: string): CardRow | null {
  return first<CardRow>(ctx.sql, 'Card', 'tenant = ? AND id = ?', ctx.tenant, id)
}

function getCard(ctx: Ctx): Reply {
  const row = cardOf(ctx, ctx.params.card ?? '')
  if (row === null) return { status: 404, body: { error: 'no_card' } }
  return { status: 200, body: cardJson(row) }
}

function titleOf(body: JsonValue): string {
  const stated = typeof body === 'object' && body !== null && !Array.isArray(body)
  return stated && typeof body.title === 'string' ? body.title : 'untitled'
}

function createCard(ctx: Ctx): Reply {
  const boardId = ctx.params.board ?? ''
  const row = create<CardRow>(ctx.sql, 'Card', {
    tenant: ctx.tenant,
    id: ctx.minter.mint('crd'),
    boardId,
    title: titleOf(ctx.json()),
    seq: count(ctx.sql, 'Card', OF_BOARD, ctx.tenant, boardId),
    createdAt: ctx.clock.nowIso(),
  })
  return { status: 201, body: cardJson(row) }
}

// A retitle done as delete + re-create, which is how several of the live
// sims implement an update. It is also the shortest honest way to show the
// ordering trap: the row keeps its seq, so the ordered read is unchanged,
// while the naive read moves it to the end because that is where SQLite put
// the new row.
function retitleCard(ctx: Ctx): Reply {
  const old = cardOf(ctx, ctx.params.card ?? '')
  if (old === null) return { status: 404, body: { error: 'no_card' } }
  const title = titleOf(ctx.json())
  remove(ctx.sql, 'Card', { tenant: old.tenant, id: old.id })
  const row = create<CardRow>(ctx.sql, 'Card', {
    tenant: old.tenant,
    id: old.id,
    boardId: old.boardId,
    title,
    seq: old.seq,
    createdAt: ctx.clock.nowIso(),
  })
  return { status: 200, body: cardJson(row) }
}

// A write with a deliberate gap between its two mutations, so a read racing it
// has a window wide enough to observe deterministically. `?ms=` makes the
// window an input. The card is created as `phase-1` and updated to `phase-2`,
// so a read that lands in the gap is not merely stale, it is NAMED stale.
async function twoPhaseCard(ctx: Ctx): Promise<Reply> {
  const ms = Number(ctx.query.get('ms') ?? '0')
  const id = ctx.minter.mint('crd')
  const boardId = ctx.params.board ?? ''
  insert(ctx.sql, 'Card', {
    tenant: ctx.tenant,
    id,
    boardId,
    title: 'phase-1',
    seq: count(ctx.sql, 'Card', OF_BOARD, ctx.tenant, boardId),
    createdAt: ctx.clock.nowIso(),
  })
  await new Promise((r) => setTimeout(r, Number.isFinite(ms) ? ms : 0))
  update(ctx.sql, 'Card', { title: 'phase-2' }, { tenant: ctx.tenant, id })
  const row = cardOf(ctx, id)
  if (row === null) throw new Error(`selftest sim: card ${id} vanished between its two writes`)
  return { status: 201, body: cardJson(row) }
}

// What `afterReset` was handed, newest last.
const RESETS: { tenants: string[]; run: string }[] = []
// Which run each database belongs to, so a check can assert the hook was
// handed THIS run's. Keyed by the object, so it holds nothing the pool has let
// go.
const RUN_OF = new WeakMap<DatabaseSync, string>()

export const selftestSim: Sim = {
  config,
  defaultTenants: ['default'],
  // A seed that FAILS, on demand. The failure paths are the ones no ordinary
  // request reaches, and they are where the interesting bugs were: a tenant
  // left marked seeded, and a throwaway build database left open and holding
  // SQLite files. A reserved tenant name is the only way to reach them from
  // the outside, so the selftest sim grows one.
  afterRows: async (sql, tenant, { reset, epoch, counts }): Promise<void> => {
    // A rows call is derived from too: a card that asks for it is stamped, and
    // the count added here stays out of the call's own answer.
    if (!reset) {
      counts.Stamped = update(sql, 'Card', { createdAt: 'derived' }, { tenant, title: 'derive me' })
      // And refused, on demand and after the write above, which is what a
      // rows call has to take back with its own.
      if (count(sql, 'Card', 'tenant = ? AND title = ?', tenant, 'refuse me') > 0) {
        throw new Error('selftest sim: afterRows refused a card')
      }
      return
    }
    if (tenant === 'boom') throw new Error('selftest sim: afterRows refused tenant boom')
    // A seed slow enough to be raced on purpose. The window a request has to
    // slip into is a few milliseconds otherwise, so a test for it would pass
    // by luck rather than by holding the invariant.
    if (tenant === 'slow') await new Promise((ok) => setTimeout(ok, 300))
    // A seed that WRITES the epoch, which is what makes the epoch an input to
    // the seed and therefore part of the seeded-template key. Its own tenant so
    // that no other check sees the extra row; gws is the real case (it stamps a
    // createdTime on every row it seeds through the Drive table).
    if (tenant === 'stamped') {
      insert(sql, 'Card', {
        tenant,
        id: 'crd_epoch',
        boardId: 'brd_1',
        title: epoch ?? 'no-epoch',
        seq: 99,
        createdAt: epoch ?? null,
      })
    }
  },
  // Opted in, because the refusal is opt-in and this is where it is covered.
  // A sim that says nothing here keeps serving unseeded tenants, which is
  // what dropbox and the other lazily-created accounts need.
  // The env switch makes this sim stand in for one that opts OUT, which is a
  // shape that has to be covered separately: without the refusal a request is
  // not held at it, so it reaches the ctx and creates the run itself.
  ...(process.env.SELFTEST_LAZY_TENANTS === '1'
    ? {}
    : {
        unknownTenant: (tenant: string) => ({
          status: 401,
          body: {
            error: 'unknown_tenant',
            message: `selftest sim: no tenant ${tenant}; seed it with /reset`,
          },
        }),
      }),
  // Recorded rather than acted on; gws is the caller that does something.
  afterReset: (sql, tenants): void => {
    RESETS.push({ tenants: [...tenants], run: RUN_OF.get(sql) ?? 'unknown' })
  },
  routes: (): Route[] => [
    route('GET', '/_selftest/resets', (ctx) => {
      RUN_OF.set(ctx.sql, ctx.run)
      return { status: 200, body: RESETS }
    }),
    // Echoes what a HANDLER sees, which is not what the router matched on: the
    // run prefix has to be gone from ctx.url too, because handlers render this
    // pathname into responses and one sim looks rows up by it.
    route('GET', '/whereami', (ctx) => ({
      status: 200,
      body: {
        path: ctx.url.pathname,
        run: ctx.run,
        query: ctx.url.search,
        // What a sim mints for the client to come BACK to. github's Link
        // header is built this way, and a self URL missing the prefix sends
        // the client into the default run for page two.
        self: `${ctx.runPrefix}${ctx.url.pathname}`,
      },
    })),
    route('GET', '/boards', listBoards),
    route('GET', '/boards/:board/cards', listCards),
    route('GET', '/boards/:board/cards-naive', listCardsNaive),
    route('GET', '/cards/:card', getCard),
    route('POST', '/boards/:board/cards', createCard, { write: true }),
    route('PUT', '/cards/:card', retitleCard, { write: true }),
    route('POST', '/boards/:board/two-phase', twoPhaseCard, { write: true }),
    route('GET', '/blob/:bytes', (ctx) => ({
      status: 200,
      body: Buffer.alloc(Math.max(0, Number(ctx.params.bytes ?? '0')), 0x61),
    })),
    route('DELETE', '/noop', () => ({ status: 204 })),
    route('GET', '/boom', () => {
      throw new Error('selftest boom')
    }),
  ],
}
