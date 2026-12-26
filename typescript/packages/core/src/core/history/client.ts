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

import type { Observer } from '../../observe/observer.ts'
import type { Made } from '../../utils/dates.ts'
import { BackendClient } from '../api/base.ts'

/**
 * BackendClient over the hidden recorder for the /.bash_history view.
 *
 * `session` names the reader when a session's own view was taken, null
 * for the shared view, which finds the reader from the bound session.
 * `made` is when the view was made, its time before any command.
 */
export class HistoryClient extends BackendClient {
  readonly observer: Observer
  readonly session: string | null
  readonly made: Made

  constructor(observer: Observer, made: Made, session: string | null = null) {
    super()
    this.observer = observer
    this.made = made
    this.session = session
  }
}
