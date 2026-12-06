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

/**
 * Whether Mirage has work on a machine, or none.
 *
 * The work is what Mirage has under way there: programs' runs, its own lines
 * and stops, but not the pipe that serves the workspace. The first piece to
 * start tells the provider the machine is busy, and the last to end that it
 * is idle: a provider whose machine pauses itself when idle keeps it up from
 * the one and lets it pause from the other. Mirrors Python's `MachineIdle`.
 */
export class MachineIdle {
  private pieces = 0
  // The provider's `becameBusy` for the work under way: every piece of it
  // waits for that, not only the one that started it.
  private waking: Promise<void> | null = null

  /**
   * @param becameBusy told as work starts while the machine had none; the
   *   work waits for it.
   * @param becameIdle told as the last of the work ends.
   */
  constructor(
    private readonly becameBusy: () => Promise<void>,
    private readonly becameIdle: () => void,
  ) {}

  /** Whether Mirage has work under way on the machine. */
  get working(): boolean {
    return this.pieces > 0
  }

  /**
   * Count `work` as Mirage's work on the machine while it runs. Mirrors
   * Python's `MachineIdle.at_work`.
   *
   * @param work what runs on the machine.
   */
  async busyWith<T>(work: () => Promise<T>): Promise<T> {
    this.pieces += 1
    try {
      if (this.pieces === 1) this.waking = this.becameBusy()
      await this.waking
      return await work()
    } finally {
      this.pieces -= 1
      if (this.pieces === 0) {
        this.waking = null
        this.becameIdle()
      }
    }
  }
}
