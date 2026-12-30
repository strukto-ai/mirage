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

import { checkName } from '../engine/tenant.ts'
import { Data } from './world.ts'
import type { Seed, ServiceData } from './world.ts'

/** Initial data for one simulated account. Safe to reuse across worlds. */
export abstract class ServiceConfig {
  abstract readonly service: string
  readonly account: string | undefined

  constructor(
    readonly data: Seed = new Data(),
    options: { account?: string } = {},
  ) {
    this.account = options.account === undefined ? undefined : checkName('account', options.account)
  }
}

export type ServiceInput = ServiceData | ServiceConfig | readonly ServiceConfig[]

/** Convert one or more configurations into the engine's seed shape. */
export function serviceData(name: string, value: ServiceInput): ServiceData {
  if (value instanceof ServiceConfig) {
    if (value.service !== name) throw new Error(`expected ${name}, got ${value.service}`)
    if (value.account === undefined) return value.data
    value = [value]
  }
  if (!Array.isArray(value)) return value as ServiceData
  if (!value.length) throw new Error(`${name} needs at least one account`)
  const accounts = new Map<string, Seed>()
  for (const config of value) {
    if (!(config instanceof ServiceConfig) || config.service !== name) {
      throw new Error(`expected a list of ${name} configurations`)
    }
    if (config.account === undefined) throw new Error(`each ${name} in a list needs an account`)
    if (accounts.has(config.account))
      throw new Error(`duplicate ${name} account: ${config.account}`)
    accounts.set(config.account, config.data)
  }
  return { accounts: Object.fromEntries(accounts) }
}

export class Airtable extends ServiceConfig {
  readonly service = 'airtable'
}

export class Box extends ServiceConfig {
  readonly service = 'box'
}

export class Confluence extends ServiceConfig {
  readonly service = 'confluence'
}

export class Databricks extends ServiceConfig {
  readonly service = 'databricks'
}

export class Dify extends ServiceConfig {
  readonly service = 'dify'
}

export class Discord extends ServiceConfig {
  readonly service = 'discord'
}

export class Drive9 extends ServiceConfig {
  readonly service = 'drive9'
}

export class Dropbox extends ServiceConfig {
  readonly service = 'dropbox'
}

export class GCS extends ServiceConfig {
  readonly service = 'gcs'
}

export class GitHub extends ServiceConfig {
  readonly service = 'github'
}

export class GWS extends ServiceConfig {
  readonly service = 'gws'
}

export class HF extends ServiceConfig {
  readonly service = 'hf'
}

export class HFHub extends ServiceConfig {
  readonly service = 'hf-hub'
}

export class HTTP extends ServiceConfig {
  readonly service = 'http'
}

export class HubSpot extends ServiceConfig {
  readonly service = 'hubspot'
}

export class Jira extends ServiceConfig {
  readonly service = 'jira'
}

export class Linear extends ServiceConfig {
  readonly service = 'linear'
}

export class Mail extends ServiceConfig {
  readonly service = 'mail'
}

export class Mem0 extends ServiceConfig {
  readonly service = 'mem0'
}

export class Nextcloud extends ServiceConfig {
  readonly service = 'nextcloud'
}

export class Notion extends ServiceConfig {
  readonly service = 'notion'
}

export class OneDrive extends ServiceConfig {
  readonly service = 'onedrive'
}

export class OneNote extends ServiceConfig {
  readonly service = 'onenote'
}

export class Outlook extends ServiceConfig {
  readonly service = 'outlook'
}

export class QuickBooks extends ServiceConfig {
  readonly service = 'quickbooks'
}

export class S3Storage extends ServiceConfig {
  readonly service = 's3'
}

export class Salesforce extends ServiceConfig {
  readonly service = 'salesforce'
}

export class Slack extends ServiceConfig {
  readonly service = 'slack'
}

export class Stripe extends ServiceConfig {
  readonly service = 'stripe'
}

export class Tavily extends ServiceConfig {
  readonly service = 'tavily'
}

export class Teams extends ServiceConfig {
  readonly service = 'teams'
}

export class Trello extends ServiceConfig {
  readonly service = 'trello'
}
