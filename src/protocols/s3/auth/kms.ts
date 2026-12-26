import type { SessionContext } from '../../../core/contracts/index.ts'
import { providerCall } from './client.ts'
import { endpointOf } from './endpoints.ts'
import type { AwsCredentialsProvider } from './types.ts'

export interface KmsKey { arn: string; id: string; /** Without the `alias/` prefix. */ alias?: string }
export interface KmsAccess { context: SessionContext; credentials: AwsCredentialsProvider; region: string; signal?: AbortSignal }

interface Page { NextMarker?: string; Truncated?: boolean }
interface KeysPage extends Page { Keys?: { KeyId: string; KeyArn: string }[] }
interface AliasesPage extends Page { Aliases?: { AliasName: string; TargetKeyId?: string }[] }

/** Keys of the region with their aliases. Requires `kms:ListKeys`; missing `kms:ListAliases` only leaves out the names. */
export async function listKmsKeys(access: KmsAccess): Promise<KmsKey[]> {
  const { context, credentials, signal } = access
  const { url, region } = endpointOf('kms', access.region, context.options)
  const pages = async <P extends Page>(action: string, limit: number): Promise<P[]> => {
    const result: P[] = []
    let marker: string | undefined
    do {
      const page: P = await providerCall(context, credentials, { service: 'kms', region }, {
        method: 'POST', url: url + '/', body: JSON.stringify({ Limit: limit, ...(marker && { Marker: marker }) }),
        headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': `TrentService.${action}` }, ...(signal && { signal }),
      }, r => r.json<P>())
      result.push(page)
      marker = page.Truncated ? page.NextMarker : undefined
    } while (marker)
    return result
  }
  const [keys, aliases] = await Promise.all([
    pages<KeysPage>('ListKeys', 1000),
    pages<AliasesPage>('ListAliases', 100).catch(e => {
      if (signal?.aborted) throw e
      context.log.info('Cannot list KMS aliases', { error: (e as Error).message })
      return [] as AliasesPage[]
    }),
  ])
  const names = new Map(aliases.flatMap(p => p.Aliases ?? []).filter(a => a.TargetKeyId).map(a => [a.TargetKeyId!, a.AliasName.replace(/^alias\//, '')]))
  return keys.flatMap(p => p.Keys ?? []).map(k => ({ arn: k.KeyArn, id: k.KeyId, ...(names.has(k.KeyId) && { alias: names.get(k.KeyId)! }) }))
}
