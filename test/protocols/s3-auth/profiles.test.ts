import { afterAll, describe, expect, test } from 'vitest'
import { loadAwsConfig, parseIni } from '../../../src/protocols/s3/auth/profiles.ts'
import { awsFolder } from './support/env.ts'
import { hasPython, python } from './support/python.ts'

const CONFIG = `# comment
[default]
region = eu-west-1
output=json

[profile dev]
region=us-west-2
s3 =
    max_concurrent_requests = 10
    addressing_style = path
role_arn = arn:aws:iam::123456789012:role/path/dev
source_profile = default
; another comment
[profile "with space"]
region = ap-south-1
[sso-session corp]
sso_start_url = https://corp.awsapps.com/start
sso_region = us-east-1
sso_registration_scopes = sso:account:access
[profile sso]
sso_session = corp
sso_account_id = 111122223333
sso_role_name = Reader
[services local]
sts =
  endpoint_url = http://localhost
`
const CREDENTIALS = `[default]\r\naws_access_key_id = AKIDEFAULT\r\naws_secret_access_key = se/cr+et#x=\r\n[only-credentials]\r\naws_access_key_id=AKIONLY\r\naws_secret_access_key=s\r\naws_session_token=t==\r\n`

describe('AWS CLI configuration files', () => {
  const folder = awsFolder({ config: CONFIG, credentials: CREDENTIALS })
  afterAll(() => folder.remove())

  test('merges both files', () => {
    const { profiles, sessions } = loadAwsConfig(folder.path)
    expect([...profiles.keys()]).toEqual(['default', 'dev', 'with space', 'sso', 'only-credentials'])
    expect(profiles.get('default')).toMatchObject({ region: 'eu-west-1', aws_access_key_id: 'AKIDEFAULT', aws_secret_access_key: 'se/cr+et#x=' })
    expect(profiles.get('dev')).toMatchObject({ 's3.addressing_style': 'path', role_arn: 'arn:aws:iam::123456789012:role/path/dev', source_profile: 'default' })
    expect(sessions.get('corp')).toMatchObject({ sso_region: 'us-east-1' })
  })

  test('missing files are an empty configuration', () => {
    const empty = awsFolder()
    try { expect(loadAwsConfig(empty.path).profiles.size).toBe(0) } finally { empty.remove() }
  })

  test('tolerates byte order marks, empty values and lines outside of sections', () => {
    expect([...parseIni('\ufeffstray = 1\n[a]\nx =\ny = 1 # note\n')]).toEqual([['a', { x: '', y: '1' }]])
  })

  test.skipIf(!hasPython)('agrees with botocore', () => {
    const script = `import json, botocore.session\nc = botocore.session.Session().full_config\nprint(json.dumps({'profiles': c['profiles'], 'sessions': c.get('sso_sessions', {})}))`
    const theirs = python<{ profiles: Record<string, Record<string, unknown>>; sessions: Record<string, unknown> }>(script, [], { AWS_CONFIG_FILE: folder.path + '/config', AWS_SHARED_CREDENTIALS_FILE: folder.path + '/credentials' })
    const flat = (p: Record<string, unknown>) => Object.fromEntries(Object.entries(p).flatMap(([k, v]) => typeof v === 'object' ? Object.entries(v as object).map(([n, x]) => [`${k}.${n}`, x]) : [[k, v]]))
    const ours = loadAwsConfig(folder.path)
    const scalar = (p: Record<string, string>) => Object.fromEntries(Object.entries(p).filter(([, v]) => v !== ''))
    expect(Object.fromEntries([...ours.profiles].map(([k, v]) => [k, scalar(v)]))).toEqual(Object.fromEntries(Object.entries(theirs.profiles).map(([k, v]) => [k, flat(v)])))
    expect(Object.fromEntries(ours.sessions)).toEqual(theirs.sessions)
  })
})
