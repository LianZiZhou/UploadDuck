import type { Choice } from '../../core/contracts/index.ts'

const REGIONS: Record<string, string> = {
  'us-east-1': 'US East (Northern Virginia)', 'us-east-2': 'US East (Ohio)', 'us-west-1': 'US West (Northern California)', 'us-west-2': 'US West (Oregon)',
  'ca-central-1': 'Canada (Montreal)', 'ca-west-1': 'Canada West (Calgary)', 'mx-central-1': 'Mexico (Central)', 'sa-east-1': 'South America (São Paulo)',
  'eu-west-1': 'EU (Ireland)', 'eu-west-2': 'EU (London)', 'eu-west-3': 'EU (Paris)', 'eu-central-1': 'EU (Frankfurt)', 'eu-central-2': 'EU (Zurich)',
  'eu-north-1': 'EU (Stockholm)', 'eu-south-1': 'EU (Milan)', 'eu-south-2': 'EU (Spain)',
  'ap-east-1': 'Asia Pacific (Hong Kong)', 'ap-east-2': 'Asia Pacific (Taipei)', 'ap-south-1': 'Asia Pacific (Mumbai)', 'ap-south-2': 'Asia Pacific (Hyderabad)',
  'ap-southeast-1': 'Asia Pacific (Singapore)', 'ap-southeast-2': 'Asia Pacific (Sydney)', 'ap-southeast-3': 'Asia Pacific (Jakarta)', 'ap-southeast-4': 'Asia Pacific (Melbourne)',
  'ap-southeast-5': 'Asia Pacific (Malaysia)', 'ap-southeast-6': 'Asia Pacific (New Zealand)', 'ap-southeast-7': 'Asia Pacific (Thailand)',
  'ap-northeast-1': 'Asia Pacific (Tokyo)', 'ap-northeast-2': 'Asia Pacific (Seoul)', 'ap-northeast-3': 'Asia Pacific (Osaka)',
  'me-south-1': 'Middle East (Bahrain)', 'me-central-1': 'Middle East (UAE)', 'il-central-1': 'Israel (Tel Aviv)', 'af-south-1': 'Africa (Cape Town)',
  'us-gov-east-1': 'AWS GovCloud (US-East)', 'us-gov-west-1': 'AWS GovCloud (US-West)', 'cn-north-1': 'China (Beijing)', 'cn-northwest-1': 'China (Ningxia)',
  'eusc-de-east-1': 'AWS European Sovereign Cloud (Germany)',
}

/** Group of regions that share accounts, as named in ARNs. */
export function partition(region: string): string {
  return region.startsWith('cn-') ? 'aws-cn' : region.startsWith('us-gov-') ? 'aws-us-gov' : region.startsWith('eusc-') ? 'aws-eusc' : 'aws'
}

/** Regions of the public AWS partition. */
export const AWS_REGIONS = Object.keys(REGIONS).filter(r => partition(r) === 'aws')

/** Regions in which an account that uses `region` can create buckets. */
export function awsRegions(region: string): string[] { return Object.keys(REGIONS).filter(r => partition(r) === partition(region)) }
export function regionChoices(ids: string[], aws: boolean): Choice[] { return ids.map(id => ({ id, label: (aws && REGIONS[id]) || id })) }

export const STORAGE_CLASSES: Choice[] = [
  { id: 'STANDARD', label: 'Regular Amazon S3 Storage' },
  { id: 'INTELLIGENT_TIERING', label: 'Intelligent-Tiering' },
  { id: 'STANDARD_IA', label: 'Standard IA (Infrequent Access)' },
  { id: 'ONEZONE_IA', label: 'One Zone-Infrequent Access' },
  { id: 'REDUCED_REDUNDANCY', label: 'Reduced Redundancy Storage (RRS)' },
  { id: 'GLACIER_IR', label: 'Glacier Instant Retrieval' },
  { id: 'GLACIER', label: 'Glacier' },
  { id: 'DEEP_ARCHIVE', label: 'Glacier Deep Archive' },
]
/** Storage classes whose content has to be restored before it can be read. */
export const ARCHIVED = new Set(['GLACIER', 'DEEP_ARCHIVE'])

export function storageClassChoices(ids: string[]): Choice[] { return ids.map(id => STORAGE_CLASSES.find(c => c.id === id) ?? { id, label: id }) }
