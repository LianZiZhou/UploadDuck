import type { ProtocolDescriptor } from '../../../core/contracts/index.ts'
import type { AuthMode } from './types.ts'

/** Variants of the Amazon S3 protocol that differ in where the credentials come from. */
export function awsDescriptors(base: ProtocolDescriptor): ProtocolDescriptor[] {
  const variant = (vendor: string, authorization: AuthMode, name: string, d: Partial<ProtocolDescriptor>): ProtocolDescriptor => ({
    ...base, vendor, authorization, name, description: name, anonymousConfigurable: false, roleConfigurable: false, bundled: false, ...d,
  })
  const keys = { usernamePlaceholder: 'Access Key ID', passwordPlaceholder: 'Secret Access Key' }
  const automatic = { usernameConfigurable: false, passwordConfigurable: false }
  return [
    variant('uploadduck-sso', 'aws-sso', 'AWS S3 (IAM Identity Center)', { ...automatic, bundled: true }),
    variant('uploadduck-console', 'aws-console', 'Amazon S3 (AWS Console Sign-In)', { ...automatic, bundled: true }),
    variant('uploadduck-cli', 'aws-profile', 'S3 (Credentials from AWS Command Line Interface)', { passwordConfigurable: false, usernamePlaceholder: 'Profile Name in ~/.aws/credentials' }),
    variant('uploadduck-role', 'aws-role', 'AWS S3 (STS AssumeRole)', { ...keys, roleConfigurable: true }),
    variant('uploadduck-mfa', 'aws-mfa', 'AWS S3 (MFA Session Token)', keys),
    variant('uploadduck-instance', 'aws-instance', 'S3 (Credentials from Instance Metadata)', automatic),
    variant('uploadduck-container', 'aws-container', 'S3 (Credentials from ECS Task Role)', automatic),
  ]
}
