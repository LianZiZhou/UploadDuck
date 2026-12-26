import type { ProtocolDescriptor } from '../../core/contracts/index.ts'
import { defineProtocol } from '../../core/session/descriptor.ts'
import { awsDescriptors } from './auth/descriptors.ts'
import { AWS_REGIONS } from './choices.ts'

const s3 = defineProtocol({
  id: 's3', name: 'S3', description: 'Amazon S3', schemes: ['s3'], category: 'storage', secure: true,
  defaultHostname: 's3.amazonaws.com', defaultPort: 443, hostnamePlaceholder: 's3.amazonaws.com',
  usernamePlaceholder: 'Access Key ID', passwordPlaceholder: 'Secret Access Key',
  anonymousConfigurable: true, roleConfigurable: true, volumesAtRoot: true, regions: AWS_REGIONS,
  help: 'https://docs.cyberduck.io/protocols/s3/',
})

export const descriptors: ProtocolDescriptor[] = [s3, ...awsDescriptors(s3)]
