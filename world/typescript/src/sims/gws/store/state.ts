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

import { SeedError, TICK_MS } from '../../../engine/index.ts'
import type { Clock } from '../../../engine/index.ts'
import { addSystemLabels, addressKey, mailboxKey, newMailbox } from './mailbox.ts'
import type { Mailbox } from './mailbox.ts'
import type {
  CalendarEntry,
  CalendarEvent,
  ContactGroup,
  DocBody,
  DriveEntry,
  DriveItem,
  DriveUpload,
  FormDoc,
  GmailChange,
  GmailChangeKind,
  GmailDraft,
  GmailLabel,
  GmailMessage,
  Permission,
  Person,
  Presentation,
  Revision,
  Spreadsheet,
} from './types.ts'

export interface DriveChanges {
  readonly createdFiles: ReadonlySet<string>
  readonly replacedFiles: ReadonlySet<string>
  readonly updatedFiles: ReadonlySet<string>
  readonly removedFiles: ReadonlySet<string>
  readonly changedParents: ReadonlySet<string>
  readonly addedRevisions: ReadonlyMap<string, readonly Revision[]>
  readonly removedRevisions: readonly (readonly [fileId: string, revisionId: string])[]
  readonly changedPermissions: ReadonlySet<string>
}

export interface Account {
  emailAddress: string
  displayName: string
}

/** The name an address of the shape `first.last@` spells. */
export function nameOf(address: string): string {
  const words = (address.split('@')[0] ?? '').split('.')
  return words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ')
}

// Non-UTC on purpose: a UTC default would hide exactly the day-bucketing
// bugs this mock exists to catch. /reset can pin a different one.
export const DEFAULT_CALENDAR_TZ = 'Asia/Hong_Kong'

const ID_WIDTH = 4
const EVENT_ID_WIDTH = 23

// A real Drive file id's length: 44 characters for a Docs, Sheets, Slides or
// Forms file, 33 for any other file or folder. A minted one is its kind
// zero-padded to that length, so it reads as the mock's and measures as
// Google's.
const DRIVE_ID_LENGTH: Readonly<Record<string, number>> = {
  doc: 44,
  sheet: 44,
  pres: 44,
  form: 44,
  f: 33,
}

// ONE TENANT'S WORLD, in the shapes the handlers and renderers read.
//
// This is a working copy, not the store: `loadState` fills it from the tenant's
// rows and `saveState` writes it back at the bottom of a write, with
// `store/cache.ts` holding it between requests on one run. SQLite is the
// authority either side of that, which is what buys the per-run persistence,
// the scoped /reset and the seeded-template copy that the in-memory version
// could not have.
//
// The clock and the mint counters are gws's own here, not the engine's Clock and
// Minter, because both have to survive into a template copy; see Meta and
// Counter in sims/gws/schema.sql.
export class GwsState {
  // Fine-grained Drive deltas persisted incrementally on flush; private so
  // every mutation goes through a named state operation.
  private readonly createdFiles = new Set<string>()
  private readonly replacedFiles = new Set<string>()
  private readonly updatedFiles = new Set<string>()
  private readonly removedFiles = new Set<string>()
  private readonly changedParents = new Set<string>()
  private readonly addedRevisions = new Map<string, Revision[]>()
  private readonly removedRevisions: [string, string][] = []
  private readonly changedPermissions = new Set<string>()
  private readonly driveFiles = new Map<string, DriveItem>()
  private readonly childrenByParent = new Map<string, Set<DriveItem>>()
  private readonly fileOrder = new Map<string, number>()
  private nextFileOrder = 0
  private nextRevisionOrder = 0
  readonly files: ReadonlyMap<string, DriveItem> = this.driveFiles
  drives = new Map<string, DriveEntry>()
  uploads = new Map<string, DriveUpload>()
  docs = new Map<string, DocBody>()
  sheets = new Map<string, Spreadsheet>()
  presentations = new Map<string, Presentation>()
  // The world's own account's mail, and each declared person's by mailboxKey.
  readonly ownMailbox = newMailbox(null)
  readonly mailboxes = new Map<string, Mailbox>()
  calendars = new Map<string, CalendarEntry>()
  events = new Map<string, Map<string, CalendarEvent>>()
  forms = new Map<string, FormDoc>()
  people = new Map<string, Person>()
  contactGroups = new Map<string, ContactGroup>()
  counters = new Map<string, number>()
  // Each Drive change: its seq, the file, when it happened, and for a
  // removal, who could read the file as it went.
  changes: [number, string, string, Permission[]?][] = []
  calendarChanges: [number, string, string][] = []
  readonly epochMs: number
  ticks: number
  // Both are the request's: the person whose key it carries, in a world
  // several people share, and the run's clock while that runs on.
  viewer: string | undefined
  clock: Clock | undefined

  constructor(epochMs: number, ticks = 0) {
    this.epochMs = epochMs
    this.ticks = ticks
  }

  driveChanges(): DriveChanges {
    return {
      createdFiles: this.createdFiles,
      replacedFiles: this.replacedFiles,
      updatedFiles: this.updatedFiles,
      removedFiles: this.removedFiles,
      changedParents: this.changedParents,
      addedRevisions: this.addedRevisions,
      removedRevisions: this.removedRevisions,
      changedPermissions: this.changedPermissions,
    }
  }

  hasTouchedEditorFile(): boolean {
    for (const set of [
      this.createdFiles,
      this.replacedFiles,
      this.updatedFiles,
      this.removedFiles,
    ]) {
      for (const id of set) {
        if (this.docs.has(id) || this.sheets.has(id) || this.presentations.has(id)) return true
      }
    }
    return false
  }

  clearDriveChanges(): void {
    this.createdFiles.clear()
    this.replacedFiles.clear()
    this.updatedFiles.clear()
    this.removedFiles.clear()
    this.changedParents.clear()
    this.addedRevisions.clear()
    this.removedRevisions.length = 0
    this.changedPermissions.clear()
  }

  fileSequence(file: DriveItem): number {
    return this.fileOrder.get(file.id)!
  }

  nextRevisionSequence(): number {
    return ++this.nextRevisionOrder
  }

  syncRevisionOrder(maxSeq: number): void {
    this.nextRevisionOrder = maxSeq
  }

  renumberFiles(): void {
    this.nextFileOrder = 0
    this.nextRevisionOrder = 0
    for (const file of this.files.values()) {
      this.fileOrder.set(file.id, ++this.nextFileOrder)
      this.nextRevisionOrder += file.revisions.length
    }
  }

  putFile(file: DriveItem): void {
    const previous = this.driveFiles.get(file.id)
    if (previous !== undefined) {
      this.unindexFile(previous)
      if (!this.createdFiles.has(file.id)) this.markFileReplaced(file.id)
    } else {
      this.fileOrder.set(file.id, ++this.nextFileOrder)
      if (this.removedFiles.delete(file.id)) this.markFileReplaced(file.id)
      else this.createdFiles.add(file.id)
    }
    this.driveFiles.set(file.id, file)
    this.indexFile(file)
  }

  removeFile(fileId: string): void {
    const file = this.driveFiles.get(fileId)
    if (file === undefined) return
    this.unindexFile(file)
    this.driveFiles.delete(fileId)
    this.fileOrder.delete(fileId)
    this.clearPartialMarkers(fileId)
    this.replacedFiles.delete(fileId)
    if (!this.createdFiles.delete(fileId)) this.removedFiles.add(fileId)
  }

  markFileChanged(fileId: string): void {
    if (!this.isFullFileRewrite(fileId) && this.driveFiles.has(fileId)) {
      this.updatedFiles.add(fileId)
    }
  }

  markPermissionsChanged(fileId: string): void {
    if (!this.isFullFileRewrite(fileId) && this.driveFiles.has(fileId)) {
      this.changedPermissions.add(fileId)
    }
  }

  appendRevision(item: DriveItem, revision: Revision): void {
    item.revisions.push(revision)
    if (this.isFullFileRewrite(item.id)) return
    const pending = this.addedRevisions.get(item.id)
    if (pending === undefined) this.addedRevisions.set(item.id, [revision])
    else pending.push(revision)
  }

  removeRevision(item: DriveItem, revisionId: string): boolean {
    const index = item.revisions.findIndex((r) => r.id === revisionId)
    if (index === -1) return false
    item.revisions.splice(index, 1)
    if (this.isFullFileRewrite(item.id)) return true
    const pending = this.addedRevisions.get(item.id)
    if (pending !== undefined) {
      const pendingIndex = pending.findIndex((r) => r.id === revisionId)
      if (pendingIndex !== -1) {
        pending.splice(pendingIndex, 1)
        if (pending.length === 0) this.addedRevisions.delete(item.id)
        return true
      }
    }
    this.removedRevisions.push([item.id, revisionId])
    return true
  }

  private isFullFileRewrite(fileId: string): boolean {
    return this.createdFiles.has(fileId) || this.replacedFiles.has(fileId)
  }

  private markFileReplaced(fileId: string): void {
    this.clearPartialMarkers(fileId)
    this.replacedFiles.add(fileId)
  }

  private clearPartialMarkers(fileId: string): void {
    this.updatedFiles.delete(fileId)
    this.changedParents.delete(fileId)
    this.changedPermissions.delete(fileId)
    this.addedRevisions.delete(fileId)
    for (let i = this.removedRevisions.length - 1; i >= 0; i -= 1) {
      if (this.removedRevisions[i]?.[0] === fileId) this.removedRevisions.splice(i, 1)
    }
  }

  setFileParents(file: DriveItem, parents: readonly string[]): void {
    if (
      file.parents === parents ||
      (file.parents.length === parents.length && parents.every((id, i) => id === file.parents[i]))
    )
      return
    this.unindexFile(file)
    file.parents = parents
    this.indexFile(file)
  }

  childrenOf(parentId: string): ReadonlySet<DriveItem> | undefined {
    return this.childrenByParent.get(parentId)
  }

  // A move changes the order in a parent bucket. Recursive deletion records
  // changes in the order it finds children in the whole file map.
  childrenInFileOrder(parentId: string): DriveItem[] {
    return [...(this.childrenOf(parentId) ?? [])].sort(
      (a, b) => this.fileSequence(a) - this.fileSequence(b),
    )
  }

  private indexFile(file: DriveItem): void {
    if (!this.isFullFileRewrite(file.id)) this.changedParents.add(file.id)
    for (const parent of file.parents) {
      const children = this.childrenByParent.get(parent)
      if (children === undefined) this.childrenByParent.set(parent, new Set([file]))
      else children.add(file)
    }
  }

  private unindexFile(file: DriveItem): void {
    if (!this.isFullFileRewrite(file.id)) this.changedParents.add(file.id)
    for (const parent of file.parents) {
      const children = this.childrenByParent.get(parent)
      children?.delete(file)
      if (children?.size === 0) this.childrenByParent.delete(parent)
    }
  }

  // A person's mail can reach the world's own account, so its system labels are built in too.
  declareMailbox(address: string): void {
    const key = mailboxKey(address)
    const taken = this.mailboxes.get(key)?.address
    if (taken !== undefined) {
      throw new SeedError(`gmailUsers gives ${address} the mailbox of ${String(taken)}`)
    }
    const box = newMailbox(address)
    this.mailboxes.set(key, box)
    for (const one of [this.ownMailbox, box]) addSystemLabels(one)
  }

  // Whose mailbox mail to an address lands in, if this world holds it.
  mailboxOf(address: string): Mailbox | undefined {
    const key = mailboxKey(address)
    return key === mailboxKey(this.defaultAccount().emailAddress)
      ? this.ownMailbox
      : this.mailboxes.get(key)
  }

  allMailboxes(): Mailbox[] {
    return [this.ownMailbox, ...this.mailboxes.values()]
  }

  // The mailbox a call acts on, and through it all the mail a call can reach.
  get mailbox(): Mailbox {
    const box = this.viewer === undefined ? this.ownMailbox : this.mailboxOf(this.viewer)
    if (box === undefined) throw new Error(`gws store: no mailbox for ${String(this.viewer)}`)
    return box
  }

  get messages(): Map<string, GmailMessage> {
    return this.mailbox.messages
  }

  get labels(): Map<string, GmailLabel> {
    return this.mailbox.labels
  }

  get drafts(): Map<string, GmailDraft> {
    return this.mailbox.drafts
  }

  get gmailChanges(): GmailChange[] {
    return this.mailbox.changes
  }

  // The account a call acts as: the request's person, or the world's own.
  account(): Account {
    if (this.viewer !== undefined) {
      return { emailAddress: this.viewer, displayName: nameOf(this.viewer) }
    }
    return this.defaultAccount()
  }

  // The world's own account, which a call naming no person acts as and which
  // owns what such calls made: the one whose primary calendar this is.
  // Google names that calendar by the account's address.
  defaultAccount(): Account {
    const own = [...this.calendars.values()].find((cal) => cal.primary === true)
    return own === undefined
      ? { emailAddress: 'integ@example.com', displayName: 'Integ User' }
      : { emailAddress: own.id, displayName: own.summary }
  }

  // Whether what an address owns is the asker's; no address is the world's own account.
  isOwn(owner: string | null): boolean {
    const address = owner ?? this.defaultAccount().emailAddress
    return addressKey(address) === addressKey(this.account().emailAddress)
  }

  // Record that a Drive file was made, changed or removed, for changes.list,
  // at the time of the request's last tick: the change happened then, and
  // reading the clock again would advance it. A removal names who could
  // read the file, the only people its change is then shown to.
  noteChange(fileId: string, audience?: Permission[]): void {
    this.markFileChanged(fileId)
    const item = this.files.get(fileId)
    if (item !== undefined) item.modifiedBy = this.account().emailAddress
    const at = [this.next('change'), fileId, this.current()] as const
    this.changes.push(audience === undefined ? [...at] : [...at, audience.map((p) => ({ ...p }))])
  }

  // Record a change to a mailbox, for history.list; its seq is the history id
  // the profile then reports.
  noteGmail(
    kind: GmailChangeKind,
    msg: GmailMessage,
    labelIds: string[] = [],
    box = this.mailbox,
  ): void {
    if ((kind === 'labelsAdded' || kind === 'labelsRemoved') && labelIds.length === 0) return
    box.changes.push({
      seq: this.next('history'),
      kind,
      messageId: msg.id,
      threadId: msg.threadId,
      labelIds,
    })
  }

  // Record that an event was made, changed or deleted, for an events listing
  // asked with a sync token.
  noteCalendarChange(calendarId: string, eventId: string): void {
    this.calendarChanges.push([this.next('calendarChange'), calendarId, eventId])
  }

  // Per kind, so a new Doc does not advance the next file id.
  next(kind: string): number {
    const n = (this.counters.get(kind) ?? 0) + 1
    this.counters.set(kind, n)
    return n
  }

  // Zero-padded per kind, a Drive file's to Drive's id length; the engine's own
  // `{kind}_new_{n}` format has no padding, so the width is applied here
  // rather than through Minter.mint.
  nextId(kind: string): string {
    const length = DRIVE_ID_LENGTH[kind]
    const width = length === undefined ? ID_WIDTH : length - kind.length
    return `${kind}${String(this.next(kind)).padStart(width, '0')}`
  }

  // Real Google event ids are 26 chars of base32hex (0-9a-v), so the mock
  // produces that shape, not a short counter. Deterministic so integ truth files stay stable.
  nextEventId(): string {
    return `evt${String(this.next('event')).padStart(EVENT_ID_WIDTH, '0')}`
  }

  // Frozen at the epoch with a +1s tick per touch, which is the engine Clock's
  // arithmetic; only the storage differs.
  nowMs(): number {
    this.ticks += 1
    return this.readMs()
  }

  private readMs(): number {
    if (this.clock !== undefined) return Date.parse(this.clock.lastIso())
    return this.epochMs + this.ticks * TICK_MS
  }

  now(): string {
    return new Date(this.nowMs()).toISOString()
  }

  // The time of the last tick, without taking another.
  current(): string {
    return new Date(this.readMs()).toISOString()
  }
}
