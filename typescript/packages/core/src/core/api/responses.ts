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

import { LISTING_TRUST_WINDOW, MEMORY_SHARE } from '../../cache/index/constants.ts'
import { commandKey } from '../../cache/index/scope.ts'
import { callerSignal, type CommandKey, liveCallers } from '../../context/session_context.ts'
import { isAborting } from '../../errors/fs.ts'
import { memoryRoom } from '../../io/memory.ts'
import { FileChangeKind, type PathSpec, ReadPolicy, type ReadSpec } from '../../types.ts'
import { parent } from '../../utils/path.ts'
import { stripSlash } from '../../stdlib/str.ts'
import type { ListingRead } from '../../context/types.ts'
import { abortable } from '../../stdlib/asyncio.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

/**
 * The longest what a command was answered serves the rest of it, in seconds.
 * What is made of an answer is kept for the mount's bound from when it lands,
 * so this is the most an answer kept earlier adds to that.
 */
const ANSWER_SECONDS = 30

/**
 * Answers a client keeps of its own service, under its mount's read policy.
 *
 * A store's search results and a database's names never pass the
 * dispatcher's cache stage, so the stage can neither bound nor drop them.
 * They are kept here instead, where the mount reaches them: `govern` keeps an
 * answer no longer than the mount's read policy lets it serve one unchecked,
 * which is not at all under `fresh` (an answer carries no token to check) and
 * within the bound under `bounded`; and the mount clears them with its own
 * caches after a write that went past the dispatcher (`BackendClient.forget`).
 * Mirrors Python's `ResponseCache`.
 */
export class ResponseCache<K, V> {
  protected readonly answers = new Map<K, { expires: number | null; value: V }>()
  protected generation = 0
  /** The most seconds an answer is kept, however long a mount lets it. */
  protected readonly longest: number = Infinity

  /**
   * @param ttl seconds an answer is kept, before any mount governs it; null
   *   keeps it until cleared, 0 keeps nothing.
   */
  constructor(protected ttl: number | null = null) {}

  /**
   * Keep answers no longer than a mount's read policy allows. A client
   * governed by several mounts (other workspaces, CLI installs) keeps the
   * strictest.
   */
  govern(read: ReadSpec): void {
    const bound = read.policy === ReadPolicy.FRESH ? 0 : Math.min(read.ttl, this.longest)
    if (this.ttl === null || bound < this.ttl) {
      this.ttl = bound
      // Kept under the looser bound, an answer would outlive this one.
      this.clear()
    }
  }

  /**
   * The kept answer for `key`, else `fetch`'s, kept. An answer is kept for
   * the bound from when it arrives, as the file cache keeps a read from when
   * it lands, so a fetch slower than the bound is not expired as it arrives.
   */
  async get(key: K, fetch: () => Promise<V>): Promise<V> {
    if (this.ttl !== null && this.ttl <= 0) return fetch()
    const kept = this.kept(key)
    if (kept !== undefined) return kept.value
    const generation = this.generation
    const value = await fetch()
    // A clear while the service answered may be for the very write this
    // answer predates, so it is handed back but not kept.
    if (generation === this.generation) this.keep(key, value)
    return value
  }

  protected kept(key: K): { value: V } | undefined {
    const kept = this.answers.get(key)
    if (kept !== undefined && (kept.expires === null || Date.now() < kept.expires)) return kept
    return undefined
  }

  protected keep(key: K, value: V): void {
    this.answers.set(key, {
      expires: this.ttl === null ? null : Date.now() + this.ttl * 1000,
      value,
    })
  }

  /** Drop every kept answer, and any answer still on its way. */
  clear(): void {
    this.generation += 1
    this.answers.clear()
  }

  /**
   * Drop what a change on the mount made untrue, as its caches drop theirs;
   * nothing by default, since a write past the dispatcher clears these answers
   * whole.
   *
   * @param _path what changed, below the mount; null for a change that names
   *   no path.
   * @param _kind how it changed.
   */
  changed(_path: string | null, _kind: FileChangeKind): void {
    return undefined
  }
}

/** What is kept for one command. */
class Held {
  /** Oldest first: when each expires, and the answer. */
  readonly answers = new Map<string, { expires: number | null; value: Uint8Array }>()
  /** Those a read has had since they were kept, oldest first. */
  readonly served = new Set<string>()
  size = 0

  keep(key: string, value: Uint8Array, expires: number | null): void {
    this.answers.set(key, { expires, value })
    this.size += value.byteLength
  }

  /** Let one answer go. */
  drop(key: string): void {
    const kept = this.answers.get(key)
    if (kept === undefined) return
    this.answers.delete(key)
    this.served.delete(key)
    this.size -= kept.value.byteLength
  }

  /**
   * Let answers go until the rest hold `most` bytes: those a read has had
   * first, then the oldest.
   */
  shrink(most: number): void {
    while (this.size > most) {
      const [first] = this.served.size > 0 ? this.served : this.answers.keys()
      if (first === undefined) return
      this.drop(first)
    }
  }
}

/**
 * Answers kept for the one command that fetched them, for `ANSWER_SECONDS` at
 * most, and let go once its output is drained (`CommandKey`).
 *
 * Register it with the client (`BackendClient.caches`), so a `fresh` mount keeps
 * nothing and every drop of its mount's own caches clears it, answers still on
 * their way included. Mirrors Python's `CommandCache`.
 */
export class CommandCache extends ResponseCache<string, Uint8Array> {
  protected override readonly longest = ANSWER_SECONDS
  private held = new WeakMap<CommandKey, Held>()

  /**
   * @param maxItems the most answers kept for a command.
   * @param maxBytes the most they hold together, a `MEMORY_SHARE` of what the
   *   workspace's `maxMemory` leaves at most.
   */
  constructor(
    private readonly maxItems: number,
    private readonly maxBytes: number,
  ) {
    super()
  }

  override clear(): void {
    super.clear()
    this.held = new WeakMap()
  }

  override changed(_path: string | null, _kind: FileChangeKind): void {
    this.clear()
  }

  /** The most bytes kept for a command, by the memory left now. */
  private most(): number {
    return Math.min(this.maxBytes, (memoryRoom() ?? Infinity) / MEMORY_SHARE)
  }

  /**
   * What is kept for the running command, undefined where nothing is. Memory
   * may have run low since, so it is held to the limit again.
   */
  protected ofCommand(): Held | undefined {
    const command = commandKey()
    const held = command === null ? undefined : this.held.get(command)
    held?.shrink(this.most())
    return held
  }

  /**
   * The answer that makes room for a newer one, the oldest; undefined where
   * the newer is not kept.
   */
  protected yields(held: Held): string | undefined {
    const [oldest] = held.answers.keys()
    return oldest
  }

  protected override kept(key: string): { value: Uint8Array } | undefined {
    const kept = this.ofCommand()?.answers.get(key)
    if (kept === undefined || (kept.expires !== null && Date.now() >= kept.expires)) {
      return undefined
    }
    return kept
  }

  protected override keep(key: string, value: Uint8Array): void {
    const command = commandKey()
    if (command === null || this.ttl === 0) return
    let held = this.held.get(command)
    if (held === undefined) {
      held = new Held()
      this.held.set(command, held)
    }
    held.drop(key)
    const most = this.most()
    held.shrink(most)
    while (value.byteLength <= most) {
      if (held.answers.size < this.maxItems && held.size + value.byteLength <= most) {
        held.keep(key, value, this.ttl === null ? null : Date.now() + this.ttl * 1000)
        return
      }
      const oldest = this.yields(held)
      if (oldest === undefined) return
      held.drop(oldest)
    }
  }
}

/**
 * Files already rendered to size a listing, for the reads of the command that
 * listed them.
 *
 * They hold as many bytes together as a read-ahead does, and as many files as a
 * walk's window. A file that does not fit takes the place of those a read has
 * had, so a walk that reads as it lists never fills them.
 */
export class ListingBodies extends CommandCache {
  constructor() {
    super(4096, 1 << 20)
  }

  protected override yields(held: Held): string | undefined {
    const [oldest] = held.served
    return oldest
  }

  /** Capture the generation before fetching a listing. */
  collector(): (key: string, body: Uint8Array) => void {
    if (commandKey() === null || this.ttl === 0) return () => undefined
    const generation = this.generation
    return (key, body) => {
      if (generation === this.generation) this.keep(key, new Uint8Array(body))
    }
  }

  /** Check membership without attributing bytes to a read. */
  has(key: string): boolean {
    return this.kept(key) !== undefined
  }

  /** A read outside the file cache has no owner. Ignore unrelated fills,
   * but fetch live for a direct read or two possible owners of this path. */
  find(key: string, path?: PathSpec): Uint8Array | undefined {
    const kept = this.kept(key)
    if (kept === undefined) return undefined
    let owner: ListingRead | null = null
    for (const { listingRead } of liveCallers()) {
      if (listingRead === null) continue
      if (
        path !== undefined &&
        listingRead.path !== undefined &&
        listingRead.path !== path.virtual
      ) {
        continue
      }
      if (listingRead.direct || (owner !== null && owner !== listingRead)) return undefined
      owner = listingRead
    }
    if (owner !== null) owner.reused = true
    this.ofCommand()?.served.add(key)
    return kept.value.slice()
  }
}

/**
 * What the running command has already asked its service, so it asks each
 * question once: a search and the listing after it, or a listing and the reads
 * of its files, often send the same request. One asked again before its answer
 * is back waits for that answer.
 *
 * Only a client a mount governs keeps any, so an account CLI's own asks every
 * time. A call that wants what the service holds now (`ListingRead.direct`: a
 * poll, a stat that checks a listing) asks too, and its answer takes the place
 * of the one kept. Mirrors Python's `CommandAnswers`.
 */
export class CommandAnswers extends CommandCache {
  /** The questions of each command whose answers are on their way. */
  private asked = new WeakMap<CommandKey, Map<string, Promise<string>>>()

  constructor() {
    super(4096, 8 << 20)
  }

  override clear(): void {
    super.clear()
    this.asked = new WeakMap()
  }

  /**
   * The JSON answer to a question that changes nothing. One that does not
   * parse, or that `check` refuses, is not kept, so the question may be asked
   * again.
   *
   * @param question all the answer depends on: the endpoint and its parameters.
   * @param send sends the request and reads its answer decoded or as text
   *   (`apiRequest`'s `read`).
   * @param check throws for an answer that reports a failure in its body.
   */
  async ask(
    question: unknown,
    send: (read: 'json' | 'text') => Promise<unknown>,
    check: (answer: unknown) => unknown = () => undefined,
  ): Promise<unknown> {
    const command = commandKey()
    if (this.ttl === null || this.ttl === 0 || command === null) {
      const answer = await send('json')
      check(answer)
      return answer
    }
    const key = JSON.stringify(question)
    if (liveCallers().some((caller) => caller.listingRead?.direct === true)) {
      this.ofCommand()?.drop(key)
    } else {
      const signal = callerSignal()
      for (;;) {
        const kept = this.kept(key)
        if (kept !== undefined) return decoded(DEC.decode(kept.value))
        const asked = this.asked.get(command)?.get(key)
        if (asked === undefined) break
        try {
          return decoded(await abortable(asked, signal))
        } catch (err) {
          // One whose caller was stopped answers nobody.
          if (!isAborting(err) || signal?.aborted === true) throw err
        }
      }
    }
    const asking = this.asked.get(command) ?? new Map<string, Promise<string>>()
    this.asked.set(command, asking)
    let answered: (text: string) => void = () => undefined
    let failed: (err: unknown) => void = () => undefined
    const mine = new Promise<string>((resolve, reject) => {
      answered = resolve
      failed = reject
    })
    // Seen, so a failure nobody waited for is not an unhandled rejection.
    mine.catch(() => undefined)
    asking.set(key, mine)
    const current = (): boolean => this.asked.get(command)?.get(key) === mine
    try {
      const text = (await send('text')) as string
      const answer = decoded(text)
      check(answer)
      // A change or a newer ask since then is not to be undone.
      if (current()) this.keep(key, ENC.encode(text))
      answered(text)
      return answer
    } catch (err) {
      failed(err)
      throw err
    } finally {
      if (current()) asking.delete(key)
    }
  }

  /**
   * The answer to a request that may change what the service holds, after which
   * nothing it answered before still stands.
   */
  async change(send: () => Promise<unknown>): Promise<unknown> {
    try {
      return await send()
    } finally {
      this.clear()
    }
  }
}

/** What a JSON answer says, null for an empty one. */
function decoded(text: string): unknown {
  return text === '' ? null : (JSON.parse(text) as unknown)
}

/** The most folders kept for a command. */
const MAX_FOLDERS = 4096

/** Where one command found a folder or nothing, and when, oldest first. */
interface Found {
  readonly folders: Map<string, number>
  readonly absent: Map<string, number>
  /** Folders the command made, until that is reported (`changed`). */
  readonly made: Set<string>
}

/**
 * Where the running command found a folder on a store of keys, and where it
 * just found nothing.
 *
 * Such a store holds no folders, so one look costs two requests (the key, then
 * the keys below it), and a copy or a `mkdir` looks at one path, and at the
 * folders above it, at several steps. A file is asked about every time, since
 * its row is the answer. Paths are spelled below the mount, without slashes
 * around them. Mirrors Python's `FoundPaths`.
 */
export class FoundPaths extends ResponseCache<string, boolean> {
  protected override readonly longest = ANSWER_SECONDS
  private found = new WeakMap<CommandKey, Found>()

  override clear(): void {
    super.clear()
    this.found = new WeakMap()
  }

  private ofCommand(): Found | undefined {
    const command = commandKey()
    return command === null ? undefined : this.found.get(command)
  }

  /**
   * Keeps what is at a path, as the store answers or as the command makes it:
   * true for a folder, whose own name is no file, false for nothing. Taken
   * before the store is asked, so an answer a change overtook is dropped.
   */
  collector(): (path: string, folder: boolean) => void {
    const generation = this.generation
    return (path, folder) => {
      if (generation === this.generation) this.note(path, folder)
    }
  }

  private note(path: string, folder: boolean): void {
    const command = commandKey()
    if (command === null || this.ttl === null || this.ttl === 0) return
    let found = this.found.get(command)
    if (found === undefined) {
      found = { folders: new Map(), absent: new Map(), made: new Set() }
      this.found.set(command, found)
    }
    const now = Date.now()
    found.folders.delete(path)
    found.absent.delete(path)
    if (folder) {
      found.folders.set(path, now)
      const [oldest] = found.folders.keys()
      if (found.folders.size > MAX_FOLDERS && oldest !== undefined) found.folders.delete(oldest)
      return
    }
    for (const [at, when] of found.absent) {
      if (now - when < LISTING_TRUST_WINDOW * 1000) break
      found.absent.delete(at)
    }
    found.absent.set(path, now)
  }

  /**
   * What is at `path`, where the command looked within the window a fetch still
   * counts as current in: true for a folder, false for nothing, null to ask the
   * store.
   */
  look(path: string): boolean | null {
    const found = this.ofCommand()
    if (found === undefined) return null
    if (liveCallers().some((caller) => caller.listingRead?.direct === true)) return null
    const since = Date.now() - Math.min(LISTING_TRUST_WINDOW, this.ttl ?? 0) * 1000
    if ((found.folders.get(path) ?? since) > since) return true
    return (found.absent.get(path) ?? since) > since ? false : null
  }

  /** Whether the command knows `path` for a folder, having found or made it. */
  folder(path: string): boolean {
    const at = this.ofCommand()?.folders.get(path)
    return at !== undefined && Date.now() - at < (this.ttl ?? 0) * 1000
  }

  /**
   * Say that the command made a folder at `path`, which is reported next, as a
   * file written there would be.
   */
  made(path: string): void {
    this.ofCommand()?.made.add(path)
  }

  override changed(path: string | null, kind: FileChangeKind): void {
    // What other commands found may be what this change took.
    const command = commandKey()
    const found = this.ofCommand()
    this.clear()
    if (command === null || found === undefined || path === null || path === '') return
    const made = kind === FileChangeKind.CREATE || kind === FileChangeKind.UPDATE
    const above = new Set([path])
    for (let at = path; at !== '';) {
      at = stripSlash(parent(`/${at}`))
      above.add(at)
    }
    if (!found.made.delete(path)) found.folders.delete(path)
    // A path written makes the folders above it, and unmakes none.
    for (const known of made ? [found.absent] : [found.absent, found.folders]) {
      for (const at of [...known.keys()]) {
        if (above.has(at) || at.startsWith(`${path}/`)) known.delete(at)
      }
    }
    this.found.set(command, found)
  }
}
