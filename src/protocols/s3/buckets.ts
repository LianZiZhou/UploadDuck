import type { LifecycleConfig, LifecycleFeature, LocationFeature, LoggingConfig, LoggingFeature, MkdirOptions, OpOptions, PathRef, RemoteItem, ToggleFeature, VersioningFeature } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import { child, childrenOf, escapeXml, textOf } from '../../core/net/xml.ts'
import type { XmlNode } from '../../core/net/xml.ts'
import { runOnce } from '../../core/util/async.ts'
import { basename, makeItem } from '../../core/util/paths.ts'
import { getAcl } from './acl.ts'
import { awsRegions, regionChoices, storageClassChoices } from './choices.ts'
import { homeRegion, isDnsName } from './endpoints.ts'
import { hasCode } from './errors.ts'
import { buildAcl, LOG_DELIVERY } from './grants.ts'
import { promptMfa } from './mfa.ts'
import { bucketOf, defaultAcl, xmlBody } from './objects.ts'
import type { S3Session } from './session.ts'
import type { S3Request } from './types.ts'

/** Configuration of buckets. */

const XMLNS = 'xmlns="http://s3.amazonaws.com/doc/2006-03-01/"'
const request = (volume: PathRef, resource: string, options?: OpOptions): S3Request => ({ bucket: bucketOf(volume), query: { [resource]: '' }, ...(options?.signal && { signal: options.signal }) })

export async function createBucket(s: S3Session, volume: PathRef, options: MkdirOptions = {}): Promise<RemoteItem> {
  const bucket = basename(volume.path)
  if (s.aws && !isDnsName(bucket)) throw new BackendError('invalid-filename', 'Bucket names have 3 to 63 characters: lower-case letters, digits, dots and hyphens', { path: volume.path })
  const region = options.region || s.defaultRegion
  // us-east-1 is the only region that must not be named. Other stores know their region from the host name.
  const constraint = s.aws ? (region === 'us-east-1' ? undefined : region) : options.region
  const body = constraint ? xmlBody(`<CreateBucketConfiguration ${XMLNS}><LocationConstraint>${escapeXml(constraint)}</LocationConstraint></CreateBucketConfiguration>`) : undefined
  const acl = s.aws ? undefined : defaultAcl(s)
  // New buckets of Amazon have ACLs disabled and would be refused with one.
  if (s.aws && defaultAcl(s)) s.context.log.info('The default ACL does not apply to new buckets', { bucket })
  const signal = options.signal && { signal: options.signal }
  // Repeated after a lost answer, the request would complain about the bucket that it has just created.
  await runOnce(() => s.send({
    method: 'PUT', bucket, ...(s.aws && { region }), ...body, headers: { ...body?.headers, ...(acl && !acl.startsWith('bucket-owner') && { 'x-amz-acl': acl }) }, retries: 0, ...signal,
  }), async () => { const found = await s.send({ method: 'HEAD', bucket, ...(s.aws && { region }), allow: [403, 404], ...signal }); return found.ok ? found : undefined },
  { retries: s.options.getNumber('connection.retry', 1), delay: 500, ...signal })
  if (s.aws) s.setBucketRegion(bucket, region)
  return makeItem(volume.path, 'volume', { region, created: Date.now() }, { region })
}

export function locationFeature(s: S3Session): LocationFeature {
  const regions = s.descriptor.regions?.length && !s.aws ? s.descriptor.regions : s.aws ? awsRegions(s.endpoint.region ?? homeRegion(s.endpoint)) : []
  return {
    options: () => regionChoices(regions, s.aws),
    defaultRegion: s.defaultRegion,
    async get(volume, options) {
      if (s.aws) return s.bucketRegion(bucketOf(volume), options?.signal)
      const root = await s.xml(request(volume, 'location', options))
      return root.text.trim() || s.region
    },
  }
}

export function versioningConfig(s: S3Session): NonNullable<VersioningFeature['config']> {
  const get = async (volume: PathRef, options?: OpOptions) => {
    const root = await s.xml(request(volume, 'versioning', options))
    return { enabled: textOf(root, 'Status') === 'Enabled', mfaDelete: (textOf(root, 'MfaDelete') ?? textOf(root, 'MFADelete')) === 'Enabled' }
  }
  return {
    get,
    async set(volume, config, options) {
      const current = await get(volume, options)
      const mfaDelete = config.mfaDelete ?? current.mfaDelete
      if (current.enabled === config.enabled && current.mfaDelete === mfaDelete) return
      const mfa = current.mfaDelete || mfaDelete ? { 'x-amz-mfa': await promptMfa(s, options?.signal) } : {}
      const { body, headers } = xmlBody(`<VersioningConfiguration ${XMLNS}><Status>${config.enabled ? 'Enabled' : 'Suspended'}</Status>`
        + (current.mfaDelete !== mfaDelete ? `<MfaDelete>${mfaDelete ? 'Enabled' : 'Disabled'}</MfaDelete>` : '') + '</VersioningConfiguration>')
      await s.send({ ...request(volume, 'versioning', options), method: 'PUT', body: body!, headers: { ...headers, ...mfa } })
    },
  }
}

// ---- lifecycle

function serialize(node: XmlNode): string {
  const attributes = Object.entries(node.attrs).map(([name, value]) => ` ${name}="${escapeXml(value)}"`).join('')
  return `<${node.name}${attributes}>${node.children.length ? node.children.map(serialize).join('') : escapeXml(node.text)}</${node.name}>`
}

/** Enabled rules that apply to the whole bucket. */
function appliesToAll(rule: XmlNode): boolean {
  const filter = child(rule, 'Filter')
  const restricted = filter ? filter.children.some(c => c.name !== 'Prefix' || c.text !== '') : (textOf(rule, 'Prefix') ?? '') !== ''
  return textOf(rule, 'Status') === 'Enabled' && !restricted
}
const hasDays = (action: XmlNode) => (action.name === 'Transition' || action.name === 'Expiration') && child(action, 'Days') !== undefined
const ACTIONS = ['Transition', 'Expiration', 'NoncurrentVersionTransition', 'NoncurrentVersionExpiration', 'AbortIncompleteMultipartUpload']

/** Applies to all rules and falls back to the default when a new configuration does not repeat it. */
const MINIMUM_SIZE = 'x-amz-transition-default-minimum-object-size'

async function lifecycleRules(s: S3Session, volume: PathRef, options?: OpOptions): Promise<{ rules: XmlNode[]; headers: Record<string, string> }> {
  try {
    const { root, response } = await s.document(request(volume, 'lifecycle', options))
    const minimum = response.header(MINIMUM_SIZE)
    return { rules: childrenOf(root, 'Rule'), headers: minimum ? { [MINIMUM_SIZE]: minimum } : {} }
  } catch (e) {
    if (hasCode(e, 'NoSuchLifecycleConfiguration')) return { rules: [], headers: {} }
    throw e
  }
}

export function lifecycleFeature(s: S3Session): LifecycleFeature {
  const classes = s.storageClasses.filter(id => id !== 'STANDARD' && id !== 'REDUCED_REDUNDANCY')
  return {
    transitionClasses: storageClassChoices(classes),
    async get(volume, options) {
      const actions = (await lifecycleRules(s, volume, options)).rules.filter(appliesToAll).flatMap(r => r.children).filter(hasDays)
      const transition = actions.find(a => a.name === 'Transition'), expiration = actions.find(a => a.name === 'Expiration')
      const transitionClass = textOf(transition, 'StorageClass')
      return {
        ...(transition && { transitionDays: Number(textOf(transition, 'Days')), ...(transitionClass && { transitionClass }) }),
        ...(expiration && { expirationDays: Number(textOf(expiration, 'Days')) }),
      }
    },
    async set(volume, config, options) {
      // Rules for prefixes, tags or old versions were made elsewhere and stay as they are.
      const current = await lifecycleRules(s, volume, options)
      const kept = current.rules.map(r => appliesToAll(r) ? { ...r, children: r.children.filter(c => !hasDays(c)) } : r).filter(r => r.children.some(c => ACTIONS.includes(c.name)))
      const rules = kept.map(serialize)
      const own = ruleOf(config, kept.map(r => textOf(r, 'ID')))
      if (own) rules.push(own)
      if (!rules.length) { await s.send({ ...request(volume, 'lifecycle', options), method: 'DELETE' }); return }
      const { body, headers } = xmlBody(`<LifecycleConfiguration ${XMLNS}>${rules.join('')}</LifecycleConfiguration>`)
      await s.send({ ...request(volume, 'lifecycle', options), method: 'PUT', body: body!, headers: { ...headers, ...current.headers } })
    },
  }
}
/** Rule for the whole bucket. Its id must not be in use by another rule. */
function ruleOf({ transitionDays, transitionClass = 'GLACIER', expirationDays }: LifecycleConfig, taken: (string | undefined)[]): string | undefined {
  if (transitionDays === undefined && expirationDays === undefined) return undefined
  let id = 'UploadDuck'
  for (let n = 2; taken.includes(id); n++) id = `UploadDuck ${n}`
  return `<Rule><ID>${id}</ID>` + '<Filter><Prefix></Prefix></Filter><Status>Enabled</Status>'
    + (transitionDays === undefined ? '' : `<Transition><Days>${transitionDays}</Days><StorageClass>${escapeXml(transitionClass)}</StorageClass></Transition>`)
    + (expirationDays === undefined ? '' : `<Expiration><Days>${expirationDays}</Days></Expiration>`) + '</Rule>'
}

// ---- access logging

export function loggingFeature(s: S3Session): LoggingFeature {
  const read = async (volume: PathRef, options?: OpOptions) => child(await s.xml(request(volume, 'logging', options)), 'LoggingEnabled')
  return {
    async get(volume, options) {
      const enabled = await read(volume, options)
      const target = textOf(enabled, 'TargetBucket')
      // An empty prefix is a choice, too. Only a missing one stands for the default.
      return { enabled: enabled !== undefined, ...(target && { target }), ...(enabled && { prefix: textOf(enabled, 'TargetPrefix') ?? '' }) }
    },
    async set(volume, config: LoggingConfig, options) {
      const target = config.target || bucketOf(volume)
      // Grants and the format of names were chosen elsewhere.
      const others = config.enabled ? (await read(volume, options))?.children.filter(c => c.name !== 'TargetBucket' && c.name !== 'TargetPrefix').map(serialize) ?? [] : []
      const body = xmlBody(`<BucketLoggingStatus ${XMLNS} xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">`
        + (config.enabled ? `<LoggingEnabled><TargetBucket>${escapeXml(target)}</TargetBucket><TargetPrefix>${escapeXml(config.prefix ?? 'logs/')}</TargetPrefix>${others.join('')}</LoggingEnabled>` : '') + '</BucketLoggingStatus>')
      const put = () => s.send({ ...request(volume, 'logging', options), method: 'PUT', ...body })
      try { await put() } catch (e) {
        // The log delivery group has to be allowed to write to the target.
        if (!hasCode(e, 'InvalidTargetBucketForLogging') || await s.aclsDisabled(target, options?.signal)) throw e
        const acl = await getAcl(s, target, undefined, undefined, options?.signal)
        for (const role of ['WRITE', 'READ_ACP']) if (!acl.entries.some(g => g.identifier === LOG_DELIVERY && g.role === role)) acl.entries.push({ kind: 'group', identifier: LOG_DELIVERY, role })
        await s.send({ method: 'PUT', bucket: target, query: { acl: '' }, ...xmlBody(buildAcl(acl, acl.owner)), ...(options?.signal && { signal: options.signal }) })
        await put()
      }
    },
    targets: async (_volume, options) => (await s.listBuckets(options?.signal)).map(b => b.name),
  }
}

export function accelerationFeature(s: S3Session): ToggleFeature {
  return {
    get: async (volume, options) => textOf(await s.xml(request(volume, 'accelerate', options)), 'Status') === 'Enabled',
    async set(volume, enabled, options) {
      const body = xmlBody(`<AccelerateConfiguration ${XMLNS}><Status>${enabled ? 'Enabled' : 'Suspended'}</Status></AccelerateConfiguration>`)
      await s.send({ ...request(volume, 'accelerate', options), method: 'PUT', ...body })
      s.setAccelerated(bucketOf(volume), enabled)
    },
  }
}
