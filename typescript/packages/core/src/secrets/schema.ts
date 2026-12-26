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

import * as z from 'zod'

declare const SECRET_SCHEMA: unique symbol

/** A schema whose value is secret. The marker changes no input type. */
export type SecretSchema<S extends z.ZodType> = S & { readonly [SECRET_SCHEMA]: true }

export function secretSchema<T extends z.ZodType>(schema: T): SecretSchema<T> {
  return schema.meta({ mirageSecret: true }) as SecretSchema<T>
}

export function secretStr(): SecretSchema<z.ZodString> {
  return secretSchema(z.string())
}

/** Schema output with absent optional fields, matching exactOptionalPropertyTypes. */
export type ConfigOf<S extends z.ZodType> = {
  [K in keyof z.infer<S>]: Exclude<z.infer<S>[K], undefined>
}
