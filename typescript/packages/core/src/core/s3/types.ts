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
 * What an S3-compatible provider does where the stores differ. Each
 * provider's VFS declares its own beside its name; the `s3` VFS has its
 * endpoint's. Mirrors Python's S3Provider.
 */
export interface S3Provider {
  /** The writes it checks a condition on; all of S3's when absent. */
  readonly conditions?: ConditionSupport
  /** Whether it checks one as a multipart upload completes; else a conditional write goes whole. */
  readonly conditionalParts?: boolean
  /** Whether a multipart upload's parts, the last aside, must be one size. */
  readonly equalParts?: boolean
  /** Whether the ETag of an object sent whole and kept unencrypted is its MD5. */
  readonly md5Etag?: boolean
}

/** One open S3 client, the module and config that shaped it, and what its provider does. */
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
