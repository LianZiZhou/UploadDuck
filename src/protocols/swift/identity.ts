import type { Credentials } from '../../core/contracts/index.ts'
import { BackendError, toBackendError } from '../../core/errors.ts'
import type { HttpClient } from '../../core/net/http.ts'
import { encodeHeader } from './headers.ts'

/** Storage endpoint of one region. Version 1 authentication knows a single unnamed one. */
export interface Endpoint { region?: string; storageUrl: string; cdnUrl?: string }
export interface Access { token: string; /** Epoch ms. */ expiresAt?: number; endpoints: Endpoint[] }
export interface Project { id: string; name: string }
/** Asks the user to pick one of several projects; resolves with its id or name. */
export type ChooseProject = (projects: Project[]) => Promise<string>

export interface Identity { kind: 'v1' | 'v2' | 'v3' | 'rackspace'; /** Path of the service without `/tokens`. */ path: string }
export interface Login {
  access: Access
  /** User name including the project, so that the token can be renewed without asking again. */
  username: string
}

const HEX_ID = /^[0-9a-f]{32}$/i
const APPLICATION_CREDENTIAL = 'application_credential:'

/** Accepts the paths known from connection profiles: `/v1.0`, `/auth/v1.0`, `/v2.0/tokens`, `/v3/tokens`, `/v3/auth/tokens`. */
export function identityFor(context: string, rackspace = false): Identity {
  const path = '/' + context.replace(/^\/+|\/+$/g, '')
  const v3 = /^(.*\/v3)(\/|$)/.exec(path)
  if (v3) return { kind: 'v3', path: v3[1]! }
  const v2 = /^(.*\/v2(?:\.\d+)?)(\/|$)/.exec(path)
  if (v2) return { kind: rackspace ? 'rackspace' : 'v2', path: v2[1]! }
  return { kind: 'v1', path }
}

/** Whether an answer describes one version of Keystone. */
function isVersion(text: string): boolean {
  try { return /^v\d/.test((JSON.parse(text) as { version?: { id?: string } } | null)?.version?.id ?? '') } catch { return false }
}

/** Finds the identity service without sending credentials. */
export async function discoverIdentity(http: HttpClient, rackspace: boolean, signal?: AbortSignal): Promise<Identity> {
  const probe = (url: string) => http.request({ url, allow: true, headers: { accept: 'application/json' }, ...(signal && { signal }) })
  // Rackspace has its own dialect of version 2.0, and nothing newer.
  for (const path of rackspace ? ['/v2.0'] : ['/v3', '/identity/v3', '/v2.0', '/identity/v2.0']) {
    const response = await probe(path)
    const text = await response.text()
    if (response.ok && isVersion(text)) return identityFor(path, rackspace)
  }
  for (const path of ['/auth/v1.0', '/v1.0']) {
    const response = await probe(path)
    await response.discard()
    if ([200, 204, 400, 401, 403].includes(response.status)) return { kind: 'v1', path }
  }
  throw new BackendError('interoperability', 'No OpenStack identity service found on this server. Check the server name and the port, or use a connection profile with an authentication context.')
}

export async function login(http: HttpClient, identity: Identity, credentials: Credentials, choose: ChooseProject, signal?: AbortSignal): Promise<Login> {
  const username = credentials.username ?? ''
  const password = credentials.password ?? ''
  switch (identity.kind) {
    case 'v1': return { username, access: await loginV1(http, identity, username, password, signal) }
    case 'rackspace': return { username, access: await loginRackspace(http, identity, username, password, signal) }
    case 'v2': return loginV2(http, identity, username, password, choose, signal)
    case 'v3': return loginV3(http, identity, username, password, choose, signal)
  }
}

async function loginV1(http: HttpClient, identity: Identity, username: string, password: string, signal?: AbortSignal): Promise<Access> {
  const response = await http.send({ url: identity.path, headers: { 'X-Auth-User': encodeHeader(username), 'X-Auth-Key': encodeHeader(password) }, ...(signal && { signal }) })
  const token = response.header('x-auth-token') ?? response.header('x-storage-token')
  const storageUrl = response.header('x-storage-url')
  if (!token || !storageUrl) throw new BackendError('interoperability', 'The authentication response has no token or storage URL')
  const cdnUrl = response.header('x-cdn-management-url')
  const lifetime = Number(response.header('x-auth-token-expires'))
  return {
    token, endpoints: [{ storageUrl: trimSlash(storageUrl), ...(cdnUrl && { cdnUrl: trimSlash(cdnUrl) }) }],
    ...(lifetime > 0 && { expiresAt: Date.now() + lifetime * 1000 }),
  }
}

interface AccessV2 {
  access: {
    token: { id: string; expires?: string }
    serviceCatalog?: { type: string; endpoints: { region?: string; publicURL?: string }[] }[]
    user?: { 'RAX-AUTH:defaultRegion'?: string }
  }
}

async function tokenV2(http: HttpClient, identity: Identity, auth: Record<string, unknown>, signal?: AbortSignal): Promise<Access> {
  const { access } = await http.json<AccessV2>({ method: 'POST', url: identity.path + '/tokens', json: { auth }, headers: { accept: 'application/json' }, ...(signal && { signal }) })
  const services = (access.serviceCatalog ?? []).map(s => ({ type: s.type, endpoints: s.endpoints.map(e => ({ region: e.region, url: e.publicURL })) }))
  // The first region gets new containers.
  const preferred = access.user?.['RAX-AUTH:defaultRegion']
  const endpoints = endpointsOf(services).sort((a, b) => Number(b.region === preferred) - Number(a.region === preferred))
  return { token: access.token.id, endpoints, ...expiry(access.token.expires) }
}

function loginRackspace(http: HttpClient, identity: Identity, username: string, apiKey: string, signal?: AbortSignal): Promise<Access> {
  return tokenV2(http, identity, { 'RAX-KSKEY:apiKeyCredentials': { username, apiKey } }, signal)
}

async function loginV2(http: HttpClient, identity: Identity, name: string, password: string, choose: ChooseProject, signal?: AbortSignal): Promise<Login> {
  const colon = name.indexOf(':')
  const username = name.slice(colon + 1)
  const passwordCredentials = { username, password }
  if (colon >= 0) {
    const tenant = name.slice(0, colon)
    // Providers document either the id or the name, and both are plain strings.
    const byName = { tenantName: tenant }, byId = { tenantId: tenant }
    const scopes = HEX_ID.test(tenant) ? [byId, byName] : /^\d+$/.test(tenant) ? [byName, byId] : [byName]
    return { username: name, access: scoped(await firstAccepted(scopes, scope => tokenV2(http, identity, { passwordCredentials, ...scope }, signal))) }
  }
  const access = await tokenV2(http, identity, { passwordCredentials }, signal)
  if (access.endpoints.length) return { username: name, access }
  const { tenants } = await http.json<{ tenants: Project[] }>({ url: identity.path + '/tenants', headers: { 'X-Auth-Token': access.token, accept: 'application/json' }, ...(signal && { signal }) })
  const tenant = await selectProject(tenants, choose)
  return { username: `${tenant.name.includes(':') ? tenant.id : tenant.name}:${username}`, access: scoped(await tokenV2(http, identity, { token: { id: access.token }, tenantId: tenant.id }, signal)) }
}

interface TokenV3 {
  token: {
    expires_at?: string | null
    user?: { domain?: { id?: string } }
    catalog?: { type: string; endpoints: { interface: string; region?: string | null; region_id?: string | null; url: string }[] }[]
  }
}
interface UnscopedV3 { access: Access; domainId?: string }

async function tokenV3(http: HttpClient, identity: Identity, method: Record<string, unknown>, scope?: Record<string, unknown>, signal?: AbortSignal): Promise<UnscopedV3> {
  const response = await http.request({
    method: 'POST', url: identity.path + '/auth/tokens', headers: { accept: 'application/json' }, ...(signal && { signal }),
    json: { auth: { identity: { methods: Object.keys(method), ...method }, ...(scope && { scope }) } },
  })
  const { token } = await response.json<TokenV3>()
  const id = response.header('x-subject-token')
  if (!id) throw new BackendError('interoperability', 'The identity service did not return a token')
  const services = (token.catalog ?? []).map(s => ({ type: s.type, endpoints: s.endpoints.filter(e => e.interface === 'public').map(e => ({ region: e.region_id ?? e.region ?? undefined, url: e.url })) }))
  const domainId = token.user?.domain?.id
  return { access: { token: id, endpoints: endpointsOf(services), ...expiry(token.expires_at) }, ...(domainId !== undefined && { domainId }) }
}

/** `Default` is the display name, `default` the fixed id of the domain that exists in every installation. */
function domainRef(domain: string | undefined): { id: string } | { name: string } {
  if (!domain || /^default$/i.test(domain)) return { id: 'default' }
  return HEX_ID.test(domain) ? { id: domain } : { name: domain }
}

export function parseUsername(name: string): { project?: string; domain?: string; user: string } {
  const [first, second, ...rest] = name.split(':')
  if (second === undefined) return { user: name }
  return rest.length ? { project: first!, domain: second, user: rest.join(':') } : { project: first!, user: second }
}

async function loginV3(http: HttpClient, identity: Identity, name: string, password: string, choose: ChooseProject, signal?: AbortSignal): Promise<Login> {
  const applicationCredential = async (id: Record<string, unknown>) =>
    ({ username: name, access: scoped((await tokenV3(http, identity, { application_credential: { ...id, secret: password } }, undefined, signal)).access) })
  if (name.startsWith(APPLICATION_CREDENTIAL)) {
    const [credential, domain, ...user] = name.slice(APPLICATION_CREDENTIAL.length).split(':')
    return applicationCredential(user.length ? { name: credential, user: { name: user.join(':'), domain: domainRef(domain) } } : { id: credential })
  }
  const { project, domain, user } = parseUsername(name)
  if (project === undefined && HEX_ID.test(user)) {
    try { return await applicationCredential({ id: user }) } catch (e) { if (toBackendError(e).code !== 'login-failure') throw e }
  }
  const byName = { password: { user: { name: user, domain: domainRef(domain), password } } }
  const byId = { password: { user: { id: user, password } } }
  const users = HEX_ID.test(user) ? [byId, byName] : [byName]
  if (project !== undefined) {
    const named = { project: { name: project, domain: domainRef(domain) } }
    const scopes = HEX_ID.test(project) ? [{ project: { id: project } }, named] : [named]
    const attempts = users.flatMap(method => scopes.map(scope => ({ method, scope })))
    return { username: name, access: scoped((await firstAccepted(attempts, a => tokenV3(http, identity, a.method, a.scope, signal))).access) }
  }
  // A user with a default project gets a scoped token right away.
  const unscoped = await firstAccepted(users, method => tokenV3(http, identity, method, undefined, signal))
  if (unscoped.access.endpoints.length) return { username: name, access: unscoped.access }
  const { projects } = await http.json<{ projects: (Project & { domain_id?: string })[] }>({ url: identity.path + '/auth/projects', headers: { 'X-Auth-Token': unscoped.access.token, accept: 'application/json' }, ...(signal && { signal }) })
  const chosen = await selectProject(projects, choose)
  const { access } = await tokenV3(http, identity, { token: { id: unscoped.access.token } }, { project: { id: chosen.id } }, signal)
  // The name is only unambiguous inside the domain of the user.
  const label = chosen.domain_id === unscoped.domainId && !chosen.name.includes(':') ? chosen.name : chosen.id
  return { username: domain === undefined ? `${label}:${user}` : `${label}:${domain}:${user}`, access: scoped(access) }
}

async function selectProject<T extends Project>(projects: T[], choose: ChooseProject): Promise<T> {
  if (!projects.length) throw new BackendError('access-denied', 'This user is not a member of any project')
  if (projects.length === 1) return projects[0]!
  const answer = await choose(projects)
  const project = projects.find(p => p.id === answer) ?? projects.find(p => p.name === answer)
  if (!project) throw new BackendError('login-failure', `Unknown project ${answer}`)
  return project
}

/** Repeats a login with the next interpretation of the user name after each rejection. */
async function firstAccepted<T, R>(attempts: T[], run: (attempt: T) => Promise<R>): Promise<R> {
  let failure: unknown
  for (const attempt of attempts) {
    try { return await run(attempt) } catch (e) {
      if (toBackendError(e).code !== 'login-failure') throw e
      failure ??= e
    }
  }
  throw failure
}

function endpointsOf(services: { type: string; endpoints: { region: string | undefined; url: string | undefined }[] }[]): Endpoint[] {
  const find = (type: string) => services.filter(s => s.type === type).flatMap(s => s.endpoints).filter((e): e is { region: string | undefined; url: string } => !!e.url)
  const cdn = find('rax:object-cdn')
  const out: Endpoint[] = []
  for (const { region, url } of find('object-store')) {
    if (out.some(e => e.region === region)) continue
    const cdnUrl = cdn.find(c => c.region === region)?.url
    out.push({ storageUrl: trimSlash(url), ...(region !== undefined && { region }), ...(cdnUrl && { cdnUrl: trimSlash(cdnUrl) }) })
  }
  return out
}

function scoped(access: Access): Access {
  if (!access.endpoints.length) throw new BackendError('interoperability', 'The service catalog of this project has no object storage')
  return access
}

function expiry(date: string | null | undefined): { expiresAt?: number } {
  const time = date ? Date.parse(date) : NaN
  return Number.isFinite(time) ? { expiresAt: time } : {}
}

function trimSlash(url: string): string { return url.replace(/\/+$/, '') }
