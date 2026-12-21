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

import assert from 'node:assert/strict'
import { request } from 'node:http'
import { createConnection } from 'node:net'
import { FAULTS_PATH } from '../fault.ts'
import { HOLDS_PATH } from '../hold.ts'
import { REQUESTS_PATH } from '../request.ts'
import type { RequestReport, RequestsResponse } from '../request.ts'
import { start } from '../serve.ts'
import { FIXTURES, selftestSim } from './sim.ts'

const CARDS = {
  method: 'GET',
  route: '/boards/:board/cards',
  path: '/boards/brd_1/cards',
  query: '',
  headers: {},
  body: null,
}
const BOARDS = {
  method: 'GET',
  route: '/boards',
  path: '/boards',
  query: '',
  headers: {},
  body: null,
}
const NEW_CARD = {
  method: 'POST',
  route: '/boards/:board/cards',
  path: '/boards/brd_1/cards',
  query: '',
  headers: {},
  body: { title: 'slow' },
}

function baseOf(
  r: RequestReport,
): Pick<RequestReport, 'method' | 'route' | 'path' | 'query' | 'headers' | 'body'> {
  return {
    method: r.method,
    route: r.route,
    path: r.path,
    query: r.query,
    headers: r.headers,
    body: r.body,
  }
}

export async function runRequestTests(): Promise<void> {
  const started = await start(selftestSim, { fixtureRoot: FIXTURES })
  const { runtime, endpoint } = started
  const under = (run: string, path: string): string => `${endpoint}/_run/${run}${path}`
  const ask = (run: string, path: string, tenant = 's1', method = 'GET'): Promise<Response> =>
    fetch(under(run, path), { method, headers: { 'x-simworld-tenant': tenant } })
  const report = async (run: string, tenant = 's1', method = 'GET'): Promise<RequestsResponse> => {
    const res = await ask(run, REQUESTS_PATH, tenant, method)
    assert.equal(res.status, 200)
    return (await res.json()) as RequestsResponse
  }
  const requests = async (run: string, tenant = 's1', method = 'GET'): Promise<RequestReport[]> =>
    (await report(run, tenant, method)).requests
  try {
    for (const run of ['a', 'b']) await runtime.reset({ run, tenants: ['s1', 's2'] })

    await ask('a', '/boards')
    assert.deepEqual(await report('a'), { requests: [], summary: { peak_in_flight: 0 } })

    assert.deepEqual(await report('a', 's1', 'POST'), {
      requests: [],
      summary: { peak_in_flight: 0 },
    })
    const cardsRes = await ask('a', '/boards/brd_1/cards?limit=1')
    const cardsBytes = (await cardsRes.arrayBuffer()).byteLength
    const boardsRes = await ask('a', '/boards')
    const boardsBytes = (await boardsRes.arrayBuffer()).byteLength
    await ask('a', '/boards', 's2')
    await ask('b', '/boards')
    await ask('a', '/nowhere')
    const basic = await report('a')
    assert.deepEqual(
      basic.requests.map(baseOf),
      [{ ...CARDS, query: 'limit=1' }, BOARDS],
      'a tenant lists its own routed requests in order, the query apart, and none to the engine',
    )
    assert.equal(basic.summary.peak_in_flight, 1)
    assert.equal(basic.requests[0]?.id, 1)
    assert.equal(basic.requests[0]?.status, 200)
    assert.equal(basic.requests[0]?.source, 'handler')
    assert.equal(basic.requests[0]?.outcome, 'finished')
    assert.equal(basic.requests[0]?.request_body_bytes, 0)
    assert.equal(basic.requests[0]?.response_body_bytes_written, cardsBytes)
    assert.ok((basic.requests[0]?.started_ms ?? -1) >= 0)
    assert.ok((basic.requests[0]?.duration_ms ?? -1) >= 0)
    assert.equal(basic.requests[1]?.id, 2)
    assert.equal(basic.requests[1]?.response_body_bytes_written, boardsBytes)
    assert.deepEqual(await requests('a', 's2'), [], 'another tenant started nothing')

    const armed = await fetch(under('a', FAULTS_PATH), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-simworld-tenant': 's1' },
      body: JSON.stringify({
        plans: [
          { method: 'GET', route: '/boards/:board/cards', status: 500 },
          { method: 'GET', route: '/boards/:board/cards', delay_ms: 0 },
        ],
      }),
    })
    assert.equal(armed.status, 200)
    const faulted500 = await ask('a', '/boards/brd_1/cards')
    assert.equal(faulted500.status, 500)
    const fault500Bytes = (await faulted500.arrayBuffer()).byteLength
    await assert.rejects(ask('a', '/boards/brd_1/cards'))
    const withFaults = await requests('a')
    assert.deepEqual(
      withFaults.map(baseOf),
      [{ ...CARDS, query: 'limit=1' }, BOARDS, CARDS, CARDS],
      'faulted requests are listed',
    )
    assert.equal(withFaults[2]?.source, 'fault')
    assert.equal(withFaults[2]?.status, 500)
    assert.equal(withFaults[2]?.outcome, 'finished')
    assert.equal(withFaults[2]?.response_body_bytes_written, fault500Bytes)
    assert.equal(withFaults[3]?.source, 'fault')
    assert.equal(withFaults[3]?.status, null)
    assert.equal(withFaults[3]?.outcome, 'closed')
    assert.equal(withFaults[3]?.response_body_bytes_written, 0)

    assert.deepEqual(await requests('a', 's1', 'POST'), [], 'starting again empties it')
    await ask('a', '/boards')
    const stopped = await report('a', 's1', 'DELETE')
    assert.deepEqual(stopped.requests.map(baseOf), [BOARDS], 'DELETE answers what it kept')
    assert.equal(stopped.summary.peak_in_flight, 1)
    await ask('a', '/boards')
    assert.deepEqual(await report('a'), { requests: [], summary: { peak_in_flight: 0 } })

    // HEAD, 204, binary body bytes, thrown handler (source: handler), and unknown tenant (source: engine).
    await requests('a', 's1', 'POST')
    assert.equal((await ask('a', '/blob/64', 's1', 'HEAD')).status, 200)
    assert.equal((await ask('a', '/noop', 's1', 'DELETE')).status, 204)
    const blobRes = await ask('a', '/blob/64')
    assert.equal((await blobRes.arrayBuffer()).byteLength, 64)
    const boomRes = await ask('a', '/boom')
    assert.equal(boomRes.status, 500)
    const boomBytes = (await boomRes.arrayBuffer()).byteLength
    const special = await requests('a')
    assert.equal(special[0]?.method, 'HEAD')
    assert.equal(special[0]?.status, 200)
    assert.equal(special[0]?.response_body_bytes_written, 0)
    assert.equal(special[1]?.status, 204)
    assert.equal(special[1]?.response_body_bytes_written, 0)
    assert.equal(special[2]?.status, 200)
    assert.equal(special[2]?.response_body_bytes_written, 64)
    assert.equal(special[3]?.source, 'handler')
    assert.equal(special[3]?.status, 500)
    assert.equal(special[3]?.outcome, 'finished')
    assert.equal(special[3]?.response_body_bytes_written, boomBytes)

    // Unknown tenant refusal is attributed to source: 'engine'.
    await requests('a', 'unseeded', 'POST')
    const refusedTenant = await ask('a', '/boards', 'unseeded')
    assert.equal(refusedTenant.status, 401)
    const unseededReq = (await requests('a', 'unseeded'))[0]
    assert.equal(unseededReq?.source, 'engine')
    assert.equal(unseededReq?.status, 401)
    assert.equal(unseededReq?.outcome, 'finished')

    // Holds: release with status, client abort during hold (immutable after settle),
    // peak_in_flight tracking, and generation guard across restart.
    await requests('a', 's1', 'POST')
    const armHold = async (): Promise<number> => {
      const res = await fetch(under('a', HOLDS_PATH), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-simworld-tenant': 's1' },
        body: JSON.stringify({ routes: [['GET', '/boards']] }),
      })
      assert.equal(res.status, 200)
      return ((await res.json()) as { hold: number }).hold
    }
    const h1 = await armHold()
    const h2 = await armHold()
    const p1 = ask('a', '/boards')
    await fetch(under('a', `${HOLDS_PATH}/${String(h1)}`), {
      headers: { 'x-simworld-tenant': 's1' },
    })
    const p2 = ask('a', '/boards')
    await fetch(under('a', `${HOLDS_PATH}/${String(h2)}`), {
      headers: { 'x-simworld-tenant': 's1' },
    })
    const mid = await report('a')
    assert.equal(mid.summary.peak_in_flight, 2)
    assert.equal(mid.requests.length, 2)
    assert.equal(mid.requests[0]?.source, 'hold')
    assert.equal(mid.requests[0]?.outcome, 'pending')
    assert.equal(mid.requests[0]?.duration_ms, null)

    await fetch(under('a', `${HOLDS_PATH}/${String(h1)}`), {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', 'x-simworld-tenant': 's1' },
      body: JSON.stringify({ status: 503 }),
    })
    assert.equal((await p1).status, 503)
    await fetch(under('a', `${HOLDS_PATH}/${String(h2)}`), {
      method: 'DELETE',
      headers: { 'x-simworld-tenant': 's1' },
    })
    assert.equal((await p2).status, 200)
    const afterHolds = await report('a')
    assert.equal(afterHolds.summary.peak_in_flight, 2)
    assert.equal(afterHolds.requests[0]?.source, 'hold')
    assert.equal(afterHolds.requests[0]?.status, 503)
    assert.equal(afterHolds.requests[0]?.outcome, 'finished')
    assert.equal(afterHolds.requests[1]?.source, 'handler')
    assert.equal(afterHolds.requests[1]?.status, 200)
    assert.equal(afterHolds.requests[1]?.outcome, 'finished')

    // Client abort during hold settles as closed/null and stays immutable even after release.
    await requests('a', 's1', 'POST')
    const hAbort = await armHold()
    const abortCtrl = new AbortController()
    const abortedReq = fetch(under('a', '/boards'), {
      headers: { 'x-simworld-tenant': 's1' },
      signal: abortCtrl.signal,
    })
    await fetch(under('a', `${HOLDS_PATH}/${String(hAbort)}`), {
      headers: { 'x-simworld-tenant': 's1' },
    })
    abortCtrl.abort()
    await assert.rejects(abortedReq)
    // Wait until the server observes the TCP close before releasing the hold.
    let beforeRelease = (await requests('a'))[0]
    for (let i = 0; i < 50 && beforeRelease?.outcome === 'pending'; i += 1) {
      await new Promise((r) => setTimeout(r, 2))
      beforeRelease = (await requests('a'))[0]
    }
    assert.equal(beforeRelease?.outcome, 'closed')
    await fetch(under('a', `${HOLDS_PATH}/${String(hAbort)}`), {
      method: 'DELETE',
      headers: { 'x-simworld-tenant': 's1' },
    })
    // Wait for the released request's handler path to settle on the run queue.
    await ask('a', '/boards', 's2')
    const abortedRow = (await requests('a'))[0]
    assert.equal(abortedRow?.source, 'hold')
    assert.equal(abortedRow?.status, null)
    assert.equal(abortedRow?.outcome, 'closed')
    assert.equal(abortedRow?.response_body_bytes_written, 0)

    // Generation guard: an in-flight request from gen 1 finishing after gen 2 starts
    // must not pollute gen 2 or corrupt its inFlight count.
    await requests('a', 's1', 'POST')
    const hGen = await armHold()
    const staleReq = ask('a', '/boards')
    await fetch(under('a', `${HOLDS_PATH}/${String(hGen)}`), {
      headers: { 'x-simworld-tenant': 's1' },
    })
    await requests('a', 's1', 'POST')
    await fetch(under('a', `${HOLDS_PATH}/${String(hGen)}`), {
      method: 'DELETE',
      headers: { 'x-simworld-tenant': 's1' },
    })
    assert.equal((await staleReq).status, 200)
    assert.deepEqual(await report('a'), { requests: [], summary: { peak_in_flight: 0 } })

    // Straddling upload that arrived BEFORE POST /_world/requests must not pollute fresh capture.
    const preSeen = new Promise<void>((resolve) => {
      started.server.once('request', () => {
        resolve()
      })
    })
    const preUpload = request(under('a', '/boards/brd_1/cards'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-simworld-tenant': 's1' },
    })
    const preDone = new Promise<number>((resolve, reject) => {
      preUpload.on('response', (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      preUpload.on('error', reject)
    })
    preUpload.write('{"title":')
    await preSeen
    await requests('a', 's1', 'POST')
    preUpload.end('"before"}')
    assert.equal(await preDone, 201)
    assert.deepEqual(await report('a'), { requests: [], summary: { peak_in_flight: 0 } })

    // Upload arriving AFTER POST /_world/requests still orders ahead of later GET.
    await requests('a', 's1', 'POST')
    const seen = new Promise<void>((resolve) => {
      started.server.once('request', () => {
        resolve()
      })
    })
    const upload = request(under('a', '/boards/brd_1/cards'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-simworld-tenant': 's1' },
    })
    const uploaded = new Promise<number>((resolve, reject) => {
      upload.on('response', (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      upload.on('error', reject)
    })
    upload.write('{"title":')
    await seen
    await ask('a', '/boards')
    upload.end('"slow"}')
    assert.equal(await uploaded, 201)
    const ordered = await requests('a')
    assert.deepEqual(
      ordered.map(baseOf),
      [NEW_CARD, BOARDS],
      'an upload still sending when a later GET is answered is listed first',
    )
    assert.equal(ordered[0]?.request_body_bytes, Buffer.byteLength('{"title":"slow"}'))
    // `id` is assigned monotonically when noted (body completion), while the list
    // stays ordered by header arrival so polling callers never miss spliced uploads.
    assert.deepEqual(
      ordered.map((r) => r.id),
      [2, 1],
    )

    const named = await fetch(under('a', REQUESTS_PATH), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-simworld-tenant': 's1' },
      body: JSON.stringify({ headers: ['Range', 'If-Match', 'Authorization'] }),
    })
    assert.equal(named.status, 200)
    await fetch(under('a', '/boards'), {
      headers: {
        'x-simworld-tenant': 's1',
        range: 'bytes=1-3',
        authorization: 'Bearer tok',
        'x-other': 'no',
      },
    })
    await ask('a', '/boards')
    assert.deepEqual(
      (await requests('a')).map(baseOf),
      [{ ...BOARDS, headers: { range: 'bytes=1-3', authorization: 'Bearer tok' } }, BOARDS],
      'a start that names headers keeps those a request carried (including opt-in authorization), and no others',
    )
    await requests('a', 's1', 'POST')
    for (const type of ['Application/JSON; charset=utf-8', 'application/jsonp']) {
      await fetch(under('a', '/boards/brd_1/cards'), {
        method: 'POST',
        headers: { 'Content-Type': type, 'x-simworld-tenant': 's1' },
        body: JSON.stringify({ title: type }),
      })
    }
    assert.deepEqual(
      (await requests('a')).map((r) => r.body),
      [{ title: 'Application/JSON; charset=utf-8' }, null],
      'a JSON body is kept whatever the media type is cased, and only JSON is',
    )
    const keptBeforeBad = await requests('a')
    assert.equal(keptBeforeBad.length, 2)
    for (const bad of [{ headers: 'range' }, { headers: null }, { header: ['range'] }, [], null]) {
      const refused = await fetch(under('a', REQUESTS_PATH), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-simworld-tenant': 's1' },
        body: JSON.stringify(bad),
      })
      assert.equal(refused.status, 400, `refused bad requests body: ${JSON.stringify(bad)}`)
      assert.equal(((await refused.json()) as { error: string }).error, 'bad_requests')
    }
    assert.equal(
      (await requests('a')).length,
      keptBeforeBad.length,
      'a refused POST /_world/requests preserves the active capture',
    )

    await requests('a', 's1', 'POST')
    await ask('a', '/boards')
    await runtime.reset({ run: 'a', tenants: ['s1'] })
    await ask('a', '/boards')
    assert.deepEqual(await report('a'), { requests: [], summary: { peak_in_flight: 0 } })

    // Regression: when the first POST /_world/requests is queued behind the run
    // write queue and an upload's headers arrive before capture activates, the
    // upload must keep its real ingress timestamp rather than reporting process
    // uptime as `duration_ms`.
    await requests('a', 'unseeded', 'DELETE')
    assert.equal(runtime.hasActiveRequests(), false)
    let releaseQueue!: () => void
    const queueHeld = new Promise<void>((resolve) => {
      releaseQueue = resolve
    })
    let queueEntered!: () => void
    const entered = new Promise<void>((resolve) => {
      queueEntered = resolve
    })
    const blocker = runtime.router.enqueue('a', async () => {
      queueEntered()
      await queueHeld
    })
    await entered
    let startArrived!: () => void
    const startSeen = new Promise<void>((resolve) => {
      startArrived = resolve
    })
    let uploadArrived!: () => void
    const uploadSeen = new Promise<void>((resolve) => {
      uploadArrived = resolve
    })
    const onQueueReq = (req: { url?: string }): void => {
      if (req.url?.includes(REQUESTS_PATH) === true) startArrived()
      if (req.url?.includes('/boards/brd_1/cards') === true) uploadArrived()
    }
    started.server.on('request', onQueueReq)
    try {
      const startPromise = fetch(under('a', REQUESTS_PATH), {
        method: 'POST',
        headers: { 'x-simworld-tenant': 's1' },
      })
      await startSeen
      const queuedUpload = request(under('a', '/boards/brd_1/cards'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-simworld-tenant': 's1' },
      })
      const queuedDone = new Promise<number>((resolve, reject) => {
        queuedUpload.on('response', (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        })
        queuedUpload.on('error', reject)
      })
      const tBeforeUpload = performance.now()
      queuedUpload.write('{"title":')
      await uploadSeen
      releaseQueue()
      await blocker
      assert.equal((await startPromise).status, 200)
      queuedUpload.end('"queued-start"}')
      assert.equal(await queuedDone, 201)
      const maxRealDuration = performance.now() - tBeforeUpload + 50
      const queuedRows = await requests('a')
      assert.equal(queuedRows.length, 1)
      assert.ok(
        queuedRows[0]!.duration_ms !== null && queuedRows[0]!.duration_ms <= maxRealDuration,
        `upload during queued capture start records real duration, not process uptime (got ${String(queuedRows[0]!.duration_ms)}ms vs max ${String(maxRealDuration)}ms)`,
      )
    } finally {
      started.server.off('request', onQueueReq)
    }
    await requests('a', 's1', 'DELETE')
    assert.equal(runtime.hasActiveRequests(), false)

    // Regression: ordinary unprofiled `send()` settles on `res` `finish`, NOT
    // eagerly after `res.end()`. A pipelined second response buffered behind a
    // held first response stays `pending` until flushed, and settles as `closed`
    // if the client disconnects before transmission completes.
    await requests('a', 's1', 'POST')
    const hBuf = await armHold()
    const { hostname: reqHost, port: reqPort } = new URL(endpoint)
    const pipeSock = createConnection({ host: reqHost, port: Number(reqPort) }, () => {
      pipeSock.write(
        `GET /_run/a/boards HTTP/1.1\r\nHost: ${reqHost}\r\nx-simworld-tenant: s1\r\n\r\n` +
          `GET /_run/a/blob/64 HTTP/1.1\r\nHost: ${reqHost}\r\nx-simworld-tenant: s1\r\n\r\n`,
      )
    })
    pipeSock.on('error', () => undefined)
    await fetch(under('a', `${HOLDS_PATH}/${String(hBuf)}`), {
      headers: { 'x-simworld-tenant': 's1' },
    })
    let bufRows = await requests('a')
    for (let i = 0; i < 100 && (bufRows.length < 2 || bufRows[1]?.status !== 200); i += 1) {
      await new Promise((r) => setTimeout(r, 2))
      bufRows = await requests('a')
    }
    assert.equal(bufRows.length, 2)
    assert.equal(bufRows[1]?.status, 200)
    assert.equal(
      bufRows[1]?.outcome,
      'pending',
      'buffered pipelined response stays pending until `finish` fires',
    )
    pipeSock.destroy()
    for (let i = 0; i < 100 && bufRows.some((r) => r.outcome === 'pending'); i += 1) {
      await new Promise((r) => setTimeout(r, 2))
      bufRows = await requests('a')
    }
    assert.deepEqual(
      bufRows.map((r) => r.outcome),
      ['closed', 'closed'],
      'disconnecting before flush settles buffered pipelined response as closed',
    )
    await fetch(under('a', `${HOLDS_PATH}/${String(hBuf)}`), {
      method: 'DELETE',
      headers: { 'x-simworld-tenant': 's1' },
    })
    await requests('a', 's1', 'DELETE')
    assert.equal(runtime.hasActiveRequests(), false)

    assert.equal(
      (await ask('a', REQUESTS_PATH, 's1', 'PUT')).status,
      405,
      'another method on the hook is refused by the engine, not the sim',
    )
  } finally {
    await started.close()
  }
  process.stdout.write('request list regressions passed\n')
}
