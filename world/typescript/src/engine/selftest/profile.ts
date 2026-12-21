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
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createConnection } from 'node:net'
import type { Socket } from 'node:net'
import { FAULTS_PATH } from '../fault.ts'
import { HOLDS_PATH } from '../hold.ts'
import { SETUP_HEADER } from '../http.ts'
import { PROFILE_PATH, Profile, parseProfileBody } from '../profile.ts'
import type { ProfileDocument } from '../profile.ts'
import { REQUESTS_PATH } from '../request.ts'
import type { RequestsResponse } from '../request.ts'
import { route } from '../route.ts'
import { start } from '../serve.ts'
import { count } from '../sql.ts'
import type { JsonValue, RunSnapshot } from '../types.ts'
import { refreshToken, refreshTokenReadsBody } from '../../sims/gws/wire/token.ts'
import {
  requestToken as slackRequestToken,
  requestTokenReadsBody as slackRequestTokenReadsBody,
} from '../../sims/slack/wire.ts'
import { FIXTURES, selftestSim } from './sim.ts'

interface ObservedResolve {
  method: string
  path: string
  delayMs: number
}

// Records the resolved delivery delay for each request handled by `profile`
// without changing HTTP delivery behavior, so arrival-ordinal regressions stay
// exact and immune to CI scheduler jitter.
function spyProfile(profile: Profile): ObservedResolve[] {
  const seen: ObservedResolve[] = []
  const orig = profile.resolve.bind(profile)
  profile.resolve = (method, routePath, path, query, reserved) => {
    const out = orig(method, routePath, path, query, reserved)
    seen.push({ method, path, delayMs: out?.delayMs ?? 0 })
    return out
  }
  return seen
}

function testDeterministicJitterUnit(): void {
  const declares = (m: string, r: string): boolean =>
    (m === 'GET' || m === 'HEAD') && (r === '/boards' || r === '/blob/:bytes')
  const spec = {
    default: { delay_ms: 10, jitter_ms: 25, seed: 42 },
    routes: [{ method: 'get', route: '/blob/:bytes', delay_ms: 0, close_after_bytes: 12 }],
  }
  const runSequence = (): (number | undefined)[] => {
    const p = new Profile()
    assert.equal(p.resolve('GET', '/boards', '/boards', ''), undefined, 'zero-overhead fast path')
    p.set(parseProfileBody(spec, declares))
    return Array.from({ length: 6 }, () => p.resolve('GET', '/boards', '/boards', '')?.delayMs)
  }
  const first = runSequence()
  const second = runSequence()
  assert.deepEqual(first, second, 'same seed produces identical deterministic jitter sequence')
  assert.ok(
    first.every((ms) => ms !== undefined && ms >= 10 && ms <= 35),
    'jitter stays within [delay_ms, delay_ms + jitter_ms]',
  )
  // Route override replaces default as a whole spec, and HEAD does not match a GET rule.
  const p = new Profile()
  p.set(parseProfileBody(spec, declares))
  const getBlob = p.resolve('GET', '/blob/:bytes', '/blob/64', '')
  assert.deepEqual(getBlob, { delayMs: 0, closeAfterBytes: 12 })
  const headBlob = p.resolve('HEAD', '/blob/:bytes', '/blob/64', '')
  assert.equal(headBlob?.closeAfterBytes, undefined, 'HEAD skips GET rule and uses default')
  assert.ok((headBlob?.delayMs ?? 0) >= 10)
}

export async function runProfileTests(): Promise<void> {
  testDeterministicJitterUnit()

  const started = await start(selftestSim, { fixtureRoot: FIXTURES })
  const { runtime, endpoint } = started
  const under = (run: string, path: string): string => `${endpoint}/_run/${run}${path}`
  const control = (
    run: string,
    path: string,
    method: string,
    body?: JsonValue,
    tenant = 's1',
  ): Promise<Response> =>
    fetch(under(run, path), {
      method,
      headers: { 'Content-Type': 'application/json', 'x-simworld-tenant': tenant },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  const getProfile = async (run: string, tenant = 's1'): Promise<ProfileDocument | null> => {
    const res = await control(run, PROFILE_PATH, 'GET', undefined, tenant)
    assert.equal(res.status, 200)
    return ((await res.json()) as { profile: ProfileDocument | null }).profile
  }
  const getRequests = async (run: string, tenant = 's1'): Promise<RequestsResponse> => {
    const res = await control(run, REQUESTS_PATH, 'GET', undefined, tenant)
    assert.equal(res.status, 200)
    return (await res.json()) as RequestsResponse
  }

  try {
    for (const run of ['a', 'b']) await runtime.reset({ run, tenants: ['s1', 's2'] })

    assert.equal(await getProfile('a'), null)
    assert.equal(
      runtime.hasActiveProfile(),
      false,
      'standalone unit-test Profile instances do not mark runtime active',
    )

    // Validation errors and 405.
    const badBodies: [JsonValue, string][] = [
      [{ nope: 1 }, 'unknown top-level field'],
      [{ default: { nope: 1 } }, 'unknown default field'],
      [{ default: { delay_ms: -1 } }, 'negative delay_ms'],
      [{ default: { jitter_ms: 1.5 } }, 'non-integer jitter_ms'],
      [{ default: { bytes_per_sec: 0 } }, 'zero bytes_per_sec'],
      [{ default: { chunk_bytes: 1024 } }, 'chunk_bytes without bytes_per_sec'],
      [{ default: { close_after_bytes: 0 } }, 'close_after_bytes must be >= 1'],
      [{ routes: [{ method: 'GET', route: '/nowhere', delay_ms: 1 }] }, 'undeclared route'],
      [
        { routes: [{ method: 'GET', route: '/boards', path: 'boards', delay_ms: 1 }] },
        'path without leading slash',
      ],
      [
        { routes: [{ method: 'GET', route: '/boards', query: '?a=1', delay_ms: 1 }] },
        'query with leading ?',
      ],
    ]
    for (const [body, why] of badBodies) {
      const res = await control('a', PROFILE_PATH, 'POST', body)
      assert.equal(res.status, 400, `refused: ${why}`)
      assert.equal(((await res.json()) as { error: string }).error, 'bad_profile')
    }
    assert.equal((await control('a', PROFILE_PATH, 'PUT', {})).status, 405)

    // Post-handler delay runs outside the DB queue: mutation commits while a
    // long reply delay is pending (aborted once observed so this check never
    // races a short timer on a busy worker), and SETUP_HEADER bypasses the
    // matching GET route delay.
    const setRes = await control('a', PROFILE_PATH, 'POST', {
      routes: [
        { method: 'POST', route: '/boards/:board/cards', delay_ms: 60_000 },
        { method: 'GET', route: '/boards/:board/cards', delay_ms: 60_000 },
      ],
    })
    assert.equal(setRes.status, 200)
    assert.notEqual(await getProfile('a'), null)
    assert.equal(await getProfile('a', 's2'), null, 'tenant isolated')
    assert.equal(await getProfile('b'), null, 'run isolated')

    const beforeCount = count(runtime.pool.sql('a'), 'Card', 'tenant = ?', 's1')
    const writeAbort = new AbortController()
    let writeSettled = false
    const writePromise = fetch(under('a', '/boards/brd_1/cards'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-simworld-tenant': 's1' },
      body: JSON.stringify({ title: 'delayed-commit' }),
      signal: writeAbort.signal,
    }).finally(() => {
      writeSettled = true
    })
    // Poll the matching GET route with SETUP_HEADER: it bypasses the 60s route
    // delay and observes the committed write while the POST reply is still pending.
    let observedWhilePending = false
    for (let i = 0; i < 200; i += 1) {
      const checkRes = await fetch(under('a', '/boards/brd_1/cards'), {
        headers: { 'x-simworld-tenant': 's1', [SETUP_HEADER]: '1' },
      })
      const body = (await checkRes.json()) as { cards: { title: string }[] }
      if (body.cards.some((c) => c.title === 'delayed-commit')) {
        observedWhilePending = !writeSettled
        break
      }
      await new Promise((r) => setTimeout(r, 2))
    }
    assert.equal(
      observedWhilePending,
      true,
      'write commits and is observable via SETUP_HEADER on a profiled route while reply delay is still pending',
    )
    assert.equal(count(runtime.pool.sql('a'), 'Card', 'tenant = ?', 's1'), beforeCount + 1)
    writeAbort.abort()
    await writePromise.catch(() => undefined)
    // Short finite delay still completes with 201 after waiting at least delay_ms.
    await control('a', PROFILE_PATH, 'POST', {
      routes: [{ method: 'POST', route: '/boards/:board/cards', delay_ms: 15 }],
    })
    const shortDelayStart = performance.now()
    assert.equal(
      (
        await fetch(under('a', '/boards/brd_1/cards'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-simworld-tenant': 's1' },
          body: JSON.stringify({ title: 'delayed-201' }),
        })
      ).status,
      201,
    )
    assert.ok(performance.now() - shortDelayStart >= 10, 'finite profile delay waits before reply')

    // Seeded jitter stays keyed on HTTP header arrival order even when a slow
    // upload or a pass-through hold completes after a later request.
    const probeDeclares = (): boolean => true
    let jitterSeed = 0
    let delay0 = 0
    let delay1 = 0
    for (let seed = 0; seed < 500; seed += 1) {
      const p = new Profile()
      p.set(parseProfileBody({ default: { delay_ms: 0, jitter_ms: 5, seed } }, probeDeclares))
      const d0 = p.resolve('GET', '/boards', '/boards', '')?.delayMs ?? 0
      const d1 = p.resolve('GET', '/boards', '/boards', '')?.delayMs ?? 0
      if (d0 >= 4 && d1 <= 1 && d0 !== d1) {
        jitterSeed = seed
        delay0 = d0
        delay1 = d1
        break
      }
    }
    assert.ok(delay0 >= 4 && delay1 <= 1, 'found deterministic seed with distinct low delays')

    // Case A: slow upload arrives first, GET overtakes body completion.
    await control('a', REQUESTS_PATH, 'POST', {})
    await control('a', PROFILE_PATH, 'POST', {
      default: { delay_ms: 0, jitter_ms: 5, seed: jitterSeed },
    })
    const uploadObserved = spyProfile(runtime.state('a').of('s1').profile)
    const uploadArrived = new Promise<void>((resolve) => {
      started.server.once('request', () => {
        resolve()
      })
    })
    const slowUpload = request(under('a', '/boards/brd_1/cards'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-simworld-tenant': 's1' },
    })
    const slowUploadDone = new Promise<number>((resolve, reject) => {
      slowUpload.on('response', (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      slowUpload.on('error', reject)
    })
    slowUpload.write('{"title":')
    await uploadArrived
    assert.equal(
      (await fetch(under('a', '/boards'), { headers: { 'x-simworld-tenant': 's1' } })).status,
      200,
    )
    slowUpload.end('"jitter-order"}')
    assert.equal(await slowUploadDone, 201)
    const uploadReqs = (await getRequests('a')).requests
    assert.equal(uploadReqs.length, 2)
    assert.deepEqual(
      uploadObserved,
      [
        { method: 'GET', path: '/boards', delayMs: delay1 },
        { method: 'POST', path: '/boards/brd_1/cards', delayMs: delay0 },
      ],
      'overtaking GET gets ordinal 1 while earlier slow upload keeps ordinal 0',
    )

    // Case B: pass-through hold arrives first, second GET completes before hold releases.
    await control('a', REQUESTS_PATH, 'POST', {})
    await control('a', PROFILE_PATH, 'POST', {
      default: { delay_ms: 0, jitter_ms: 5, seed: jitterSeed },
    })
    const holdObserved = spyProfile(runtime.state('a').of('s1').profile)
    const holdRes = await control('a', HOLDS_PATH, 'POST', { routes: [['GET', '/boards']] })
    const holdId = ((await holdRes.json()) as { hold: number }).hold
    const firstHeld = fetch(under('a', '/boards'), { headers: { 'x-simworld-tenant': 's1' } })
    await control('a', `${HOLDS_PATH}/${String(holdId)}`, 'GET')
    const secondFast = await fetch(under('a', '/boards'), {
      headers: { 'x-simworld-tenant': 's1' },
    })
    assert.equal(secondFast.status, 200)
    await control('a', `${HOLDS_PATH}/${String(holdId)}`, 'DELETE')
    assert.equal((await firstHeld).status, 200)
    const holdReqs = (await getRequests('a')).requests
    assert.equal(holdReqs.length, 2)
    assert.deepEqual(
      holdObserved.map((o) => o.delayMs),
      [delay0, delay1],
      'held first GET keeps ordinal 0 while overtaking second GET gets ordinal 1',
    )

    // Fault bypasses profile (no mid-body cut on a faulted response).
    await control('a', PROFILE_PATH, 'POST', {
      routes: [{ method: 'GET', route: '/blob/:bytes', close_after_bytes: 5 }],
    })
    await control('a', FAULTS_PATH, 'POST', {
      plans: [{ method: 'GET', route: '/blob/:bytes', status: 503, body: { msg: 'fault-full' } }],
    })
    const faultRes = await fetch(under('a', '/blob/64'), {
      headers: { 'x-simworld-tenant': 's1' },
    })
    assert.equal(faultRes.status, 503)
    assert.deepEqual(await faultRes.json(), { msg: 'fault-full' })

    // HEAD, 204, and bodies <= close_after_bytes finish normally.
    await control('a', REQUESTS_PATH, 'POST', {})
    await control('a', PROFILE_PATH, 'POST', {
      default: { close_after_bytes: 32 },
    })
    const headRes = await fetch(under('a', '/blob/64'), {
      method: 'HEAD',
      headers: { 'x-simworld-tenant': 's1' },
    })
    assert.equal(headRes.status, 200)
    assert.equal(headRes.headers.get('content-length'), '64')
    const noopRes = await fetch(under('a', '/noop'), {
      method: 'DELETE',
      headers: { 'x-simworld-tenant': 's1' },
    })
    assert.equal(noopRes.status, 204)
    const shortRes = await fetch(under('a', '/blob/32'), {
      headers: { 'x-simworld-tenant': 's1' },
    })
    assert.equal((await shortRes.arrayBuffer()).byteLength, 32)
    const normalReqs = (await getRequests('a')).requests
    assert.deepEqual(
      normalReqs.map((r) => [r.status, r.outcome, r.response_body_bytes_written]),
      [
        [200, 'finished', 0],
        [204, 'finished', 0],
        [200, 'finished', 32],
      ],
    )

    // Pacing stops immediately when client disconnects mid-stream.
    await control('a', REQUESTS_PATH, 'POST', {})
    await control('a', PROFILE_PATH, 'POST', {
      routes: [
        {
          method: 'GET',
          route: '/blob/:bytes',
          bytes_per_sec: 100_000,
          chunk_bytes: 1024,
        },
      ],
    })
    const partialBytes = await new Promise<number>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        req.destroy()
        reject(new Error('pacing disconnect test timed out before receiving 1024 bytes'))
      }, 2000)
      timer.unref()
      const finish = (err: Error | null, bytes = 0): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err !== null) reject(err)
        else resolve(bytes)
      }
      const req = request(under('a', '/blob/65536'), {
        headers: { 'x-simworld-tenant': 's1' },
      })
      req.on('response', (res) => {
        let received = 0
        res.on('data', (chunk: Buffer) => {
          received += chunk.length
          if (received >= 1024) {
            req.destroy()
            finish(null, received)
          }
        })
        res.on('end', () => finish(new Error(`ended early with ${String(received)} bytes`)))
        res.on('close', () => finish(new Error(`closed early with ${String(received)} bytes`)))
        res.on('error', (err) => finish(err))
      })
      req.on('error', (err) => finish(err))
      req.end()
    })
    assert.ok(partialBytes >= 1024 && partialBytes < 65536)
    // Wait briefly until server processes socket close.
    let closedRow = (await getRequests('a')).requests[0]
    for (let i = 0; i < 50 && closedRow?.outcome === 'pending'; i += 1) {
      await new Promise((r) => setTimeout(r, 2))
      closedRow = (await getRequests('a')).requests[0]
    }
    assert.equal(closedRow?.status, 200)
    assert.equal(closedRow?.outcome, 'closed')
    assert.ok(
      (closedRow?.response_body_bytes_written ?? 65536) < 65536,
      'pacing stops writing on client disconnect',
    )

    // Pacing wait > Node's 32-bit timer cap (2^31 - 1 ms) must not clamp to 1ms and finish.
    await control('a', REQUESTS_PATH, 'POST', {})
    await control('a', PROFILE_PATH, 'POST', {
      routes: [
        {
          method: 'GET',
          route: '/blob/:bytes',
          bytes_per_sec: 1,
          chunk_bytes: 2_200_000,
        },
      ],
    })
    const longWaitAborted = await new Promise<boolean>((resolve, reject) => {
      let settled = false
      let received = 0
      const req = request(under('a', '/blob/2200001'), {
        headers: { 'x-simworld-tenant': 's1' },
      })
      const finish = (err: Error | null, aborted = false): void => {
        if (settled) return
        settled = true
        if (err !== null) reject(err)
        else resolve(aborted)
      }
      req.on('response', (res) => {
        const cut = setTimeout(() => {
          req.destroy()
          finish(null, true)
        }, 20)
        cut.unref()
        res.on('data', (chunk: Buffer) => {
          received += chunk.length
        })
        res.on('end', () => {
          clearTimeout(cut)
          finish(new Error(`throttled 2.2M response finished immediately (${String(received)} B)`))
        })
        res.on('error', () => {
          clearTimeout(cut)
          finish(null, true)
        })
      })
      req.on('error', (err) => {
        if (!settled) finish(err)
      })
      req.end()
    })
    assert.equal(longWaitAborted, true)
    let longWaitRow = (await getRequests('a')).requests[0]
    for (let i = 0; i < 50 && longWaitRow?.outcome === 'pending'; i += 1) {
      await new Promise((r) => setTimeout(r, 2))
      longWaitRow = (await getRequests('a')).requests[0]
    }
    assert.equal(longWaitRow?.outcome, 'closed')
    assert.equal(longWaitRow?.response_body_bytes_written, 2_200_000)

    // Exact-N-bytes mid-body cut above loopback socket buffer, not a multiple of chunk_bytes.
    const PAYLOAD_BYTES = 5 * 1024 * 1024
    const CUT_BYTES = 4 * 1024 * 1024 + 4464
    await control('a', REQUESTS_PATH, 'POST', {})
    await control('a', PROFILE_PATH, 'POST', {
      routes: [
        {
          method: 'GET',
          route: '/blob/:bytes',
          bytes_per_sec: 1_000_000_000,
          chunk_bytes: 16384,
          close_after_bytes: CUT_BYTES,
        },
      ],
    })
    const cutResult = await new Promise<{ status: number; received: number; truncated: boolean }>(
      (resolve, reject) => {
        const req = request(under('a', `/blob/${String(PAYLOAD_BYTES)}`), {
          headers: { 'x-simworld-tenant': 's1' },
        })
        let status = 0
        let received = 0
        let ended = false
        let settled = false
        const done = (truncated: boolean): void => {
          if (settled) return
          settled = true
          resolve({ status, received, truncated })
        }
        req.on('response', (res) => {
          status = res.statusCode ?? 0
          assert.equal(res.headers['content-length'], String(PAYLOAD_BYTES))
          // Pause briefly so the server hits socket backpressure before resuming.
          res.pause()
          setTimeout(() => {
            res.resume()
          }, 5)
          res.on('data', (chunk: Buffer) => {
            received += chunk.length
          })
          res.on('end', () => {
            ended = true
            done(false)
          })
          res.on('aborted', () => done(true))
          res.on('close', () => done(!ended))
          res.on('error', () => done(true))
        })
        req.on('error', () => done(true))
        req.end()
        void reject
      },
    )
    assert.equal(cutResult.status, 200)
    assert.equal(cutResult.truncated, true)
    assert.equal(
      cutResult.received,
      CUT_BYTES,
      'client receives exact close_after_bytes before mid-body reset',
    )
    const cutRow = (await getRequests('a')).requests[0]
    assert.equal(cutRow?.status, 200)
    assert.equal(cutRow?.outcome, 'closed')
    assert.equal(cutRow?.response_body_bytes_written, CUT_BYTES)

    // Snapshots exclude profiles, and load starts with no profile; DELETE and /reset clear profile.
    const snapRes = await control('a', '/_world/runs/a/snapshot', 'GET')
    assert.equal(snapRes.status, 200)
    const snap = (await snapRes.json()) as RunSnapshot
    assert.equal('profile' in (snap.tenants.s1 as Record<string, unknown>), false)
    const loadRes = await control('b', '/_world/runs/b/load', 'POST', snap as unknown as JsonValue)
    assert.equal(loadRes.status, 200)
    assert.equal(await getProfile('b'), null, 'loaded run does not carry profile')

    const deletedRes = await control('a', PROFILE_PATH, 'DELETE')
    assert.equal(deletedRes.status, 200)
    assert.notEqual(
      ((await deletedRes.json()) as { profile: ProfileDocument | null }).profile,
      null,
    )
    assert.equal(await getProfile('a'), null)
    assert.equal(
      runtime.hasActiveProfile(),
      false,
      'standalone unit-test Profile instances do not mark runtime active',
    )

    await control('a', PROFILE_PATH, 'POST', { default: { delay_ms: 5 } })
    await runtime.reset({ run: 'a', tenants: ['s1'] })
    assert.equal(await getProfile('a'), null, 'reset clears profile')

    // Stale upload held open across run replacement (`load`) must not reuse the
    // replacement profile's ordinal 0 (each Profile.set mints a unique installationId).
    await control('a', PROFILE_PATH, 'POST', {
      default: { delay_ms: 0, jitter_ms: 5, seed: jitterSeed },
    })
    const staleSeen = new Promise<void>((resolve) => {
      started.server.once('request', () => {
        resolve()
      })
    })
    const staleUpload = request(under('a', '/boards/brd_1/cards'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-simworld-tenant': 's1' },
    })
    const staleDone = new Promise<number>((resolve, reject) => {
      staleUpload.on('response', (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      staleUpload.on('error', reject)
    })
    staleUpload.write('{"title":')
    await staleSeen
    // Replace run `a` via snapshot load and install a fresh profile with the same seed.
    assert.equal(
      (await control('a', '/_world/runs/a/load', 'POST', snap as unknown as JsonValue)).status,
      200,
    )
    await control('a', PROFILE_PATH, 'POST', {
      default: { delay_ms: 0, jitter_ms: 5, seed: jitterSeed },
    })
    const afterLoadObserved = spyProfile(runtime.state('a').of('s1').profile)
    // First fresh request consumes the new profile's ordinal 0.
    assert.equal(
      (await fetch(under('a', '/boards'), { headers: { 'x-simworld-tenant': 's1' } })).status,
      200,
    )
    // Completing the stale upload must NOT reuse ordinal 0; it takes new ordinal 1.
    staleUpload.end('"after-load"}')
    assert.equal(await staleDone, 201)
    assert.deepEqual(
      afterLoadObserved,
      [
        { method: 'GET', path: '/boards', delayMs: delay0 },
        { method: 'POST', path: '/boards/brd_1/cards', delayMs: delay1 },
      ],
      'stale upload across load does not reuse replacement ordinal 0',
    )

    // Pipelined response pacing: time spent buffered behind an earlier held
    // response on the same HTTP/1.1 connection must not consume the pacing budget.
    await control('a', PROFILE_PATH, 'POST', {
      routes: [{ method: 'GET', route: '/blob/:bytes', bytes_per_sec: 100, chunk_bytes: 1 }],
    })
    const pipeHoldRes = await control('a', HOLDS_PATH, 'POST', { routes: [['GET', '/boards']] })
    const pipeHoldId = ((await pipeHoldRes.json()) as { hold: number }).hold
    const { hostname: pipeHost, port: pipePort } = new URL(endpoint)
    let pipeDoneAt = 0
    const pipeFinished = new Promise<void>((resolve, reject) => {
      const sock = createConnection({ host: pipeHost, port: Number(pipePort) }, () => {
        sock.write(
          `GET /_run/a/boards HTTP/1.1\r\nHost: ${pipeHost}\r\nx-simworld-tenant: s1\r\n\r\n` +
            `GET /_run/a/blob/4 HTTP/1.1\r\nHost: ${pipeHost}\r\nx-simworld-tenant: s1\r\nConnection: close\r\n\r\n`,
        )
      })
      sock.on('error', reject)
      sock.on('end', () => {
        pipeDoneAt = performance.now()
        resolve()
      })
      sock.resume()
    })
    await control('a', `${HOLDS_PATH}/${String(pipeHoldId)}`, 'GET')
    // Hold response 1 longer than response 2's entire 30ms pacing duration.
    await new Promise((r) => setTimeout(r, 40))
    const pipeReleaseAt = performance.now()
    await control('a', `${HOLDS_PATH}/${String(pipeHoldId)}`, 'DELETE')
    await pipeFinished
    assert.ok(
      pipeDoneAt - pipeReleaseAt >= 25,
      `pipelined response paced after release (got ${String(pipeDoneAt - pipeReleaseAt)}ms)`,
    )

    // Pipelined disconnect while response 1 is held: 1 held + 6 paced responses
    // share one socket close listener (no MaxListenersExceededWarning), ordinary
    // queued paced chunks count bytes on submission, and every response settles
    // as `closed` with all close listeners detached on disconnect.
    await control('a', PROFILE_PATH, 'POST', {
      routes: [{ method: 'GET', route: '/blob/:bytes', bytes_per_sec: 100, chunk_bytes: 4 }],
    })
    await control('a', REQUESTS_PATH, 'POST', {})
    const pipeDropHoldRes = await control('a', HOLDS_PATH, 'POST', { routes: [['GET', '/boards']] })
    const pipeDropHoldId = ((await pipeDropHoldRes.json()) as { hold: number }).hold
    const warnings: Error[] = []
    const onWarning = (w: Error): void => {
      warnings.push(w)
    }
    const baseListenersBySock = new WeakMap<Socket, number>()
    const onConnection = (s: Socket): void => {
      baseListenersBySock.set(s, s.listenerCount('close'))
    }
    process.on('warning', onWarning)
    started.server.on('connection', onConnection)
    try {
      let dropServerSock: Socket | undefined
      const dropResponses: ServerResponse[] = []
      const onDropReq = (req: IncomingMessage, res: ServerResponse): void => {
        if (req.url?.includes('/blob/64') === true) {
          dropServerSock ??= req.socket
          dropResponses.push(res)
        }
      }
      started.server.on('request', onDropReq)
      try {
        const dropSock = createConnection({ host: pipeHost, port: Number(pipePort) }, () => {
          const queuedBlobs = Array.from(
            { length: 6 },
            () =>
              `GET /_run/a/blob/64 HTTP/1.1\r\nHost: ${pipeHost}\r\nx-simworld-tenant: s1\r\n\r\n`,
          ).join('')
          dropSock.write(
            `GET /_run/a/boards HTTP/1.1\r\nHost: ${pipeHost}\r\nx-simworld-tenant: s1\r\n\r\n` +
              queuedBlobs,
          )
        })
        dropSock.on('error', () => undefined)
        await control('a', `${HOLDS_PATH}/${String(pipeDropHoldId)}`, 'GET')
        // Wait until all 7 requests are noted and all 6 queued paced responses have
        // entered deliverProfiled and submitted their first 4-byte chunk to Node.
        let activeRows = (await getRequests('a')).requests
        for (
          let i = 0;
          i < 100 &&
          (activeRows.length < 7 ||
            activeRows
              .slice(1)
              .some((r) => r.status !== 200 || r.response_body_bytes_written !== 4));
          i += 1
        ) {
          await new Promise((r) => setTimeout(r, 2))
          activeRows = (await getRequests('a')).requests
        }
        assert.equal(activeRows.length, 7)
        assert.equal(dropResponses.length, 6)
        assert.ok(
          activeRows.slice(1).every((r) => r.status === 200 && r.response_body_bytes_written === 4),
          'queued paced responses submitted their first 4-byte chunk while response 1 was held',
        )
        assert.ok(
          dropResponses.every((r) => r.listenerCount('close') >= 2),
          'each queued response attached both accounting and delivery close listeners',
        )
        assert.ok(
          dropServerSock !== undefined,
          'captured server socket for pipeline disconnect test',
        )
        const dropBaseListeners = baseListenersBySock.get(dropServerSock)
        assert.ok(dropBaseListeners !== undefined, 'recorded listener baseline for pipeline socket')
        // Node attaches 1 close listener for the active ServerResponse plus
        // simworld's single shared socket watcher (constant across 7 requests).
        const listenersDuring = dropServerSock.listenerCount('close')
        assert.ok(
          listenersDuring <= dropBaseListeners + 2,
          `shared socket close listener avoids per-response accumulation (got ${String(listenersDuring)} vs base ${String(dropBaseListeners)})`,
        )
        dropSock.destroy()
        let dropRows = (await getRequests('a')).requests
        for (let i = 0; i < 100 && dropRows.some((r) => r.outcome === 'pending'); i += 1) {
          await new Promise((r) => setTimeout(r, 2))
          dropRows = (await getRequests('a')).requests
        }
        assert.equal(dropRows.length, 7)
        assert.deepEqual(
          dropRows.map((r) => r.outcome),
          Array.from({ length: 7 }, () => 'closed'),
          'held and all 6 queued pipelined requests settle as closed on socket disconnect',
        )
        assert.deepEqual(
          dropRows.slice(1).map((r) => r.response_body_bytes_written),
          Array.from({ length: 6 }, () => 4),
          'ordinary paced chunks handed to Node before disconnect stay counted in ledger',
        )
        for (
          let i = 0;
          i < 50 &&
          (dropServerSock.listenerCount('close') >= listenersDuring ||
            dropResponses.some((r) => r.listenerCount('close') > 0));
          i += 1
        ) {
          await new Promise((r) => setTimeout(r, 2))
        }
        assert.ok(
          dropServerSock.listenerCount('close') < listenersDuring,
          `shared socket close listener detached after disconnect (got ${String(dropServerSock.listenerCount('close'))} vs during ${String(listenersDuring)})`,
        )
        assert.deepEqual(
          dropResponses.map((r) => r.listenerCount('close')),
          Array.from({ length: 6 }, () => 0),
          'queued delivery and accounting res close listeners detached after disconnect',
        )
      } finally {
        started.server.off('request', onDropReq)
      }
      await control('a', `${HOLDS_PATH}/${String(pipeDropHoldId)}`, 'DELETE')

      // Normal keep-alive completion also detaches the shared socket close listener.
      await control('a', PROFILE_PATH, 'POST', {
        routes: [{ method: 'GET', route: '/blob/:bytes', bytes_per_sec: 10_000, chunk_bytes: 8 }],
      })
      await control('a', REQUESTS_PATH, 'POST', {})
      let kaServerSock: Socket | undefined
      const onKaReq = (req: IncomingMessage): void => {
        if (req.url?.includes('/blob/16') === true) kaServerSock ??= req.socket
      }
      started.server.on('request', onKaReq)
      const kaSock = createConnection({ host: pipeHost, port: Number(pipePort) }, () => {
        kaSock.write(
          `GET /_run/a/blob/16 HTTP/1.1\r\nHost: ${pipeHost}\r\nx-simworld-tenant: s1\r\n\r\n` +
            `GET /_run/a/blob/16 HTTP/1.1\r\nHost: ${pipeHost}\r\nx-simworld-tenant: s1\r\n\r\n`,
        )
      })
      kaSock.on('error', () => undefined)
      kaSock.resume()
      try {
        let kaRows = (await getRequests('a')).requests
        for (
          let i = 0;
          i < 100 && (kaRows.length < 2 || kaRows.some((r) => r.outcome === 'pending'));
          i += 1
        ) {
          await new Promise((r) => setTimeout(r, 2))
          kaRows = (await getRequests('a')).requests
        }
        assert.equal(kaRows.length, 2)
        assert.deepEqual(
          kaRows.map((r) => [r.outcome, r.response_body_bytes_written]),
          [
            ['finished', 16],
            ['finished', 16],
          ],
        )
        assert.ok(kaServerSock !== undefined)
        const kaBaseListeners = baseListenersBySock.get(kaServerSock)
        assert.ok(kaBaseListeners !== undefined, 'recorded listener baseline for keep-alive socket')
        for (let i = 0; i < 50 && kaServerSock.listenerCount('close') > kaBaseListeners; i += 1) {
          await new Promise((r) => setTimeout(r, 2))
        }
        assert.equal(
          kaServerSock.listenerCount('close'),
          kaBaseListeners,
          'idle keep-alive socket has zero remaining simworld close listeners',
        )
      } finally {
        started.server.off('request', onKaReq)
        kaSock.destroy()
      }
      assert.deepEqual(
        warnings.filter((w) => w.name === 'MaxListenersExceededWarning'),
        [],
        'pipelined delivery never triggers MaxListenersExceededWarning',
      )
    } finally {
      started.server.off('connection', onConnection)
      process.off('warning', onWarning)
    }

    // Run-only runTokenPattern (no `(?<tenant>...)` capture) with explicit `/_run/a`
    // prefix: body cannot change run or tenant even on gws `/token`, so slow POST
    // keeps ordinal 0 ahead of an overtaking GET.
    const runOnlySim = {
      ...selftestSim,
      config: {
        ...selftestSim.config,
        runTokenPattern: '^run:(?<run>[A-Za-z0-9._-]+)$',
      },
      requestToken: refreshToken,
      requestTokenReadsBody: refreshTokenReadsBody,
      routes: () => [
        ...selftestSim.routes(),
        route('POST', '/token', () => ({ status: 200, body: { ok: true } })),
      ],
    }
    const runOnly = await start(runOnlySim, { fixtureRoot: FIXTURES })
    try {
      await runOnly.runtime.reset({ run: 'a', tenants: ['default'] })
      const roUnder = (path: string): string => `${runOnly.endpoint}/_run/a${path}`
      await fetch(roUnder(PROFILE_PATH), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ default: { delay_ms: 0, jitter_ms: 5, seed: jitterSeed } }),
      })
      const roObserved = spyProfile(runOnly.runtime.state('a').of('default').profile)
      const roArrived = new Promise<void>((resolve) => {
        runOnly.server.once('request', () => {
          resolve()
        })
      })
      const roPost = request(roUnder('/token'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      })
      const roDone = new Promise<number>((resolve, reject) => {
        roPost.on('response', (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        })
        roPost.on('error', reject)
      })
      roPost.write('refresh_token=')
      await roArrived
      assert.equal((await fetch(roUnder('/boards'))).status, 200)
      roPost.end('run:other')
      assert.equal(await roDone, 200)
      assert.deepEqual(
        roObserved,
        [
          { method: 'GET', path: '/boards', delayMs: delay1 },
          { method: 'POST', path: '/token', delayMs: delay0 },
        ],
        'run-only pattern: earlier POST /token keeps ordinal 0 while overtaking GET takes ordinal 1',
      )
    } finally {
      await runOnly.close()
    }

    // Arrival-ordinal contract for faulted arrivals: faults bypass delivery delay
    // while occupying their arrival slot, so the following handler request gets ordinal 1.
    await control('a', PROFILE_PATH, 'POST', {
      default: { delay_ms: 0, jitter_ms: 5, seed: jitterSeed },
    })
    const faultObserved = spyProfile(runtime.state('a').of('s1').profile)
    await control('a', FAULTS_PATH, 'POST', {
      plans: [{ method: 'GET', route: '/boards', status: 503 }],
    })
    assert.equal(
      (await fetch(under('a', '/boards'), { headers: { 'x-simworld-tenant': 's1' } })).status,
      503,
    )
    assert.equal(
      (await fetch(under('a', '/boards'), { headers: { 'x-simworld-tenant': 's1' } })).status,
      200,
    )
    assert.deepEqual(
      faultObserved.map((o) => o.delayMs),
      [delay0, delay1],
      'faulted arrival occupies ordinal 0 so following handler request gets ordinal 1',
    )
  } finally {
    await started.close()
  }

  // Catch-all route (like Notion) + requestToken hook + requestTokenReadsBody:
  // 1. Control polling must never advance the jitter ordinal.
  // 2. When `requestTokenReadsBody` reports false for a route (or no body is sent),
  //    uploads still reserve at ingress even under credential routing (`runTokenPattern`).
  // 3. `Authorization: token ignored` on a `tenantFromBearer` sim must NOT falsely
  //    reserve in `default` when the form body routes the request to tenant `acme`.
  const hookSim = {
    ...selftestSim,
    config: {
      ...selftestSim.config,
      tenantFromBearer: true,
      runTokenPattern: '^run:(?<run>[A-Za-z0-9._-]+):(?<tenant>[A-Za-z0-9._-]+)$',
    },
    requestToken: (
      headers: Record<string, string | string[] | undefined>,
      url: URL,
      body: Buffer,
    ) => {
      const type = headers['content-type']
      const one = Array.isArray(type) ? type[0] : type
      if (one?.startsWith('application/x-www-form-urlencoded')) {
        return new URLSearchParams(body.toString('utf8')).get('token') ?? undefined
      }
      return url.pathname === '/token'
        ? (new URLSearchParams(body.toString('utf8')).get('refresh_token') ?? undefined)
        : undefined
    },
    requestTokenReadsBody: (
      headers: Record<string, string | string[] | undefined>,
      url: URL,
    ): boolean => {
      const type = headers['content-type']
      const one = Array.isArray(type) ? type[0] : type
      return (
        url.pathname === '/token' || (one?.startsWith('application/x-www-form-urlencoded') ?? false)
      )
    },
    routes: () => [
      ...selftestSim.routes(),
      route('POST', '/form', (ctx) => ({ status: 200, body: { tenant: ctx.tenant } })),
      route('GET', '/*rest', () => ({ status: 200, body: { catchAll: true } })),
    ],
  }
  const hooked = await start(hookSim, { fixtureRoot: FIXTURES })
  try {
    await hooked.runtime.reset({ run: 'a', tenants: ['default', 'acme'] })
    const hookUnder = (path: string): string => `${hooked.endpoint}/_run/a${path}`
    const hookControl = (
      path: string,
      method: string,
      body?: JsonValue,
      tenant = 'default',
    ): Promise<Response> =>
      fetch(hookUnder(path), {
        method,
        headers: { 'Content-Type': 'application/json', 'x-simworld-tenant': tenant },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    let seed = 0
    let d0 = 0
    let d1 = 0
    for (let s = 0; s < 500; s += 1) {
      const p = new Profile()
      p.set(parseProfileBody({ default: { delay_ms: 0, jitter_ms: 5, seed: s } }, () => true))
      const a = p.resolve('GET', '/boards', '/boards', '')?.delayMs ?? 0
      const b = p.resolve('GET', '/boards', '/boards', '')?.delayMs ?? 0
      if (a >= 4 && b <= 1 && a !== b) {
        seed = s
        d0 = a
        d1 = b
        break
      }
    }
    await hookControl(REQUESTS_PATH, 'POST', {})
    await hookControl(PROFILE_PATH, 'POST', { default: { delay_ms: 0, jitter_ms: 5, seed } })
    assert.equal(hooked.runtime.hasActiveProfile(), true)
    const hookedObserved = spyProfile(hooked.runtime.state('a').of('default').profile)
    // Poll control endpoints repeatedly even though `GET /*rest` is registered.
    assert.equal((await hookControl(REQUESTS_PATH, 'GET')).status, 200)
    assert.equal((await hookControl(PROFILE_PATH, 'GET')).status, 200)

    // `Authorization: token ignored` with form body `token=acme` must route to
    // `acme` without falsely consuming `default`'s ordinal 0 at ingress.
    const formRes = await fetch(hookUnder('/form'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: 'token ignored',
      },
      body: 'token=acme',
    })
    assert.equal(formRes.status, 200)
    assert.deepEqual(await formRes.json(), { tenant: 'acme' })

    // Slow JSON upload with NO explicit tenant/auth header (body cannot supply
    // a token per requestTokenReadsBody) must still get `default`'s ordinal 0
    // even when overtaken by a later GET.
    const arrived = new Promise<void>((resolve) => {
      hooked.server.once('request', () => {
        resolve()
      })
    })
    const up = request(hookUnder('/boards/brd_1/cards'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    })
    const upDone = new Promise<number>((resolve, reject) => {
      up.on('response', (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      up.on('error', reject)
    })
    up.write('{"title":')
    await arrived
    assert.equal((await fetch(hookUnder('/boards'))).status, 200)
    up.end('"hooked"}')
    assert.equal(await upDone, 201)
    assert.deepEqual(
      hookedObserved,
      [
        { method: 'GET', path: '/boards', delayMs: d1 },
        { method: 'POST', path: '/boards/brd_1/cards', delayMs: d0 },
      ],
      'earlier JSON upload keeps default ordinal 0 while overtaking GET gets ordinal 1',
    )
    // Vendor tenantHeader precedence: when runTokenPattern is set and a body
    // token can override the vendor header, ingress must NOT falsely reserve
    // ordinal 0 in the vendor header's tenant (`old`) when dispatch routes to `new`.
    const vendorSim = {
      ...selftestSim,
      config: {
        ...selftestSim.config,
        tenantHeader: 'x-vendor-tenant',
        runTokenPattern: '^run:(?<run>[A-Za-z0-9._-]+):(?<tenant>[A-Za-z0-9._-]+)$',
      },
      requestToken: slackRequestToken,
      requestTokenReadsBody: slackRequestTokenReadsBody,
      routes: () => [
        ...selftestSim.routes(),
        route('POST', '/form', (ctx) => ({ status: 200, body: { tenant: ctx.tenant } })),
      ],
    }
    const vendorStarted = await start(vendorSim, { fixtureRoot: FIXTURES })
    try {
      await vendorStarted.runtime.reset({ run: 'a', tenants: ['old', 'new'] })
      const vUnder = (path: string): string => `${vendorStarted.endpoint}/_run/a${path}`
      await fetch(vUnder(PROFILE_PATH), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-simworld-tenant': 'old' },
        body: JSON.stringify({ default: { delay_ms: 0, jitter_ms: 5, seed } }),
      })
      const oldObserved = spyProfile(vendorStarted.runtime.state('a').of('old').profile)
      const routedToNew = await fetch(vUnder('/form'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'x-vendor-tenant': 'old',
        },
        body: 'token=run:a:new',
      })
      assert.equal(routedToNew.status, 200)
      assert.deepEqual(await routedToNew.json(), { tenant: 'new' })
      // The first real request to `old` must still receive ordinal 0.
      assert.equal(
        (await fetch(vUnder('/boards'), { headers: { 'x-vendor-tenant': 'old' } })).status,
        200,
      )
      assert.deepEqual(
        oldObserved,
        [{ method: 'GET', path: '/boards', delayMs: d0 }],
        'vendor tenant header did not lose ordinal 0 to body-credential request',
      )

      // Production gwsSim + slackSim token hooks reserve at ingress for non-body-token uploads,
      // and empty form POSTs with no framing or Content-Length: 00 keep ordinal 0 ahead of pipelined GET.
      for (const [label, hook] of [
        [
          'gws',
          {
            requestToken: refreshToken,
            requestTokenReadsBody: refreshTokenReadsBody,
          },
        ],
        [
          'slack',
          {
            requestToken: slackRequestToken,
            requestTokenReadsBody: slackRequestTokenReadsBody,
          },
        ],
      ] as const) {
        const prodSim = {
          ...selftestSim,
          config: {
            ...selftestSim.config,
            tenantFromBearer: true,
            runTokenPattern: '^run:(?<run>[A-Za-z0-9._-]+):(?<tenant>[A-Za-z0-9._-]+)$',
          },
          ...hook,
          routes: () => [
            ...selftestSim.routes(),
            route('POST', '/form', (ctx) => ({ status: 200, body: { tenant: ctx.tenant } })),
          ],
        }
        const prod = await start(prodSim, { fixtureRoot: FIXTURES })
        try {
          await prod.runtime.reset({ run: 'default', tenants: ['default'] })
          const pUnder = (path: string): string => `${prod.endpoint}${path}`
          await fetch(pUnder(PROFILE_PATH), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ default: { delay_ms: 0, jitter_ms: 5, seed } }),
          })
          const prodObserved = spyProfile(prod.runtime.state('default').of('default').profile)
          const gotArrived = new Promise<void>((resolve) => {
            prod.server.once('request', () => {
              resolve()
            })
          })
          const slow = request(pUnder('/boards/brd_1/cards'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
          })
          const slowDone = new Promise<number>((resolve, reject) => {
            slow.on('response', (res) => {
              res.resume()
              resolve(res.statusCode ?? 0)
            })
            slow.on('error', reject)
          })
          slow.write('{"title":')
          await gotArrived
          assert.equal((await fetch(pUnder('/boards'))).status, 200)
          slow.end(`"${label}"}`)
          assert.equal(await slowDone, 201)
          assert.deepEqual(
            prodObserved,
            [
              { method: 'GET', path: '/boards', delayMs: d1 },
              { method: 'POST', path: '/boards/brd_1/cards', delayMs: d0 },
            ],
            `${label} production hook: slow JSON upload kept ordinal 0 and overtaking GET took ordinal 1`,
          )

          // Pipelined empty form POST (no framing and Content-Length: 00) before GET.
          for (const framing of ['', 'Content-Length: 00\r\n']) {
            await fetch(pUnder(REQUESTS_PATH), { method: 'POST' })
            await fetch(pUnder(PROFILE_PATH), {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ default: { delay_ms: 0, jitter_ms: 5, seed } }),
            })
            prodObserved.length = 0
            const { hostname, port } = new URL(prod.endpoint)
            await new Promise<void>((resolve, reject) => {
              const sock = createConnection({ host: hostname, port: Number(port) }, () => {
                sock.write(
                  `POST /form HTTP/1.1\r\nHost: ${hostname}\r\nContent-Type: application/x-www-form-urlencoded\r\n${framing}\r\n` +
                    `GET /boards HTTP/1.1\r\nHost: ${hostname}\r\nConnection: close\r\n\r\n`,
                )
              })
              sock.on('error', reject)
              sock.on('end', () => resolve())
              sock.resume()
            })
            const rows = ((await (await fetch(pUnder(REQUESTS_PATH))).json()) as RequestsResponse)
              .requests
            assert.equal(rows.length, 2)
            assert.deepEqual(
              prodObserved,
              [
                { method: 'POST', path: '/form', delayMs: d0 },
                { method: 'GET', path: '/boards', delayMs: d1 },
              ],
              `${label} empty POST (${framing.trim() || 'no-framing'}) kept ordinal 0 ahead of pipelined GET`,
            )
          }
        } finally {
          await prod.close()
        }
      }
    } finally {
      await vendorStarted.close()
    }

    await hooked.runtime.drop('a')
    assert.equal(
      hooked.runtime.hasActiveProfile(),
      false,
      'drop clears runtime active profile count',
    )
    assert.equal(
      hooked.runtime.hasActiveRequests(),
      false,
      'drop clears runtime active requests count',
    )

    // Body-dependent token hook returning a fallback on EMPTY_BUFFER must NOT
    // spend the fallback tenant's jitter ordinal when the body changes tenant.
    const fallbackHookSim = {
      ...selftestSim,
      config: { ...selftestSim.config, tenantFromBearer: true },
      requestTokenReadsBody: () => true,
      requestToken: (
        _headers: Record<string, string | string[] | undefined>,
        _url: URL,
        body: Buffer,
      ) => new URLSearchParams(body.toString('utf8')).get('tenant') ?? 'default',
      routes: () => [
        ...selftestSim.routes(),
        route('POST', '/switch', (ctx) => ({ status: 200, body: { tenant: ctx.tenant } })),
      ],
    }
    const fb = await start(fallbackHookSim, { fixtureRoot: FIXTURES })
    try {
      await fb.runtime.reset({ run: 'a', tenants: ['default', 'acme'] })
      const fbUnder = (path: string): string => `${fb.endpoint}/_run/a${path}`
      await fetch(fbUnder(PROFILE_PATH), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ default: { delay_ms: 0, jitter_ms: 5, seed } }),
      })
      const fbObserved = spyProfile(fb.runtime.state('a').of('default').profile)
      const switchRes = await fetch(fbUnder('/switch'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'tenant=acme',
      })
      assert.deepEqual(await switchRes.json(), { tenant: 'acme' })
      // First real request to `default` must still receive ordinal 0.
      assert.equal((await fetch(fbUnder('/boards'))).status, 200)
      assert.deepEqual(
        fbObserved,
        [{ method: 'GET', path: '/boards', delayMs: d0 }],
        'body-dependent hook with empty-buffer fallback did not spend default ordinal 0',
      )
    } finally {
      await fb.close()
    }

    // Unscoped reset (`tenantKind: 'none'`) with a non-default tenant list still
    // clears the canonical `default` control state (including armed profiles).
    const unscopedSim = {
      config: {
        ...selftestSim.config,
        tenantKind: 'none' as const,
      },
      routes: () => [route('GET', '/ping', () => ({ status: 200, body: { ok: true } }))],
    }
    const unscoped = await start(unscopedSim, {})
    try {
      await unscoped.runtime.reset({ run: 'a' })
      await fetch(`${unscoped.endpoint}/_run/a${PROFILE_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ default: { delay_ms: 40 } }),
      })
      assert.equal(unscoped.runtime.hasActiveProfile(), true)
      const resetRes = await fetch(`${unscoped.endpoint}/_run/a/reset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tenants: ['other'] }),
      })
      assert.equal(resetRes.status, 200)
      assert.equal(
        unscoped.runtime.hasActiveProfile(),
        false,
        'unscoped reset clears canonical default profile even when tenants omits default',
      )
      // With profiles and capture both off, routed requests skip Profile.resolve.
      assert.equal(unscoped.runtime.hasActiveRequests(), false)
      const disabledObserved = spyProfile(unscoped.runtime.state('a').of('default').profile)
      assert.equal((await fetch(`${unscoped.endpoint}/_run/a/ping`)).status, 200)
      assert.deepEqual(
        disabledObserved,
        [],
        'disabled fast path skips Profile.resolve when profiles and capture are off',
      )
    } finally {
      await unscoped.close()
    }
  } finally {
    await hooked.close()
  }
  process.stdout.write('profile regressions passed\n')
}
