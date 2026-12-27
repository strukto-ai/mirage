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

import { describe, expect, it } from 'vitest'
import {
  getCurrentEvaluation,
  sessionCaller,
  effectiveMountMode,
  effectivePathMode,
  getAdmission,
  getCurrentSession,
  getCurrentSessionFor,
  getCurrentSessionUnlessForeign,
  hiddenRefusal,
  sessionVisibility,
  readonlyBelow,
  setAdmission,
  setCurrentSession,
  strongestModeUnder,
  setCurrentEvaluation,
  currentCaller,
  bindCaller,
  withCaller,
  callerSignal,
  inLanding,
  runLanding,
  sessionVoice,
  missingProgram,
  setProgramInvocation,
  clearProgramInvocation,
} from './session_context.ts'
import { asyncContextIsolatesTasks } from '../utils/async_context.ts'
import { MountMode, weakerMode } from '../types.ts'
import { SessionManager } from '../workspace/session/manager.ts'
import { SessionState } from '../workspace/session/session.ts'
import { EvaluationContext } from '../workspace/evaluation.ts'
import { hiddenUnder, pathVisible } from '../utils/hidden.ts'

const visible = (virtual: string): boolean => pathVisible(sessionVisibility(), virtual)
const refused = (virtual: string, create: boolean) =>
  hiddenRefusal(sessionVisibility(), virtual, create)

function narrowedSession(): SessionState {
  return new SessionState({
    sessionId: 'agent',
    mountModes: new Map([
      ['/ro', MountMode.READ],
      ['/rw', MountMode.WRITE],
      ['/ex', MountMode.EXEC],
    ]),
  })
}

describe('weakerMode', () => {
  it('follows the READ < WRITE < EXEC lattice', () => {
    expect(weakerMode(MountMode.READ, MountMode.WRITE)).toBe(MountMode.READ)
    expect(weakerMode(MountMode.WRITE, MountMode.READ)).toBe(MountMode.READ)
    expect(weakerMode(MountMode.EXEC, MountMode.WRITE)).toBe(MountMode.WRITE)
    expect(weakerMode(MountMode.EXEC, MountMode.EXEC)).toBe(MountMode.EXEC)
  })
})

describe('a profile narrows the mounts it names', () => {
  it('no bound session is unrestricted', () => {
    expect(effectiveMountMode('/anything', MountMode.WRITE)).toBe(MountMode.WRITE)
  })

  it('a profile naming no mount keeps every mode', async () => {
    await setCurrentSession(new SessionState({ sessionId: 'free' }), () => {
      expect(effectiveMountMode('/s3', MountMode.EXEC)).toBe(MountMode.EXEC)
      return Promise.resolve()
    })
  })

  it('narrows the mount mode', async () => {
    await setCurrentSession(narrowedSession(), () => {
      expect(effectiveMountMode('/ro', MountMode.WRITE)).toBe(MountMode.READ)
      expect(effectiveMountMode('/rw', MountMode.EXEC)).toBe(MountMode.WRITE)
      return Promise.resolve()
    })
  })

  it('cannot widen the mount mode', async () => {
    await setCurrentSession(narrowedSession(), () => {
      expect(effectiveMountMode('/ex', MountMode.READ)).toBe(MountMode.READ)
      expect(effectiveMountMode('/rw', MountMode.READ)).toBe(MountMode.READ)
      return Promise.resolve()
    })
  })

  it('normalizes prefixes before lookup', async () => {
    await setCurrentSession(narrowedSession(), () => {
      expect(effectiveMountMode('/ro/', MountMode.WRITE)).toBe(MountMode.READ)
      return Promise.resolve()
    })
  })

  it('a mount the profile does not name keeps its own mode', async () => {
    // Naming three mounts is not an allowlist: a fourth is reachable at
    // whatever the workspace gave it. A profile that must not touch a
    // mount hides it, which reads as ENOENT rather than as a permission
    // error naming something the profile cannot see.
    await setCurrentSession(narrowedSession(), () => {
      expect(effectiveMountMode('/other', MountMode.EXEC)).toBe(MountMode.EXEC)
      expect(effectiveMountMode('/', MountMode.WRITE)).toBe(MountMode.WRITE)
      return Promise.resolve()
    })
  })
})

describe('a binding belongs to the workspace that published it', () => {
  it('answers only its own manager', async () => {
    const mine = new SessionManager('default')
    const theirs = new SessionManager('default')
    const session = new SessionState({ sessionId: 'default' })
    await setCurrentSession(
      session,
      () => {
        expect(getCurrentSessionFor(mine)).toBe(session)
        expect(getCurrentSessionFor(theirs)).toBeNull()
        expect(getCurrentSession()).toBe(session)
        return Promise.resolve()
      },
      { owner: mine },
    )
  })

  it('a nested bind keeps the owner', async () => {
    // A background job's fork is still the workspace's own session.
    const mine = new SessionManager('default')
    const outer = new SessionState({ sessionId: 'default' })
    const inner = new SessionState({ sessionId: 'default' })
    await setCurrentSession(
      outer,
      () =>
        setCurrentSession(inner, () => {
          expect(getCurrentSessionFor(mine)).toBe(inner)
          return Promise.resolve()
        }),
      { owner: mine },
    )
  })

  it('an unowned bind answers nobody', async () => {
    // The op-dispatch binders name no owner, so no line adopts one.
    await setCurrentSession(new SessionState({ sessionId: 'default' }), () => {
      expect(getCurrentSessionFor(new SessionManager('default'))).toBeNull()
      return Promise.resolve()
    })
  })

  it("an entry point keeps any bind but another owner's", async () => {
    // A kernel mount and a guest runtime bind without an owner, and
    // the entry point keeps those; only a binding another workspace made is
    // refused, since its session describes that workspace's view.
    const mine = new SessionManager('default')
    const theirs = new SessionManager('default')
    const session = new SessionState({ sessionId: 'default' })
    expect(getCurrentSessionUnlessForeign(mine)).toBeNull()
    await setCurrentSession(session, () => {
      expect(getCurrentSessionUnlessForeign(mine)).toBe(session)
      return Promise.resolve()
    })
    await setCurrentSession(
      session,
      () => {
        expect(getCurrentSessionUnlessForeign(mine)).toBe(session)
        expect(getCurrentSessionUnlessForeign(theirs)).toBeNull()
        return Promise.resolve()
      },
      { owner: mine },
    )
  })

  it('node isolates concurrent tasks', () => {
    // What lets a background job bind its fork without the foreground
    // seeing it; the browser fallback storage cannot, and background.ts
    // reads this to decide.
    expect(asyncContextIsolatesTasks).toBe(true)
  })
})

describe('hides', () => {
  it("a profile's hides reach the predicate as paths and patterns", async () => {
    // One list per session, built by the compiler from the profile's own
    // `paths.hide` and every mount section's, exact entries and glob
    // patterns told apart once by `classifyPaths`.
    const sess = new SessionState({
      sessionId: 'agent',
      visibility: {
        paths: {
          paths: ['/a/secrets', '/shared/finance'],
          patterns: ['/repo/*.pem'],
        },
      },
    })
    await setCurrentSession(sess, () => {
      expect(visible('/a/secrets/x')).toBe(false)
      expect(visible('/shared/finance/q1.csv')).toBe(false)
      expect(visible('/repo/certs/k.pem')).toBe(false)
      expect(visible('/repo/README')).toBe(true)
      expect(visible('/shared/public')).toBe(true)
      return Promise.resolve()
    })
  })

  it('the explicit-session predicate answers without a binding', async () => {
    // An entry point that holds the session (the admission gate) asks it
    // directly; the bound form is the same answer for the bound
    // session, and no session bound means nothing is hidden.
    const sess = new SessionState({
      sessionId: 'agent',
      visibility: { paths: { paths: ['/a/secrets'], patterns: ['*.pem'] } },
    })
    expect(getCurrentSession()).toBeNull()
    expect(pathVisible(sess.visibility, '/a/secrets/x')).toBe(false)
    expect(pathVisible(sess.visibility, '/repo/k.pem')).toBe(false)
    expect(pathVisible(sess.visibility, '/a/public')).toBe(true)
    expect(visible('/a/secrets/x')).toBe(true)
    await setCurrentSession(sess, () => {
      expect(visible('/a/secrets/x')).toBe(false)
      expect(visible('/a/public')).toBe(true)
      return Promise.resolve()
    })
  })

  it('a hidden create is refused by what its parent answers', async () => {
    // A create under a hidden directory is ENOENT, the answer every
    // read gives for that directory, so probing creates cannot map a
    // profile's hidden prefixes; a hidden name under a visible parent
    // is EACCES, the way an existing file the session cannot write is.
    const sess = new SessionState({
      sessionId: 'agent',
      visibility: { paths: { paths: ['/w/vault', '/w/open/file.txt'], patterns: ['*.key'] } },
    })
    await setCurrentSession(sess, () => {
      expect(refused('/w/vault/new.txt', true)).toMatchObject({
        code: 'ENOENT',
        message: '/w/vault/new.txt',
      })
      expect(refused('/w/vault/a/b', true)).toMatchObject({ code: 'ENOENT' })
      expect(refused('/w/vault', true)).toMatchObject({ code: 'EACCES' })
      expect(refused('/w/vault/', true)).toMatchObject({ code: 'EACCES' })
      expect(refused('/w/open/file.txt', true)).toMatchObject({ code: 'EACCES' })
      expect(refused('/w/open/new.key', true)).toMatchObject({ code: 'EACCES' })
      expect(refused('/w/vault/new.txt', false)).toMatchObject({ code: 'ENOENT' })
      expect(refused('/w/open/file.txt', false)).toMatchObject({ code: 'ENOENT' })
      return Promise.resolve()
    })
  })

  it('a hide activates the gate and a profile without one does not', async () => {
    const sess = new SessionState({
      sessionId: 'agent',
      visibility: { paths: { paths: ['/repo/.env'] } },
    })
    await setCurrentSession(sess, () => {
      expect(visible('/repo/.env')).toBe(false)
      expect(visible('/repo/.envrc')).toBe(true)
      return Promise.resolve()
    })
    await setCurrentSession(new SessionState({ sessionId: 'free' }), () => {
      expect(visible('/repo/.env')).toBe(true)
      return Promise.resolve()
    })
  })
})

describe('the path axis modes', () => {
  it('effectivePathMode is the anchor-depth rule', async () => {
    const sess = new SessionState({
      sessionId: 'agent',
      mountModes: new Map([['/repo', MountMode.READ]]),
      visibility: {
        shown: {
          entries: [
            { path: '/repo/build', mode: MountMode.WRITE },
            { path: '/repo/tools', mode: MountMode.EXEC },
          ],
        },
      },
    })
    await setCurrentSession(sess, () => {
      // The mount cap holds where no deeper entry speaks...
      expect(effectivePathMode('/repo/README.md', '/repo', MountMode.EXEC)).toBe(MountMode.READ)
      // ...and the deeper show entry wins below its anchor.
      expect(effectivePathMode('/repo/build/out', '/repo', MountMode.EXEC)).toBe(MountMode.WRITE)
      expect(effectivePathMode('/repo/tools/go.py', '/repo', MountMode.EXEC)).toBe(MountMode.EXEC)
      // The configured mode stays the strongest answer possible.
      expect(effectivePathMode('/repo/tools/go.py', '/repo', MountMode.READ)).toBe(MountMode.READ)
      return Promise.resolve()
    })
  })

  it("effectivePathMode without a session is the mount's own", () => {
    expect(effectivePathMode('/a/x', '/a', MountMode.WRITE)).toBe(MountMode.WRITE)
  })

  it('an equal-depth pair takes the weaker', async () => {
    const sess = new SessionState({
      sessionId: 'agent',
      mountModes: new Map([['/repo', MountMode.EXEC]]),
      visibility: { shown: { entries: [{ path: '/repo', mode: MountMode.READ }] } },
    })
    await setCurrentSession(sess, () => {
      expect(effectivePathMode('/repo/x', '/repo', MountMode.EXEC)).toBe(MountMode.READ)
      return Promise.resolve()
    })
  })

  it('strongestModeUnder counts a show grant', async () => {
    const sess = new SessionState({
      sessionId: 'agent',
      mountModes: new Map([['/repo', MountMode.READ]]),
      visibility: { shown: { entries: [{ path: '/repo/build', mode: MountMode.WRITE }] } },
    })
    await setCurrentSession(sess, () => {
      // The mount-wide mode is READ, but a deeper grant makes a write
      // command runnable; the dispatcher then refuses per path.
      expect(strongestModeUnder('/repo', MountMode.EXEC)).toBe(MountMode.WRITE)
      // Capped by the configured mode, and other mounts unaffected.
      expect(strongestModeUnder('/repo', MountMode.READ)).toBe(MountMode.READ)
      expect(strongestModeUnder('/other', MountMode.READ)).toBe(MountMode.READ)
      return Promise.resolve()
    })
  })

  it('readonlyBelow blames the carved anchor', async () => {
    const sess = new SessionState({
      sessionId: 'agent',
      visibility: {
        shown: {
          entries: [
            { path: '/repo/tree/locked', mode: MountMode.READ },
            { path: '/repo/tree/locked/pub', mode: MountMode.WRITE },
          ],
        },
      },
    })
    await setCurrentSession(sess, () => {
      // The anchor lies strictly below the operand, so a subtree
      // mutation over it is refused, and the deeper re-widening does
      // not clear it (the region between the two stays read-only).
      expect(readonlyBelow('/repo/tree', '/repo', MountMode.WRITE)).toBe('/repo/tree/locked')
      expect(readonlyBelow('/repo', '/repo', MountMode.WRITE)).toBe('/repo/tree/locked')
      // The operand itself or a sibling is the flat check's business.
      expect(readonlyBelow('/repo/tree/locked', '/repo', MountMode.WRITE)).toBeNull()
      expect(readonlyBelow('/repo/other', '/repo', MountMode.WRITE)).toBeNull()
      return Promise.resolve()
    })
    expect(readonlyBelow('/repo/tree', '/repo', MountMode.WRITE)).toBeNull()
  })

  it('readonlyBelow blames the operand for a pattern', async () => {
    const sess = new SessionState({
      sessionId: 'agent',
      visibility: { shown: { entries: [{ path: '/repo/*/locked', mode: MountMode.READ }] } },
    })
    await setCurrentSession(sess, () => {
      // A pattern names no single anchor, so the operand is blamed
      // whenever the match space could reach below it.
      expect(readonlyBelow('/repo/tree', '/repo', MountMode.WRITE)).toBe('/repo/tree')
      expect(readonlyBelow('/other/tree', '/repo', MountMode.WRITE)).toBeNull()
      return Promise.resolve()
    })
  })
})

describe('the per-operand hide gate', () => {
  it('hiddenUnder answers per operand', async () => {
    const sess = new SessionState({
      sessionId: 'agent',
      visibility: { paths: { paths: ['/repo/.env'] } },
    })
    await setCurrentSession(sess, () => {
      expect(hiddenUnder(sessionVisibility(), '/repo')).toBe(true)
      expect(hiddenUnder(sessionVisibility(), '/repo/.env')).toBe(true)
      expect(hiddenUnder(sessionVisibility(), '/s3')).toBe(false)
      return Promise.resolve()
    })
    expect(hiddenUnder(sessionVisibility(), '/repo')).toBe(false)
  })

  it('a show reaches the session predicate', () => {
    const sess = new SessionState({
      sessionId: 'agent',
      visibility: {
        paths: { paths: ['/repo'] },
        shown: { entries: [{ path: '/repo/public', mode: null }] },
      },
    })
    expect(pathVisible(sess.visibility, '/repo/public/index.html')).toBe(true)
    expect(pathVisible(sess.visibility, '/repo')).toBe(true)
    expect(pathVisible(sess.visibility, '/repo/secrets')).toBe(false)
  })
})

describe('the admission binding', () => {
  it('is scoped to one command and hands the outer one back', async () => {
    const gate = (scoped: boolean) => ({
      scopes: () => scoped,
      granted: [],
      judged: new Set<string>(),
      check: () => undefined,
      refusal: () => null,
      checkMoved: () => [],
    })
    expect(getAdmission()).toBeNull()
    const outer = gate(true)
    await setAdmission(outer, async () => {
      expect(getAdmission()).toBe(outer)
      // A nested line binds its own and hands the outer one back.
      const inner = gate(false)
      await setAdmission(inner, () => {
        expect(getAdmission()).toBe(inner)
        return Promise.resolve()
      })
      expect(getAdmission()).toBe(outer)
    })
    expect(getAdmission()).toBeNull()
  })
})

describe('the evaluation binding', () => {
  it('stays with its own session, in a binding and in a capture', async () => {
    const session = new SessionState({ sessionId: 's' })
    const other = new SessionState({ sessionId: 'o' })
    const evaluation = new EvaluationContext(session)
    await setCurrentEvaluation(evaluation, async () => {
      expect(getCurrentEvaluation()).toBe(evaluation)
      for (const [rebound, expected] of [
        [session, evaluation],
        [other, null],
      ] as const) {
        await setCurrentSession(rebound, () => {
          expect(getCurrentEvaluation()).toBe(expected)
          return Promise.resolve()
        })
        await bindCaller(sessionCaller(rebound), () => {
          expect(getCurrentEvaluation()).toBe(expected)
          return Promise.resolve()
        })
      }
    })
    expect(getCurrentEvaluation()).toBeNull()
  })
})

describe('withCaller', () => {
  it('pulls and closes a stream as the caller it was made with', async () => {
    // The reader's own caller is never seen by the stream and stays the
    // reader's between pulls; the close a reader that stops early sends
    // runs as the stream's caller too.
    const made = { ...currentCaller(), started: 1 }
    const reader = { ...currentCaller(), started: 2 }
    const seen: (number | null)[] = []
    async function* source(): AsyncGenerator<number> {
      try {
        seen.push(currentCaller().started)
        yield await Promise.resolve(1)
        seen.push(currentCaller().started)
        yield 2
      } finally {
        seen.push(currentCaller().started)
      }
    }
    await bindCaller(reader, async () => {
      const stream = withCaller(source(), made)
      expect((await stream.next()).value).toBe(1)
      expect(currentCaller()).toBe(reader)
      expect((await stream.next()).value).toBe(2)
      await stream.return(undefined)
      expect(currentCaller()).toBe(reader)
    })
    expect(seen).toEqual([1, 1, 1])
  })
})

describe('runLanding', () => {
  it('answers no signal inside it, the run stopped, and the abort beside it', async () => {
    const stop = new AbortController()
    stop.abort()
    const evaluation = new EvaluationContext(new SessionState({ sessionId: 'run', cwd: '/' }))
    evaluation.frame.abortSignal = stop.signal
    await setCurrentEvaluation(evaluation, async () => {
      expect(await runLanding(() => Promise.resolve([inLanding(), callerSignal()]))).toEqual([
        true,
        undefined,
      ])
      expect([inLanding(), callerSignal()?.aborted]).toEqual([false, true])
    })
  })

  it('speaks as what a session is reading', () => {
    const session = new SessionState({ sessionId: 'voice' })
    expect(sessionVoice(null)).toBe('bash: ')
    expect(sessionVoice(session)).toBe('bash: line 1: ')
    session.parseName = 'environment'
    session.lineRow = 2
    expect(sessionVoice(session)).toBe('environment: line 3: ')
  })
})

describe('missingProgram', () => {
  it('words a missing program by whatever execs it', async () => {
    expect(missingProgram('x')).toEqual(['bash: x', 'command not found', 'bash: '])
    const session = new SessionState({ sessionId: 's' })
    await setProgramInvocation(
      session,
      async () => {
        expect(missingProgram('x')).toEqual([
          "timeout: failed to run command 'x'",
          'No such file or directory',
          '',
        ])
        await clearProgramInvocation(async () => {
          expect(missingProgram('x')).toEqual(['bash: x', 'command not found', 'bash: '])
          return Promise.resolve()
        })
      },
      "timeout: failed to run command 'x'",
    )
  })
})
