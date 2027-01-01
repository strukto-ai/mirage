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

import { MachineClient } from '../../core/machine/client.ts'
import { capacity as machineCapacity } from '../../core/machine/fs/capacity.ts'
import { checksum as machineChecksum } from '../../core/machine/fs/checksum.ts'
import {
  copy as machineCopy,
  copyFrom as machineCopyFrom,
  dirCopy as machineDirCopy,
} from '../../core/machine/fs/copy.ts'
import { create as machineCreate } from '../../core/machine/fs/create.ts'
import { mkdir as machineMkdir } from '../../core/machine/fs/mkdir.ts'
import {
  askedMachines,
  commandMachine,
  crossingRefused,
  existingCopies,
  holders,
  holdingMachine,
  landing,
  landingOn,
  machinesLackingFolder,
  noteCopySource,
  refuseCrossing,
  writeMachine,
} from '../../core/machine/place.ts'
import { pwrite as machinePwrite } from '../../core/machine/fs/pwrite.ts'
import {
  firstLines as machineFirstLines,
  lastLines as machineLastLines,
  lineCount as machineLineCount,
  read as machineRead,
  readStream as machineReadStream,
} from '../../core/machine/fs/read.ts'
import {
  readdir as machineReaddir,
  readTree as machineReadTree,
} from '../../core/machine/fs/readdir.ts'
import { rename as machineRename } from '../../core/machine/fs/rename.ts'
import { rmR as machineRmR } from '../../core/machine/fs/rm.ts'
import { rmdir as machineRmdir } from '../../core/machine/fs/rmdir.ts'
import { filesContaining as machineFilesContaining } from '../../core/machine/search.ts'
import { setAttrs as machineSetAttrs } from '../../core/machine/fs/set_attrs.ts'
import { hasHides, holderStat, stat as machineStat } from '../../core/machine/fs/stat.ts'
import { truncate as machineTruncate } from '../../core/machine/fs/truncate.ts'
import { Landing } from '../../core/machine/types.ts'
import { unlink as machineUnlink } from '../../core/machine/fs/unlink.ts'
import { leaf } from '../../core/machine/utils.ts'
import { write as machineWrite } from '../../core/machine/fs/write.ts'
import {
  eisdir,
  enoent,
  enotdir,
  enotempty,
  enotsup,
  exdev,
  isMissingPath,
} from '../../errors/fs.ts'
import type { MachineTable } from '../../execution/machine/table.ts'
import { callerSignal } from '../../context/session_context.ts'
import { closeQuietly } from '../../io/stream.ts'
import type { ByteSource } from '../../io/types.ts'
import {
  PathSpec,
  VFSName,
  type CapacityResult,
  type FileStat,
  type SetAttrFields,
} from '../../types.ts'
import { norm } from '../../utils/path.ts'
import { rstripSlash } from '../../stdlib/str.ts'
import { VFS } from '../base.ts'
import { LOCAL_WALK_LIMIT } from '../constants.ts'
import type { RedactedSchema } from '../secrets.ts'
import type { ConfigState, Handed } from '../types.ts'
import { MachineVFSConfig } from './config.ts'
import { LiveWrites } from './live_writes.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.vfs.machine.machine')

/**
 * A machine's own files at a prefix, reached through the exec the workspace
 * already holds for the machine: what its programs read and write, without
 * serving or copying anything.
 *
 * Over several machines the mount shows one tree, as one machine would hold
 * it. A name several machines hold is the copy written last, for every look
 * at it and every change to it; a removal or a rename takes the name off
 * every machine; a new name lands where its folder is, on the machine the
 * command is about when that machine holds the folder; and a directory
 * lists every machine's entries once. No file is copied between machines to
 * keep them alike: a program opens its own machine's disk, whatever another
 * machine holds. `"@<machine>"` in a mount table is this VFS over that
 * machine at the same path, so Mirage and the machine's programs name a
 * file the same way. Mirrors Python's `MachineVFS`.
 */
export class MachineVFS extends VFS {
  override readonly name = VFSName.MACHINE
  // Programs change these files behind Mirage's back.
  override readonly cachesReads: boolean = false
  override readonly indexTtl: number = 0
  override readonly sizesAlwaysKnown: boolean = true
  override readonly readsRanges: boolean = true
  override readonly namedPipes: boolean = true
  // Its search greps every file's bytes on the machine.
  override readonly unsearchable: readonly string[] = []
  override walkLimit: number = LOCAL_WALK_LIMIT
  readonly config: MachineVFSConfig
  override readonly client: MachineClient
  private readonly writes: LiveWrites

  constructor(config: MachineVFSConfig) {
    super()
    this.config = config
    this.client = new MachineClient(config)
    this.writes = new LiveWrites(this.client)
  }

  /**
   * Reach the workspace's machines once it has them.
   *
   * @param machines the workspace's machines.
   * @param fallback where a new name lands when the config names no
   *   `defaultMachine`.
   */
  bindMachines(machines: MachineTable, fallback: string): void {
    this.client.bindMachines(machines, fallback)
  }

  /**
   * Whether the mount shows a machine its own files at the path they have
   * there, so serving the prefix back to the machine would cover them.
   *
   * @param machine the machine's name.
   * @param prefix the mount's prefix.
   */
  showsOwn(machine: string, prefix: string): boolean {
    return norm(this.config.root ?? '/') === norm(prefix) && this.client.names().includes(machine)
  }

  override async readdir(path: PathSpec): Promise<FileStat[]> {
    const machines = await askedMachines(this.client, path)
    if (machines.length === 0) throw enoent(path)
    return machineReaddir(this.client, machines, path)
  }

  override callMachine(): string | null {
    if (!this.client.bound) return null
    if (!this.client.several) return this.client.defaultMachine
    return commandMachine(this.client)
  }

  override filesystem(): string {
    if (!this.client.bound) return this.name
    const machine = this.callMachine() ?? this.client.defaultMachine
    return `${machine}:${rstripSlash(this.config.root ?? '/') || '/'}`
  }

  override async stat(path: PathSpec): Promise<FileStat> {
    const one = (await existingCopies(this.client, path)).shown
    if (one.entry === null) return machineStat(this.client, one.machine, path)
    return holderStat(leaf(path), one)
  }

  /**
   * A file's bytes from the machine holding it; a whole file as a stream,
   * never held whole, where the machine's output can be read as it comes. A
   * program the line runs on another machine never reads it
   * (`refuseCrossing`).
   *
   * @param path the file.
   * @param _handed unused.
   * @param offset the first byte.
   * @param size how many bytes; null for the rest.
   */
  override async read(
    path: PathSpec,
    _handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<ByteSource> {
    const machine = await holdingMachine(this.client, path)
    refuseCrossing(this.client, machine, path, true)
    noteCopySource(machine)
    if (offset === 0 && size === null && this.client.streams(machine))
      return machineReadStream(this.client, machine, path, callerSignal())
    return machineRead(this.client, machine, path, offset, size)
  }

  override async firstLines(path: PathSpec, n: number): Promise<Uint8Array | null> {
    return machineFirstLines(this.client, await holdingMachine(this.client, path), path, n)
  }

  override async lastLines(path: PathSpec, n: number): Promise<Uint8Array | null> {
    return machineLastLines(this.client, await holdingMachine(this.client, path), path, n)
  }

  override async lineCount(path: PathSpec): Promise<number | null> {
    return machineLineCount(this.client, await holdingMachine(this.client, path), path)
  }

  override async checksum(path: PathSpec, algorithm: string): Promise<string | null> {
    return machineChecksum(this.client, await holdingMachine(this.client, path), path, algorithm)
  }

  override async readTree(path: PathSpec): Promise<Map<string, FileStat> | null> {
    if (hasHides(path)) return null
    const copies = await existingCopies(this.client, path)
    const shown = await machineReadTree(this.client, copies.machines, path)
    if (shown === null) return null
    const stats = new Map<string, FileStat>()
    for (const [rel, one] of shown) stats.set(rel, holderStat(rel.split('/').pop() ?? rel, one))
    return stats
  }

  override async filesContaining(
    path: PathSpec,
    text: string,
    opts: { wholeWord: boolean; ignoreCase: boolean },
  ): Promise<PathSpec[] | null> {
    if (hasHides(path)) return null
    const held = await holders(this.client, path)
    return machineFilesContaining(
      this.client,
      held.map((one) => one.machine),
      path,
      text,
      opts.ignoreCase,
    )
  }

  override async write(
    path: PathSpec,
    data: ByteSource,
    _signal?: AbortSignal,
    _handed?: Handed,
    atomic = false,
  ): Promise<void> {
    await this.writeAt(path, data, true, false, atomic)
  }

  override async append(path: PathSpec, data: ByteSource): Promise<void> {
    await this.writeAt(path, data, false, true)
  }

  /**
   * Write bytes where they land (`landing`), counted as a live write
   * (`LiveWrites`). Bytes refused a landing are closed, so their writer
   * stops; once the write has them, it closes them. Mirrors Python's
   * `_write_at`.
   *
   * @param path the file.
   * @param data the bytes.
   * @param replaces the write replaces the whole file.
   * @param append add the bytes to the end instead.
   * @param atomic show nothing until the bytes have ended whole.
   */
  private async writeAt(
    path: PathSpec,
    data: ByteSource,
    replaces: boolean,
    append = false,
    atomic = false,
  ): Promise<void> {
    await this.writes.landing(
      path,
      async () => {
        try {
          return await landing(this.client, path, { replaces })
        } catch (err) {
          await closeQuietly(data)
          throw err
        }
      },
      (landed) =>
        machineWrite(this.client, landed.machine, path, data, append, atomic, landed.makeParent),
    )
  }

  override async pwrite(path: PathSpec, data: Uint8Array, offset: number): Promise<void> {
    await this.writes.landing(
      path,
      () => landing(this.client, path),
      (landed) => machinePwrite(this.client, landed.machine, path, data, offset),
    )
  }

  override async create(path: PathSpec): Promise<void> {
    await this.writes.landing(
      path,
      () => landing(this.client, path),
      (landed) => machineCreate(this.client, landed.machine, path),
    )
  }

  /**
   * Set a file's length where it lands. One that makes no file (`noCreate`)
   * goes to the copy shown, and of a name no machine holds it does nothing,
   * as the disk does: it lands nowhere, so a settling never keeps a copy it
   * did not make. Mirrors Python's `MachineVFS.truncate`.
   *
   * @param path the file.
   * @param length its new length.
   * @param noCreate leave a missing file missing.
   */
  override async truncate(path: PathSpec, length: number, noCreate = false): Promise<void> {
    try {
      await this.writes.landing(
        path,
        async () => {
          if (!noCreate) return landing(this.client, path)
          const machine = await holdingMachine(this.client, path)
          refuseCrossing(this.client, machine, path)
          return new Landing(machine)
        },
        (landed) => machineTruncate(this.client, landed.machine, path, length, noCreate),
      )
    } catch (err) {
      if (!noCreate || !isMissingPath(err)) throw err
      logger.debug?.(`${path.virtual} left missing: ${String(err)}`)
    }
  }

  override async mkdir(path: PathSpec, parents = false): Promise<void> {
    const machine = await writeMachine(this.client, path, { parents })
    await machineMkdir(this.client, machine, path, parents)
  }

  /**
   * Remove a file from every machine holding it, or an older copy would
   * show again; a folder another machine holds at the name is left alone.
   *
   * @param path the file.
   */
  override async unlink(path: PathSpec): Promise<void> {
    const copies = await existingCopies(this.client, path)
    await machineUnlink(this.client, copies.shown.machine, path)
    for (const one of copies.others) {
      if (!one.isFolder) await machineUnlink(this.client, one.machine, path)
    }
  }

  /**
   * Remove an empty folder from every machine holding it. Every machine is
   * asked before any removes its copy, so a folder one of them still fills
   * is left whole on all of them.
   *
   * @param path the folder.
   */
  override async rmdir(path: PathSpec): Promise<void> {
    const copies = await existingCopies(this.client, path)
    const folders = copies.folders
    if (
      copies.shown.isFolder &&
      folders.length > 1 &&
      (await machineReaddir(this.client, folders, path)).length > 0
    )
      throw enotempty(path)
    await machineRmdir(this.client, copies.shown.machine, path)
    for (const one of copies.others) {
      if (one.isFolder) await machineRmdir(this.client, one.machine, path)
    }
  }

  override async rmR(path: PathSpec): Promise<void> {
    for (const machine of (await existingCopies(this.client, path)).machines) {
      await machineRmR(this.client, machine, path)
    }
  }

  /**
   * Rename a name where it is. A folder is renamed on every machine holding
   * it, each keeping its own entries; a file on the machine whose copy is
   * shown, the other machines' copies of the old name going with it. Every
   * machine's copy of the new name is judged before any machine moves, so a
   * refusal leaves the folder under one name.
   *
   * @param src the name as it is.
   * @param dst the new name.
   */
  override async rename(src: PathSpec, dst: PathSpec): Promise<void> {
    const copies = await existingCopies(this.client, src)
    const moved = copies.shown
    const folder = moved.isFolder
    const movers = folder ? copies.folders : [moved.machine]
    const several = this.client.several
    const there = several ? await holders(this.client, dst) : []
    const replaced = there.filter((one) => !movers.includes(one.machine))
    for (const one of there) {
      if (one.isFolder !== folder) throw folder ? enotdir(dst) : eisdir(dst)
      if (folder && (await machineReaddir(this.client, [one.machine], dst)).length > 0)
        throw enotempty(dst)
    }
    const lacking = await machinesLackingFolder(this.client, movers, dst)
    for (const machine of movers) {
      await machineRename(this.client, machine, src, dst, lacking.includes(machine))
    }
    for (const one of replaced) {
      if (folder) await machineRmdir(this.client, one.machine, dst)
      else await machineUnlink(this.client, one.machine, dst)
    }
    for (const one of copies.held) {
      if (!movers.includes(one.machine) && !one.isFolder)
        await machineUnlink(this.client, one.machine, src)
    }
  }

  /**
   * Copy a file on the machine holding it: a copy never crosses, and is
   * then the newest copy of its name. It replaces the name, so another
   * machine's copy of it goes: one kept would show again once the new copy
   * takes its source's older time (`cp -p`).
   *
   * @param src the file.
   * @param dst the copy's name.
   */
  override async copy(src: PathSpec, dst: PathSpec): Promise<void> {
    await this.writes.landing(
      dst,
      async () => landingOn(this.client, await holdingMachine(this.client, src), dst),
      (landed) => machineCopy(this.client, landed.machine, src, dst, landed.makeParent),
    )
  }

  /**
   * Copy a file another machine mount shows, on the machine holding it, when
   * this mount shows that machine too: the copy lands where its source is
   * and its bytes never leave the machine (`cp /srv/a/out /tmp/out`),
   * replacing the name as `copy` does. A file of a machine this mount does
   * not show is refused: bytes go between a machine and a store, never from
   * one machine to another. A store's file is EXDEV, and its bytes come
   * through Mirage.
   *
   * @param source the source mount's VFS.
   * @param src the file, on `source`.
   * @param dst the copy, on this mount.
   * @throws FsError EXDEV for a source that is no machine's file; EACCES
   *   for a source on a machine this mount does not show.
   */
  override async copyFrom(source: VFS, src: PathSpec, dst: PathSpec): Promise<void> {
    if (!(source instanceof MachineVFS)) throw exdev(dst)
    const machines = source.client
    await this.writes.landing(
      dst,
      async () => {
        const machine = await holdingMachine(machines, src)
        if (!this.client.names().includes(machine)) {
          const target = await writeMachine(this.client, dst, { replaces: true })
          throw crossingRefused(machine, target, dst)
        }
        return landingOn(this.client, machine, dst)
      },
      (landed) =>
        machineCopyFrom(machines, this.client, landed.machine, src, dst, landed.makeParent),
    )
  }

  /**
   * Copy a folder one machine holds, on that machine. A folder several
   * machines hold is refused, so each name under it is copied where it is,
   * one by one, and stays the copy it was.
   *
   * @param src the folder.
   * @param dst the copy's name.
   */
  override async dirCopy(src: PathSpec, dst: PathSpec): Promise<void> {
    const copies = await existingCopies(this.client, src)
    if (copies.held.length > 1) throw enotsup(this.name, 'dir_copy', src)
    const landed = await landingOn(this.client, copies.shown.machine, dst)
    await machineDirCopy(this.client, landed.machine, src, dst, landed.makeParent)
  }

  override async setattr(
    path: PathSpec,
    fields: SetAttrFields,
  ): Promise<Record<string, number | string>> {
    return machineSetAttrs(this.client, await holdingMachine(this.client, path), path, fields)
  }

  override capacity(): Promise<CapacityResult> {
    return machineCapacity(
      this.client,
      this.callMachine() ?? this.client.defaultMachine,
      PathSpec.fromStrPath(this.config.root ?? '/'),
    )
  }

  override storageLocation(): string {
    // The machines and the root pin the files, so two mounts of one tree
    // are known to share them.
    const machines = (this.config.machines ?? ['*']).join(',')
    return `${this.name}:${machines}:${rstripSlash(this.config.root ?? '/') || '/'}`
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  override async getState(): Promise<ConfigState<RedactedSchema<typeof MachineVFSConfig>>> {
    return this.configState(MachineVFSConfig, this.config)
  }
}
