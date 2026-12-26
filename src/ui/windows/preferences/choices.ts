import type { ComboItem } from '../../kit/index.ts'
import { t } from '../../../shared/i18n.ts'

/** Functions, because labels are translated when they are shown. */
type Items = () => ComboItem[]
const same = (values: string[]): ComboItem[] => values.map(value => ({ value, label: value }))

export const ENCODINGS = [
  'UTF-8', 'ISO-8859-1', 'ISO-8859-2', 'ISO-8859-5', 'ISO-8859-7', 'ISO-8859-9', 'ISO-8859-15',
  'windows-1250', 'windows-1251', 'windows-1252', 'windows-1253', 'windows-1254', 'windows-1255', 'windows-1256', 'windows-1257', 'windows-1258',
  'IBM437', 'IBM850', 'IBM852', 'IBM866', 'macintosh', 'KOI8-R', 'KOI8-U', 'GB18030', 'GBK', 'Big5', 'Shift_JIS', 'EUC-JP', 'EUC-KR', 'TIS-620',
]
export const encodings: Items = () => same(ENCODINGS)

export const existsActions: Items = () => [
  { value: 'ask', label: t('Prompt') },
  { value: 'overwrite', label: t('Overwrite') },
  { value: 'resume', label: t('Resume') },
  { value: 'rename', label: t('Rename') },
  { value: 'rename-existing', label: t('Rename existing') },
  { value: 'skip', label: t('Skip') },
  { value: 'compare', label: t('Compare') },
]
export const syncActions: Items = () => [
  { value: 'download', label: t('Download') },
  { value: 'upload', label: t('Upload') },
  { value: 'mirror', label: t('Mirror') },
]
export const transferModes: Items = () => [
  { value: 'browser', label: t('Use browser connection') },
  { value: 'single', label: t('Open single connection') },
  { value: 'multiple', label: t('Open multiple connections') },
]

const REGION_NAMES: [id: string, name: string][] = [
  ['us-east-1', 'US East (Northern Virginia)'], ['us-east-2', 'US East (Ohio)'], ['us-west-1', 'US West (Northern California)'], ['us-west-2', 'US West (Oregon)'],
  ['ca-central-1', 'Canada (Montreal)'], ['ca-west-1', 'Canada West (Calgary)'], ['mx-central-1', 'Mexico (Central)'], ['sa-east-1', 'South America (São Paulo)'],
  ['eu-west-1', 'EU (Ireland)'], ['eu-west-2', 'EU (London)'], ['eu-west-3', 'EU (Paris)'], ['eu-central-1', 'EU (Frankfurt)'], ['eu-central-2', 'EU (Zurich)'],
  ['eu-north-1', 'EU (Stockholm)'], ['eu-south-1', 'EU (Milan)'], ['eu-south-2', 'EU (Spain)'],
  ['ap-east-1', 'Asia Pacific (Hong Kong)'], ['ap-south-1', 'Asia Pacific (Mumbai)'], ['ap-south-2', 'Asia Pacific (Hyderabad)'],
  ['ap-southeast-1', 'Asia Pacific (Singapore)'], ['ap-southeast-2', 'Asia Pacific (Sydney)'], ['ap-southeast-3', 'Asia Pacific (Jakarta)'], ['ap-southeast-4', 'Asia Pacific (Melbourne)'],
  ['ap-northeast-1', 'Asia Pacific (Tokyo)'], ['ap-northeast-2', 'Asia Pacific (Seoul)'], ['ap-northeast-3', 'Asia Pacific (Osaka)'],
  ['af-south-1', 'Africa (Cape Town)'], ['il-central-1', 'Israel (Tel Aviv)'], ['me-central-1', 'Middle East (UAE)'], ['me-south-1', 'Middle East (Bahrain)'],
  ['cn-north-1', 'China (Beijing)'], ['cn-northwest-1', 'China (Ningxia)'],
]
export const s3Regions: Items = () => REGION_NAMES.map(([value, name]) => ({ value, label: t(name) }))
export const s3StorageClasses: Items = () => [
  { value: 'STANDARD', label: t('Regular Amazon S3 Storage') },
  { value: 'INTELLIGENT_TIERING', label: t('Intelligent-Tiering') },
  { value: 'STANDARD_IA', label: t('Standard IA (Infrequent Access)') },
  { value: 'ONEZONE_IA', label: t('One Zone-Infrequent Access') },
  { value: 'REDUCED_REDUNDANCY', label: t('Reduced Redundancy Storage (RRS)') },
  { value: 'GLACIER_IR', label: t('Glacier Instant Retrieval') },
  { value: 'GLACIER', label: t('Glacier') },
  { value: 'DEEP_ARCHIVE', label: t('Glacier Deep Archive') },
]
export const s3Encryption: Items = () => [
  { value: '', label: t('None') },
  { value: 'AES256', label: t('SSE-S3 (AES-256)') },
  { value: 'aws:kms', label: t('SSE-KMS (Default)') },
]
export const cannedAcls: Items = () => [{ value: '', label: t('None') }, ...same(['private', 'public-read', 'public-read-write', 'authenticated-read', 'bucket-owner-read', 'bucket-owner-full-control'])]
export const urlExpiry: Items = () => [
  { value: '3600', label: t('1 hour') },
  { value: '86400', label: t('24 hours') },
  { value: '604800', label: t('7 days') },
]

export const gcsLocations: Items = () => [
  { value: 'US', label: t('United States (multi-region)') },
  { value: 'EU', label: t('European Union (multi-region)') },
  { value: 'ASIA', label: t('Asia (multi-region)') },
  ...same([
    'us-central1', 'us-east1', 'us-east4', 'us-east5', 'us-south1', 'us-west1', 'us-west2', 'us-west3', 'us-west4', 'northamerica-northeast1', 'northamerica-northeast2',
    'southamerica-east1', 'southamerica-west1', 'europe-central2', 'europe-north1', 'europe-southwest1', 'europe-west1', 'europe-west2', 'europe-west3', 'europe-west4',
    'europe-west6', 'europe-west8', 'europe-west9', 'europe-west10', 'europe-west12', 'asia-east1', 'asia-east2', 'asia-northeast1', 'asia-northeast2', 'asia-northeast3',
    'asia-south1', 'asia-south2', 'asia-southeast1', 'asia-southeast2', 'australia-southeast1', 'australia-southeast2', 'me-central1', 'me-west1', 'africa-south1',
  ]),
]
export const gcsStorageClasses: Items = () => [
  { value: 'STANDARD', label: t('Standard') },
  { value: 'MULTI_REGIONAL', label: t('Multi-Regional') },
  { value: 'REGIONAL', label: t('Regional') },
  { value: 'NEARLINE', label: t('Nearline') },
  { value: 'COLDLINE', label: t('Coldline') },
  { value: 'ARCHIVE', label: t('Archive') },
]
