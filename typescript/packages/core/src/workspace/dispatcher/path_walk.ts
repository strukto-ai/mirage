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

import { dispatchStat, entryKind, walkSpelling } from '../../commands/builtin/utils/paths.ts'
import { type Caller, sessionVisibility } from '../../context/session_context.ts'
import { eacces } from '../../errors/fs.ts'
import type { OpReport } from '../../io/types.ts'
import type { EntryGate } from '../../policy/types.ts'
import { WalkEvent, type WalkEventRow, WHICH_DST, WHICH_PATH } from '../../rs/namespace.ts'
import { visibilityConfig } from '../../rs/policy.ts'
import { PathSpec } from '../../types.ts'
import { CycleError } from '../../utils/errors.ts'
import { posixNormpath } from '../../utils/path.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import { type Call, type DispatcherView, operands } from './call.ts'
import { DESTINATION_OPS, POLICY_WRITE_OPS } from './constants.ts'
import { applyEvent, spelling, WALK_OPS } from './walk_events.ts'

/**
 * Walks the names of a call as the kernel walks a path: the links above
 * each name before a `..`, then the final name unless the op acts on the
 * name itself.
 * Mirrors Python's `PathWalk`.
 */
export class PathWalk {
  constructor(private readonly namespace: Namespace) {}

  /**
   * Walk the op's path, as the kernel does before a call sees it.
   *
   * Hidden paths answer before anything else can: the typed path is
   * checked so a link inside hidden space cannot be followed out of it,
   * the followed path is re-checked (`follow`) so a visible link cannot
   * lead in, and a rename's or a copy's destination is a create. Every link
   * above the
   * final name is then followed, whatever the op does with the name:
   * command dispatch walks the operands it classifies, and this is the
   * same walk for every other caller (a relative word ln resolves itself,
   * `ws.vfs`, a runtime's os.symlink), so a link made, read or
   * removed under a linked directory lands in the directory the link
   * names. Mirrors Python's PathWalk.walk.
   */
  async walk(
    name: string,
    path: PathSpec,
    args: readonly unknown[] | undefined,
    kwargs: Record<string, unknown> | undefined,
    ruleGate: EntryGate | null,
    report: OpReport | undefined,
    issuer: symbol | undefined,
    caller: Caller | undefined,
    view: DispatcherView,
    fresh = false,
  ): Promise<Call> {
    const vis = sessionVisibility(view.access)
    const dstArg = DESTINATION_OPS.has(name) ? args?.[0] : undefined
    const typedDst = dstArg instanceof PathSpec ? dstArg : null
    const others = operands(name, args, kwargs)
    const walkArgs = [
      WALK_OPS.get(name) ?? 0,
      spelling(path),
      typedDst === null ? null : spelling(typedDst),
      others.map(([, typed]) => spelling(typed)),
    ] as const
    const config = visibilityConfig(vis)
    const nofollow = kwargs?.nofollow === true
    const nodes = this.namespace.nodes
    const [ops, spelled, spelledDst, spelledOthers] = walkArgs
    let events = nodes.walk(ops, spelled, spelledDst, spelledOthers, nofollow, config, [])
    if (events[events.length - 1]?.[0] === WalkEvent.PROBE) {
      events = await this.probed(
        events,
        (probed) => nodes.walk(ops, spelled, spelledDst, spelledOthers, nofollow, config, probed),
        fresh,
        view,
      )
    }
    const slots = new Map<number, PathSpec[]>()
    slots.set(WHICH_PATH, [path, path, path])
    if (typedDst !== null) slots.set(WHICH_DST, [typedDst, typedDst, typedDst])
    let position = 0
    for (const [, typed] of others) slots.set(position++, [typed, typed, typed])
    let noFollow = false
    let rest: WalkEventRow[] = []
    for (let at = 0; at < events.length; at++) {
      const event = events[at]
      if (event === undefined) break
      if (event[0] === WalkEvent.FOLLOW) {
        rest = events.slice(at + 1)
        break
      }
      if (event[0] === WalkEvent.KEEP_FOLLOWING) {
        if (kwargs !== undefined) {
          const kept = { ...kwargs }
          delete kept.nofollow
          kwargs = kept
        }
      } else if (event[0] === WalkEvent.NO_FOLLOW) noFollow = true
      else applyEvent(event, slots, ruleGate)
    }
    const walked = (slots.get(WHICH_PATH) ?? [path])[1] ?? path
    const walkedDst = typedDst === null ? null : ((slots.get(WHICH_DST) ?? [])[1] ?? typedDst)
    if (walkedDst !== null) args = [walkedDst, ...(args ?? []).slice(1)]
    for (const checked of [walked, walkedDst]) {
      if (checked !== null) this.refuseMachineChanged(checked.virtual)
    }
    return {
      name,
      path: walked,
      typed: path,
      dst: walkedDst,
      args,
      kwargs,
      view,
      vis,
      ruleGate,
      report,
      issuer,
      noFollow,
      write: POLICY_WRITE_OPS.has(name),
      stream: false,
      direct: false,
      warm: false,
      fresh: false,
      walked: null,
      caller,
      egress: null,
      readRecords: [],
      seat: null,
      slots,
      operands: others,
      walkArgs,
      visConfig: config,
      followEvents: rest,
    }
  }

  /**
   * Ask the walk again from its first round's `events` until it needs no
   * more probes, answering each with the dispatcher's own stat, as a chain
   * walk reads one. Mirrors Python's PathWalk._probed.
   */
  private async probed(
    events: WalkEventRow[],
    ask: (probed: readonly (readonly [string, boolean, boolean])[]) => WalkEventRow[],
    fresh: boolean,
    view: DispatcherView,
  ): Promise<WalkEventRow[]> {
    const walkStat = dispatchStat(
      fresh ? (op, p, a, k, r) => view.dispatch(op, p, a, { ...k, fresh: true }, r) : view.dispatch,
    )
    const probed: (readonly [string, boolean, boolean])[] = []
    for (;;) {
      const last = events.at(-1)
      if (last?.[0] !== WalkEvent.PROBE) return events
      const [, probe, kept] = last as readonly [number, string, number]
      probed.length = kept
      const kind = await entryKind(walkStat, PathSpec.fromStrPath(probe))
      probed.push([probe, kind.exists, kind.isDir])
      events = ask(probed)
    }
  }

  /**
   * Follow the final name, unless the op acts on the name itself.
   *
   * `nofollow` is the caller's AT_SYMLINK_NOFOLLOW: an op that acts on a
   * link entry itself (chown -h writing the link's own attrs) keeps the
   * typed path. Consumed here, never forwarded. A copy writes its
   * destination as a write does, through a link at the final name; a
   * rename moves the name itself. A copy whose two ends then name one file
   * is refused: a backend that replaces its destination would delete the
   * source first. A write can pin an `expected_target` across an await.
   * Compare it to the final destination of this same walk, after checking
   * the typed path. Mirrors Python's PathWalk.follow.
   */
  follow(call: Call): void {
    const nofollow = call.kwargs?.nofollow === true
    if (call.kwargs !== undefined && 'nofollow' in call.kwargs) {
      const rest = { ...call.kwargs }
      delete rest.nofollow
      call.kwargs = rest
    }
    const slots = call.slots ?? new Map<number, PathSpec[]>()
    const [ops, spelled, spelledDst, spelledOthers] = call.walkArgs ?? [
      0,
      spelling(call.typed),
      null,
      [],
    ]
    const events =
      call.followEvents ??
      this.namespace.nodes.followLater(
        ops,
        spelled,
        spelledDst,
        spelledOthers,
        [call.path.virtual, call.dst?.virtual ?? null, nofollow, call.noFollow],
        call.visConfig ?? null,
        [],
      )
    for (let at = 0; at < events.length; at++) {
      const event = events[at]
      if (event === undefined) break
      if (event[0] === WalkEvent.OPERANDS) {
        call.followEvents = events.slice(at)
        break
      }
      applyEvent(event, slots, call.ruleGate)
    }
    const slot = slots.get(WHICH_PATH)
    if (slot?.[2] !== undefined && slot[2] !== slot[1]) {
      call.walked = slot[1] ?? call.path
      call.path = slot[2]
      // The walk checked the link's own name; the link reaches a path a
      // machine may have changed.
      this.refuseMachineChanged(call.path.virtual)
    }
    if (call.name === 'write' && call.kwargs?.expected_target !== undefined) {
      if (call.path.virtual !== call.kwargs.expected_target) throw eacces(call.typed.virtual)
      const rest = { ...call.kwargs }
      delete rest.expected_target
      call.kwargs = rest
    }
    const landed = slots.get(WHICH_DST)?.[2]
    if (call.dst !== null && landed !== undefined && landed !== call.dst) {
      call.dst = landed
      call.args = [landed, ...(call.args ?? []).slice(1)]
    }
    if (call.dst !== null) this.refuseMachineChanged(call.dst.virtual)
  }

  /**
   * Walk and follow each other path argument the way the path is: the same
   * hides, spelling checks and rule gate apply, and the followed spelling
   * replaces it. Mirrors Python's PathWalk.walk_operands.
   */
  async walkOperands(call: Call): Promise<void> {
    const events = call.followEvents ?? []
    const last = events[events.length - 1]?.[0]
    const slots = call.slots ?? new Map<number, PathSpec[]>()
    if (last !== WalkEvent.FOLLOW_LATER && last !== WalkEvent.PROBE) {
      for (let at = 1; at < events.length; at++) {
        const event = events[at]
        if (event !== undefined) applyEvent(event, slots, call.ruleGate)
      }
    } else {
      // Each argument is judged before the next one's dots are probed, as
      // one walk after another judged them: a round goes on from the events
      // the last one applied while it opens with them, and walks every
      // argument again where the table changed under a probe, so no
      // argument's refusal is passed over.
      const nodes = this.namespace.nodes
      const [ops, spelled, spelledDst, spelledOthers] = call.walkArgs ?? [
        0,
        spelling(call.typed),
        null,
        [],
      ]
      const walkStat = dispatchStat(call.view.dispatch)
      let probed: (readonly [string, boolean, boolean])[] = []
      let applied: string[] = []
      for (;;) {
        const round = nodes.followLater(
          ops,
          spelled,
          spelledDst,
          spelledOthers,
          null,
          call.visConfig ?? null,
          probed,
        )
        if (!applied.every((seen, at) => JSON.stringify(round[at]) === seen)) {
          ;(call.operands ?? []).forEach(([, typed], position) =>
            slots.set(position, [typed, typed, typed]),
          )
          probed = []
          applied = []
          continue
        }
        let probe: readonly [number, string, number] | null = null
        for (let at = applied.length; at < round.length; at++) {
          const event = round[at]
          if (event === undefined) break
          if (event[0] === WalkEvent.PROBE) {
            probe = event as readonly [number, string, number]
            break
          }
          applyEvent(event, slots, call.ruleGate)
          applied.push(JSON.stringify(event))
        }
        if (probe === null) break
        const [, path, kept] = probe
        probed.length = kept
        const kind = await entryKind(walkStat, PathSpec.fromStrPath(path))
        probed.push([path, kind.exists, kind.isDir])
      }
    }
    ;(call.operands ?? []).forEach(([at], position) => {
      const landed = slots.get(position)?.[2]
      if (landed === undefined) return
      if (typeof at === 'number') {
        call.args = (call.args ?? []).map((value, i) => (i === at ? landed : value))
      } else {
        call.kwargs = { ...call.kwargs, [at]: landed }
      }
    })
  }

  /**
   * Refuse a host call at a path a machine changed under a `sync: never`
   * mount, or above or below one: only the machine holds it now. The
   * machine's own client reading the store is let through.
   * @param virtual the walked path.
   * @throws DirtyOnMachineError a machine changed it.
   */
  private refuseMachineChanged(virtual: string): void {
    this.namespace.tryMountFor(virtual)?.machineChanges?.check(virtual)
  }

  /**
   * Where a path leads walked as typed, links before `..`, its final link
   * followed only when `last`; a loop of links leaves it as typed.
   */
  spelled(path: PathSpec, last = true): string {
    const spelled = walkSpelling(path, (p) => this.namespace.follow(p))
    let walked = spelled
    try {
      walked = last ? this.namespace.follow(spelled) : this.namespace.followParent(spelled)
    } catch (error) {
      if (!(error instanceof CycleError)) throw error
    }
    return posixNormpath(walked)
  }

  followed(virtual: string): string {
    try {
      return this.namespace.follow(virtual)
    } catch (error) {
      if (error instanceof CycleError) return virtual
      throw error
    }
  }
}
