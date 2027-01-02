import type { Operator } from 'opendal'
import { BackendClient } from '@struktoai/mirage-core/core/api/base'
import { VFSName } from '@struktoai/mirage-core/types'
import { loadOptionalPeer } from '@struktoai/mirage-core/utils/optional_peer'
import type { NextcloudConfig } from '../../vfs/nextcloud/config.ts'

export class NextcloudClient extends BackendClient {
  readonly vfsName = VFSName.NEXTCLOUD
  private operatorPromise: Promise<Operator> | null = null

  constructor(readonly config: NextcloudConfig) {
    super()
  }

  operator(): Promise<Operator> {
    this.operatorPromise ??= this.createOperator()
    return this.operatorPromise
  }

  /** Let go of the operator, and with it of its connections. */
  override close(): Promise<void> {
    this.operatorPromise = null
    return Promise.resolve()
  }

  private async createOperator(): Promise<Operator> {
    const mod = await loadOptionalPeer(
      () => import('opendal') as Promise<{ Operator: typeof Operator }>,
      { feature: 'Nextcloud VFS', packageName: 'opendal' },
    )
    const options: Record<string, string> = { endpoint: this.config.url }
    if (this.config.username !== undefined) options.username = this.config.username
    if (this.config.password !== undefined) options.password = this.config.password
    return new mod.Operator('webdav', options)
  }
}
