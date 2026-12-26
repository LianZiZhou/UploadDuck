import type { SessionFeatures } from '../../core/contracts/index.ts'
import { BackendError } from '../../core/errors.ts'
import type { HttpResponse } from '../../core/net/http.ts'
import { WebDavSession } from '../webdav/session.ts'

/** WebDAV access to the storage of GMX, WEB.DE and mail.com. */
export class EueSession extends WebDavSession {
  protected override mapError(response: HttpResponse, body: Buffer): BackendError | undefined {
    const error = super.mapError(response, body)
    if (error?.code !== 'login-failure') return error
    return new BackendError('login-failure', `${error.message}\n${this.descriptor.name} requires an application-specific password, which you create in the security settings of your account.`, { status: response.status })
  }

  protected override buildFeatures(): SessionFeatures {
    // The davfs2 configuration that circulates for this service turns locks off to get reliable transfers.
    const { lock: _, ...features } = super.buildFeatures()
    return features
  }
}
