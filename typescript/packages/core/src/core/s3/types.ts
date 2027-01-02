import type { S3Client } from '@aws-sdk/client-s3'
import type { ConditionSupport } from '../../cache/types.ts'
import type { S3Config } from '../../vfs/s3/config.ts'

export interface S3SendClient {
  send: (cmd: unknown, options?: { abortSignal?: AbortSignal }) => Promise<Record<string, unknown>>
  destroy?: () => void
}

export interface S3Module {
  S3Client: new (options: Record<string, unknown>) => S3Client
  GetObjectCommand: new (input: Record<string, unknown>) => unknown
  HeadObjectCommand: new (input: Record<string, unknown>) => unknown
  ListObjectsV2Command: new (input: Record<string, unknown>) => unknown
  PutObjectCommand: new (input: Record<string, unknown>) => unknown
  CreateMultipartUploadCommand: new (input: Record<string, unknown>) => unknown
  UploadPartCommand: new (input: Record<string, unknown>) => unknown
  CompleteMultipartUploadCommand: new (input: Record<string, unknown>) => unknown
  AbortMultipartUploadCommand: new (input: Record<string, unknown>) => unknown
  DeleteObjectCommand: new (input: Record<string, unknown>) => unknown
  DeleteObjectsCommand: new (input: Record<string, unknown>) => unknown
  CopyObjectCommand: new (input: Record<string, unknown>) => unknown
}

/**
 * How an S3-compatible provider differs from the others. Each provider's VFS
 * declares its own. The `s3` VFS goes by its endpoint: AWS or not. Mirrors
 * Python's S3Provider.
 */
export interface S3Provider {
  /** Which requests it checks a condition on (write, copy, delete); all of them when left out. */
  readonly conditions?: ConditionSupport
  /** Whether a conditional write can go in parts. If not, the file is sent in one request. */
  readonly conditionalParts?: boolean
  /** Whether all parts of an upload, except the last, must be the same size. */
  readonly equalParts?: boolean
  /** Whether the ETag is the file's MD5, for a file sent in one request and stored unencrypted. */
  readonly md5Etag?: boolean
}

/** One open S3 client, the module and config that shaped it, and its provider. */
export interface S3Conn {
  send: S3SendClient['send']
  mod: S3Module
  config: S3Config
  provider: S3Provider
}

/** The copied object's identity returned by the store. Mirrors Python's CopyReceipt. */
export interface CopyReceipt {
  readonly fingerprint: string | null
  readonly revision: string | null
  readonly retried: boolean
}
