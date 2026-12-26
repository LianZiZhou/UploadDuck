/** The parts of the B2 native API objects that are used here. */

export interface B2Authorization {
  accountId: string
  token: string
  /** API version of the authorization; later calls and upload URLs use the same one. */
  version: 'v3' | 'v4'
  apiUrl: string
  downloadUrl: string
  s3ApiUrl?: string
  recommendedPartSize: number
  minimumPartSize: number
  capabilities: ReadonlySet<string>
  /** Buckets the key is restricted to; undefined when it covers the whole account. The name is missing for deleted buckets. */
  buckets?: { id: string; name?: string }[]
  /** File name prefix the key is restricted to, or an empty string. */
  prefix: string
}

export interface B2Encryption { mode: string | null; algorithm: string | null }

export interface B2LifecycleRule {
  fileNamePrefix: string
  daysFromHidingToDeleting?: number | null
  daysFromUploadingToHiding?: number | null
  daysFromStartingToCancelingUnfinishedLargeFiles?: number | null
}

/** Only id and name are known when the key lacks the `listBuckets` capability. */
export interface B2Bucket {
  bucketId: string
  bucketName: string
  bucketType?: string
  lifecycleRules?: B2LifecycleRule[]
  defaultServerSideEncryption?: { isClientAuthorizedToRead: boolean; value: B2Encryption | null }
  revision?: number
  options?: string[]
}

/** One version of a file, or a folder in a listing with delimiter. */
export interface B2File {
  /** `upload`, `start` (unfinished large file), `hide` (delete marker), `folder`, `copy`, ... */
  action: string
  fileId: string
  fileName: string
  contentLength: number
  contentSha1: string | null
  contentMd5?: string | null
  contentType: string | null
  fileInfo: Record<string, string> | null
  serverSideEncryption?: B2Encryption | null
  uploadTimestamp: number | string
}

export interface B2Part { partNumber: number; contentLength: number; contentSha1: string }
