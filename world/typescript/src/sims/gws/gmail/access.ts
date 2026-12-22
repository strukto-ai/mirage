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

import { addressKey } from '../store/mailbox.ts'
import { googleError, noRoute, unauthenticated } from '../wire/reply.ts'
import type { GwsState } from '../store/state.ts'
import type { Reply } from '../../../engine/index.ts'

const GMAIL = '/gmail/'
const NOT_A_USER = 'Invalid user id specified in request/Delegation denied'

/** The refusal of a Gmail request whose key does not open the mailbox its path names, or null. */
export function refuseMailbox(
  st: GwsState,
  method: string,
  route: string,
  userId: string,
  pathname: string,
): Reply | null {
  if (!route.startsWith(GMAIL)) return null
  if (st.viewer === undefined) return userId === 'me' ? null : noRoute(method, pathname)
  const own = st.mailboxOf(st.viewer)
  if (own === undefined) return unauthenticated()
  const address = own.address ?? st.defaultAccount().emailAddress
  if (userId === 'me' || addressKey(userId) === addressKey(address)) return null
  const why = userId.includes('@') ? `Delegation denied for ${st.viewer}` : NOT_A_USER
  return googleError(403, why, 'PERMISSION_DENIED')
}
