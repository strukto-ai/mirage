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

import type { JsonValue } from '../../types.ts'
import type { MOUNT_SYNC_MODES } from './constants.ts'

export type MountSyncMode = (typeof MOUNT_SYNC_MODES)[number]

interface MountSyncBlock extends Partial<ScratchPolicy> {
  readonly mode: MountSyncMode
}

export type MountSyncInput = MountSyncMode | MountSyncBlock

export interface ScratchPolicy {
  readonly ignore: readonly string[]
  readonly include: readonly string[]
}

export interface MountSyncConfig extends ScratchPolicy {
  readonly mode: MountSyncMode
}

/** Optional durability barriers a SQL driver can provide. */
export interface DurableSqlDriver {
  flush?(): Promise<void>
  sync?(): Promise<void>
}

/** A host timer or alarm for flushing before a provider pauses. */
export interface SyncScheduler {
  scheduleFlushAt(epochMs: number): Promise<void>
  cancelFlush(): Promise<void>
}

export type GuestHelperRequest = Readonly<Record<string, JsonValue>>

export type GuestHelperResponse = Readonly<Record<string, JsonValue>>

/** The guest helper's control channel and byte streams, independent of the provider. */
export interface GuestSyncTransport {
  readonly providerId: string
  execHelper(request: GuestHelperRequest): Promise<GuestHelperResponse>
  streamToGuest(remotePath: string, body: ReadableStream<Uint8Array>): Promise<void>
  streamFromGuest(remotePath: string): Promise<ReadableStream<Uint8Array>>
  supportsPause(): boolean
  pauseSandbox(): Promise<void>
}

export interface CapturedDelta {
  readonly archive: ReadableStream<Uint8Array>
  readonly paths: readonly string[]
}

/** A change tracker installed inside a guest. */
export interface GuestChangeTracker {
  readonly kind: 'scan' | 'overlayfs'
  probe(): Promise<boolean>
  hydrate(baseArchive: ReadableStream<Uint8Array>, baseRev: number): Promise<void>
  applyHostDelta(delta: ReadableStream<Uint8Array>, newRev: number): Promise<void>
  captureDiff(sinceRev: number, scratchPolicy: ScratchPolicy): Promise<CapturedDelta>
  ackPublished(newRev: number): Promise<void>
}
