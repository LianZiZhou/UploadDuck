import type { Host, ProtocolDescriptor, SessionContext } from '../../../core/contracts/index.ts'

export type { AwsCredentials, AwsCredentialsProvider, AwsLogin } from '../types.ts'
/** The connection that needs credentials. */
export interface AuthEnv { host: Host; descriptor: ProtocolDescriptor; context: SessionContext }

/** Values of `ProtocolDescriptor.authorization` that select where credentials come from. */
export type AuthMode = 'aws-keys' | 'aws-profile' | 'aws-role' | 'aws-mfa' | 'aws-web-identity' | 'aws-sso' | 'aws-console' | 'aws-instance' | 'aws-container'
