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

import type { ByteSource, IOResult } from '../../../../io/types.ts'
import type { FindExpr } from '../../../../rs/find.ts'
import type { FileStat, PathSpec } from '../../../../types.ts'
import type { AggregateFn, WalkScopeCharge } from '../../../config.ts'
import type { WalkFileCharge } from '../../../../workspace/planner/walk.ts'
import type { FlagValue } from '../../../spec/types.ts'

export type OperandOrigin = (path: PathSpec) => PathSpec | undefined

// How a cross-mount command combines per-mount work.
//
// STREAM: `cmd files...` is equivalent to `cat files... | cmd`, so each
// operand's raw bytes come from a native flagless `cat` on its owning mount
// and one native run of the real command consumes the merged stream.
// FANOUT: output is per-operand (filename-keyed lines or blocks), so the
// command runs natively once per operand on its owning mount and the outputs
// combine in operand order.
// RELAY: data from several mounts must colocate (copy targets, diff sides),
// so per-file primitives relay through the dispatcher and the shared generic
// does the work.
export enum Strategy {
  STREAM = 'stream',
  FANOUT = 'fanout',
  RELAY = 'relay',
}

// Cross-mount capable command names; members compare as their plain string
// values, mirroring the Python Cmd StrEnum.
export enum Cmd {
  CAT = 'cat',
  NL = 'nl',
  SORT = 'sort',
  CUT = 'cut',
  SED = 'sed',
  REV = 'rev',
  GREP = 'grep',
  RG = 'rg',
  HEAD = 'head',
  TAIL = 'tail',
  WC = 'wc',
  DU = 'du',
  FILE = 'file',
  MD5 = 'md5',
  MD5SUM = 'md5sum',
  B2SUM = 'b2sum',
  SHA1SUM = 'sha1sum',
  SHA224SUM = 'sha224sum',
  SHA256SUM = 'sha256sum',
  SHA384SUM = 'sha384sum',
  SHA512SUM = 'sha512sum',
  STAT = 'stat',
  STRINGS = 'strings',
  TAC = 'tac',
  LS = 'ls',
  FIND = 'find',
  RM = 'rm',
  RMDIR = 'rmdir',
  UNLINK = 'unlink',
  TOUCH = 'touch',
  MKDIR = 'mkdir',
  TEE = 'tee',
  CP = 'cp',
  MV = 'mv',
  DIFF = 'diff',
  CMP = 'cmp',
  AWK = 'awk',
  BC = 'bc',
  LINK = 'link',
  SYNC = 'sync',
  PASTE = 'paste',
  COMM = 'comm',
  JOIN = 'join',
  TAR = 'tar',
  UNZIP = 'unzip',
  ZIP = 'zip',
  REALPATH = 'realpath',
}

export type CrossResult = [ByteSource | null, IOResult]

export type RunSingle = (
  cmdName: string,
  paths: PathSpec[],
  texts: string[],
  flagKwargs: Record<string, FlagValue>,
  opts?: {
    signal?: AbortSignal
    stdin?: ByteSource | null
    resolveHint?: PathSpec | null
    // find's expression, parsed once for the line.
    find?: FindExpr
    // The operand whose walk a run split out of a cross-mount search carries on.
    walkRoot?: string
    chargeWalkRead?: WalkScopeCharge
    chargeWalkFile?: WalkFileCharge
  },
) => Promise<CrossResult>

export interface OperandRun {
  scope: PathSpec
  data: Uint8Array
  io: IOResult
}

export interface OwnedScope {
  path: PathSpec
  walked: boolean
  stat?: FileStat
  diagnostic?: string
  warning?: string
  error?: Error
  walkRoot?: string
  resolveHint?: PathSpec
  chargeWalkRead?: WalkScopeCharge
  chargeWalkFile?: WalkFileCharge
  // ripgrep maps the file rather than reads it, as the whole line decides.
  mapped?: boolean
}

/**
 * One path operand of a line, as the workspace resolved it: what deciding
 * whether a line crosses mounts needs, resolved by the caller so the
 * decision reads no mount table. `mount` is the prefix of the mount that
 * owns it (null outside every mount), `aggregate` the reducer of what the
 * line's command resolves to on that mount (null where it resolves nothing
 * or a command without one), `nests` whether a mount sits below the
 * operand. Mirrors Python's OperandMount.
 */
export interface OperandMount {
  readonly path: PathSpec
  readonly mount: string | null
  readonly aggregate: AggregateFn | null
  readonly nests: boolean
}
