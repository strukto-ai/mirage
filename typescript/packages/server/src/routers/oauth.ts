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

import type { RouteApp, RouteRequest, RouteReply } from '../routes.ts'
import type { AuthConfig } from '../auth/config.ts'
import { errorResponse, HttpError } from '../errors.ts'
import { PROTECTED_RESOURCE_PATH } from '../constants.ts'

/**
 * Say where to log in, for `mirage login`: RFC 9728's protected resource
 * metadata names the issuer, and `client_id` the OAuth client the CLI
 * signs in as. A server that publishes no login answers 404, so the CLI
 * knows it needs none.
 */
function protectedResource(auth: AuthConfig, req: RouteRequest, reply: RouteReply) {
  const jwt = auth.jwt
  if (jwt?.loginClientId === undefined || jwt.issuer === undefined) {
    return errorResponse(reply, new HttpError('not_found', 'this server publishes no login'))
  }
  return {
    resource: `${req.protocol}://${req.host}`,
    authorization_servers: [jwt.issuer],
    bearer_methods_supported: ['header'],
    client_id: jwt.loginClientId,
  }
}

export function router(app: RouteApp, deps: { auth: AuthConfig }): void {
  app.get(PROTECTED_RESOURCE_PATH, protectedResource.bind(undefined, deps.auth))
}
