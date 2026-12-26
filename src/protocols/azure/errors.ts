import { BackendError, httpStatusToCode } from '../../core/errors.ts'
import type { BackendErrorCode } from '../../core/errors.ts'

const CODES: Record<string, BackendErrorCode> = {
  AuthenticationFailed: 'login-failure', InvalidAuthenticationInfo: 'login-failure', NoAuthenticationInformation: 'login-failure',
  AccountIsDisabled: 'access-denied', PublicAccessNotPermitted: 'access-denied', BlobArchived: 'access-denied', BlobBeingRehydrated: 'access-denied',
  BlobImmutableDueToPolicy: 'access-denied', BlobImmutableDueToLegalHold: 'access-denied',
  ContainerHasLegalHold: 'access-denied', ContainerImmutabilityPolicyLocked: 'access-denied', ContainerDisabled: 'access-denied',
  BlobBeingDeleted: 'retriable', ContainerBeingDeleted: 'retriable', FilesystemBeingDeleted: 'retriable', DestinationPathIsBeingDeleted: 'retriable',
  LeaseIdMissing: 'locked', LeaseAlreadyPresent: 'locked', LeaseIdMismatchWithBlobOperation: 'locked', LeaseIdMismatchWithContainerOperation: 'locked',
  LeaseLost: 'locked', PendingCopyOperation: 'locked', SystemInUse: 'locked',
  Md5Mismatch: 'checksum-mismatch', Crc64Mismatch: 'checksum-mismatch',
  InvalidResourceName: 'invalid-filename', OutOfRangeInput: 'invalid-filename',
  FeatureVersionMismatch: 'unsupported', FeatureNotYetSupportedForHierarchicalNamespaceAccounts: 'unsupported', BlobTypeNotSupported: 'unsupported',
  BlobOperationNotSupported: 'unsupported', UnsupportedHeader: 'unsupported', UnsupportedQueryParameter: 'unsupported',
  // The transfer starts again when it learns that the server has dropped the parts.
  InvalidBlockList: 'not-found',
  AccountRequiresHttps: 'ssl-failure', RenameDestinationParentPathNotFound: 'conflict',
}

const HINTS: Record<string, string> = {
  BlobArchived: 'The file is in the archive tier. Restore it first.',
  BlobBeingRehydrated: 'The file is still being restored from the archive tier.',
  KeyBasedAuthenticationNotPermitted: 'The storage account does not permit logins with an access key. Use Microsoft Entra ID instead.',
  PublicAccessNotPermitted: 'The storage account does not permit public access to containers.',
  InvalidBlockList: 'The uploaded parts are gone, probably because another upload of the same file was completed first.',
  OutOfRangeInput: 'The name does not follow the naming rules of Azure Storage.',
}

/** Azure error code of a mapped failure, such as `BlobNotFound`. */
export function azureCode(e: unknown): string | undefined {
  const cause = e instanceof BackendError ? e.cause as { azureCode?: string } | undefined : undefined
  return cause?.azureCode
}

export function isCode(e: unknown, ...codes: BackendErrorCode[]): boolean { return e instanceof BackendError && codes.includes(e.code) }

/** `text` is the XML (Blob) or JSON (Data Lake) error document; responses to HEAD only have the code in a header. */
export function azureError(status: number, code: string | undefined, text: string, options: { path?: string; retryAfter?: number } = {}): BackendError {
  const name = code ?? /<Code>([^<]*)/.exec(text)?.[1] ?? /"code"\s*:\s*"([^"]*)"/.exec(text)?.[1]
  // Further lines carry request ids, and for failed logins the signature.
  const message = (/<Message>([^<\r\n]*)/.exec(text)?.[1] ?? /"message"\s*:\s*"((?:[^"\\]|\\[^nr])*)/.exec(text)?.[1])?.trim()
  // Emulators report wrong signatures with the code for missing permissions.
  const mapped = (name === undefined ? undefined : CODES[name]) ?? (message?.startsWith('Server failed to authenticate the request') ? 'login-failure' : httpStatusToCode(status))
  const hint = name === undefined ? undefined : HINTS[name]
  return new BackendError(mapped, hint ?? (message ? `${message}${name ? ` (${name})` : ''}` : name), {
    status, ...options, ...(name !== undefined && { cause: { azureCode: name } }),
  })
}
