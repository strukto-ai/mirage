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
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ANNOUNCE_RE } from '../../engine/announce.ts'
import { open } from '../../engine/sql.ts'
import { PACKAGE, TSX, fixtures, serveArgv } from '../../paths.ts'

const FIXTURES = fixtures()

const HERE = dirname(fileURLToPath(import.meta.url))
const TENANT = 'selftest-box'

let checks = 0

function check(name: string, ok: boolean, detail = ''): void {
  checks += 1
  const line = `  ${ok ? 'ok  ' : 'FAIL'} ${String(checks).padStart(2, '0')} ${name}`
  process.stdout.write(detail === '' ? `${line}\n` : `${line}  [${detail}]\n`)
  if (!ok) throw new Error(`box selftest failed: ${name} ${detail}`)
}

interface Sim {
  stop: () => Promise<void>
  endpoint: string
}

function spawnSimServer() {
  return spawn(TSX, serveArgv('box', '--port', '0'), {
    cwd: PACKAGE,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  })
}

async function launch(start = spawnSimServer, startupTimeout = 10000): Promise<Sim> {
  const child = start()
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
  const stop = async (): Promise<void> => {
    const force = setTimeout(() => {
      child.kill('SIGKILL')
    }, 2000)
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      await closed
    } finally {
      clearTimeout(force)
    }
  }
  let err = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (d: string) => {
    err = (err + d).slice(-65536)
  })
  try {
    const first = await new Promise<string>((ok, bad) => {
      let out = ''
      const finish = (error: Error | null, line = ''): void => {
        clearTimeout(timer)
        child.stdout.off('data', onData)
        child.off('error', onError)
        child.off('exit', onExit)
        child.stdout.resume()
        if (error === null) ok(line)
        else bad(error)
      }
      const onData = (d: string): void => {
        out += d
        const nl = out.indexOf('\n')
        if (nl !== -1) finish(null, out.slice(0, nl))
      }
      const onError = (error: Error): void => finish(error)
      const onExit = (code: number | null): void =>
        finish(new Error(`sim exited ${String(code)} before announcing\n${err}`))
      const timer = setTimeout(
        () => finish(new Error(`sim startup timed out\n${err}`)),
        startupTimeout,
      )
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', onData)
      child.once('error', onError)
      child.once('exit', onExit)
    })
    const endpoint = first.split('=').slice(1).join('=')
    if (!ANNOUNCE_RE.test(first) || endpoint === '')
      throw new Error(`invalid sim announcement: ${first}`)
    return { stop, endpoint }
  } catch (error) {
    await stop()
    throw error
  }
}

async function checkFailedLaunch(
  name: string,
  executable: string,
  args: string[],
  expected: RegExp,
  timeout = 10000,
): Promise<void> {
  let child: ReturnType<typeof spawnSimServer> | undefined
  let closed = false
  let closing = Promise.resolve()
  let unexpected: Sim | undefined
  try {
    try {
      unexpected = await launch(() => {
        child = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'] })
        closing = new Promise<void>((resolve) =>
          child?.once('close', () => {
            closed = true
            resolve()
          }),
        )
        return child
      }, timeout)
    } catch (error) {
      const closedAtRejection = closed
      check(
        `${name} reports its startup error`,
        error instanceof Error && expected.test(error.message),
      )
      check(`${name} closes its child before rejecting`, closedAtRejection)
      return
    }
    check(`${name} rejects startup`, false)
  } finally {
    if (unexpected !== undefined) await unexpected.stop()
    if (child !== undefined && !closed) child.kill('SIGKILL')
    await closing
  }
}

async function checkFailedLaunches(): Promise<void> {
  for (const [name, script, expected, timeout] of [
    [
      'malformed announcement',
      "console.log('bad'); setInterval(() => {}, 1000)",
      /invalid sim announcement/,
      10000,
    ],
    [
      'empty announcement',
      "console.log('BOX_URL='); setInterval(() => {}, 1000)",
      /invalid sim announcement/,
      10000,
    ],
    ['early exit', 'process.exit(7)', /sim exited 7 before announcing/, 10000],
    ['silent startup', 'setInterval(() => {}, 1000)', /sim startup timed out/, 100],
    [
      'ignored SIGTERM',
      "process.on('SIGTERM', () => {}); console.log('bad'); setInterval(() => {}, 1000)",
      /invalid sim announcement/,
      10000,
    ],
  ] as const) {
    await checkFailedLaunch(name, process.execPath, ['-e', script], expected, timeout)
  }
  await checkFailedLaunch(
    'missing executable',
    join(HERE, 'missing-box-selftest-executable'),
    [],
    /ENOENT/,
  )
}

const AUTH = { Authorization: `Bearer ${TENANT}` }

function sha1Of(body: string): string {
  return createHash('sha1').update(body).digest('hex')
}

async function json(r: Response): Promise<Record<string, unknown>> {
  return (await r.json()) as Record<string, unknown>
}

function form(attributes: Record<string, unknown>, body: string): FormData {
  const f = new FormData()
  f.append('attributes', JSON.stringify(attributes))
  f.append('file', new Blob([body]), 'c.txt')
  return f
}

async function info(endpoint: string, id: string): Promise<Record<string, unknown>> {
  const r = await fetch(`${endpoint}/2.0/files/${id}`, { headers: AUTH })
  check(`GET /2.0/files/${id} is 200`, r.status === 200, String(r.status))
  return json(r)
}

async function download(endpoint: string, id: string, range?: string): Promise<Response> {
  return fetch(`${endpoint}/2.0/files/${id}/content`, {
    headers: { ...AUTH, ...(range ? { Range: range } : {}) },
  })
}

async function checkFieldsAndPagination(endpoint: string): Promise<void> {
  const projRes = await fetch(`${endpoint}/2.0/folders`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'proj', parent: { id: '0' } }),
  })
  const projId = String((await json(projRes)).id)
  check('proj fixture folder created', projRes.status === 201, String(projRes.status))

  const dirIds: Record<string, string> = {}
  for (const name of ['z-dir', 'a-dir']) {
    const r = await fetch(`${endpoint}/2.0/folders`, {
      method: 'POST',
      headers: { ...AUTH, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, parent: { id: projId } }),
    })
    dirIds[name] = String((await json(r)).id)
  }
  const fileIds: Record<string, string> = {}
  for (const [name, content] of [
    ['gamma.txt', 'other'],
    ['alpha.txt', 'needle one'],
    ['beta.txt', 'needle two'],
  ] as const) {
    const r = await fetch(`${endpoint}/2.0/files/content`, {
      method: 'POST',
      headers: AUTH,
      body: form({ name, parent: { id: projId } }, content),
    })
    const entries = (await json(r)).entries as Record<string, unknown>[]
    fileIds[name] = String(entries[0]?.id)
  }

  const listFields = 'id,name,type,size,modified_at,etag,sha1,parent'
  const omittedExtra = ['size', 'modified_at', 'parent', 'path_collection', 'item_status', 'sha1']

  // 1. /folders/:id/items field projection & default fields
  const fullItemsRes = await fetch(`${endpoint}/2.0/folders/${projId}/items?fields=${listFields}`, {
    headers: AUTH,
  })
  const fullItemsText = await fullItemsRes.text()
  const fullItems = JSON.parse(fullItemsText) as { entries: Record<string, unknown>[] }
  const narrowItemsRes = await fetch(
    `${endpoint}/2.0/folders/${projId}/items?fields=id,name,type`,
    { headers: AUTH },
  )
  const narrowItemsText = await narrowItemsRes.text()
  const narrowItems = JSON.parse(narrowItemsText) as { entries: Record<string, unknown>[] }
  check(
    'items narrow fields shrinks bytes vs 8-field request',
    narrowItemsRes.status === 200 && narrowItemsText.length < fullItemsText.length,
    `${String(narrowItemsText.length)} vs ${String(fullItemsText.length)}`,
  )
  check(
    'items narrow fields omits unrequested metadata',
    narrowItems.entries.length === 5 &&
      narrowItems.entries.every(
        (e) =>
          typeof e.id === 'string' &&
          typeof e.name === 'string' &&
          typeof e.type === 'string' &&
          omittedExtra.every((k) => !(k in e)),
      ),
  )
  const fullFile = fullItems.entries.find((e) => e.name === 'alpha.txt') ?? {}
  check(
    'items 8-field request omits unrequested path_collection and item_status',
    fullFile.size === 10 &&
      typeof fullFile.sha1 === 'string' &&
      !('path_collection' in fullFile) &&
      !('item_status' in fullFile),
  )

  const defaultItems = (await json(
    await fetch(`${endpoint}/2.0/folders/${projId}/items`, { headers: AUTH }),
  )) as { entries: Record<string, unknown>[] }
  const defaultFile = defaultItems.entries.find((e) => e.name === 'alpha.txt') ?? {}
  const defaultFolder = defaultItems.entries.find((e) => e.name === 'a-dir') ?? {}
  check(
    'items omitted fields returns default file shape without size/parent/path_collection',
    typeof defaultFile.etag === 'string' &&
      typeof defaultFile.modified_at === 'string' &&
      typeof defaultFile.sha1 === 'string' &&
      !('size' in defaultFile) &&
      !('parent' in defaultFile) &&
      !('path_collection' in defaultFile) &&
      !('item_status' in defaultFile),
  )
  check(
    'items omitted fields returns default folder shape without size/sha1/parent/path_collection',
    typeof defaultFolder.etag === 'string' &&
      typeof defaultFolder.modified_at === 'string' &&
      !('size' in defaultFolder) &&
      !('sha1' in defaultFolder) &&
      !('parent' in defaultFolder) &&
      !('path_collection' in defaultFolder) &&
      !('item_status' in defaultFolder),
  )
  const emptyFieldsItems = (await json(
    await fetch(`${endpoint}/2.0/folders/${projId}/items?fields=,,,`, { headers: AUTH }),
  )) as { entries: Record<string, unknown>[] }
  deepStrictEqual(emptyFieldsItems, defaultItems)
  check('items empty fields falls back to default', true)

  const itemsRep = (await json(
    await fetch(`${endpoint}/2.0/folders/${projId}/items?fields=id,representations`, {
      headers: AUTH,
    }),
  )) as { entries: Record<string, unknown>[] }
  check(
    'items never emits representations',
    itemsRep.entries.every((e) => !('representations' in e)),
  )

  // 2. /folders/:id field projection & root defaults
  const fullFolderRes = await fetch(`${endpoint}/2.0/folders/${projId}`, { headers: AUTH })
  const fullFolderText = await fullFolderRes.text()
  const fullFolder = JSON.parse(fullFolderText) as Record<string, unknown>
  const narrowFolderRes = await fetch(`${endpoint}/2.0/folders/${projId}?fields=id,name,type`, {
    headers: AUTH,
  })
  const narrowFolderText = await narrowFolderRes.text()
  const narrowFolder = JSON.parse(narrowFolderText) as Record<string, unknown>
  check(
    'folderInfo omitted fields keeps full defaults',
    fullFolder.item_status === 'active' &&
      'path_collection' in fullFolder &&
      'parent' in fullFolder &&
      'modified_at' in fullFolder,
  )
  check(
    'folderInfo narrow fields shrinks bytes and omits unrequested metadata',
    narrowFolderText.length < fullFolderText.length &&
      narrowFolder.id === projId &&
      narrowFolder.name === 'proj' &&
      narrowFolder.type === 'folder' &&
      omittedExtra.every((k) => !(k in narrowFolder)),
  )
  const rootProjected = await json(
    await fetch(`${endpoint}/2.0/folders/0?fields=parent,path_collection`, { headers: AUTH }),
  )
  deepStrictEqual(rootProjected, {
    type: 'folder',
    id: '0',
    parent: null,
    path_collection: { total_count: 0, entries: [] },
  })
  check('root folder projects parent:null and empty path_collection', true)

  // 3. /files/:id field projection & exact representations token matching
  const alphaId = fileIds['alpha.txt'] ?? ''
  const fullFileRes = await fetch(`${endpoint}/2.0/files/${alphaId}`, { headers: AUTH })
  const fullFileText = await fullFileRes.text()
  const fullFileBody = JSON.parse(fullFileText) as Record<string, unknown>
  const narrowFileRes = await fetch(`${endpoint}/2.0/files/${alphaId}?fields=id,name,type`, {
    headers: AUTH,
  })
  const narrowFileText = await narrowFileRes.text()
  const narrowFileBody = JSON.parse(narrowFileText) as Record<string, unknown>
  check(
    'fileInfo omitted fields keeps full defaults without representations',
    fullFileBody.size === 10 &&
      fullFileBody.item_status === 'active' &&
      'path_collection' in fullFileBody &&
      !('representations' in fullFileBody),
  )
  check(
    'fileInfo narrow fields shrinks bytes and omits unrequested metadata',
    narrowFileText.length < fullFileText.length &&
      narrowFileBody.id === alphaId &&
      narrowFileBody.name === 'alpha.txt' &&
      omittedExtra.every((k) => !(k in narrowFileBody)),
  )
  const fakeRep = await json(
    await fetch(`${endpoint}/2.0/files/${alphaId}?fields=id,x_representations`, { headers: AUTH }),
  )
  check('fileInfo ignores substring match for representations', !('representations' in fakeRep))
  const exactRep = await json(
    await fetch(`${endpoint}/2.0/files/${alphaId}?fields=id,representations`, { headers: AUTH }),
  )
  check(
    'fileInfo exact representations includes only baseline and representations',
    'representations' in exactRep &&
      exactRep.id === alphaId &&
      omittedExtra.every((k) => !(k in exactRep)),
  )

  // 4. /search field projection
  const defaultSearchRes = await fetch(
    `${endpoint}/2.0/search?query=needle&ancestor_folder_ids=${projId}`,
    { headers: AUTH },
  )
  const defaultSearchText = await defaultSearchRes.text()
  const defaultSearch = JSON.parse(defaultSearchText) as { entries: Record<string, unknown>[] }
  const pathSearchRes = await fetch(
    `${endpoint}/2.0/search?query=needle&ancestor_folder_ids=${projId}&fields=id,name,type,path_collection`,
    { headers: AUTH },
  )
  const pathSearchText = await pathSearchRes.text()
  const pathSearch = JSON.parse(pathSearchText) as { entries: Record<string, unknown>[] }
  const narrowSearchRes = await fetch(
    `${endpoint}/2.0/search?query=needle&ancestor_folder_ids=${projId}&fields=id,name,type`,
    { headers: AUTH },
  )
  const narrowSearchText = await narrowSearchRes.text()
  const narrowSearch = JSON.parse(narrowSearchText) as { entries: Record<string, unknown>[] }
  check(
    'search omitted fields returns full defaults and narrows cleanly with fields',
    defaultSearch.entries.length === 2 &&
      'size' in (defaultSearch.entries[0] ?? {}) &&
      pathSearchText.length < defaultSearchText.length &&
      'path_collection' in (pathSearch.entries[0] ?? {}) &&
      !('size' in (pathSearch.entries[0] ?? {})) &&
      narrowSearchText.length < pathSearchText.length &&
      narrowSearch.entries.every((e) => omittedExtra.every((k) => !(k in e))),
  )

  // 5. web_link url projection
  const wlRes = await fetch(`${endpoint}/2.0/web_links`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url: 'https://example.com/docs',
      name: 'docs-link',
      parent: { id: dirIds['a-dir'] },
    }),
  })
  check('web_link created in a-dir', wlRes.status === 201, String(wlRes.status))
  const wlList = (await json(
    await fetch(`${endpoint}/2.0/folders/${String(dirIds['a-dir'])}/items?fields=id,name,url`, {
      headers: AUTH,
    }),
  )) as { entries: Record<string, unknown>[] }
  const wlEntry = wlList.entries[0] ?? {}
  check(
    'web_link projects url only when requested and never size/sha1',
    wlEntry.url === 'https://example.com/docs' && !('size' in wlEntry) && !('sha1' in wlEntry),
  )

  // 6. Marker pagination (usemarker=true, limit=2) across 5 items
  const collected: string[] = []
  let marker: string | null = null
  let firstMarker = ''
  for (let pageNo = 1; pageNo <= 3; pageNo += 1) {
    const qs = new URLSearchParams({ usemarker: 'true', limit: '2', fields: 'id,name,type' })
    if (marker !== null) qs.set('marker', marker)
    const r = await fetch(`${endpoint}/2.0/folders/${projId}/items?${qs.toString()}`, {
      headers: AUTH,
    })
    const body = await json(r)
    const entries = body.entries as { name: string }[]
    check(
      `marker page ${String(pageNo)} omits offset/total_count and has expected shape`,
      r.status === 200 &&
        body.limit === 2 &&
        !('offset' in body) &&
        !('total_count' in body) &&
        entries.length === (pageNo < 3 ? 2 : 1),
    )
    for (const e of entries) collected.push(e.name)
    if (pageNo < 3) {
      check(
        `marker page ${String(pageNo)} returns non-empty next_marker`,
        typeof body.next_marker === 'string' && body.next_marker !== '',
      )
      marker = String(body.next_marker)
      if (pageNo === 1) firstMarker = marker
    } else {
      check('marker final page returns next_marker: null', body.next_marker === null)
    }
  }
  deepStrictEqual(collected, ['a-dir', 'z-dir', 'alpha.txt', 'beta.txt', 'gamma.txt'])
  check('marker pagination preserves listOrder across all 5 items', true)

  const emptyMarker = await json(
    await fetch(`${endpoint}/2.0/folders/${String(dirIds['z-dir'])}/items?usemarker=true&limit=2`, {
      headers: AUTH,
    }),
  )
  check(
    'empty folder marker page returns next_marker: null without offset/total_count',
    Array.isArray(emptyMarker.entries) &&
      emptyMarker.entries.length === 0 &&
      emptyMarker.next_marker === null &&
      !('offset' in emptyMarker) &&
      !('total_count' in emptyMarker),
  )

  // 7. Invalid marker, wrong-folder marker, invalid usemarker, and offset/limit bounds
  const arrayMarker = Buffer.from('[]').toString('base64url')
  const badUtf8Marker = Buffer.concat([
    Buffer.from(`{"v":1,"f":${JSON.stringify(projId)},"k":[0,"`, 'utf8'),
    Buffer.from([0xff]),
    Buffer.from('","123"]}', 'utf8'),
  ]).toString('base64url')
  for (const [label, path] of [
    ['malformed marker', `/2.0/folders/${projId}/items?usemarker=true&marker=not-valid`],
    ['non-object JSON marker', `/2.0/folders/${projId}/items?usemarker=true&marker=${arrayMarker}`],
    [
      'malformed UTF-8 marker',
      `/2.0/folders/${projId}/items?usemarker=true&marker=${badUtf8Marker}`,
    ],
    [
      'wrong-folder marker',
      `/2.0/folders/0/items?usemarker=true&marker=${encodeURIComponent(firstMarker)}`,
    ],
    ['invalid usemarker', `/2.0/folders/${projId}/items?usemarker=yes`],
    ['negative offset in marker mode', `/2.0/folders/${projId}/items?usemarker=true&offset=-1`],
    ['negative offset', `/2.0/folders/${projId}/items?offset=-1`],
    ['fractional offset', `/2.0/folders/${projId}/items?offset=1.5`],
    ['non-numeric offset', `/2.0/folders/${projId}/items?offset=abc`],
    ['zero items limit', `/2.0/folders/${projId}/items?limit=0`],
    ['over-max items limit', `/2.0/folders/${projId}/items?limit=1001`],
    ['negative search offset', `/2.0/search?query=needle&offset=-1`],
    ['zero search limit', `/2.0/search?query=needle&limit=0`],
    ['over-max search limit', `/2.0/search?query=needle&limit=201`],
  ] as const) {
    const r = await fetch(`${endpoint}${path}`, { headers: AUTH })
    const err = await json(r)
    check(
      `${label} returns 400 bad_request`,
      r.status === 400 && err.code === 'bad_request',
      `${String(r.status)} ${String(err.code)}`,
    )
  }

  for (const [label, path] of [
    ['inclusive max items limit=1000', `/2.0/folders/${projId}/items?limit=1000`],
    ['inclusive max search limit=200', `/2.0/search?query=needle&limit=200`],
  ] as const) {
    const r = await fetch(`${endpoint}${path}`, { headers: AUTH })
    await r.arrayBuffer()
    check(`${label} returns 200`, r.status === 200, String(r.status))
  }

  const badMarkerRun = `${endpoint}/_run/bad-marker`
  const badMarkerRes = await fetch(
    `${badMarkerRun}/2.0/folders/0/items?usemarker=true&marker=not-valid`,
    { headers: AUTH },
  )
  await badMarkerRes.arrayBuffer()
  const badMarkerRows = await json(
    await fetch(`${badMarkerRun}/_world/rows/items`, { headers: AUTH }),
  )
  check(
    'rejected marker does not materialize root row',
    badMarkerRes.status === 400 &&
      Array.isArray(badMarkerRows.rows) &&
      badMarkerRows.rows.length === 0,
    `${String(badMarkerRes.status)} ${JSON.stringify(badMarkerRows)}`,
  )
}

async function main(): Promise<void> {
  await checkFailedLaunches()
  const sim = await launch()
  try {
    check('valid announcement launches the sim', sim.endpoint !== '')
    const reset = await fetch(`${sim.endpoint}/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenants: [TENANT] }),
    })
    check('/reset creates the tenant', reset.status === 200, String(reset.status))
    await reset.arrayBuffer()

    const ids = new Map<string, string>([['0', '0']])
    let parentId = '0'
    for (const [goldenId, name] of [
      ['100', 'a'],
      ['101', 'b'],
    ] as const) {
      const made = await fetch(`${sim.endpoint}/2.0/folders`, {
        method: 'POST',
        headers: { ...AUTH, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, parent: { id: parentId } }),
      })
      const folder = await json(made)
      check(`folder ${name} is created`, made.status === 201, String(made.status))
      parentId = String(folder.id)
      ids.set(goldenId, parentId)
    }

    const up = await fetch(`${sim.endpoint}/2.0/files/content`, {
      method: 'POST',
      headers: AUTH,
      body: form({ name: 'c.txt', parent: { id: parentId } }, 'x'),
    })
    const uploaded = await json(up)
    const uploadedFile = (uploaded.entries as Record<string, unknown>[])[0] ?? {}
    const id = String(uploadedFile.id)
    ids.set('102', id)
    check('c.txt is uploaded', up.status === 201, String(up.status))

    const first = await info(sim.endpoint, id)
    const chain = (
      (first.path_collection as { entries?: { id: string }[] } | undefined)?.entries ?? []
    ).map((e) => e.id)
    check(
      'path_collection runs from All Files to the parent',
      JSON.stringify(chain) === JSON.stringify(['0', ids.get('100'), parentId]),
      JSON.stringify(chain),
    )
    check('item_status is active', first.item_status === 'active', String(first.item_status))
    check('the name is the file name', first.name === 'c.txt', String(first.name))
    check('size is the byte length', first.size === 1, String(first.size))
    check(
      'modified_at is set',
      typeof first.modified_at === 'string' && first.modified_at !== '',
      String(first.modified_at),
    )

    const cases = JSON.parse(await readFile(join(FIXTURES, 'box', 'wire.json'), 'utf8')) as {
      path: string
      status: number
      body: Record<string, unknown>
    }[]
    const listings = cases.filter((item) => item.path.startsWith('/2.0/folders/101/items?'))
    check('shared wire corpus contains one nested listing', listings.length === 1)
    for (const item of listings) {
      const path = item.path.replace('/folders/101/', `/folders/${parentId}/`)
      const response = await fetch(`${sim.endpoint}${path}&limit=1`, { headers: AUTH })
      const expected = JSON.parse(
        JSON.stringify(item.body, (key: string, value: unknown) => {
          if (key === 'id' && typeof value === 'string') return ids.get(value) ?? value
          if (key === 'modified_at') return uploadedFile.modified_at
          return value
        }),
      ) as Record<string, unknown>
      expected.limit = 1
      check('nested listing matches the shared status', response.status === item.status)
      deepStrictEqual(await json(response), expected)
      check('nested listing matches the shared wire body', true)
    }

    const whole = await download(sim.endpoint, id)
    const body = await whole.text()
    check('a whole download is the file', whole.status === 200 && body === 'x')
    check(
      'sha1 is the SHA-1 of the downloaded bytes',
      first.sha1 === sha1Of(body),
      String(first.sha1),
    )

    const version = await fetch(`${sim.endpoint}/2.0/files/${id}/content`, {
      method: 'POST',
      headers: AUTH,
      body: form({}, '0123456789'),
    })
    check('a version for range checks is accepted', version.status === 200, String(version.status))
    await version.arrayBuffer()

    const ranged = await download(sim.endpoint, id, 'bytes=2-4')
    check(
      'a ranged download is a 206 window',
      ranged.status === 206 && (await ranged.text()) === '234',
      String(ranged.status),
    )

    const again = await fetch(`${sim.endpoint}/2.0/files/${id}/content`, {
      method: 'POST',
      headers: AUTH,
      body: form({}, '9876543210'),
    })
    check('a same-size new version is accepted', again.status === 200, String(again.status))
    await again.arrayBuffer()
    const next = await info(sim.endpoint, id)
    check(
      'a same-size rewrite moves the sha1',
      next.sha1 === sha1Of('9876543210'),
      String(next.sha1),
    )

    // A download answers a redirect, and the id it names exists only in the
    // run that made it.
    const inRun = `${sim.endpoint}/_run/own`
    const there = await fetch(`${inRun}/2.0/files/content`, {
      method: 'POST',
      headers: AUTH,
      body: form({ name: 'c.txt', parent: { id: '0' } }, 'run'),
    })
    const thereFile = ((await json(there)).entries as Record<string, unknown>[])[0] ?? {}
    const fetched = await download(inRun, String(thereFile.id))
    check(
      'a download under a run stays in that run',
      fetched.status === 200 && (await fetched.text()) === 'run',
      String(fetched.status),
    )

    const link = await json(
      await fetch(`${sim.endpoint}/2.0/web_links`, {
        method: 'POST',
        headers: { ...AUTH, 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://example.com', name: 'w', parent: { id: '0' } }),
      }),
    )
    const unlinked = await fetch(`${sim.endpoint}/2.0/web_links/${String(link.id)}`, {
      method: 'DELETE',
      headers: AUTH,
    })
    const root = await json(await fetch(`${sim.endpoint}/2.0/folders/0/items`, { headers: AUTH }))
    check(
      'a web link is deleted by its own route',
      unlinked.status === 204 &&
        !(root.entries as { id: string }[]).some((e) => e.id === String(link.id)),
      String(unlinked.status),
    )

    const snapshot = await json(await fetch(`${sim.endpoint}/_world/runs/default/snapshot`))
    const file = join(await mkdtemp(join(tmpdir(), 'box-selftest-')), 'run.db')
    await writeFile(file, Buffer.from(String(snapshot.db), 'base64'))
    const edited = open(file)
    edited.prepare('UPDATE BoxItem SET sha1 = NULL WHERE id = ?').run(id)
    edited.close()
    const load = await fetch(`${sim.endpoint}/_world/runs/default/load`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...snapshot, db: (await readFile(file)).toString('base64') }),
    })
    await load.arrayBuffer()
    const unhashed = await fetch(`${sim.endpoint}/2.0/files/${id}/content`, {
      method: 'POST',
      headers: AUTH,
      body: form({}, 'unhashed'),
    })
    await unhashed.arrayBuffer()
    check(
      'a file stored with no sha1 keeps none on a new version',
      load.status === 200 &&
        unhashed.status === 200 &&
        (await info(sim.endpoint, id)).sha1 === null,
      `${String(load.status)} ${String(unhashed.status)}`,
    )

    await checkFieldsAndPagination(sim.endpoint)

    process.stdout.write(`box selftest: ${String(checks)} checks passed\n`)
  } finally {
    await sim.stop()
  }
}

await main()
