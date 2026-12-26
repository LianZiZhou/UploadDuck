import type { ProtocolDescriptor } from '../../../core/contracts/index.ts'
import { protocolKey } from '../shared/protocols.ts'

/** Where and how to register an application, in short; docs/oauth.md has the details. `steps` are translated when shown. */
export interface Registration {
  url?: string
  steps: string
  /** Whether the provider issues a client secret for desktop applications. Unknown when missing. */
  secret?: boolean
  /** The provider accepts the address without registration. */
  noRedirect?: boolean
}

const GOOGLE = { url: 'https://console.cloud.google.com/apis/credentials', secret: true, noRedirect: true }
const MICROSOFT = { url: 'https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade', secret: false }
/** By protocol, or by protocol and vendor for profiles that log in somewhere else than their protocol. */
const REGISTRATIONS: Record<string, Registration> = {
  googledrive: { ...GOOGLE, steps: 'Create a project, enable the Google Drive API, configure the consent screen and add yourself as a test user. Then create a client of the type Desktop app, which needs no redirect address. Enter the client secret as well. Test users have to log in again every seven days.' },
  googlestorage: { ...GOOGLE, steps: 'Create a project, enable the Google Cloud Storage JSON API, configure the consent screen and add yourself as a test user. Then create a client of the type Desktop app, which needs no redirect address. Enter the client secret as well. Test users have to log in again every seven days.' },
  's3-s3-oidc-google': { ...GOOGLE, steps: 'Create a project, configure the consent screen and add yourself as a test user. Then create a client of the type Desktop app, which needs no redirect address. Enter the client secret as well. An administrator of the AWS account has to create a role that trusts this client.' },
  onedrive: { ...MICROSOFT, steps: 'Create an app registration for Any Entra ID Tenant + Personal Microsoft accounts; a registration for a single tenant does not work. Add the redirect address under the platform Mobile and desktop applications. Leave the client secret empty.' },
  sharepoint: { ...MICROSOFT, steps: 'Create an app registration for Any Entra ID Tenant + Personal Microsoft accounts; a registration for a single tenant does not work. Add the redirect address under the platform Mobile and desktop applications. The folder Groups needs the option sharepoint.groups.enable and the permission GroupMember.Read.All, which an administrator has to grant. Leave the client secret empty.' },
  'sharepoint-site': { ...MICROSOFT, steps: 'Create an app registration for Any Entra ID Tenant + Personal Microsoft accounts; a registration for a single tenant does not work. Add the redirect address under the platform Mobile and desktop applications. Leave the client secret empty.' },
  'onedrive-china': { url: 'https://portal.azure.cn/', secret: false, steps: 'Create an app registration in the portal of the cloud operated by 21Vianet, which is separate from the international one. Add the redirect address under the platform Mobile and desktop applications. Leave the client secret empty.' },
  azure: { ...MICROSOFT, steps: 'Create an app registration; a single tenant is sufficient if the storage account belongs to it. Add the redirect address under the platform Mobile and desktop applications and the delegated permission user_impersonation of Azure Storage. Leave the client secret empty.' },
  's3-s3-oidc-entra': { ...MICROSOFT, steps: 'Create an app registration for Any Entra ID Tenant + Personal Microsoft accounts and add the redirect address under the platform Mobile and desktop applications. Leave the client secret empty. An administrator of the AWS account has to create a role that trusts this client.' },
  dropbox: { url: 'https://www.dropbox.com/developers/apps', secret: false, steps: 'Create an app with scoped access to the full Dropbox and add the redirect address. On the page Permissions enable reading and writing of files, sharing and file requests, and reading of the account information. The client ID is called App key. Leave the client secret empty.' },
  box: { url: 'https://app.box.com/developers/console', secret: true, steps: 'Create an app with user authentication (OAuth 2.0), add the redirect address and allow reading and writing of all files. Enter the client secret as well.' },
  pcloud: { url: 'https://docs.pcloud.com/my_apps/', secret: true, steps: 'Create an app with access to all files and add the redirect address. The client ID is called App key, the client secret App secret. You need no client if you log in with your e-mail address and password.' },
  dracoon: { steps: 'A configuration manager of your DRACOON server registers the app under Settings, Apps, with the grant type authorization_code and the redirect address.' },
  storegate: { steps: 'Storegate has no page for registrations. Ask the support of Storegate for a client with the redirect address.' },
  deepbox: { url: 'https://apidocs.deepcloud.swiss/deepbox/getting-started/', steps: 'DeepCloud issues clients during the onboarding for its API. Ask for a client with the redirect address.' },
  owncloud: { secret: false, steps: 'The administrator of the server adds a native client with the redirect address to the identity provider. Leave the client secret empty.' },
}
const GENERAL: Registration = { steps: 'Ask the provider for a client ID and have the redirect address registered with it.' }

const prefixOf = (d: { id: string; vendor?: string }) => d.vendor ? `${d.id}-${d.vendor}` : d.id
export const registrationFor = (d: { id: string; vendor?: string }): Registration => REGISTRATIONS[prefixOf(d)] ?? REGISTRATIONS[d.id] ?? GENERAL

/** Port 0 stands for a free port that is chosen at login. Registered like that, providers refuse the login. */
export const redirectAddress = (uri: string): { address: string; port: 'any' | 'fixed' | undefined } => {
  const address = uri.replace(/:0(?=[/?#]|$)/, '')
  return { address, port: address !== uri ? 'any' : /:\d+([/?#]|$)/.test(uri) ? 'fixed' : undefined }
}

export interface Provider {
  key: string
  descriptor: ProtocolDescriptor
  /** Preferences of the client, as read by the OAuth service: first those of the profile, then those of its protocol. */
  clientId: string
  clientSecret: string
  inherited?: string
  /** The connection profile contains a client ID, which takes precedence. */
  fixed: boolean
}
/** `get` reads the preferences: descriptors also contain the client ID that the user entered. */
export function oauthProviders(protocols: ProtocolDescriptor[], get: (key: string) => string): Provider[] {
  return protocols.filter(d => d.oauth).map((d): Provider => {
    const clientId = `${prefixOf(d)}.oauth.clientid`
    const inherited = d.vendor ? `${d.id}.oauth.clientid` : undefined
    const own = get(clientId) || (inherited && get(inherited))
    return {
      key: protocolKey(d), descriptor: d, clientId, clientSecret: `${prefixOf(d)}.oauth.clientsecret`, ...(inherited && { inherited }),
      fixed: Boolean(d.oauth!.clientId) && d.oauth!.clientId !== own,
    }
  }).sort((a, b) => a.descriptor.description.localeCompare(b.descriptor.description, 'en'))
}
