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

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { unstable_dev, type Unstable_DevWorker } from 'wrangler'
import { RelayContainer } from '@struktoai/mirage-core/machine/cloudflare_container/relay'

interface Result {
  readonly exit: number
  readonly stdout: string
  readonly stderr: string
}

let worker: Unstable_DevWorker
// NUL and CR LF, which line framing trips on, and bytes that are not UTF-8.
const ODD = new Uint8Array([0, 13, 10, 255, 128, 254, 0])

async function read(stream: ReadableStream<Uint8Array> | null): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer())
}
const REDIS_URL = process.env.REDIS_URL

function objectCells() {
  const url = `http://cloudflare.test/cells/${crypto.randomUUID()}`
  return async (call: Record<string, unknown>, session = 'agent') => {
    const response = await worker.fetch(`${url}?session=${session}`, {
      method: 'POST',
      body: JSON.stringify(call),
    })
    const body = await response.text()
    expect(response.status, body).toBe(200)
    return JSON.parse(body) as { cellId?: string; content?: { text: string }[] }
  }
}

async function run(
  lines: readonly string[],
  maxMemory?: string,
  lineSeconds?: number,
  redis?: { url: string; keyPrefix: string; clear?: boolean },
): Promise<Result[]> {
  const response = await worker.fetch('http://cloudflare.test/run', {
    method: 'POST',
    body: JSON.stringify({
      lines,
      ...(maxMemory !== undefined ? { maxMemory } : {}),
      ...(lineSeconds !== undefined ? { lineSeconds } : {}),
      ...(redis !== undefined ? { redis } : {}),
    }),
  })
  expect(response.status).toBe(200)
  return (await response.json()) as Result[]
}

beforeAll(async () => {
  worker = await unstable_dev(fileURLToPath(new URL('./corpus.ts', import.meta.url)), {
    config: fileURLToPath(new URL('./wrangler.toml', import.meta.url)),
    experimental: { disableExperimentalWarning: true },
    logLevel: 'error',
  })
}, 120_000)

afterAll(async () => {
  await worker.stop()
})

describe('mirage in workerd', () => {
  it('keeps stored values only within one request when a Worker creates a fresh RAM workspace', async () => {
    const read = `python3 -c 'print(load("answer"))'`
    const [saved, same] = await run([`python3 -c 'store("answer", 42)'`, read])
    expect(saved).toEqual({ exit: 0, stdout: '', stderr: '' })
    expect(same).toEqual({ exit: 0, stdout: '42\n', stderr: '' })
    expect(await run([read])).toEqual([{ exit: 0, stdout: 'None\n', stderr: '' }])
  })

  it('keeps Monty cells and notifications in their owning Durable Object and session', async () => {
    const call = objectCells()
    const start = await call({
      code: [
        "notify('before')",
        "print('first')",
        'yield_control()',
        'await blocked()',
        "notify('after')",
        "print('last')",
      ].join('\n'),
      live: true,
    })
    const cell_id = start.cellId
    if (!cell_id) throw new Error(JSON.stringify(start))
    expect(start.content?.[0]?.text).toBe(`Script running with cell ID ${cell_id}\nfirst\n`)
    await expect
      .poll(() => call({ action: 'status' }))
      .toEqual({
        blocked: true,
        progress: ['before'],
      })
    const missing = { isError: true, content: [{ text: 'code_wait: cell not found\n' }] }
    expect(await call({ cell_id, terminate: true }, 'other')).toMatchObject(missing)
    expect(await call({ action: 'status' }, 'other')).toMatchObject({ progress: [] })
    const other = objectCells()
    expect(await other({ cell_id })).toMatchObject(missing)
    expect((await other({ code: "print('independent')" })).content?.[0]?.text).toBe('independent\n')
    expect(await call({ cell_id, yield_time_ms: 0 })).toMatchObject({ cellId: cell_id })
    const waiting = call({ cell_id })
    await expect
      .poll(() => call({ cell_id, yield_time_ms: 0 }))
      .toMatchObject({
        isError: true,
        content: [{ text: 'code_wait: cell already has an active waiter\n' }],
      })
    await call({ action: 'release' })
    expect((await waiting).content?.[0]?.text).toBe('Script completed\nlast\n')
    expect(await call({ action: 'status' })).toEqual({
      blocked: false,
      progress: ['before', 'after'],
    })
    expect(await call({ cell_id })).toMatchObject(missing)
  })

  it('cancels a yielded cell from a later Durable Object request', async () => {
    const call = objectCells()
    const start = await call({ code: "yield_control()\nawait blocked()\nprint('late')" })
    if (!start.cellId) throw new Error(JSON.stringify(start))
    await expect.poll(() => call({ action: 'status' })).toMatchObject({ blocked: true })
    const stopped = await call({ cell_id: start.cellId, terminate: true })
    expect(stopped.content?.[0]?.text).toBe('Script terminated\n')
    await call({ action: 'release' })
    expect(await call({ cell_id: start.cellId })).toMatchObject({ isError: true })
    const next = await call({ code: "notify('next')\nprint('done')" })
    expect(next.content?.[0]?.text).toBe('[Notification] next\ndone\n')
  })

  it('restores SQL-backed session data and files but drops cell handles on Durable Object restart', async () => {
    const call = objectCells()
    const saved = { key: 'example', rows: [1, 2, 3] }
    const json = JSON.stringify(saved)
    const read = { code: "print(load('data'))" }
    expect(await call({ command: 'mkdir -p /s/files && cd /s/files' })).toMatchObject({ exit: 0 })
    const wrote = await call({
      code: [
        'import json',
        `value = ${JSON.stringify(json)}`,
        "store('data', json.loads(value))",
        "with open('input.json', 'w') as f:",
        '    f.write(value)',
        "print('saved')",
      ].join('\n'),
    })
    expect(wrote.content?.[0]?.text).toBe('saved\n')
    const value = "{'key': 'example', 'rows': [1, 2, 3]}\n"
    expect((await call(read)).content?.[0]?.text).toBe(value)
    expect((await call(read, 'other')).content?.[0]?.text).toBe('None\n')
    const start = await call({ code: "store('checkpoint', 7)\nyield_control()\nawait blocked()" })
    if (!start.cellId) throw new Error(JSON.stringify(start))
    await expect.poll(() => call({ action: 'status' })).toMatchObject({ blocked: true })
    expect(await call({ action: 'restart' })).toEqual({ restarted: true })
    expect(await call({ cell_id: start.cellId })).toMatchObject({
      isError: true,
      content: [{ text: 'code_wait: cell not found\n' }],
    })
    expect(await call({ command: 'pwd && cat input.json' })).toEqual({
      exit: 0,
      stdout: `/s/files\n${json}`,
    })
    expect((await call(read)).content?.[0]?.text).toBe(value)
    const recovered = await call({ code: "print(load('checkpoint'))" })
    expect(recovered.content?.[0]?.text).toBe('7\n')
    expect((await call(read, 'new')).content?.[0]?.text).toBe('None\n')
    await call({ action: 'close' })
    expect((await call(read)).content?.[0]?.text).toBe('None\n')
  })

  it("serves a file over SFTP as a machine's sshfs reads it", async () => {
    const response = await worker.fetch('http://localhost/sftp')
    // VERSION, HANDLE, then DATA with the file's bytes.
    expect(await response.json()).toEqual({ kinds: [2, 102, 103], data: 'served from the edge' })
  })

  it('relays a container to a client outside Cloudflare', async () => {
    const url = `http://${worker.address}:${String(worker.port)}/relay/box`
    await expect(new RelayContainer(url, 'wrong').start()).rejects.toThrow(
      'the relay answered 401 to start: the relay refused the token',
    )
    const relay = new RelayContainer(url, 'relay-test-token')
    await relay.start()
    const proc = await relay.exec(['cat', '-'], {})
    const input = proc.stdin?.getWriter()
    await input?.write(ODD)
    await input?.close()
    const [out, err, code] = await Promise.all([
      read(proc.stdout),
      read(proc.stderr),
      proc.exitCode,
    ])
    expect([out, new TextDecoder().decode(err), code]).toEqual([ODD, 'cat -', 7])
  })

  it('registers the container machine with the host', async () => {
    const response = await worker.fetch('http://localhost/machines')
    expect(await response.json()).toContain('cloudflare_container')
  })

  it('refuses a remote Monty added after the workspace is built', async () => {
    const response = await worker.fetch('http://localhost/add-machine')
    expect(await response.text()).toBe('refused')
  })

  it('runs pipes, awk and jq', async () => {
    const [write, awk, sorted, jq] = await run([
      "printf 'name,team,points\\nann,a,10\\nbob,b,7\\ncat,a,12\\n' > /data/p.csv",
      "awk -F, 'NR>1 {s+=$3; n++} END {print n, s/n}' /data/p.csv",
      'seq 1 100000 | sort -rn | head -3',
      "echo '{\"a\":[1,2,3]}' | jq '.a | length'",
    ])
    expect(write?.exit).toBe(0)
    expect(awk?.stdout).toBe('3 9.66667\n')
    expect(sorted?.stdout).toBe('100000\n99999\n99998\n')
    expect(jq?.stdout).toBe('3\n')
  })

  it("diffs in the isolate's own thread, which has no worker to start", async () => {
    const [changed, same, missing] = await run([
      'echo a > /data/a; echo b > /data/b; diff /data/a /data/b',
      'diff /data/a /data/a',
      'diff /data/missing /data/a',
    ])
    expect(changed).toEqual({ exit: 1, stdout: '1c1\n< a\n---\n> b\n', stderr: '' })
    expect(same).toEqual({ exit: 0, stdout: '', stderr: '' })
    expect(missing?.stderr).toBe('diff: /data/missing: No such file or directory\n')
  })

  it('keeps two diffs running at once apart, each on its own stream', async () => {
    const [both] = await run([
      'seq 1 4000 > /data/l; seq 1 4000 | sed s/^2000$/x/ > /data/r; ' +
        'seq 1 4000 > /data/m; seq 1 4000 | sed s/^3000$/y/ > /data/n; ' +
        'diff /data/l /data/r > /data/one & diff /data/m /data/n > /data/two & wait; ' +
        'cat /data/one /data/two',
    ])
    expect(both?.stdout).toBe('2000c2000\n< 2000\n---\n> x\n3000c3000\n< 3000\n---\n> y\n')
  })

  it('runs python3 on in-process monty, reading the workspace', async () => {
    const [inline, write, script] = await run([
      "python3 -c 'print(sum(range(10)))'",
      "printf 'n\\n4\\n6\\n' > /data/n.csv",
      'python3 -c \'import csv; rows = list(csv.DictReader(open("/data/n.csv"))); print(sum(int(r["n"]) for r in rows))\'',
    ])
    expect(inline).toEqual({ exit: 0, stdout: '45\n', stderr: '' })
    expect(write?.exit).toBe(0)
    expect(script?.stdout).toBe('10\n')
  })

  it('lands a binary write from python3 where the program seeks', async () => {
    const [wrote] = await run([
      'python3 -c \'f = open("/data/b", "wb"); f.write(b"hello"); f.seek(1); f.write(b"E"); f.close(); print(open("/data/b", "rb").read())\'',
    ])
    expect(wrote).toEqual({ exit: 0, stdout: "b'hEllo'\n", stderr: '' })
  })

  it("stops a runaway python3 loop with monty's own time limit", async () => {
    const [loop, next] = await run(["python3 -c 'while True: pass'", "python3 -c 'print(1 + 1)'"])
    expect(loop?.exit).toBe(1)
    expect(loop?.stderr).toContain('TimeoutError')
    expect(next?.stdout).toBe('2\n')
  }, 90_000)

  it("stops a busy python3 loop at its line's deadline, sooner than the cap", async () => {
    const started = Date.now()
    const [loop, next] = await run(
      ["python3 -c 'while True: pass'", "python3 -c 'print(1 + 1)'"],
      undefined,
      2,
    )
    expect(loop?.exit).toBe(124)
    expect(next?.stdout).toBe('2\n')
    expect(Date.now() - started).toBeLessThan(20_000)
  }, 60_000)

  it("follows a client's redirect hop by hop under the workspace's rule", async () => {
    const server: Server = createServer((req, res) => {
      const { port } = server.address() as AddressInfo
      const to = { '/r': '/f', '/away': `http://localhost:${String(port)}/f` }[req.url ?? '']
      res.writeHead(to === undefined ? 200 : 302, to === undefined ? {} : { location: to })
      res.end(to === undefined ? 'file' : '')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
    const fetched = async (path: string): Promise<unknown> => {
      const response = await worker.fetch('http://cloudflare.test/follow', {
        method: 'POST',
        body: JSON.stringify({ url: `${base}${path}`, allowed: ['127.0.0.1'] }),
      })
      return response.json()
    }
    try {
      expect(await fetched('/r')).toEqual({ status: 200, body: 'file' })
      expect(await fetched('/away')).toEqual({ error: 'TypeError: Failed to fetch' })
    } finally {
      server.close()
    }
  })

  // A timer still set keeps the object it was set in awake, and billed.
  it.each([
    ['f.txt', { exit: 0, stdout: 'from the bucket\n', stderr: '' }],
    ['slow.txt', { exit: 1, stdout: '', stderr: 'cat: no answer for 1s\n' }],
  ])('leaves no timer behind a request to a bucket for %s', async (name, answer) => {
    const server: Server = createServer((req, res) => {
      if (req.url?.startsWith('/b/slow.txt') === true) return
      const found = req.url?.startsWith('/b/f.txt') === true
      res.writeHead(found ? 200 : 404, { etag: '"1"', 'content-type': 'text/plain' })
      res.end(found && req.method === 'GET' ? 'from the bucket\n' : '')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const endpoint = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
    try {
      const response = await worker.fetch('http://cloudflare.test/bucket', {
        method: 'POST',
        body: JSON.stringify({ endpoint, line: `cat /b/${name}` }),
      })
      expect(await response.json()).toEqual({ ...answer, timers: [] })
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  it('refuses a write past max_memory', async () => {
    const [, copy, after] = await run(
      ['seq 1 700000 > /tmp/a', 'cp /tmp/a /tmp/b', 'echo ok'],
      '8MB',
    )
    expect(copy?.exit).toBe(1)
    expect(copy?.stderr).toContain('Disk quota exceeded')
    expect(after?.stdout).toBe('ok\n')
  })

  it('counts what a Rust stream holds against max_memory, and the next one runs', async () => {
    const line = "seq 1 3000000 | tr '\\n' ' '"
    const results = await run(
      [
        `${line} | sort | wc -c`,
        `${line} | grep -c 1`,
        `${line} | rg -c 1`,
        'seq 1 3000000 | column -t | wc -c',
        "echo x | sed ':a;G;h;ba' | wc -c",
        'L=$(seq -s "" 1 20000); echo 1 | join -e "$L" -o "$(seq -s, -f 1.%g 2 2000)" - <(echo 1) | wc -c',
        'seq 1 1000 | sort -n | tail -1',
      ],
      '8MB',
    )
    expect(results.slice(0, 6).map((held) => held.stderr)).toEqual(
      ['sort', 'grep', 'rg', 'column', 'sed', 'join'].map((name) => `${name}: memory exhausted\n`),
    )
    expect(results[6]?.stdout).toBe('1000\n')
  })

  it('takes of an xz preset what its input needs, and refuses tables that cannot fit', async () => {
    const results = await run(
      [
        'seq 1 1000 | xz | xz -d | tail -1',
        'seq 1 1000 | xz --format=lzma | xz -d | tail -1',
        'seq 1 1000 | xz -9 | wc -c',
        'head -c 9000000 /dev/urandom | xz | wc -c',
        "echo a | rg '\\w{2000}'",
        'echo ok',
      ],
      '32MB',
    )
    // xz ends a stream's 12-byte header before it starts a block's coder.
    expect(results.map(({ stdout }) => stdout)).toEqual([
      '1000\n',
      '1000\n',
      '12\n',
      '0\n',
      '',
      'ok\n',
    ])
    expect(results.map(({ stderr }) => stderr)).toEqual([
      '',
      '',
      'xz: (stdin): Cannot allocate memory\n',
      'xz: memory exhausted\n',
      expect.stringMatching(/^rg: compiled regex exceeds size limit of 6\d{6}\n$/),
      '',
    ])
  })

  it('streams a redirect into its file as its command writes it, a group included', async () => {
    const results = await run(
      [
        'seq 1 10000000 > /tmp/big',
        'seq 1 10000000 | sed s/1/x/ > /tmp/big',
        '{ seq 1 5000000; seq 1 5000000; } > /tmp/big',
        'echo ok',
      ],
      '8MB',
    )
    for (const streamed of results.slice(0, 3)) {
      expect(streamed.exit).toBe(1)
      expect(streamed.stderr).toBe('bash: line 1: /tmp/big: Disk quota exceeded\n')
    }
    expect(results[3]?.stdout).toBe('ok\n')
  })

  it.skipIf(REDIS_URL === undefined)(
    "mounts redis over Cloudflare's sockets, a fresh connection each request",
    async () => {
      const at = { url: REDIS_URL ?? '', keyPrefix: `mirage:workerd-test:${crypto.randomUUID()}:` }
      const [write] = await run(
        ["mkdir -p /r/out && printf 'b\\na\\n' > /r/out/x.txt && mv /r/out/x.txt /r/out/y.txt"],
        undefined,
        undefined,
        at,
      )
      expect(write?.exit).toBe(0)
      const [read, df] = await run(
        ['sort /r/out/y.txt && ls /r/out', 'df /r'],
        undefined,
        undefined,
        {
          ...at,
          clear: true,
        },
      )
      expect(read?.stdout).toBe('a\nb\ny.txt\n')
      expect(df?.exit).toBe(0)
    },
  )
  for (const on of ['d1', 'object', 'paged'] as const) {
    const sql = async (
      id: string,
      lines: readonly string[],
      walkLimit?: number,
    ): Promise<Result[]> => {
      const response = await worker.fetch('http://cloudflare.test/sql', {
        method: 'POST',
        body: JSON.stringify({ lines, on, id, walkLimit }),
      })
      expect(response.status).toBe(200)
      return (await response.json()) as Result[]
    }

    it(`keeps files and the session's cwd in SQL on ${on}, across requests`, async () => {
      const id = `t-${on}-${crypto.randomUUID()}`
      const at = (lines: readonly string[]): Promise<Result[]> => sql(id, lines)
      const [write] = await at([
        "mkdir -p /s/p && cd /s/p && head -c 3000000 /dev/zero > big && printf 'b\\na\\n' > f",
      ])
      expect(write?.exit).toBe(0)
      const [read, size] = await at(['pwd && sort f', 'wc -c < /s/p/big'])
      expect(read?.stdout).toBe('/s/p\na\nb\n')
      expect(size?.stdout.trim()).toBe('3000000')
    })

    // A file replaced whole lands on a stage a block at a time, past one block
    // here, and takes the name once the output has ended.
    it(`replaces a file whole with sed -i in SQL on ${on}`, async () => {
      const id = `t-${on}-${crypto.randomUUID()}`
      const f = `/s/${id}/n`
      const replaced = await sql(id, [
        `mkdir -p /s/${id} && seq 1 400000 > ${f} && wc -c < ${f}`,
        `sed -i 's/^1/X/' ${f}`,
      ])
      expect(replaced).toEqual([
        { exit: 0, stdout: '2688895\n', stderr: '' },
        { exit: 0, stdout: '', stderr: '' },
      ])
      const [read] = await sql(id, [
        `head -3 ${f} && grep -c ^X ${f} && wc -c < ${f} && ls /s/${id}`,
      ])
      expect(read).toEqual({ exit: 0, stdout: 'X\n2\n3\n111111\n2688895\nn\n', stderr: '' })
    })

    it(`runs ast-grep on SQLite with a 100 MiB workspace on ${on}`, async () => {
      const id = `ast-${crypto.randomUUID()}`
      const dir = `/s/${id}`
      const at = (lines: readonly string[]) => sql(id, lines)
      const setup = await at([
        `mkdir -p ${dir} && echo 'console.log(42)' > ${dir}/a.ts && echo 'def main(): pass' > ${dir}/b.py`,
      ])
      expect(setup[0]?.exit).toBe(0)
      expect(
        await at([
          `ast-grep -p 'console.log($X)' ${dir}`,
          `ast-grep -p 'console.log($X)' -r 'emit($X)' -U ${dir}/a.ts`,
          `ast-grep outline ${dir}/b.py --match main`,
          `ast-grep scan --inline-rules '{id: emit, language: TypeScript, message: found, rule: {pattern: emit($X)}}' --report-style short ${dir}/a.ts`,
          `rg -n emit ${dir}/a.ts && cat ${dir}/a.ts`,
        ]),
      ).toEqual([
        {
          exit: 1,
          stdout: '',
          stderr: `ast-grep: ${dir}: stopped after 1 files (walk_limit); narrow the path\n`,
        },
        { exit: 0, stdout: '', stderr: 'Applied 1 changes\n' },
        { exit: 0, stdout: `${dir}/b.py\n1: def main(): pass\n`, stderr: '' },
        { exit: 0, stdout: `${dir}/a.ts:1:1: help[emit]: found\n`, stderr: '' },
        { exit: 0, stdout: '1:emit(42)\nemit(42)\n', stderr: '' },
      ])
      const source = `${dir}/dense.ts`
      const search = `run -l ts -k function_declaration --files-with-matches ${source}`
      expect(
        await at([
          `yes 'export function f(x:number){return x+1}' | head -n 6000 > ${source}`,
          `ast-grep ${search}`,
          `sg-large ${search}`,
        ]),
      ).toEqual([
        { exit: 0, stdout: '', stderr: '' },
        { exit: 1, stdout: '', stderr: 'ast-grep: parser resource limit exceeded\n' },
        { exit: 0, stdout: source + '\n', stderr: '' },
      ])
    })

    it(`searches a SQLite checkout across chunk boundaries on ${on}`, async () => {
      const id = `t-${on}-${crypto.randomUUID()}`
      const base = `/s/${id}`
      const alternatives = Array.from({ length: 14 }, (_, i) => 'term' + String(i))
      const results = await sql(
        id,
        [
          `mkdir -p ${base}/src && printf '%4093sNeedleFound' '' > ${base}/src/hit && printf other > ${base}/miss`,
          `grep -rlF NeedleFound ${base}`,
          `rg -lF NeedleFound ${base}`,
          `grep -rilF needlefound ${base}`,
          `rg -il '${alternatives.join('|')}|needlefound' ${base}`,
        ],
        1,
      )
      expect(results.map((r) => [r.exit, r.stdout, r.stderr])).toEqual([
        [0, '', ''],
        ...Array.from({ length: 4 }, () => [0, `${base}/src/hit\n`, '']),
      ])
    })

    // A path of `depth` names past the mount: workerd's SQLite answers at
    // most 100 result columns and an expression 100 deep, which every op's
    // walk and `mkdir -p`'s batch have to stay under.
    it.each([19, 20, 31, 32, 96])(`resolves a path %i names deep on ${on}`, async (depth) => {
      const id = `t-${on}-${crypto.randomUUID()}`
      const names = [id, ...Array.from({ length: depth - 2 }, (_, i) => `d${String(i)}`)]
      const dir = `/s/${names.join('/')}`
      const results = await sql(id, [
        `mkdir -p ${dir}/g`,
        `echo hi > ${dir}/f`,
        `cat ${dir}/f`,
        `stat -c %F ${dir}/g`,
        `mv ${dir}/f ${dir}/h && cat ${dir}/h`,
        `cp ${dir}/h ${dir}/c && cat ${dir}/c`,
        `rm ${dir}/h && ls ${dir}`,
        `rm -r /s/${id} && ls /s/${id}`,
      ])
      expect(results).toEqual([
        { exit: 0, stdout: '', stderr: '' },
        { exit: 0, stdout: '', stderr: '' },
        { exit: 0, stdout: 'hi\n', stderr: '' },
        { exit: 0, stdout: 'directory\n', stderr: '' },
        { exit: 0, stdout: 'hi\n', stderr: '' },
        { exit: 0, stdout: 'hi\n', stderr: '' },
        { exit: 0, stdout: 'c\ng\n', stderr: '' },
        {
          exit: 2,
          stdout: '',
          stderr: `ls: cannot access '/s/${id}': No such file or directory\n`,
        },
      ])
    })
  }

  // Two objects at once: both run in one isolate, and neither may touch the
  // other's storage.
  it.each(['object', 'paged'])(
    'spills a command past max_memory into the storage of its own object on %s',
    async (on) => {
      const reversed = async (last: number): Promise<[Result[], string | null]> => {
        const id = `t-spill-${crypto.randomUUID()}`
        const response = await worker.fetch('http://cloudflare.test/sql', {
          method: 'POST',
          body: JSON.stringify({
            lines: [
              `seq 1 ${String(last)} > /s/n`,
              'sort -rn /s/n -o /s/r',
              'head -1 /s/r && tail -1 /s/r && wc -c < /s/r',
            ],
            on,
            id,
            maxMemory: '16MB',
          }),
        })
        return [(await response.json()) as Result[], response.headers.get('x-spools')]
      }
      const ok = { exit: 0, stdout: '', stderr: '' }
      expect(await Promise.all([reversed(3_000_000), reversed(3_000_001)])).toEqual([
        [[ok, ok, { ...ok, stdout: '3000000\n1\n22888896\n' }], '0'],
        [[ok, ok, { ...ok, stdout: '3000001\n1\n22888904\n' }], '0'],
      ])
    },
    180_000,
  )

  it('gives a Durable Object back the storage a delete freed on paged', async () => {
    const id = `t-freed-${crypto.randomUUID()}`
    const stored = async (lines: readonly string[]): Promise<number> => {
      const response = await worker.fetch('http://cloudflare.test/sql', {
        method: 'POST',
        body: JSON.stringify({ lines, on: 'paged', id }),
      })
      expect(response.status).toBe(200)
      const results = (await response.json()) as Result[]
      expect(results.map((r) => r.exit)).toEqual(lines.map(() => 0))
      return Number(response.headers.get('x-stored-bytes'))
    }
    const full = await stored([
      'mkdir /s/d && for i in $(seq 1 30); do head -c 2000000 /dev/zero > /s/d/f$i; done',
      'printf kept > /s/a',
    ])
    expect(full).toBeGreaterThan(60_000_000)
    // A request's close is a flush, which gives back a step of what was freed.
    await stored(['rm -r /s/d'])
    expect(await stored(['cat /s/a'])).toBeLessThan(full / 2)
  }, 180_000)
})
