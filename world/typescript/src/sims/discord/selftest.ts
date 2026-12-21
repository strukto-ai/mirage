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

import { deepStrictEqual } from 'node:assert'
import { start } from '../../engine/index.ts'
import type { JsonValue, Started } from '../../engine/index.ts'
import { discordSim } from './sim.ts'

const AUTH = { Authorization: 'Bot selftest-token' }
const GUILD_ID = '100000000000000001'
const OPEN_CH = '200000000000000001'
const HIDDEN_CH = '200000000000000002'
const EMPTY_CH = '200000000000000003'
const FUTURE_CH = '200000000000000004'
const OPEN_MSG_WITH_ATT = '1510972430745600000'
const FUTURE_MSG = '1600000000000000000'

let checks = 0

function check(name: string, ok: boolean, detail = ''): void {
  checks += 1
  const line = `  ${ok ? 'ok  ' : 'FAIL'} ${String(checks).padStart(2, '0')} ${name}`
  process.stdout.write(detail === '' ? `${line}\n` : `${line}  [${detail}]\n`)
  if (!ok) throw new Error(`discord selftest failed: ${name} ${detail}`)
}

async function api(
  base: string,
  method: string,
  path: string,
  body?: JsonValue,
  headersOverride?: Record<string, string>,
): Promise<{ status: number; body: JsonValue | null }> {
  const headers: Record<string, string> = headersOverride ?? { ...AUTH }
  let payload: string | undefined
  if (body !== undefined) {
    headers['content-type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    ...(payload !== undefined ? { body: payload } : {}),
  })
  const text = await response.text()
  return { status: response.status, body: text === '' ? null : (JSON.parse(text) as JsonValue) }
}

async function seedWorld(base: string): Promise<void> {
  const response = await fetch(`${base}/_world/rows`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...AUTH },
    body: JSON.stringify({
      bot_user: [{ id: '900000000000000001', username: 'sim-bot' }],
      guilds: [
        {
          id: GUILD_ID,
          name: 'Sim Guild',
          members: [
            {
              user: { id: '300000000000000001', username: 'alice', bot: false },
              nick: 'al',
              roles: [],
            },
          ],
          messages: {
            [OPEN_CH]: [
              {
                id: OPEN_MSG_WITH_ATT,
                author: '300000000000000001',
                content: 'shared token in general',
                timestamp: '2026-06-01T11:45:00.000000+00:00',
                attachments: [
                  {
                    id: '500000000000000001',
                    filename: 'data.txt',
                    content_type: 'text/plain',
                    body: '0123456789',
                  },
                  {
                    id: '500000000000000002',
                    filename: 'empty.txt',
                    content_type: 'text/plain',
                    body: '',
                  },
                ],
              },
            ],
            [HIDDEN_CH]: [
              {
                id: '1510972430745600001',
                author: '300000000000000001',
                content: 'shared token in secret channel',
                timestamp: '2026-06-01T12:00:00.000000+00:00',
              },
            ],
            [FUTURE_CH]: [
              {
                id: FUTURE_MSG,
                author: '300000000000000001',
                content: 'future message',
                timestamp: '2027-01-01T00:00:00.000000+00:00',
              },
            ],
          },
        },
      ],
      channels: [
        {
          guildId: GUILD_ID,
          id: OPEN_CH,
          name: 'general',
          type: 0,
          topic: 'open',
          position: 0,
        },
        {
          guildId: GUILD_ID,
          id: HIDDEN_CH,
          name: 'ops-secret',
          type: 0,
          topic: 'hidden',
          position: 1,
          botHidden: true,
        },
        {
          guildId: GUILD_ID,
          id: EMPTY_CH,
          name: 'empty',
          type: 0,
          topic: 'no messages yet',
          position: 2,
        },
        {
          guildId: GUILD_ID,
          id: FUTURE_CH,
          name: 'future',
          type: 0,
          topic: 'newer than post base',
          position: 3,
        },
      ],
    }),
  })
  check('seed discord world succeeds', response.status === 200, String(response.status))
  await response.arrayBuffer()
}

async function checkLastMessageId(started: Started): Promise<void> {
  const base = started.endpoint
  const before = (await api(base, 'GET', `/api/v10/channels/${OPEN_CH}`)).body as Record<
    string,
    unknown
  >
  check(
    'initial last_message_id matches seeded message',
    before.last_message_id === OPEN_MSG_WITH_ATT,
    String(before.last_message_id),
  )

  const posted = await api(base, 'POST', `/api/v10/channels/${OPEN_CH}/messages`, {
    content: 'new day post',
  })
  const postedId = String((posted.body as Record<string, unknown>).id)
  check(
    'POST message succeeds',
    posted.status === 200 && BigInt(postedId) > BigInt(OPEN_MSG_WITH_ATT),
  )

  const afterInfo = (await api(base, 'GET', `/api/v10/channels/${OPEN_CH}`)).body as Record<
    string,
    unknown
  >
  const channels = (await api(base, 'GET', `/api/v10/guilds/${GUILD_ID}/channels`)).body as Record<
    string,
    unknown
  >[]
  const listedGeneral = channels.find((c) => c.id === OPEN_CH) ?? {}
  check(
    'POST advances channel last_message_id in channel info and guild channels',
    afterInfo.last_message_id === postedId && listedGeneral.last_message_id === postedId,
    `${String(afterInfo.last_message_id)} vs ${postedId}`,
  )

  // Empty channel: null -> postedId
  const emptyPost = await api(base, 'POST', `/api/v10/channels/${EMPTY_CH}/messages`, {
    content: 'first message',
  })
  const emptyPostId = String((emptyPost.body as Record<string, unknown>).id)
  const emptyInfo = (await api(base, 'GET', `/api/v10/channels/${EMPTY_CH}`)).body as Record<
    string,
    unknown
  >
  check(
    'POST advances empty channel last_message_id from null',
    emptyInfo.last_message_id === emptyPostId,
  )

  // Deleting the newest message leaves last_message_id unchanged (Discord behavior)
  const del = await api(base, 'DELETE', `/api/v10/channels/${EMPTY_CH}/messages/${emptyPostId}`)
  const afterDel = (await api(base, 'GET', `/api/v10/channels/${EMPTY_CH}`)).body as Record<
    string,
    unknown
  >
  check(
    'DELETE keeps last_message_id unchanged',
    del.status === 204 && afterDel.last_message_id === emptyPostId,
  )

  // Channel with a newer snowflake than POST_SNOWFLAKE_BASE does not move backwards
  const futurePost = await api(base, 'POST', `/api/v10/channels/${FUTURE_CH}/messages`, {
    content: 'older snowflake than future seed',
  })
  const futureInfo = (await api(base, 'GET', `/api/v10/channels/${FUTURE_CH}`)).body as Record<
    string,
    unknown
  >
  check(
    'POST never regresses last_message_id backwards',
    futurePost.status === 200 && futureInfo.last_message_id === FUTURE_MSG,
    String(futureInfo.last_message_id),
  )

  // Malformed lastMessageId (e.g. trailing junk digits) is repaired on POST
  const db = started.runtime.pool.sql('default')
  db.prepare('UPDATE DiscordChannel SET lastMessageId = ? WHERE id = ?').run(
    '1600000000000000000junk',
    EMPTY_CH,
  )
  const repairedPost = await api(base, 'POST', `/api/v10/channels/${EMPTY_CH}/messages`, {
    content: 'repairs malformed pointer',
  })
  const repairedId = String((repairedPost.body as Record<string, unknown>).id)
  const repairedInfo = (await api(base, 'GET', `/api/v10/channels/${EMPTY_CH}`)).body as Record<
    string,
    unknown
  >
  check(
    'POST repairs malformed last_message_id',
    repairedPost.status === 200 && repairedInfo.last_message_id === repairedId,
    String(repairedInfo.last_message_id),
  )

  // Unsigned 64-bit boundary: 2^64 - 1 is preserved; 2^64 is malformed and repaired
  const uint64Max = '18446744073709551615'
  const uint64Overflow = '18446744073709551616'
  db.prepare('UPDATE DiscordChannel SET lastMessageId = ? WHERE id = ?').run(uint64Max, EMPTY_CH)
  const maxPost = await api(base, 'POST', `/api/v10/channels/${EMPTY_CH}/messages`, {
    content: 'preserves uint64 max',
  })
  const maxInfo = (await api(base, 'GET', `/api/v10/channels/${EMPTY_CH}`)).body as Record<
    string,
    unknown
  >
  check(
    'POST preserves valid uint64 max last_message_id',
    maxPost.status === 200 && maxInfo.last_message_id === uint64Max,
    String(maxInfo.last_message_id),
  )

  db.prepare('UPDATE DiscordChannel SET lastMessageId = ? WHERE id = ?').run(
    uint64Overflow,
    EMPTY_CH,
  )
  const overflowPost = await api(base, 'POST', `/api/v10/channels/${EMPTY_CH}/messages`, {
    content: 'repairs uint64 overflow',
  })
  const overflowId = String((overflowPost.body as Record<string, unknown>).id)
  const overflowInfo = (await api(base, 'GET', `/api/v10/channels/${EMPTY_CH}`)).body as Record<
    string,
    unknown
  >
  check(
    'POST repairs overflow (> 2^64 - 1) last_message_id',
    overflowPost.status === 200 && overflowInfo.last_message_id === overflowId,
    String(overflowInfo.last_message_id),
  )

  // Transaction rollback: an abort on DiscordChannel update rolls back blobs + message
  const rollbackBase = `${base}/_run/rollback-run`
  await seedWorld(rollbackBase)
  const rbDb = started.runtime.pool.sql('rollback-run')
  rbDb.exec(
    'CREATE TRIGGER abort_channel_update BEFORE UPDATE ON DiscordChannel ' +
      "BEGIN SELECT RAISE(ABORT, 'simulated failure'); END",
  )
  const countBefore = {
    msgs: (rbDb.prepare('SELECT COUNT(*) AS n FROM DiscordMessage').get() as { n: number }).n,
    blobs: (rbDb.prepare('SELECT COUNT(*) AS n FROM DiscordBlob').get() as { n: number }).n,
  }
  const rbForm = new FormData()
  rbForm.set(
    'payload_json',
    new Blob(
      [JSON.stringify({ content: 'must roll back', attachments: [{ id: 0, filename: 'rb.txt' }] })],
      { type: 'application/json' },
    ),
  )
  rbForm.set('files[0]', new Blob(['rollback'], { type: 'text/plain' }), 'rb.txt')
  const rbRes = await fetch(`${rollbackBase}/api/v10/channels/${OPEN_CH}/messages`, {
    method: 'POST',
    headers: AUTH,
    body: rbForm,
  })
  await rbRes.arrayBuffer()
  const countAfter = {
    msgs: (rbDb.prepare('SELECT COUNT(*) AS n FROM DiscordMessage').get() as { n: number }).n,
    blobs: (rbDb.prepare('SELECT COUNT(*) AS n FROM DiscordBlob').get() as { n: number }).n,
  }
  check(
    'failed channel pointer update rolls back message and blob writes atomically',
    rbRes.status === 500 &&
      countAfter.msgs === countBefore.msgs &&
      countAfter.blobs === countBefore.blobs,
    `${String(rbRes.status)} msgs ${String(countBefore.msgs)}->${String(countAfter.msgs)} blobs ${String(countBefore.blobs)}->${String(countAfter.blobs)}`,
  )
}

async function checkSearchAclAndErrorOrder(base: string): Promise<void> {
  // Guild channels listing still includes hidden channel (Discord contract)
  const channels = (await api(base, 'GET', `/api/v10/guilds/${GUILD_ID}/channels`)).body as {
    id: string
  }[]
  check(
    'guild channels still lists botHidden channel',
    channels.some((c) => c.id === HIDDEN_CH),
  )

  // Guild search omits botHidden channel messages
  const guildSearch = (
    await api(base, 'GET', `/api/v10/guilds/${GUILD_ID}/messages/search?content=shared+token`)
  ).body as { total_results: number; messages: { channel_id: string }[][] }
  check(
    'guild search skips botHidden channels',
    guildSearch.total_results === 1 &&
      guildSearch.messages.length === 1 &&
      guildSearch.messages[0]?.[0]?.channel_id === OPEN_CH,
    JSON.stringify(guildSearch.total_results),
  )

  // Explicit channel_id targeting hidden channel also returns 0 hits
  const hiddenSearch = (
    await api(
      base,
      'GET',
      `/api/v10/guilds/${GUILD_ID}/messages/search?content=secret&channel_id=${HIDDEN_CH}`,
    )
  ).body as { total_results: number; messages: unknown[] }
  deepStrictEqual(hiddenSearch, { total_results: 0, messages: [] })
  check('guild search with channel_id on botHidden channel returns empty', true)

  // Error precedence: unknown channel -> 404 (10003); hidden channel -> 403 (50001) even for
  // missing message or invalid body; visible channel + missing message -> 404 (10008).
  for (const [label, method, path, body] of [
    ['GET message on unknown channel', 'GET', '/api/v10/channels/999/messages/1', undefined],
    [
      'PATCH message on unknown channel',
      'PATCH',
      '/api/v10/channels/999/messages/1',
      { content: 'x' },
    ],
    ['DELETE message on unknown channel', 'DELETE', '/api/v10/channels/999/messages/1', undefined],
    ['GET pins on unknown channel', 'GET', '/api/v10/channels/999/messages/pins', undefined],
  ] as const) {
    const res = await api(base, method, path, body)
    check(
      `${label} returns 404 code 10003`,
      res.status === 404 && (res.body as Record<string, unknown>).code === 10003,
      `${String(res.status)} ${JSON.stringify(res.body)}`,
    )
  }

  for (const [label, method, path, body] of [
    [
      'GET missing message on hidden channel',
      'GET',
      `/api/v10/channels/${HIDDEN_CH}/messages/999`,
      undefined,
    ],
    [
      'PATCH missing message on hidden channel',
      'PATCH',
      `/api/v10/channels/${HIDDEN_CH}/messages/999`,
      undefined,
    ],
    [
      'DELETE missing message on hidden channel',
      'DELETE',
      `/api/v10/channels/${HIDDEN_CH}/messages/999`,
      undefined,
    ],
    [
      'PUT reaction on hidden channel',
      'PUT',
      `/api/v10/channels/${HIDDEN_CH}/messages/999/reactions/fire/@me`,
      undefined,
    ],
    [
      'PUT pin on hidden channel',
      'PUT',
      `/api/v10/channels/${HIDDEN_CH}/messages/pins/999`,
      undefined,
    ],
    [
      'GET pins on hidden channel',
      'GET',
      `/api/v10/channels/${HIDDEN_CH}/messages/pins`,
      undefined,
    ],
    [
      'POST thread on hidden channel',
      'POST',
      `/api/v10/channels/${HIDDEN_CH}/threads`,
      { name: 't', type: 11 },
    ],
  ] as const) {
    const res = await api(base, method, path, body)
    check(
      `${label} returns 403 code 50001`,
      res.status === 403 && (res.body as Record<string, unknown>).code === 50001,
      `${String(res.status)} ${JSON.stringify(res.body)}`,
    )
  }

  // Malformed PATCH exercises all 5 precedence levels:
  // 1) no auth -> 401; 2) unknown channel -> 404 (10003); 3) hidden channel -> 403 (50001);
  // 4) missing message -> 404 (10008); 5) existing message + empty body -> 500.
  const unauthPatch = await api(base, 'PATCH', '/api/v10/channels/999/messages/999', undefined, {})
  check('unauthenticated malformed PATCH returns 401', unauthPatch.status === 401)
  const missingChanPatch = await api(base, 'PATCH', '/api/v10/channels/999/messages/999')
  check(
    'malformed PATCH on unknown channel returns 404 code 10003',
    missingChanPatch.status === 404 &&
      (missingChanPatch.body as Record<string, unknown>).code === 10003,
  )
  const missingMsgPatch = await api(base, 'PATCH', `/api/v10/channels/${OPEN_CH}/messages/999`)
  check(
    'malformed PATCH on visible channel missing message returns 404 code 10008',
    missingMsgPatch.status === 404 &&
      (missingMsgPatch.body as Record<string, unknown>).code === 10008,
  )
  const badBodyPatch = await api(
    base,
    'PATCH',
    `/api/v10/channels/${OPEN_CH}/messages/${OPEN_MSG_WITH_ATT}`,
  )
  check(
    'malformed PATCH on existing message reaches body validation (500)',
    badBodyPatch.status === 500,
    String(badBodyPatch.status),
  )

  const missingOnOpen = await api(base, 'GET', `/api/v10/channels/${OPEN_CH}/messages/999`)
  check(
    'GET missing message on visible channel returns 404 code 10008',
    missingOnOpen.status === 404 && (missingOnOpen.body as Record<string, unknown>).code === 10008,
  )
}

function attachmentUrlsOf(msg: JsonValue | null): { url: string; proxyUrl: string } {
  const rec = msg as { attachments?: { url?: string; proxy_url?: string }[] } | null
  return {
    url: rec?.attachments?.[0]?.url ?? '',
    proxyUrl: rec?.attachments?.[0]?.proxy_url ?? '',
  }
}

async function checkAttachmentResolutionAndRanges(endpoint: string): Promise<void> {
  // Use a non-default run so we also verify run query propagation in resolved CDN URLs.
  const runBase = `${endpoint}/_run/selftest-run`
  await seedWorld(runBase)

  // Pin the message with attachments
  const pinPut = await api(
    runBase,
    'PUT',
    `/api/v10/channels/${OPEN_CH}/messages/pins/${OPEN_MSG_WITH_ATT}`,
  )
  check('pin message succeeds', pinPut.status === 204, String(pinPut.status))

  const edited = (
    await api(runBase, 'PATCH', `/api/v10/channels/${OPEN_CH}/messages/${OPEN_MSG_WITH_ATT}`, {
      content: 'edited literal {base} with attachments',
    })
  ).body
  const history = (await api(runBase, 'GET', `/api/v10/channels/${OPEN_CH}/messages`))
    .body as JsonValue[]
  const single = (
    await api(runBase, 'GET', `/api/v10/channels/${OPEN_CH}/messages/${OPEN_MSG_WITH_ATT}`)
  ).body
  const pins = (await api(runBase, 'GET', `/api/v10/channels/${OPEN_CH}/messages/pins`)).body as {
    items: { message: JsonValue }[]
  }
  const searched = (
    await api(
      runBase,
      'GET',
      `/api/v10/guilds/${GUILD_ID}/messages/search?content=literal+%7Bbase%7D`,
    )
  ).body as { messages: JsonValue[][] }

  const views = {
    history: history[0] ?? null,
    single,
    edited,
    pin: pins.items[0]?.message ?? null,
    search: searched.messages[0]?.[0] ?? null,
  }
  for (const [label, msg] of Object.entries(views)) {
    const { url, proxyUrl } = attachmentUrlsOf(msg)
    const content = (msg as { content?: string } | null)?.content ?? ''
    check(
      `${label} resolves attachment url/proxy_url and preserves literal {base} in content`,
      url.startsWith(`${endpoint}/attachments/500000000000000001/data.txt`) &&
        proxyUrl === url &&
        !url.includes('{base}') &&
        url.includes('_run=selftest-run') &&
        content === 'edited literal {base} with attachments',
      `${url} | ${content}`,
    )
  }

  // Fetch the resolved URL directly and verify CDN range semantics
  const dataUrl = attachmentUrlsOf(single).url
  const emptyUrl = (single as { attachments: { url: string }[] }).attachments[1]?.url ?? ''

  const whole = await fetch(dataUrl)
  check(
    'CDN full GET returns 200 with full bytes',
    whole.status === 200 && (await whole.text()) === '0123456789',
  )

  const prefix = await fetch(dataUrl, { headers: { Range: 'bytes=0-3' } })
  check(
    'CDN prefix range returns 206 with Content-Range',
    prefix.status === 206 &&
      prefix.headers.get('content-range') === 'bytes 0-3/10' &&
      (await prefix.text()) === '0123',
  )

  const middle = await fetch(dataUrl, { headers: { Range: 'bytes=4-6' } })
  check(
    'CDN middle range returns 206',
    middle.status === 206 &&
      middle.headers.get('content-range') === 'bytes 4-6/10' &&
      (await middle.text()) === '456',
  )

  const suffix = await fetch(dataUrl, { headers: { Range: 'bytes=-4' } })
  check(
    'CDN suffix range bytes=-4 returns last 4 bytes with 206',
    suffix.status === 206 &&
      suffix.headers.get('content-range') === 'bytes 6-9/10' &&
      (await suffix.text()) === '6789',
    `${String(suffix.status)} ${String(suffix.headers.get('content-range'))}`,
  )

  const hugeSuffix = await fetch(dataUrl, { headers: { Range: 'bytes=-999' } })
  check(
    'CDN oversized suffix clamps to full content',
    hugeSuffix.status === 206 &&
      hugeSuffix.headers.get('content-range') === 'bytes 0-9/10' &&
      (await hugeSuffix.text()) === '0123456789',
  )

  const zeroSuffix = await fetch(dataUrl, { headers: { Range: 'bytes=-0' } })
  check(
    'CDN bytes=-0 returns 416',
    zeroSuffix.status === 416 && zeroSuffix.headers.get('content-range') === 'bytes */10',
  )

  const pastEof = await fetch(dataUrl, { headers: { Range: 'bytes=99-100' } })
  check(
    'CDN out-of-bounds range returns 416',
    pastEof.status === 416 && pastEof.headers.get('content-range') === 'bytes */10',
  )

  const emptySuffix = await fetch(emptyUrl, { headers: { Range: 'bytes=-5' } })
  check(
    'CDN suffix range on empty blob returns 416 bytes */0',
    emptySuffix.status === 416 && emptySuffix.headers.get('content-range') === 'bytes */0',
    `${String(emptySuffix.status)} ${String(emptySuffix.headers.get('content-range'))}`,
  )

  // Multipart upload resolves url/proxy_url and preserves literal {base} in content
  const form = new FormData()
  form.set(
    'payload_json',
    new Blob(
      [
        JSON.stringify({
          content: 'uploaded literal {base}',
          attachments: [{ id: 0, filename: 'up.txt' }],
        }),
      ],
      { type: 'application/json' },
    ),
  )
  form.set('files[0]', new Blob(['hello'], { type: 'text/plain' }), 'up.txt')
  const uploaded = await fetch(`${runBase}/api/v10/channels/${OPEN_CH}/messages`, {
    method: 'POST',
    headers: AUTH,
    body: form,
  })
  const uploadedBody = (await uploaded.json()) as JsonValue
  const { url: uploadedUrl, proxyUrl: uploadedProxyUrl } = attachmentUrlsOf(uploadedBody)
  const uploadedContent = (uploadedBody as { content?: string }).content ?? ''
  const uploadedBytes = await fetch(uploadedUrl)
  check(
    'multipart POST resolves url/proxy_url, preserves {base} content, and CDN serves bytes',
    uploaded.status === 200 &&
      uploadedUrl.startsWith(`${endpoint}/attachments/`) &&
      uploadedProxyUrl === uploadedUrl &&
      !uploadedUrl.includes('{base}') &&
      uploadedUrl.includes('_run=selftest-run') &&
      uploadedContent === 'uploaded literal {base}' &&
      uploadedBytes.status === 200 &&
      (await uploadedBytes.text()) === 'hello',
    `${uploadedUrl} | ${uploadedContent}`,
  )

  const missing = await fetch(`${endpoint}/attachments/999999/missing.txt?_run=selftest-run`)
  check(
    'CDN missing attachment returns bare 404 without content-type',
    missing.status === 404 && missing.headers.get('content-type') === null,
  )
}

async function main(): Promise<void> {
  const started = await start(discordSim, {})
  try {
    await seedWorld(started.endpoint)
    await checkLastMessageId(started)
    await checkSearchAclAndErrorOrder(started.endpoint)
    await checkAttachmentResolutionAndRanges(started.endpoint)
    process.stdout.write(`discord selftest: ${String(checks)} checks passed\n`)
  } finally {
    await started.close()
  }
}

await main()
