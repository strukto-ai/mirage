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

import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GUEST_FUSE, idleCgroup, LocalMachine } from '../../../tests/fixtures/local_machine.ts'
import { fileDriver, type TestDriver } from '../../../tests/fixtures/sql_file_driver.ts'
import { SqlAccessor } from '../../accessor/sql.ts'
import type { Context } from '../../commands/config.ts'
import { read } from '../../core/sql/fs/read.ts'
import { readTree } from '../../core/sql/fs/readdir.ts'
import {
  type HostPatch,
  type Publication,
  type Replica,
  SqlSync,
  type SyncReceipt,
} from '../../core/sql/sync.ts'
import { write } from '../../core/sql/fs/write.ts'
import type { RunResult } from '../../runtime/types.ts'
import { PathSpec } from '../../types.ts'
import { concat } from '../../utils/bytes.ts'
import { GuestHelper } from './guest_helper.ts'
import { installGuest, locateGuest, MachineGuestTransport } from './transport.ts'
import type { GuestInstall, SyncExecRequest, SyncFrame } from './types.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()
const ROOT = 'work'
const INCARNATION = 'b'.repeat(32)
const SCRATCH = { exclude: [], include: [] }
/** What one supervised run printed and reported. */
interface Ran {
  readonly result: RunResult
  readonly frame: SyncFrame
  readonly stdout: string
  readonly stderr: string
  readonly publication: Publication | null
}

/**
 * The host side of one synced root, driven by hand: what the command
 * queue will do, in the order it does it.
 */
class Host {
  readonly replica: Replica = {
    machine: 'localbox:local',
    sandboxId: 'local',
    incarnation: INCARNATION,
  }

  constructor(
    readonly sync: SqlSync,
    readonly helper: GuestHelper,
    readonly machine: LocalMachine,
    readonly install: GuestInstall,
    readonly path: string,
    readonly root: string,
  ) {}

  async hydrate(): Promise<void> {
    const hydrate = await this.sync.hydrateArchive(this.replica)
    const archive = await this.helper.upload(hydrate.archive)
    await this.helper.hydrate({
      root: this.root,
      path: this.path,
      incarnation: INCARNATION,
      revision: hydrate.target,
      archive,
    })
    await this.sync.hydrated(this.replica, hydrate.target)
  }

  /** The request run `run` goes out with, armed at the lease's head. */
  async armed(run: string): Promise<SyncExecRequest> {
    const pending = await this.sync.hostPatch(this.replica)
    const uploaded = pending === null ? null : await this.helper.upload(pending.archive)
    const patch: HostPatch | null =
      pending === null || uploaded === null
        ? null
        : { base: pending.base ?? 0, target: pending.target, sha256: uploaded.sha256 }
    const state = await this.sync.arm(this.replica, run, patch)
    const { discard, lastReceipt } = state
    return {
      root: this.root,
      incarnation: INCARNATION,
      run,
      generation: state.generation,
      epoch: state.epoch,
      head: state.headRev,
      scratch: SCRATCH,
      ...(discard !== null
        ? { discard }
        : lastReceipt === null
          ? {}
          : {
              ack: {
                attempt: lastReceipt.attempt,
                sha256: lastReceipt.sha256,
                revision: lastReceipt.revision,
              },
            }),
      ...(patch === null || uploaded === null
        ? {}
        : { patch: { base: patch.base, archive: uploaded } }),
    }
  }

  /** Run `line` as run `run` with `request`, and publish its seal. */
  async run(run: string, line: string, request?: SyncExecRequest, sync = this.sync): Promise<Ran> {
    const asked = request ?? (await this.armed(run))
    const out: Uint8Array[] = []
    const err: Uint8Array[] = []
    const ctx = { stdin: null, flags: {}, env: {}, cwd: PathSpec.fromStrPath(this.path) } as Context
    const { result, frame } = await this.machine.runSynced(
      ['/bin/sh', '-c', line],
      ctx,
      null,
      (data) => {
        out.push(data)
        return Promise.resolve()
      },
      (data) => {
        err.push(data)
        return Promise.resolve()
      },
      { install: this.install, request: asked, graceSeconds: 30 },
    )
    if (frame === null) throw new Error('no sync frame')
    let publication: Publication | null = null
    if (frame.sealed !== null) {
      const seal = {
        attempt: run,
        epoch: asked.epoch,
        base: asked.head,
        sha256: frame.sealed.archive.sha256,
        exit: frame.sealed.exit,
        proof: frame.sealed.proof,
        image: frame.sealed.image,
      }
      publication = await sync.publish(
        seal,
        frame.archive ?? this.helper.download(frame.sealed.archive),
      )
    }
    return {
      result,
      frame,
      stdout: DEC.decode(concat(out)),
      stderr: DEC.decode(concat(err)),
      publication,
    }
  }

  async listing(): Promise<string[]> {
    return [
      ...((await readTree(this.sync.accessor, PathSpec.fromStrPath('/')))?.keys() ?? []),
    ].sort()
  }
}

/** The receipt `ran` published, or a failure naming what happened instead. */
function receiptOf(ran: Ran): SyncReceipt {
  const publication = ran.publication
  if (publication === null || publication.outcome === 'refused') {
    throw new Error(`not published: ${JSON.stringify(publication)}`)
  }
  return publication.receipt
}

const built = existsSync(GUEST_FUSE)
let base = ''
let driver: TestDriver
let host: Host

beforeEach(async () => {
  if (!built) return
  // The guest refuses a replica whose path crosses a link, as macOS's temp folder does.
  base = mkdtempSync(join(realpathSync(tmpdir()), 'mirage-sync-host-'))
  const cgroup = idleCgroup(base)
  const machine = new LocalMachine(join(base, 'home'))
  const install: GuestInstall = {
    fuse: GUEST_FUSE,
    home: join(base, 'guest'),
    cgroupHome: cgroup,
    cgroupRoot: cgroup,
  }
  driver = fileDriver(join(base, 'db.sqlite'))
  const sync = new SqlSync(new SqlAccessor(driver), driver)
  await sync.activate(ROOT, 'command', JSON.stringify(SCRATCH))
  host = new Host(
    sync,
    new GuestHelper(new MachineGuestTransport(machine, install)),
    machine,
    install,
    join(base, 'replica'),
    ROOT,
  )
  await host.hydrate()
})

afterEach(async () => {
  if (!built) return
  await driver.close()
  rmSync(base, { recursive: true, force: true })
})

describe.skipIf(!built)('a supervised run on a local machine', () => {
  it('publishes what the program changed and keeps the frame off its stderr', async () => {
    const ran = await host.run(
      'r1',
      'mkdir -p src && printf alpha > src/a.txt && echo hi && echo warn >&2',
    )
    expect([ran.result.exitCode, ran.stdout, ran.stderr]).toEqual([0, 'hi\n', 'warn\n'])
    expect(ran.frame.started).toBe(true)
    expect(ran.frame.archive).not.toBeNull()
    expect(receiptOf(ran).revision).toBe(1)
    expect(await host.listing()).toEqual(['src', 'src/a.txt'])
    expect(DEC.decode(await read(host.sync.accessor, PathSpec.fromStrPath('/src/a.txt')))).toBe(
      'alpha',
    )
    const next = await host.run('r2', 'cat src/a.txt')
    expect([next.stdout, receiptOf(next).outcome]).toEqual(['alpha', 'noop'])
    expect((await host.sync.state()).headRev).toBe(1)
  })

  it('applies host writes on the replica before the program runs', async () => {
    await host.run('r1', 'printf one > a')
    await host.sync.markHostWrite()
    await write(host.sync.accessor, PathSpec.fromStrPath('/notes.txt'), ENC.encode('from the host'))
    const ran = await host.run('r2', 'cat notes.txt && printf two > a')
    expect(ran.stdout).toBe('from the host')
    expect(ran.publication?.outcome).toBe('published')
    expect(DEC.decode(await read(host.sync.accessor, PathSpec.fromStrPath('/a')))).toBe('two')
    expect(readFileSync(join(host.path, 'notes.txt'), 'utf8')).toBe('from the host')
  })

  it('fetches a capture past the inline cap by its transfer parts', async () => {
    const ran = await host.run('r1', 'head -c 5000000 /dev/zero > big')
    expect(ran.frame.archive).toBeNull()
    expect(ran.frame.sealed?.archive.parts).toBe(2)
    expect(receiptOf(ran).revision).toBe(1)
    expect((await read(host.sync.accessor, PathSpec.fromStrPath('/big'))).byteLength).toBe(
      5_000_000,
    )
  })

  it('discards a refused capture on the next run and keeps the replica going', async () => {
    const small = new SqlSync(host.sync.accessor, driver, 4)
    const refused = await host.run('r1', 'printf 0123456789 > big', undefined, small)
    expect(refused.publication).toEqual({ outcome: 'refused', code: 'quota' })
    const ran = await host.run('r2', 'rm big && printf ok > small')
    expect(ran.frame.started).toBe(true)
    expect(receiptOf(ran).revision).toBe(1)
    expect(await host.listing()).toEqual(['small'])
  })

  it('settles seals and captures between runs over the control channel', async () => {
    const refused = await host.run(
      'r1',
      'printf 0123456789 > big',
      undefined,
      new SqlSync(host.sync.accessor, driver, 4),
    )
    const { discard } = await host.sync.state()
    expect(refused.publication?.outcome).toBe('refused')
    const root = { root: host.root, incarnation: INCARNATION }
    if (discard === null) throw new Error('no discard')
    expect((await host.helper.discardAttempt({ ...root, ...discard })).sealed).toBeNull()
    writeFileSync(join(host.path, 'late.txt'), 'written after the run')
    const armed = await host.sync.arm(host.replica, 'c1', null)
    await host.helper.closeAdmission(armed.generation)
    const sealed = await host.helper.capture({
      ...root,
      epoch: armed.epoch,
      attempt: 'c1',
      base: armed.headRev,
      scratch: SCRATCH,
    })
    const seal = {
      attempt: 'c1',
      epoch: armed.epoch,
      base: armed.headRev,
      sha256: sealed.archive.sha256,
      exit: sealed.exit,
      proof: sealed.proof,
      image: sealed.image,
    }
    const published = await host.sync.publish(seal, host.helper.download(sealed.archive))
    if (published.outcome === 'refused') throw new Error('refused')
    const { attempt, sha256, revision } = published.receipt
    expect((await host.helper.ack({ ...root, attempt, sha256, revision })).cursor).toBe(revision)
    expect(await host.listing()).toEqual(['big', 'late.txt'])
    expect((await host.helper.state(host.root)).roots[0]?.sealed).toBeNull()
  })

  it('names what a root knows of a run', async () => {
    expect(await host.helper.claimOf(host.root, 'r1')).toBeNull()
    await host.run('r1', 'true')
    expect(await host.helper.claimOf(host.root, 'r1')).toBe('sealed')
    await host.run('r2', 'true')
    expect(await host.helper.claimOf(host.root, 'r1')).toBe('finished')
  })

  it('holds the run groups frozen until a thaw', async () => {
    const cgroup = join(host.path, '..', 'cgroup')
    const events = join(cgroup, 'cgroup.events')
    // What the kernel reports once the group stops.
    writeFileSync(events, 'populated 0\nfrozen 1\n')
    const armed = await host.sync.arm(host.replica, 'c1', null)
    await host.helper.closeAdmission(armed.generation)
    await host.helper.freeze()
    expect(readFileSync(join(cgroup, 'cgroup.freeze'), 'utf8').trim()).toBe('1')
    // And once it is released.
    writeFileSync(events, 'populated 0\nfrozen 0\n')
    await host.helper.thaw()
    expect(readFileSync(join(cgroup, 'cgroup.freeze'), 'utf8').trim()).toBe('0')
  })

  it("drops a root's replica and its folder", async () => {
    await host.run('r1', 'printf x > x')
    const replica = { root: host.root, incarnation: INCARNATION }
    await host.helper.dropRoot(replica)
    expect((await host.helper.state(host.root)).roots).toEqual([])
    expect(existsSync(host.path)).toBe(false)
    await host.helper.dropRoot(replica)
  })

  it('drops a transfer it uploaded', async () => {
    const transfer = await host.helper.upload(new TextEncoder().encode('part'))
    const folder = join(host.install.home, 'transfers', transfer.id)
    expect(existsSync(folder)).toBe(true)
    await host.helper.dropTransfer(transfer.id)
    expect(existsSync(folder)).toBe(false)
  })

  it('reports a refusal from pre before the program runs', async () => {
    const spent = await host.armed('r1')
    await host.run('r1', 'true', spent)
    const request = await host.armed('r2')
    const ran = await host.run('r2', 'echo ran', { ...request, generation: spent.generation })
    expect([ran.result.exitCode, ran.stdout, ran.frame.started]).toEqual([126, '', false])
    expect(ran.frame.error?.code).toBe('fence')
  })

  it('returns no frame from a supervisor that could not read its request', async () => {
    const request = await host.armed('r1')
    await expect(host.run('r1', 'echo ran', { ...request, generation: 0 })).rejects.toThrow(
      'no sync frame',
    )
  })

  it('adds no machine call to a warm run with nothing to apply', async () => {
    await host.run('r1', 'true')
    const request = await host.armed('r2')
    const [execs, lines] = [host.machine.execs, host.machine.lines.length]
    await host.run('r2', 'printf x > x', request)
    expect([host.machine.execs - execs, host.machine.lines.length - lines]).toEqual([1, 0])
  })

  it('finds a guest put in the machine home', async () => {
    const machine = host.machine
    expect(await locateGuest(machine)).toBeNull()
    await installGuest(machine, readFileSync(GUEST_FUSE))
    expect(await locateGuest(machine)).toEqual({
      fuse: join(base, 'home/.mirage/bin/mirage-fuse'),
      home: join(base, 'home/.mirage/sync'),
    })
  })
})
