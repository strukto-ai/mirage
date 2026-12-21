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
import { readFileSync } from 'node:fs'
import { Clock, Minter, open, start } from '../../engine/index.ts'
import type { JsonValue } from '../../engine/index.ts'
import { onedriveSim } from './sim.ts'
import { writeFile } from './store.ts'

const TENANT = 'selftest-onedrive'
const AUTH = { Authorization: `Bearer ${TENANT}` }

type Json = Record<string, JsonValue>

let checks = 0

function check(name: string, ok: boolean, detail = ''): void {
  checks += 1
  const line = `  ${ok ? 'ok  ' : 'FAIL'} ${String(checks).padStart(2, '0')} ${name}`
  process.stdout.write(detail === '' ? `${line}\n` : `${line}  [${detail}]\n`)
  if (!ok) throw new Error(`onedrive selftest failed: ${name} ${detail}`)
}

async function rawGet(
  url: string,
  headers: Record<string, string> = AUTH,
): Promise<{ status: number; text: string; body: Json }> {
  const res = await fetch(url, { headers })
  const text = await res.text()
  const body = text === '' ? {} : (JSON.parse(text) as Json)
  return { status: res.status, text, body }
}

async function putFile(base: string, path: string, content: string): Promise<Json> {
  const encoded = path.split('/').map(encodeURIComponent).join('/')
  const res = await fetch(`${base}/me/drive/root:/${encoded}:/content`, {
    method: 'PUT',
    headers: { ...AUTH, 'Content-Type': 'application/octet-stream' },
    body: content,
  })
  assert.equal(res.status, 200, `PUT ${path} -> ${String(res.status)}`)
  return (await res.json()) as Json
}

async function mkdir(base: string, parent: string, name: string): Promise<Json> {
  const encoded = parent.split('/').filter(Boolean).map(encodeURIComponent).join('/')
  const url =
    encoded === ''
      ? `${base}/me/drive/root/children`
      : `${base}/me/drive/root:/${encoded}:/children`
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, folder: {} }),
  })
  assert.equal(res.status, 200, `mkdir ${parent}/${name} -> ${String(res.status)}`)
  return (await res.json()) as Json
}

async function reset(base: string, world?: Json): Promise<void> {
  const res = await fetch(`${base}/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(
      world === undefined
        ? { tenants: [TENANT], fixture: 'v1', epoch: '2026-03-01T00:00:00Z' }
        : { tenants: [TENANT], world: { tables: world }, epoch: '2026-03-01T00:00:00Z' },
    ),
  })
  assert.equal(res.status, 200, `/reset -> ${String(res.status)} ${await res.text()}`)
}

async function collectPages(
  firstUrl: string,
): Promise<{ items: Json[]; pages: number; links: string[] }> {
  const items: Json[] = []
  const links: string[] = []
  let next: string | undefined = firstUrl
  let pages = 0
  while (next !== undefined) {
    pages += 1
    assert.ok(pages <= 20, `pagination loop exceeded 20 pages at ${next}`)
    const res = await rawGet(next)
    assert.equal(res.status, 200, `GET ${next} -> ${String(res.status)} ${res.text}`)
    const value = res.body.value
    assert.ok(Array.isArray(value), 'collection response has value array')
    for (const item of value) items.push(item as Json)
    const link = res.body['@odata.nextLink']
    if (typeof link === 'string') {
      links.push(link)
      next = link
    } else {
      next = undefined
    }
  }
  return { items, pages, links }
}

async function checkProjectionAndPaging(endpoint: string): Promise<void> {
  await reset(endpoint)
  await putFile(endpoint, 'c.txt', '12345')
  await putFile(endpoint, 'a.txt', '12')
  await putFile(endpoint, 'b.txt', '1234567890')
  await putFile(endpoint, 'd.txt', '1')
  await mkdir(endpoint, '', 'sub')

  // $select byte drop and omitted facets on children
  const full = await rawGet(`${endpoint}/me/drive/root/children`)
  const slim = await rawGet(`${endpoint}/me/drive/root/children?$select=id,name,folder`)
  check(
    'children $select drops payload bytes',
    slim.status === 200 && slim.text.length < full.text.length,
    `${String(slim.text.length)} < ${String(full.text.length)}`,
  )
  const slimItems = slim.body.value as Json[]
  const fileEntry = slimItems.find((i) => i.name === 'a.txt') ?? {}
  const folderEntry = slimItems.find((i) => i.name === 'sub') ?? {}
  check(
    'children $select omits unselected facets on files and folders',
    Object.keys(fileEntry).sort().join(',') === 'id,name' &&
      Object.keys(folderEntry).sort().join(',') === 'folder,id,name',
    `${Object.keys(fileEntry).join(',')} | ${Object.keys(folderEntry).join(',')}`,
  )

  // Mirage emptiness probe: $top=1&$select=id
  const probe = await rawGet(`${endpoint}/me/drive/root/children?$top=1&$select=id`)
  const probeItems = probe.body.value as Json[]
  check(
    'emptiness probe $top=1&$select=id returns 1 id-only item and nextLink',
    probe.status === 200 &&
      probeItems.length === 1 &&
      Object.keys(probeItems[0] ?? {}).join(',') === 'id' &&
      typeof probe.body['@odata.nextLink'] === 'string',
    probe.text,
  )

  // $top=2 pagination across 5 children preserving $select and $orderby
  const walked = await collectPages(
    `${endpoint}/me/drive/root/children?$orderby=name%20desc&$select=id,name&$top=2`,
  )
  check(
    'children $top=2 walks 3 pages in $orderby=name desc order',
    walked.pages === 3 &&
      JSON.stringify(walked.items.map((i) => i.name)) ===
        JSON.stringify(['sub', 'd.txt', 'c.txt', 'b.txt', 'a.txt']) &&
      walked.items.every((i) => Object.keys(i).sort().join(',') === 'id,name'),
    `${String(walked.pages)} pages: ${walked.items.map((i) => String(i.name)).join(',')}`,
  )

  // $orderby by size desc BEFORE $select strips size and BEFORE $top slices
  const bySize = await rawGet(
    `${endpoint}/me/drive/root/children?$orderby=size%20desc&$select=id,name&$top=2`,
  )
  const bySizeNames = (bySize.body.value as Json[]).map((i) => i.name)
  check(
    'children $orderby=size desc sorts before $select and $top',
    JSON.stringify(bySizeNames) === JSON.stringify(['b.txt', 'c.txt']),
    JSON.stringify(bySizeNames),
  )

  // $orderby by size asc with equal-size tie-break (name asc)
  await putFile(endpoint, 'e.txt', '12')
  const bySizeAsc = await rawGet(
    `${endpoint}/me/drive/root/children?$orderby=size%20asc&$select=name`,
  )
  const bySizeAscNames = (bySizeAsc.body.value as Json[]).map((i) => i.name)
  check(
    'children $orderby=size asc breaks equal-size ties by name asc',
    JSON.stringify(bySizeAscNames) ===
      JSON.stringify(['sub', 'd.txt', 'a.txt', 'e.txt', 'c.txt', 'b.txt']),
    JSON.stringify(bySizeAscNames),
  )

  // $orderby by lastModifiedDateTime desc
  const byTime = await rawGet(
    `${endpoint}/me/drive/root/children?$orderby=lastModifiedDateTime%20desc&$select=name&$top=2`,
  )
  const byTimeNames = (byTime.body.value as Json[]).map((i) => i.name)
  check(
    'children $orderby=lastModifiedDateTime desc sorts newest first',
    JSON.stringify(byTimeNames) === JSON.stringify(['e.txt', 'sub']),
    JSON.stringify(byTimeNames),
  )

  // Equivalent instants (Z vs .000Z), fractional seconds, and sub-ms timezone offsets sort accurately
  await reset(endpoint, {
    graphFiles: [
      {
        drive: 'default',
        path: '0-early-year-1.txt',
        content: Buffer.from('frac-needle').toString('base64'),
        size: 11,
        ctag: 'c:t0a',
        etag: 't0a',
        modified: '0050-03-01T00:00:00.000100Z',
      },
      {
        drive: 'default',
        path: '0-early-year-2.txt',
        content: Buffer.from('frac-needle').toString('base64'),
        size: 11,
        ctag: 'c:t0b',
        etag: 't0b',
        modified: '0050-03-01T00:00:00.000200Z',
      },
      {
        drive: 'default',
        path: 'b-zero-ms.txt',
        content: Buffer.from('frac-needle').toString('base64'),
        size: 11,
        ctag: 'c:t1',
        etag: 't1',
        modified: '2026-03-01T00:00:00.000Z',
      },
      {
        drive: 'default',
        path: 'a-zero.txt',
        content: Buffer.from('frac-needle').toString('base64'),
        size: 11,
        ctag: 'c:t2',
        etag: 't2',
        modified: '2026-03-01T00:00:00Z',
      },
      {
        drive: 'default',
        path: 'd-subms-z.txt',
        content: Buffer.from('frac-needle').toString('base64'),
        size: 11,
        ctag: 'c:t3',
        etag: 't3',
        modified: '2026-03-01T00:00:00.000100Z',
      },
      {
        drive: 'default',
        path: 'c-subms-tz.txt',
        content: Buffer.from('frac-needle').toString('base64'),
        size: 11,
        ctag: 'c:t4',
        etag: 't4',
        modified: '2026-03-01T01:00:00.000200+01:00',
      },
      {
        drive: 'default',
        path: 'e-half-sec.txt',
        content: Buffer.from('frac-needle').toString('base64'),
        size: 11,
        ctag: 'c:t5',
        etag: 't5',
        modified: '2026-03-01T00:00:00.5000000001Z',
      },
      {
        drive: 'default',
        path: 'e-half-sec-2.txt',
        content: Buffer.from('frac-needle').toString('base64'),
        size: 11,
        ctag: 'c:t5b',
        etag: 't5b',
        modified: '2026-03-01T00:00:00.5000000002Z',
      },
      {
        drive: 'default',
        path: 'f-invalid-feb30.txt',
        content: Buffer.from('frac-needle').toString('base64'),
        size: 11,
        ctag: 'c:t6',
        etag: 't6',
        modified: '2026-02-30T00:00:00Z',
      },
    ],
  })
  const fracChildren = await rawGet(
    `${endpoint}/me/drive/root/children?$orderby=lastModifiedDateTime%20asc&$select=name`,
  )
  const fracSearch = await rawGet(
    `${endpoint}/me/drive/root/search(q='frac-needle')?$orderby=lastModifiedDateTime%20asc&$select=name`,
  )
  const fracChildrenDesc = await rawGet(
    `${endpoint}/me/drive/root/children?$orderby=lastModifiedDateTime%20desc&$select=name`,
  )
  const fracSearchDesc = await rawGet(
    `${endpoint}/me/drive/root/search(q='frac-needle')?$orderby=lastModifiedDateTime%20desc&$select=name`,
  )
  const wantTimeOrder = [
    '0-early-year-1.txt',
    '0-early-year-2.txt',
    'a-zero.txt',
    'b-zero-ms.txt',
    'd-subms-z.txt',
    'c-subms-tz.txt',
    'e-half-sec.txt',
    'e-half-sec-2.txt',
    'f-invalid-feb30.txt',
  ]
  const wantTimeDesc = [
    'e-half-sec-2.txt',
    'e-half-sec.txt',
    'c-subms-tz.txt',
    'd-subms-z.txt',
    'a-zero.txt',
    'b-zero-ms.txt',
    '0-early-year-2.txt',
    '0-early-year-1.txt',
    'f-invalid-feb30.txt',
  ]
  check(
    'normalized instants preserve tie-breakers, arbitrary precision, and invalid-last ordering in asc and desc',
    JSON.stringify((fracChildren.body.value as Json[]).map((i) => i.name)) ===
      JSON.stringify(wantTimeOrder) &&
      JSON.stringify((fracSearch.body.value as Json[]).map((i) => i.name)) ===
        JSON.stringify(wantTimeOrder) &&
      JSON.stringify((fracChildrenDesc.body.value as Json[]).map((i) => i.name)) ===
        JSON.stringify(wantTimeDesc) &&
      JSON.stringify((fracSearchDesc.body.value as Json[]).map((i) => i.name)) ===
        JSON.stringify(wantTimeDesc),
    `${fracChildren.text} | ${fracChildrenDesc.text}`,
  )

  // Restore files for item GET / search checks below
  await reset(endpoint)
  await putFile(endpoint, 'a.txt', '12')

  // Pagination under /_run/<id> keeps runPrefix exactly once across all pages
  const runBase = `${endpoint}/_run/r-page`
  await reset(runBase)
  for (const name of ['f1.txt', 'f2.txt', 'f3.txt', 'f4.txt', 'f5.txt']) {
    await putFile(runBase, name, name)
  }
  const runWalk = await collectPages(`${runBase}/me/drive/root/children?$top=2&$select=name`)
  check(
    'nextLink under /_run/<id> preserves runPrefix once on every page',
    runWalk.pages === 3 &&
      runWalk.items.length === 5 &&
      runWalk.links.length === 2 &&
      runWalk.links.every(
        (link) => link.includes('/_run/r-page/me/drive/') && !link.includes('/_run/r-page/_run/'),
      ),
    runWalk.links.join(' | '),
  )

  // $batch subrequests: follow returned nextLink, isolate QueryError and malformed % escapes (path, query, unmatched)
  const batchRes = await fetch(`${runBase}/$batch`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requests: [
        { id: '1', method: 'GET', url: '/me/drive/root/children?$top=2&$select=name' },
        { id: '2', method: 'GET', url: '/me/drive/root/children?$top=0' },
        { id: '3', method: 'GET', url: '/me/drive/root:/bad%ZZ' },
        { id: '4', method: 'GET', url: '/me/drive/root/children?$select=%ZZ' },
        { id: '5', method: 'GET', url: '/unmatched%ZZ' },
        { id: '6', method: 'GET', url: '/me/drive/root/%C0%AF/../children' },
        { id: '7', method: 'GET', url: 'https://evil.example/me/drive/root/children?$top=1' },
        { id: '8', method: 'GET', url: '//evil.example/me/drive/root/children?$top=1' },
        { id: '9', method: 'GET', url: '/a/..//evil.example/foo' },
        { id: '10', method: 'GET', url: '\thttp://evil.example/me/drive/root/children' },
        { id: '11', method: 'GET', url: '/me/drive/root:/f1.txt:/createUploadSession' },
        { id: '12', method: 'GET', url: '/me/drive/root:/f1.txt:/copy' },
      ],
    }),
  })
  const batchBody = (await batchRes.json()) as {
    responses: { id: string; status: number; body: Json }[]
  }
  const byBatchId = (id: string) => batchBody.responses.find((r) => r.id === id)
  const firstBatch = byBatchId('1')
  const batchNext = String(firstBatch?.body['@odata.nextLink'] ?? '')
  const batchRest = batchNext === '' ? { items: [], pages: 0 } : await collectPages(batchNext)
  const badEntries = ['2', '3', '4', '5', '6', '7', '8', '9', '10'].map((id) => byBatchId(id))
  const blockedMutations = ['11', '12'].map((id) => byBatchId(id))
  const dupBatchRes = await fetch(`${runBase}/$batch`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requests: [
        { id: 'same', method: 'GET', url: '/me/drive/root/children' },
        { id: 'SAME', method: 'GET', url: '/me/drive/root/children' },
      ],
    }),
  })
  const dupBatchBody = (await dupBatchRes.json()) as Json
  check(
    '$batch nextLink pages cleanly and rejects invalid, absolute, control-char, duplicate-id, and mutating GET subrequests',
    batchRes.status === 200 &&
      firstBatch?.status === 200 &&
      batchNext.startsWith(`${runBase}/me/drive/root/children`) &&
      !batchNext.includes('/_run/r-page/_run/') &&
      JSON.stringify(batchRest.items.map((i) => i.name)) ===
        JSON.stringify(['f3.txt', 'f4.txt', 'f5.txt']) &&
      badEntries.every(
        (r) => r?.status === 400 && (r.body.error as Json | undefined)?.code === 'invalidRequest',
      ) &&
      blockedMutations.every(
        (r) => r?.status === 405 && (r.body.error as Json | undefined)?.code === 'notAllowed',
      ) &&
      dupBatchRes.status === 400 &&
      (dupBatchBody.error as Json | undefined)?.code === 'invalidRequest',
    `${badEntries
      .map((r) => `${String(r?.status)}:${String((r?.body.error as Json | undefined)?.code)}`)
      .join(
        ',',
      )} | mut=${blockedMutations.map((r) => String(r?.status)).join(',')} | dup=${String(dupBatchRes.status)}`,
  )

  // $batch with query-selected _run and _tenant preserves both in @odata.nextLink and @odata.deltaLink
  const qParams = '_run=r-query&_tenant=t-query'
  await fetch(`${endpoint}/reset?${qParams}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ epoch: '2026-03-01T00:00:00Z' }),
  })
  for (const name of ['q1.txt', 'q2.txt', 'q3.txt']) {
    const putQ = await fetch(`${endpoint}/me/drive/root:/${name}:/content?${qParams}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: name,
    })
    assert.equal(putQ.status, 200)
  }
  const qBatchRes = await fetch(`${endpoint}/$batch?${qParams}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requests: [
        { id: 'p', method: 'GET', url: '/me/drive/root/children?$top=2&$select=name' },
        { id: 'd', method: 'GET', url: '/me/drive/root/delta' },
      ],
    }),
  })
  const qBatchBody = (await qBatchRes.json()) as {
    responses: { id: string; status: number; body: Json }[]
  }
  const qPageLink = String(
    qBatchBody.responses.find((r) => r.id === 'p')?.body['@odata.nextLink'] ?? '',
  )
  const qDeltaResEntry = qBatchBody.responses.find((r) => r.id === 'd')
  const qDeltaLink = String(qDeltaResEntry?.body['@odata.deltaLink'] ?? '')
  const qDownloadUrl = String(
    ((qDeltaResEntry?.body.value ?? []) as Json[]).find((i) => i.name === 'q1.txt')?.[
      '@microsoft.graph.downloadUrl'
    ] ?? '',
  )
  // Follow continuation links and downloadUrl with NO Authorization header so only run/tenant identity applies
  const qDlRes = await fetch(qDownloadUrl)
  const qDlText = await qDlRes.text()
  const qPage2Res = await fetch(qPageLink)
  const qPage2 = (await qPage2Res.json()) as Json
  await fetch(`${endpoint}/me/drive/root:/q4.txt:/content?${qParams}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: 'q4',
  })
  const qDelta2Res = await fetch(qDeltaLink)
  const qDelta2 = (await qDelta2Res.json()) as Json
  check(
    '$batch continuation and download links preserve query-selected _run and _tenant',
    qBatchRes.status === 200 &&
      qPageLink.includes('_run=r-query') &&
      qPageLink.includes('_tenant=t-query') &&
      qDeltaLink.includes('_run=r-query') &&
      qDeltaLink.includes('_tenant=t-query') &&
      qDlRes.status === 200 &&
      qDlText === 'q1.txt' &&
      qPage2Res.status === 200 &&
      JSON.stringify(((qPage2.value ?? []) as Json[]).map((i) => i.name)) ===
        JSON.stringify(['q3.txt']) &&
      qDelta2Res.status === 200 &&
      JSON.stringify(((qDelta2.value ?? []) as Json[]).map((i) => i.name)) ===
        JSON.stringify(['q4.txt']),
    `next=${qPageLink} | delta=${qDeltaLink} | dl=${String(qDlRes.status)}:${qDlText}`,
  )

  // Header-selected run/tenant takes precedence over conflicting query params in downloadUrl, nextLink, and deltaLink
  await fetch(`${endpoint}/reset`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-simworld-run': 'r-hdr',
      'x-simworld-tenant': 't-hdr',
    },
    body: JSON.stringify({ epoch: '2026-03-01T00:00:00Z' }),
  })
  for (const name of ['h1.txt', 'h2.txt']) {
    const putH = await fetch(`${endpoint}/me/drive/root:/${name}:/content`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        'x-simworld-run': 'r-hdr',
        'x-simworld-tenant': 't-hdr',
      },
      body: name,
    })
    assert.equal(putH.status, 200)
  }
  const hdrRes = await fetch(
    `${endpoint}/me/drive/root/children?$top=1&_run=r-wrong&_tenant=t-wrong`,
    { headers: { 'x-simworld-run': 'r-hdr', 'x-simworld-tenant': 't-hdr' } },
  )
  const hdrBody = (await hdrRes.json()) as Json
  const hdrItem = ((hdrBody.value ?? []) as Json[])[0] ?? {}
  const hdrDl = String(hdrItem['@microsoft.graph.downloadUrl'] ?? '')
  const hdrNext = String(hdrBody['@odata.nextLink'] ?? '')
  const hdrDlRes = await fetch(hdrDl)
  const hdrDlText = await hdrDlRes.text()
  const hdrNextRes = await fetch(hdrNext)
  const hdrNextBody = (await hdrNextRes.json()) as Json
  // Header-only tenant selection (NO ?_tenant query param) must still emit _tenant in nextLink/deltaLink
  const hdrOnlyRes = await fetch(`${endpoint}/me/drive/root/children?$top=1`, {
    headers: { 'x-simworld-run': 'r-hdr', 'x-simworld-tenant': 't-hdr' },
  })
  const hdrOnlyNext = String(((await hdrOnlyRes.json()) as Json)['@odata.nextLink'] ?? '')
  const hdrOnlyFollow = await fetch(hdrOnlyNext)
  const hdrOnlyFollowBody = (await hdrOnlyFollow.json()) as Json
  // Explicit ?_tenant=default with Bearer alice must keep _tenant=default in nextLink so Bearer alice does not hijack page 2
  await fetch(`${endpoint}/reset?_run=r-hdr&_tenant=default`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ epoch: '2026-03-01T00:00:00Z' }),
  })
  for (const name of ['def1.txt', 'def2.txt']) {
    const putD = await fetch(
      `${endpoint}/me/drive/root:/${name}:/content?_run=r-hdr&_tenant=default`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: name,
      },
    )
    assert.equal(putD.status, 200)
  }
  const defWithBearer = await fetch(
    `${endpoint}/me/drive/root/children?$top=1&_run=r-hdr&_tenant=default`,
    { headers: { Authorization: 'Bearer alice' } },
  )
  const defWithBearerNext = String(((await defWithBearer.json()) as Json)['@odata.nextLink'] ?? '')
  const defPage2Res = await fetch(defWithBearerNext, { headers: { Authorization: 'Bearer alice' } })
  const defPage2Body = (await defPage2Res.json()) as Json
  check(
    'generated download and continuation links follow resolved header run/tenant (including explicit default tenant)',
    hdrRes.status === 200 &&
      hdrDl.includes('/_run/r-hdr/') &&
      hdrDl.includes('_tenant=t-hdr') &&
      !hdrDl.includes('r-wrong') &&
      hdrNext.includes('_run=r-hdr') &&
      hdrNext.includes('_tenant=t-hdr') &&
      !hdrNext.includes('r-wrong') &&
      !hdrNext.includes('t-wrong') &&
      hdrDlRes.status === 200 &&
      hdrDlText === 'h1.txt' &&
      hdrNextRes.status === 200 &&
      JSON.stringify(((hdrNextBody.value ?? []) as Json[]).map((i) => i.name)) ===
        JSON.stringify(['h2.txt']) &&
      hdrOnlyRes.status === 200 &&
      hdrOnlyNext.includes('_tenant=t-hdr') &&
      hdrOnlyFollow.status === 200 &&
      JSON.stringify(((hdrOnlyFollowBody.value ?? []) as Json[]).map((i) => i.name)) ===
        JSON.stringify(['h2.txt']) &&
      defWithBearer.status === 200 &&
      defWithBearerNext.includes('_tenant=default') &&
      defPage2Res.status === 200 &&
      JSON.stringify(((defPage2Body.value ?? []) as Json[]).map((i) => i.name)) ===
        JSON.stringify(['def2.txt']),
    `dl=${hdrDl} (${String(hdrDlRes.status)}:${hdrDlText}) | next=${hdrNext} | defNext=${defWithBearerNext}`,
  )

  // Item GET and /items/:id $select + /me/drive $select
  const fullItem = await rawGet(`${endpoint}/me/drive/root:/a.txt`)
  const slimItem = await rawGet(`${endpoint}/me/drive/root:/a.txt?$select=id,name`)
  const id = String(fullItem.body.id)
  const byIdSlim = await rawGet(
    `${endpoint}/me/drive/items/${encodeURIComponent(id)}?$select=id,name,parentReference`,
  )
  check(
    'item GET and /items/:id honor $select',
    slimItem.status === 200 &&
      slimItem.text.length < fullItem.text.length &&
      Object.keys(slimItem.body).sort().join(',') === 'id,name' &&
      Object.keys(byIdSlim.body).sort().join(',') === 'id,name,parentReference',
    `${Object.keys(slimItem.body).join(',')} | ${Object.keys(byIdSlim.body).join(',')}`,
  )

  const driveTypeOnly = await rawGet(`${endpoint}/me/drive?$select=driveType`)
  const quotaOnly = await rawGet(`${endpoint}/me/drive?$select=quota`)
  check(
    '/me/drive honors $select=driveType and $select=quota',
    Object.keys(driveTypeOnly.body).join(',') === 'driveType' &&
      driveTypeOnly.body.driveType === 'personal' &&
      Object.keys(quotaOnly.body).join(',') === 'quota',
    `${driveTypeOnly.text} | ${Object.keys(quotaOnly.body).join(',')}`,
  )

  // Search $select, $top pagination, and $expand=versions
  await putFile(endpoint, 's1.txt', 'needle alpha v1')
  await putFile(endpoint, 's1.txt', 'needle alpha v2')
  await putFile(endpoint, 's2.txt', 'needle beta')
  await putFile(endpoint, 's3.txt', 'needle gamma')
  const searchFull = await rawGet(`${endpoint}/me/drive/root/search(q='needle')`)
  const searchWalk = await collectPages(
    `${endpoint}/me/drive/root/search(q='needle')?$select=id&$top=2`,
  )
  const searchExpanded = await rawGet(
    `${endpoint}/me/drive/root/search(q='needle')?$select=id&$expand=versions&$orderby=name asc`,
  )
  const searchBadExpand = await rawGet(`${endpoint}/me/drive/root/search(q='needle')?$expand=bogus`)
  const expandedHits = (searchExpanded.body.value ?? []) as Json[]
  const s1Expanded = expandedHits[0] ?? {}
  const s1Versions = (s1Expanded.versions ?? []) as Json[]
  check(
    'search honors $select, $top pagination, and $expand=versions',
    searchFull.status === 200 &&
      searchWalk.pages === 2 &&
      searchWalk.items.length === 3 &&
      searchWalk.items.every((i) => Object.keys(i).join(',') === 'id') &&
      searchExpanded.status === 200 &&
      Object.keys(s1Expanded).sort().join(',') === 'id,versions' &&
      JSON.stringify(s1Versions.map((v) => v.id)) === JSON.stringify(['2.0', '1.0']) &&
      searchBadExpand.status === 400 &&
      (searchBadExpand.body.error as Json | undefined)?.code === 'invalidRequest',
    `${String(searchWalk.pages)} pages, ${String(searchWalk.items.length)} items, s1=${JSON.stringify(s1Versions.map((v) => v.id))}`,
  )

  // $skiptoken past end returns empty value with no nextLink
  const pastEnd = await rawGet(`${endpoint}/me/drive/root/children?$top=2&$skiptoken=skip:99`)
  check(
    '$skiptoken past end returns empty value with no nextLink',
    pastEnd.status === 200 && JSON.stringify(pastEnd.body) === '{"value":[]}',
    pastEnd.text,
  )

  // Invalid OData options fail 400 invalidRequest
  for (const [label, q] of [
    ['$top=0', '$top=0'],
    ['$top=-1', '$top=-1'],
    ['$top=abc', '$top=abc'],
    ['$orderby=bogus', '$orderby=bogus'],
    ['$expand=bogus', '$expand=bogus'],
    ['$skiptoken=bad', '$skiptoken=bad'],
  ] as const) {
    const bad = await rawGet(`${endpoint}/me/drive/root/children?${q}`)
    check(
      `invalid ${label} returns 400 invalidRequest`,
      bad.status === 400 && (bad.body.error as Json | undefined)?.code === 'invalidRequest',
      `${String(bad.status)} ${bad.text}`,
    )
  }
}

async function checkVersionsExpand(endpoint: string): Promise<void> {
  await reset(endpoint)
  const firstWrite = await putFile(endpoint, 'v.txt', 'v1')
  const secondWrite = await putFile(endpoint, 'v.txt', 'v2-updated')

  const meta = await rawGet(`${endpoint}/me/drive/root:/v.txt`)
  const expanded = await rawGet(`${endpoint}/me/drive/root:/v.txt?$expand=versions`)
  const expandedSlim = await rawGet(`${endpoint}/me/drive/root:/v.txt?$select=id&$expand=versions`)
  const listDefault = await rawGet(`${endpoint}/me/drive/root/children`)
  const listExpanded = await rawGet(`${endpoint}/me/drive/root/children?$expand=versions`)
  const deltaDefault = await rawGet(`${endpoint}/me/drive/root/delta`)

  const deltaFile = (deltaDefault.body.value as Json[]).find((i) => i.name === 'v.txt') ?? {}
  const listFile = (listDefault.body.value as Json[]).find((i) => i.name === 'v.txt') ?? {}
  const listExpandedFile = (listExpanded.body.value as Json[]).find((i) => i.name === 'v.txt') ?? {}
  const versions = (expanded.body.versions ?? []) as Json[]

  check(
    'versions is omitted without $expand=versions on GET, children, delta, and writes',
    !('versions' in firstWrite) &&
      !('versions' in secondWrite) &&
      !('versions' in meta.body) &&
      !('versions' in listFile) &&
      !('versions' in deltaFile),
    Object.keys(meta.body).join(','),
  )
  check(
    'createdDateTime remains first version timestamp when versions is omitted',
    typeof meta.body.createdDateTime === 'string' &&
      meta.body.createdDateTime === firstWrite.createdDateTime &&
      meta.body.createdDateTime !== meta.body.lastModifiedDateTime &&
      deltaFile.createdDateTime === firstWrite.createdDateTime,
    `${String(meta.body.createdDateTime)} vs ${String(meta.body.lastModifiedDateTime)}`,
  )
  check(
    '$expand=versions emits versions newest-first on item GET, $select+$expand, and children',
    JSON.stringify(versions.map((v) => v.id)) === JSON.stringify(['2.0', '1.0']) &&
      Object.keys(expandedSlim.body).sort().join(',') === 'id,versions' &&
      Array.isArray(listExpandedFile.versions) &&
      (listExpandedFile.versions as Json[]).length === 2,
    JSON.stringify(versions.map((v) => v.id)),
  )

  // Delta continuation preserves $select and $expand=versions across deltaLink (including token=latest)
  const latestDelta = await rawGet(
    `${endpoint}/me/drive/root/delta?token=latest&$select=id,name&$expand=versions`,
  )
  const deltaLink = String(latestDelta.body['@odata.deltaLink'] ?? '')
  await putFile(endpoint, 'v.txt', 'v3-delta')
  const nextDelta = await rawGet(deltaLink)
  const nextDeltaFile = (nextDelta.body.value as Json[]).find((i) => i.name === 'v.txt') ?? {}
  check(
    'delta continuation preserves $select and $expand=versions',
    nextDelta.status === 200 &&
      Object.keys(nextDeltaFile).sort().join(',') === 'id,name,versions' &&
      Array.isArray(nextDeltaFile.versions) &&
      (nextDeltaFile.versions as Json[]).length === 3,
    nextDelta.text,
  )

  // Scoped delta emits removals when a file or subfolder is moved out of the scoped folder
  await putFile(endpoint, 'scope/example.txt', 'inside')
  await putFile(endpoint, 'scope/sub/nested.txt', 'deep')
  const scopedInit = await rawGet(`${endpoint}/me/drive/root:/scope:/delta`)
  const scopedLink = String(scopedInit.body['@odata.deltaLink'] ?? '')
  const moveOutFile = await fetch(`${endpoint}/me/drive/root:/scope/example.txt`, {
    method: 'PATCH',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'example.txt', parentReference: { path: '/drive/root:' } }),
  })
  const moveOutDir = await fetch(`${endpoint}/me/drive/root:/scope/sub`, {
    method: 'PATCH',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'moved_sub', parentReference: { path: '/drive/root:' } }),
  })
  const scopedNext = await rawGet(scopedLink)
  const scopedDeletedNames = (scopedNext.body.value as Json[])
    .filter((i) => i.deleted !== undefined)
    .map((i) => String(i.name))
    .sort()
  check(
    'scoped delta emits removals when files or folders move out of scope',
    scopedInit.status === 200 &&
      moveOutFile.status === 200 &&
      moveOutDir.status === 200 &&
      scopedNext.status === 200 &&
      JSON.stringify(scopedDeletedNames) === JSON.stringify(['example.txt', 'nested.txt', 'sub']),
    scopedNext.text,
  )

  // Overwriting seeded files advances sequences past seeded GraphChange / GraphVersion high-water marks
  await reset(endpoint, {
    graphFiles: [
      {
        drive: 'default',
        path: 'seeded.txt',
        content: Buffer.from('original').toString('base64'),
        size: 8,
        ctag: 'c:seed1',
        etag: 'seed1',
        modified: '2025-01-15T12:00:00Z',
        seq: 5,
      },
      {
        drive: 'default',
        path: 'versioned.txt',
        content: Buffer.from('v1-seed').toString('base64'),
        size: 7,
        ctag: 'c:seed2',
        etag: 'seed2',
        modified: '2025-02-01T12:00:00Z',
        seq: 6,
      },
      {
        drive: 'default',
        path: 'sparse.txt',
        content: Buffer.from('v2-only').toString('base64'),
        size: 7,
        ctag: 'c:seed3',
        etag: 'seed3',
        modified: '2025-03-01T12:00:00Z',
        seq: 7,
      },
    ],
    graphVersions: [
      {
        drive: 'default',
        path: 'versioned.txt',
        versionId: '1.0',
        modified: '2025-02-01T12:00:00Z',
        content: Buffer.from('v1-seed').toString('base64'),
        seq: 15,
      },
      {
        drive: 'default',
        path: 'sparse.txt',
        versionId: '9007199254740992.0',
        modified: '2025-03-01T12:00:00Z',
        content: Buffer.from('v2-only').toString('base64'),
        seq: 16,
      },
    ],
    graphChanges: [
      { drive: 'default', itemId: 'default:file:5', path: 'seeded.txt', seq: 5 },
      { drive: 'default', itemId: 'default:file:6', path: 'versioned.txt', seq: 20 },
    ],
  })
  await putFile(endpoint, 'seeded.txt', 'overwritten')
  await putFile(endpoint, 'versioned.txt', 'v2-overwritten')
  await putFile(endpoint, 'sparse.txt', 'v3-overwritten')
  const seededAfter = await rawGet(`${endpoint}/me/drive/root:/seeded.txt?$expand=versions`)
  const versionedAfter = await rawGet(`${endpoint}/me/drive/root:/versioned.txt?$expand=versions`)
  const sparseAfter = await rawGet(`${endpoint}/me/drive/root:/sparse.txt?$expand=versions`)
  const deltaFrom20 = await rawGet(`${endpoint}/me/drive/root/delta?token=20`)
  const seededVers = (seededAfter.body.versions ?? []) as Json[]
  const versionedVers = (versionedAfter.body.versions ?? []) as Json[]
  const sparseVers = (sparseAfter.body.versions ?? []) as Json[]
  const deltaNames = (deltaFrom20.body.value as Json[]).map((i) => i.name)
  check(
    'overwrites after seeded high-water seqs and large sparse versions preserve createdDateTime, version order, and delta continuation',
    seededAfter.status === 200 &&
      seededAfter.body.createdDateTime === '2025-01-15T12:00:00Z' &&
      seededAfter.body.lastModifiedDateTime !== '2025-01-15T12:00:00Z' &&
      JSON.stringify(seededVers.map((v) => v.id)) === JSON.stringify(['2.0', '1.0']) &&
      versionedAfter.body.createdDateTime === '2025-02-01T12:00:00Z' &&
      JSON.stringify(versionedVers.map((v) => v.id)) === JSON.stringify(['2.0', '1.0']) &&
      sparseAfter.status === 200 &&
      sparseAfter.body.createdDateTime === '2025-03-01T12:00:00Z' &&
      JSON.stringify(sparseVers.map((v) => v.id)) ===
        JSON.stringify(['9007199254740993.0', '9007199254740992.0']) &&
      JSON.stringify(deltaNames) === JSON.stringify(['seeded.txt', 'versioned.txt', 'sparse.txt']),
    `${String(seededAfter.body.createdDateTime)} | ${String(sparseAfter.body.createdDateTime)} | ${JSON.stringify(deltaNames)}`,
  )

  // Seeded MAX_SAFE_INTEGER sequence refuses overflow cleanly without corrupting reads; out-of-range seeds fail 400
  const maxSeq = Number.MAX_SAFE_INTEGER
  await reset(endpoint, {
    graphFiles: [
      {
        drive: 'default',
        path: 'maxseq.txt',
        content: Buffer.from('safe').toString('base64'),
        size: 4,
        ctag: 'c:max1',
        etag: 'max1',
        modified: '2025-04-01T00:00:00Z',
        seq: 1,
      },
    ],
    graphVersions: [
      {
        drive: 'default',
        path: 'maxseq.txt',
        versionId: '1.0',
        modified: '2025-04-01T00:00:00Z',
        content: Buffer.from('safe').toString('base64'),
        seq: maxSeq,
      },
    ],
  })
  const overflowPut = await fetch(`${endpoint}/me/drive/root:/unrelated.txt:/content`, {
    method: 'PUT',
    headers: { ...AUTH, 'Content-Type': 'application/octet-stream' },
    body: 'should-refuse',
  })
  const overflowBody = (await overflowPut.json()) as Json
  const readAfterOverflow = await rawGet(`${endpoint}/me/drive/root:/maxseq.txt?$expand=versions`)
  const badSeedRes = await fetch(`${endpoint}/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      world: {
        tables: {
          graphVersions: [
            {
              drive: 'default',
              path: 'bad.txt',
              versionId: '1.0',
              modified: '2025-04-01T00:00:00Z',
              content: Buffer.from('x').toString('base64'),
              seq: maxSeq + 1,
            },
          ],
        },
      },
    }),
  })
  const negSeedRes = await fetch(`${endpoint}/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      world: {
        tables: {
          graphVersions: [
            {
              drive: 'default',
              path: 'bad.txt',
              versionId: '1.0',
              modified: '2025-04-01T00:00:00Z',
              content: Buffer.from('x').toString('base64'),
              seq: -1,
            },
          ],
        },
      },
    }),
  })
  check(
    'seeded sequence bounds refuse overflow before writing and reject out-of-range seeds',
    overflowPut.status === 400 &&
      (overflowBody.error as Json | undefined)?.code === 'invalidRequest' &&
      readAfterOverflow.status === 200 &&
      ((readAfterOverflow.body.versions ?? []) as Json[]).length === 1 &&
      badSeedRes.status === 400 &&
      negSeedRes.status === 400,
    `put=${String(overflowPut.status)}, read=${String(readAfterOverflow.status)}, hi=${String(badSeedRes.status)}, neg=${String(negSeedRes.status)}`,
  )

  // Duplicate seeded GraphFile seqs in the same drive are rejected; deleting a seeded file does not reuse its ID
  const dupFileSeed = await fetch(`${endpoint}/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      world: {
        tables: {
          graphFiles: [
            {
              drive: 'default',
              path: 'dup1.txt',
              content: Buffer.from('a').toString('base64'),
              size: 1,
              ctag: 'c:d1',
              etag: 'd1',
              modified: '2025-04-01T00:00:00Z',
              seq: 4,
            },
            {
              drive: 'default',
              path: 'dup2.txt',
              content: Buffer.from('b').toString('base64'),
              size: 1,
              ctag: 'c:d2',
              etag: 'd2',
              modified: '2025-04-01T00:00:00Z',
              seq: 4,
            },
          ],
        },
      },
    }),
  })
  await reset(endpoint, {
    graphFiles: [
      {
        drive: 'default',
        path: 'old.txt',
        content: Buffer.from('old').toString('base64'),
        size: 3,
        ctag: 'c:old',
        etag: 'old',
        modified: '2025-04-01T00:00:00Z',
        seq: 4,
      },
    ],
  })
  const initIdDelta = await rawGet(`${endpoint}/me/drive/root/delta`)
  const initIdDeltaLink = String(initIdDelta.body['@odata.deltaLink'] ?? '')
  const delOld = await fetch(`${endpoint}/me/drive/root:/old.txt`, {
    method: 'DELETE',
    headers: AUTH,
  })
  const createdFresh = await fetch(`${endpoint}/me/drive/root:/fresh.txt:/content`, {
    method: 'PUT',
    headers: { ...AUTH, 'Content-Type': 'application/octet-stream' },
    body: 'fresh',
  })
  const createdFreshBody = (await createdFresh.json()) as Json
  const afterDelDelta = await rawGet(initIdDeltaLink)
  const afterDelItems = (afterDelDelta.body.value ?? []) as Json[]
  check(
    'seeded file seq uniqueness is enforced and deleted seeded file IDs are never reused',
    dupFileSeed.status === 400 &&
      delOld.status === 204 &&
      createdFresh.status === 200 &&
      createdFreshBody.id !== 'default:file:4' &&
      afterDelItems.some((i) => i.id === 'default:file:4' && i.deleted !== undefined) &&
      afterDelItems.some((i) => i.id === createdFreshBody.id && i.name === 'fresh.txt'),
    `dup=${String(dupFileSeed.status)}, newId=${String(createdFreshBody.id)}, delta=${afterDelDelta.text}`,
  )

  // Compound mutations roll back rows, minter, and clock atomically on overflow; upload/monitor respect bounds & seeded tokens
  await reset(endpoint, {
    graphFiles: [
      {
        drive: 'default',
        path: 'src.txt',
        content: Buffer.from('src').toString('base64'),
        size: 3,
        ctag: 'c:src',
        etag: 'src',
        modified: '2025-04-01T00:00:00Z',
        seq: 1,
      },
      {
        drive: 'default',
        path: 'dst.txt',
        content: Buffer.from('dst').toString('base64'),
        size: 3,
        ctag: 'c:dst',
        etag: 'dst',
        modified: '2025-04-01T00:00:00Z',
        seq: 2,
      },
    ],
    graphChanges: [
      { drive: 'default', itemId: 'default:file:1', path: 'src.txt', seq: maxSeq - 1 },
    ],
  })
  const badPatch = await fetch(
    `${endpoint}/me/drive/root:/src.txt?@microsoft.graph.conflictBehavior=replace`,
    {
      method: 'PATCH',
      headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'dst.txt' }),
    },
  )
  const dstAfterBadPatch = await rawGet(`${endpoint}/me/drive/root:/dst.txt`)

  // Refused write that ticks the clock before overflowing rolls the clock back so the next tick stays at +1s
  await reset(endpoint, {
    graphChanges: [{ drive: 'default', itemId: 'default:file:1', path: 'x.txt', seq: maxSeq }],
  })
  const tickOverflowPut = await fetch(`${endpoint}/me/drive/root:/rolled-clock.txt:/content`, {
    method: 'PUT',
    headers: { ...AUTH, 'Content-Type': 'application/octet-stream' },
    body: 'fail-after-tick',
  })
  const nextTickRes = await fetch(`${endpoint}/me/drive/root:/probe.txt:/createUploadSession`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  })
  const nextTickBody = (await nextTickRes.json()) as Json

  // Upload finalization overflow keeps upload session intact; drive seq reaching MAX_SAFE_INTEGER blocks new upload session
  await reset(endpoint, {
    graphVersions: [
      {
        drive: 'default',
        path: 'pinned.txt',
        versionId: '1.0',
        modified: '2025-04-01T00:00:00Z',
        content: Buffer.from('x').toString('base64'),
        seq: maxSeq,
      },
    ],
    graphUploads: [
      {
        token: 'u1',
        drive: 'default',
        path: 'up.txt',
        buffer: Buffer.from('').toString('base64'),
        behavior: 'replace',
        seq: 1,
      },
    ],
  })
  const badChunk = await fetch(`${endpoint}/upload/${TENANT}/u1?_tenant=${TENANT}`, {
    method: 'PUT',
    headers: { 'Content-Range': 'bytes 0-1/2' },
    body: 'ok',
  })
  const retryChunk = await fetch(`${endpoint}/upload/${TENANT}/u1?_tenant=${TENANT}`, {
    method: 'PUT',
    headers: { 'Content-Range': 'bytes 0-0/2' },
    body: 'a',
  })

  // Drive seq at MAX_SAFE_INTEGER - 1 advances minter to MAX_SAFE_INTEGER; next upload session creation refuses cleanly
  await reset(endpoint, {
    graphDrives: [
      {
        key: 'd-near-max',
        siteId: 'site-main',
        name: 'NearMax',
        driveType: 'documentLibrary',
        isDefault: false,
        seq: maxSeq - 1,
      },
    ],
  })
  const addDrv = await fetch(`${endpoint}/drives/d-at-max`, { method: 'PUT', headers: AUTH })
  const badUploadOpen = await fetch(`${endpoint}/me/drive/root:/x.txt:/createUploadSession`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  })

  // Copy avoids colliding seeded monitor token and rolls back copy when monitor seq overflows
  await reset(endpoint, {
    graphFiles: [
      {
        drive: 'default',
        path: 'orig.txt',
        content: Buffer.from('copyme').toString('base64'),
        size: 6,
        ctag: 'c:orig',
        etag: 'orig',
        modified: '2025-04-01T00:00:00Z',
        seq: 1,
      },
    ],
    graphMonitors: [{ token: 'op1', payload: '{"status":"completed"}', seq: 0 }],
  })
  const copyOk = await fetch(`${endpoint}/me/drive/root:/orig.txt:/copy`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'dup.txt', parentReference: { path: '/drive/root:' } }),
  })
  const copyOkLoc = copyOk.headers.get('location') ?? ''
  await reset(endpoint, {
    graphFiles: [
      {
        drive: 'default',
        path: 'orig.txt',
        content: Buffer.from('copyme').toString('base64'),
        size: 6,
        ctag: 'c:orig',
        etag: 'orig',
        modified: '2025-04-01T00:00:00Z',
        seq: 1,
      },
    ],
    graphMonitors: [{ token: 'opmax', payload: '{"status":"completed"}', seq: maxSeq }],
  })
  const copyOverflow = await fetch(`${endpoint}/me/drive/root:/orig.txt:/copy`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'rolledback.txt', parentReference: { path: '/drive/root:' } }),
  })
  const rolledBackCopy = await rawGet(`${endpoint}/me/drive/root:/rolledback.txt`)
  check(
    'compound mutations roll back atomically (including clock) and upload/monitor respect bounds and seeded tokens',
    badPatch.status === 400 &&
      dstAfterBadPatch.status === 200 &&
      tickOverflowPut.status === 400 &&
      nextTickRes.status === 200 &&
      nextTickBody.expirationDateTime === '2026-03-01T00:00:01Z' &&
      badChunk.status === 400 &&
      retryChunk.status === 202 &&
      addDrv.status === 200 &&
      badUploadOpen.status === 400 &&
      copyOk.status === 202 &&
      !copyOkLoc.includes('/op1?') &&
      copyOverflow.status === 400 &&
      rolledBackCopy.status === 404,
    `patch=${String(badPatch.status)}/${String(dstAfterBadPatch.status)} clock=${String(tickOverflowPut.status)}/${String(nextTickBody.expirationDateTime)} chunk=${String(badChunk.status)}/${String(retryChunk.status)} up=${String(addDrv.status)}/${String(badUploadOpen.status)} copy=${String(copyOk.status)}/${String(copyOverflow.status)}/${String(rolledBackCopy.status)}`,
  )

  // Upload conflicts keep sessions intact (file + folder), completed seeded upload tokens are never reissued, and seeded eTag/cTag are reserved
  await reset(endpoint, {
    graphDirs: [
      {
        drive: 'default',
        path: 'target-dir',
        created: '2025-04-01T00:00:00Z',
        modified: '2025-04-01T00:00:00Z',
        seq: 1,
      },
    ],
    graphFiles: [
      {
        drive: 'default',
        path: 'existing.txt',
        content: Buffer.from('v1').toString('base64'),
        size: 2,
        ctag: 'c:default-tag1',
        etag: 'default-tag1',
        modified: '2025-04-01T00:00:00Z',
        seq: 2,
      },
      {
        drive: 'default',
        path: 'sibling-high-tag.txt',
        content: Buffer.from('s').toString('base64'),
        size: 1,
        ctag: 'c:default-tag10',
        etag: 'default-tag10',
        modified: '2025-04-01T00:00:00Z',
        seq: 3,
      },
    ],
    graphUploads: [
      {
        token: 'u5',
        drive: 'default',
        path: 'fresh-up.txt',
        buffer: Buffer.from('').toString('base64'),
        behavior: 'fail',
        seq: 0,
      },
      {
        token: 'u-file-conflict',
        drive: 'default',
        path: 'existing.txt',
        buffer: Buffer.from('').toString('base64'),
        behavior: 'fail',
        seq: 1,
      },
      {
        token: 'u-dir-conflict',
        drive: 'default',
        path: 'target-dir',
        buffer: Buffer.from('').toString('base64'),
        behavior: 'replace',
        seq: 2,
      },
    ],
  })
  const fileConflictFinal = await fetch(
    `${endpoint}/upload/${TENANT}/u-file-conflict?_tenant=${TENANT}`,
    { method: 'PUT', headers: { 'Content-Range': 'bytes 0-1/2' }, body: 'no' },
  )
  const fileConflictStillOpen = await fetch(
    `${endpoint}/upload/${TENANT}/u-file-conflict?_tenant=${TENANT}`,
    { method: 'PUT', headers: { 'Content-Range': 'bytes 0-0/2' }, body: 'a' },
  )
  const dirConflictFinal = await fetch(
    `${endpoint}/upload/${TENANT}/u-dir-conflict?_tenant=${TENANT}`,
    { method: 'PUT', headers: { 'Content-Range': 'bytes 0-1/2' }, body: 'no' },
  )
  const dirStillFolder = await rawGet(`${endpoint}/me/drive/root:/target-dir`)
  const finishSeededToken = await fetch(`${endpoint}/upload/${TENANT}/u5?_tenant=${TENANT}`, {
    method: 'PUT',
    headers: { 'Content-Range': 'bytes 0-1/2' },
    body: 'hi',
  })
  const nextUploadRes = await fetch(`${endpoint}/me/drive/root:/another.txt:/createUploadSession`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  })
  const nextUploadUrl = String(((await nextUploadRes.json()) as Json).uploadUrl ?? '')
  const overwriteSeededTag = await fetch(`${endpoint}/me/drive/root:/existing.txt:/content`, {
    method: 'PUT',
    headers: { ...AUTH, 'Content-Type': 'application/octet-stream' },
    body: 'v2-changed',
  })
  const overwriteSeededBody = (await overwriteSeededTag.json()) as Json
  const stalePatch = await fetch(`${endpoint}/me/drive/root:/existing.txt`, {
    method: 'PATCH',
    headers: { ...AUTH, 'Content-Type': 'application/json', 'If-Match': 'default-tag1' },
    body: JSON.stringify({ name: 'renamed.txt' }),
  })
  check(
    'upload conflicts preserve sessions, completed seeded tokens are not reissued, and seeded tags are never reused on overwrite',
    fileConflictFinal.status === 409 &&
      fileConflictStillOpen.status === 202 &&
      dirConflictFinal.status === 409 &&
      dirStillFolder.status === 200 &&
      dirStillFolder.body.folder !== undefined &&
      dirStillFolder.body.file === undefined &&
      finishSeededToken.status === 201 &&
      nextUploadRes.status === 200 &&
      !nextUploadUrl.includes('/u5?') &&
      overwriteSeededTag.status === 200 &&
      overwriteSeededBody.eTag !== 'default-tag1' &&
      overwriteSeededBody.eTag !== 'default-tag10' &&
      overwriteSeededBody.cTag !== 'c:default-tag1' &&
      overwriteSeededBody.cTag !== 'c:default-tag10' &&
      stalePatch.status === 412,
    `fc=${String(fileConflictFinal.status)}/${String(fileConflictStillOpen.status)} dc=${String(dirConflictFinal.status)} nextUp=${nextUploadUrl} tag=${String(overwriteSeededBody.eTag)} patch=${String(stalePatch.status)}`,
  )

  // Direct-SQLite seed with no GraphSeq('tag') row: first overwrite of existing.txt (tag1) must backfill sibling (tag10) and mint >10
  const directDb = open(':memory:')
  try {
    directDb.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'))
    const seedFile = directDb.prepare(
      'INSERT INTO GraphFile (tenant, drive, path, content, size, ctag, etag, modified, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    seedFile.run(
      'direct',
      'default',
      'existing.txt',
      Buffer.from('v1'),
      2,
      'c:default-tag1',
      'default-tag1',
      '2025-04-01T00:00:00Z',
      1,
    )
    seedFile.run(
      'direct',
      'default',
      'sibling.txt',
      Buffer.from('s'),
      1,
      'c:default-tag10',
      'default-tag10',
      '2025-04-01T00:00:00Z',
      2,
    )
    const overwritten = await writeFile(
      {
        db: directDb,
        tenant: 'direct',
        clock: new Clock('2026-03-01T00:00:00Z'),
        minter: new Minter('global', '{kind}{n}'),
      },
      'default',
      'existing.txt',
      new Uint8Array(Buffer.from('v2')),
      true,
    )
    const mintedTagNum = Number(/^default-tag(\d+)$/.exec(overwritten.etag)?.[1] ?? '0')
    check(
      'direct-SQLite first overwrite backfills higher-tagged sibling before reserving tag floor',
      mintedTagNum > 10 && overwritten.ctag === `c:${overwritten.etag}`,
      `etag=${overwritten.etag}, ctag=${overwritten.ctag}`,
    )
  } finally {
    directDb.close()
  }

  // Simple PUT over a folder, upload beneath an existing file, and moving/copying a folder into its own subtree are refused cleanly
  const putOverDir = await fetch(`${endpoint}/me/drive/root:/target-dir:/content`, {
    method: 'PUT',
    headers: { ...AUTH, 'Content-Type': 'application/octet-stream' },
    body: 'nope',
  })
  const openUnderFile = await fetch(
    `${endpoint}/me/drive/root:/existing.txt/child.txt:/createUploadSession`,
    { method: 'POST', headers: { ...AUTH, 'Content-Type': 'application/json' }, body: '{}' },
  )
  const underFileUrl = String(((await openUnderFile.json()) as Json).uploadUrl ?? '')
  const finishUnderFile = await fetch(underFileUrl, {
    method: 'PUT',
    headers: { 'Content-Range': 'bytes 0-1/2' },
    body: 'no',
  })
  const underFileStillOpen = await fetch(underFileUrl, {
    method: 'PUT',
    headers: { 'Content-Range': 'bytes 0-0/2' },
    body: 'a',
  })
  const existingStillFile = await rawGet(`${endpoint}/me/drive/root:/existing.txt`)
  await putFile(endpoint, 'tree/leaf.txt', 'leaf')
  await putFile(endpoint, 'tree/rooted/r.txt', 'r')
  const selfMove = await fetch(`${endpoint}/me/drive/root:/tree`, {
    method: 'PATCH',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'sub', parentReference: { path: '/drive/root:/tree' } }),
  })
  const selfMoveRootName = await fetch(`${endpoint}/me/drive/root:/tree`, {
    method: 'PATCH',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'moved', parentReference: { path: '/drive/root:/tree/rooted' } }),
  })
  const selfCopy = await fetch(`${endpoint}/me/drive/root:/tree:/copy`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'sub', parentReference: { path: '/drive/root:/tree' } }),
  })
  const selfCopyOccupied = await fetch(`${endpoint}/me/drive/root:/tree:/copy`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'leaf.txt', parentReference: { path: '/drive/root:/tree' } }),
  })
  // Also verify a named drive keyed `root` parses `/drives/root/root:/tree/rooted` accurately
  const declRootDrv = await fetch(`${endpoint}/drives/root`, { method: 'PUT', headers: AUTH })
  assert.equal(declRootDrv.status, 200)
  const putRootDrv = await fetch(`${endpoint}/drives/root/root:/tree/rooted/r.txt:/content`, {
    method: 'PUT',
    headers: { ...AUTH, 'Content-Type': 'application/octet-stream' },
    body: 'r',
  })
  assert.equal(putRootDrv.status, 200)
  const selfMoveRootDrive = await fetch(`${endpoint}/drives/root/root:/tree`, {
    method: 'PATCH',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'moved',
      parentReference: { path: '/drives/root/root:/tree/rooted' },
    }),
  })
  const treeChildren = await rawGet(`${endpoint}/me/drive/root:/tree:/children`)
  check(
    'file/folder path collisions and folder self-subtree move/copy are refused without mutating state',
    putOverDir.status === 409 &&
      finishUnderFile.status === 409 &&
      underFileStillOpen.status === 202 &&
      existingStillFile.status === 200 &&
      existingStillFile.body.file !== undefined &&
      selfMove.status === 400 &&
      selfMoveRootName.status === 400 &&
      selfMoveRootDrive.status === 400 &&
      selfCopy.status === 400 &&
      selfCopyOccupied.status === 400 &&
      JSON.stringify(((treeChildren.body.value ?? []) as Json[]).map((i) => i.name).sort()) ===
        JSON.stringify(['leaf.txt', 'rooted']),
    `putDir=${String(putOverDir.status)} under=${String(finishUnderFile.status)}/${String(underFileStillOpen.status)} move=${String(selfMove.status)}/${String(selfMoveRootName.status)}/${String(selfMoveRootDrive.status)} copy=${String(selfCopy.status)}/${String(selfCopyOccupied.status)}`,
  )
}

async function checkWildcardAndPathSafety(endpoint: string): Promise<void> {
  await reset(endpoint)
  await putFile(endpoint, 'a_b/one.txt', '1234')
  await putFile(endpoint, 'axb/two.txt', '1234567890')
  await putFile(endpoint, 'a%b/p1.txt', '12')
  await putFile(endpoint, 'axyzb/p2.txt', '123456')
  await putFile(endpoint, 'A/upper.txt', '123')
  await putFile(endpoint, 'a/lower.txt', '1234567')

  // folderSize must not bleed across LIKE wildcards or ASCII case
  const abMeta = await rawGet(`${endpoint}/me/drive/root:/a_b`)
  const upperMeta = await rawGet(`${endpoint}/me/drive/root:/A`)
  check(
    'folderSize ignores LIKE wildcards and ASCII case',
    abMeta.body.size === 4 && upperMeta.body.size === 3,
    `a_b=${String(abMeta.body.size)}, A=${String(upperMeta.body.size)}`,
  )

  // copyDir of a_b must not pull axb/two.txt
  const copyRes = await fetch(`${endpoint}/me/drive/root:/a_b:/copy`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'copied_ab', parentReference: { path: '/drive/root:' } }),
  })
  assert.equal(copyRes.status, 202)
  const copiedChildren = await rawGet(`${endpoint}/me/drive/root:/copied_ab:/children`)
  check(
    'copyDir of a_b copies only a_b children, not axb',
    JSON.stringify((copiedChildren.body.value as Json[]).map((i) => i.name)) ===
      JSON.stringify(['one.txt']),
    copiedChildren.text,
  )

  // moveDir of a_b moves source to destination and leaves axb/two.txt intact
  const moveRes = await fetch(`${endpoint}/me/drive/root:/a_b`, {
    method: 'PATCH',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'moved_ab' }),
  })
  assert.equal(moveRes.status, 200)
  const oldAbAfterMove = await rawGet(`${endpoint}/me/drive/root:/a_b`)
  const movedChild = await rawGet(`${endpoint}/me/drive/root:/moved_ab/one.txt`)
  const axbAfterMove = await rawGet(`${endpoint}/me/drive/root:/axb/two.txt`)
  check(
    'moveDir of a_b relocates a_b and leaves axb/two.txt intact',
    oldAbAfterMove.status === 404 && movedChild.status === 200 && axbAfterMove.status === 200,
    `${String(oldAbAfterMove.status)}/${String(movedChild.status)}/${String(axbAfterMove.status)}`,
  )

  // Root PATCH and COPY are rejected with 400 invalidRequest
  const rootPatch = await fetch(`${endpoint}/me/drive/root`, {
    method: 'PATCH',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'renamed-root' }),
  })
  const rootCopy = await fetch(`${endpoint}/me/drive/root/copy`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'copied-root', parentReference: { path: '/drive/root:' } }),
  })
  const rootColonCopy = await fetch(`${endpoint}/me/drive/root:/:/copy`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'copied-root', parentReference: { path: '/drive/root:' } }),
  })
  const rootPatchBody = (await rootPatch.json()) as Json
  const rootCopyBody = (await rootCopy.json()) as Json
  const rootColonCopyBody = (await rootColonCopy.json()) as Json
  check(
    'PATCH and COPY on drive root return 400 invalidRequest',
    rootPatch.status === 400 &&
      (rootPatchBody.error as Json | undefined)?.code === 'invalidRequest' &&
      rootCopy.status === 400 &&
      (rootCopyBody.error as Json | undefined)?.code === 'invalidRequest' &&
      rootColonCopy.status === 400 &&
      (rootColonCopyBody.error as Json | undefined)?.code === 'invalidRequest',
    `${String(rootPatch.status)}/${String(rootCopy.status)}/${String(rootColonCopy.status)}`,
  )

  // DELETE a_b (re-created), a%b, and A must not touch axb, axyzb, or a
  await putFile(endpoint, 'a_b/fresh.txt', 'x')
  for (const [target, survivor] of [
    ['a_b', 'axb/two.txt'],
    ['a%b', 'axyzb/p2.txt'],
    ['A', 'a/lower.txt'],
  ] as const) {
    const del = await fetch(`${endpoint}/me/drive/root:/${encodeURIComponent(target)}`, {
      method: 'DELETE',
      headers: AUTH,
    })
    assert.equal(del.status, 204, `DELETE ${target} -> ${String(del.status)}`)
    const checkSurvivor = await rawGet(`${endpoint}/me/drive/root:/${survivor}`)
    check(
      `DELETE ${target} leaves ${survivor} intact`,
      checkSurvivor.status === 200,
      String(checkSurvivor.status),
    )
  }

  // Special chars: spaces, #, % in path + downloadUrl + /items/:id
  const specialPath = 'dir #1/100% file.txt'
  const uploaded = await putFile(endpoint, specialPath, 'special-bytes')
  const dlUrl = String(uploaded['@microsoft.graph.downloadUrl'] ?? '')
  const dlRes = await fetch(dlUrl)
  const dlText = await dlRes.text()
  const folderSpecial = await rawGet(`${endpoint}/me/drive/root:/${encodeURIComponent('dir #1')}`)
  const folderById = await rawGet(
    `${endpoint}/me/drive/items/${encodeURIComponent(String(folderSpecial.body.id))}`,
  )
  await putFile(endpoint, 'pct%dir/note.txt', 'pct')
  const pctDir = await rawGet(`${endpoint}/me/drive/root:/${encodeURIComponent('pct%dir')}`)
  const pctDirById = await rawGet(
    `${endpoint}/me/drive/items/${encodeURIComponent(String(pctDir.body.id))}`,
  )
  check(
    'downloadUrl and /items/:id round-trip spaces, #, and %',
    dlRes.status === 200 &&
      dlText === 'special-bytes' &&
      folderById.status === 200 &&
      pctDirById.status === 200,
    `${String(dlRes.status)} ${dlText} / ${String(folderById.status)} / ${String(pctDirById.status)}`,
  )
}

async function checkSharePointMultiSite(endpoint: string): Promise<void> {
  // Legacy / unseeded v1 fallback
  await reset(endpoint)
  const legacySites = await rawGet(`${endpoint}/sites`)
  const legacySite = (legacySites.body.value as Json[])[0] ?? {}
  check(
    'unseeded v1 /sites keeps default Main site without webUrl',
    legacySites.status === 200 &&
      (legacySites.body.value as Json[]).length === 1 &&
      legacySite.id === 'site-main' &&
      legacySite.displayName === 'Main' &&
      !('webUrl' in legacySite),
    legacySites.text,
  )

  const missingDrive = await rawGet(`${endpoint}/drives/nonexistent`)
  const missingSiteDrives = await rawGet(`${endpoint}/sites/nonexistent/drives`)
  const missingSiteDrive = await rawGet(`${endpoint}/sites/nonexistent/drive`)
  check(
    'nonexistent drive and site metadata return 404',
    missingDrive.status === 404 &&
      missingSiteDrives.status === 404 &&
      missingSiteDrive.status === 404,
    `${String(missingDrive.status)}/${String(missingSiteDrives.status)}/${String(missingSiteDrive.status)}`,
  )

  const putDrive = await fetch(`${endpoint}/drives/docs`, { method: 'PUT', headers: AUTH })
  assert.equal(putDrive.status, 200)
  const declaredInfo = await rawGet(`${endpoint}/drives/docs`)
  check(
    'declared drive resolves with documentLibrary driveType',
    declaredInfo.status === 200 && declaredInfo.body.driveType === 'documentLibrary',
    declaredInfo.text,
  )

  // Seeding a GraphDrive with reserved key 'default' is refused so /me/drive stays personal
  const reservedRes = await fetch(`${endpoint}/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tenants: [TENANT],
      world: {
        tables: {
          sites: [{ id: 'site-x', name: 'x', displayName: 'X' }],
          drives: [{ key: 'default', siteId: 'site-x', name: 'Documents' }],
        },
      },
    }),
  })
  check(
    'seeding a GraphDrive with reserved key default is refused with 400',
    reservedRes.status === 400,
    String(reservedRes.status),
  )

  // Seeded multi-site / multi-host / multi-library world
  await reset(endpoint, {
    sites: [
      {
        id: 'site-eng',
        name: 'engineering',
        displayName: 'Engineering',
        webUrl: 'https://contoso.sharepoint.com/sites/engineering',
      },
      {
        id: 'site-hr',
        name: 'hr',
        displayName: 'Human Resources',
        webUrl: 'https://contoso.sharepoint.com/sites/hr',
      },
      {
        id: 'site-ext',
        name: 'partner',
        displayName: 'Partner Hub',
        webUrl: 'https://partner.sharepoint.com/sites/partner',
      },
    ],
    drives: [
      { key: 'drv-eng-specs', siteId: 'site-eng', name: 'Specs' },
      { key: 'drv-eng-docs', siteId: 'site-eng', name: 'Documents', isDefault: true },
      { key: 'drv-eng-archive', siteId: 'site-eng', name: 'Archive' },
      { key: 'drv-hr-docs', siteId: 'site-hr', name: 'Documents', isDefault: true },
    ],
  })

  // /sites pagination, $select, and search filter
  const allSites = await collectPages(
    `${endpoint}/sites?search=*&$top=2&$select=id,displayName,webUrl`,
  )
  check(
    'seeded /sites paginates and projects id, displayName, webUrl',
    allSites.pages === 2 &&
      JSON.stringify(allSites.items.map((s) => s.id)) ===
        JSON.stringify(['site-eng', 'site-hr', 'site-ext']) &&
      allSites.items.every((s) => Object.keys(s).sort().join(',') === 'displayName,id,webUrl'),
    JSON.stringify(allSites.items),
  )

  const filteredSites = await rawGet(`${endpoint}/sites?search=partner&$select=id,webUrl`)
  check(
    '/sites?search= filters by displayName/name/webUrl',
    filteredSites.status === 200 &&
      JSON.stringify((filteredSites.body.value as Json[]).map((s) => s.id)) ===
        JSON.stringify(['site-ext']),
    filteredSites.text,
  )

  // Per-site drive isolation, duplicate display names, and /sites/:id/drives pagination + $select
  const engDrives = await collectPages(`${endpoint}/sites/site-eng/drives?$top=2&$select=id,name`)
  const hrDrives = await rawGet(`${endpoint}/sites/site-hr/drives?$select=id,name`)
  const extDrives = await rawGet(`${endpoint}/sites/site-ext/drives`)
  check(
    'each site lists only its own drives with $top and $select',
    engDrives.pages === 2 &&
      JSON.stringify(engDrives.items) ===
        JSON.stringify([
          { id: 'drv-eng-specs', name: 'Specs' },
          { id: 'drv-eng-docs', name: 'Documents' },
          { id: 'drv-eng-archive', name: 'Archive' },
        ]) &&
      JSON.stringify(hrDrives.body.value) ===
        JSON.stringify([{ id: 'drv-hr-docs', name: 'Documents' }]) &&
      JSON.stringify(extDrives.body.value) === '[]',
    `${JSON.stringify(engDrives.items)} | ${hrDrives.text}`,
  )

  // /sites/:site/drive and /sites/:site/drive/*rest resolve that site's default drive
  const engPut = await fetch(`${endpoint}/sites/site-eng/drive/root:/plan.md:/content`, {
    method: 'PUT',
    headers: { ...AUTH, 'Content-Type': 'application/octet-stream' },
    body: 'eng-plan',
  })
  assert.equal(engPut.status, 200)
  const engDirect = await rawGet(`${endpoint}/drives/drv-eng-docs/root:/plan.md`)
  const hrMissing = await rawGet(`${endpoint}/drives/drv-hr-docs/root:/plan.md`)
  const engSiteDrive = await rawGet(`${endpoint}/sites/site-eng/drive?$select=id,driveType`)
  const extSiteDrive = await rawGet(`${endpoint}/sites/site-ext/drive`)
  check(
    '/sites/:site/drive resolves to that site default drive and 404s when none exists',
    engDirect.status === 200 &&
      hrMissing.status === 404 &&
      engSiteDrive.status === 200 &&
      engSiteDrive.body.id === 'drv-eng-docs' &&
      engSiteDrive.body.driveType === 'documentLibrary' &&
      extSiteDrive.status === 404,
    `${String(engDirect.status)}/${String(hrMissing.status)}/${engSiteDrive.text}/${String(extSiteDrive.status)}`,
  )
}

export async function selftest(fixtureRoot: string): Promise<void> {
  const started = await start(onedriveSim, { port: 0, fixtureRoot, fixture: 'v1' })
  try {
    await checkProjectionAndPaging(started.endpoint)
    await checkVersionsExpand(started.endpoint)
    await checkWildcardAndPathSafety(started.endpoint)
    await checkSharePointMultiSite(started.endpoint)
    process.stdout.write(`onedrive selftest: ${String(checks)} checks passed\n`)
  } finally {
    await started.close()
  }
}
