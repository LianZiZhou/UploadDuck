import { useEffect, useState } from 'react'
import type { KeyboardEvent } from 'react'
import type { PromptRequest } from '../../../shared/api.ts'
import { t } from '../../../shared/i18n.ts'
import { showDialog } from '../../kit/index.ts'
import { CertificatePrompt } from './CertificateDialog.tsx'
import { LoginDialog } from './LoginDialog.tsx'
import { ConfirmPrompt, HostKeyPrompt, OAuthPrompt, TransferErrorPrompt } from './MessagePrompts.tsx'
import { createPromptQueue, type PromptAnswer } from './promptQueue.ts'
import { TextDialog } from './TextDialog.tsx'
import { TransferPromptDialog } from './TransferPromptDialog.tsx'

/** The dialog for one question of the engine. `onAnswer` is called once. */
export function PromptDialog({ request, onAnswer }: { request: PromptRequest; onAnswer: (answer: PromptAnswer) => void }) {
  switch (request.kind) {
    case 'login': return <LoginDialog request={request} onClose={onAnswer} />
    case 'confirm': return <ConfirmPrompt request={request} onClose={onAnswer} />
    case 'text': return <TextDialog {...request} title={t(request.title)} message={t(request.message)} onClose={onAnswer} />
    case 'host-key': return <HostKeyPrompt request={request} onClose={onAnswer} />
    case 'certificate': return <CertificatePrompt request={request} onClose={onAnswer} />
    case 'exists': return <TransferPromptDialog kind="exists" transfer={request.transfer} items={request.items} onClose={onAnswer} />
    case 'sync': return <TransferPromptDialog kind="sync" transfer={request.transfer} items={request.items} onClose={onAnswer} />
    case 'transfer-error': return <TransferErrorPrompt request={request} onClose={onAnswer} />
    case 'oauth': return <OAuthPrompt request={request} onClose={onAnswer} />
  }
}

/** Time in which keys still belong to what the user was doing when the question appeared, ms. */
const SURPRISE = 500

/** Questions appear at any time. An Enter on its way to the window must not accept a host key or replace a file. */
function Unexpected({ children }: { children: React.ReactNode }) {
  const [since] = useState(() => performance.now())
  const onKeyDown = (e: KeyboardEvent) => {
    // Keys that can press a button. Outside of text boxes a letter does so without Alt.
    const press = e.key === 'Enter' || (e.key.length === 1 && (e.key === ' ' ? e.target instanceof HTMLButtonElement : e.altKey || !(e.target instanceof HTMLInputElement)))
    if (press && performance.now() - since < SURPRISE) { e.preventDefault(); e.stopPropagation() }
  }
  return <div style={{ display: 'contents' }} onKeyDownCapture={onKeyDown}>{children}</div>
}

function Dismissable({ signal, onDismiss, children }: { signal: AbortSignal; onDismiss: () => void; children: React.ReactNode }) {
  useEffect(() => {
    if (signal.aborted) return onDismiss()
    signal.addEventListener('abort', onDismiss, { once: true })
    return () => signal.removeEventListener('abort', onDismiss)
  }, [signal])
  return children
}

/**
 * Shows and answers the engine's prompts in this window; needs a `<DialogHost/>`. Call once per window: browser windows
 * pass their id, the transfers window nothing. The engine sends every prompt to exactly one window.
 */
export function usePrompts(browserId?: string): void {
  useEffect(() => {
    const { engine } = window.duck
    const create = () => createPromptQueue(
      (request, signal) => showDialog<PromptAnswer | undefined>(close => (
        <Dismissable signal={signal} onDismiss={() => close(undefined)}><Unexpected><PromptDialog request={request} onAnswer={close} /></Unexpected></Dismissable>
      )),
      // The prompt may have been withdrawn in the meantime; there is nothing left to do then.
      (id, answer) => { engine.call('prompt.respond', id, answer).catch(() => {}) },
    )
    let queue = create()
    const load = () => {
      const mine = queue
      engine.call('prompt.pending', browserId).then(pending => { if (mine === queue) pending.forEach(p => mine.add(p)) }, () => {})
    }
    const off = [
      engine.on('prompt', request => queue.add(request)), engine.on('prompt.closed', ({ id }) => queue.close(id)),
      // Nobody waits for the answers to the old questions, and the new process may use their ids again.
      engine.on('engine.restarted', () => { queue.dispose(); queue = create(); load() }),
    ]
    load()
    return () => { off.forEach(f => f()); queue.dispose() }
  }, [browserId])
}

/** Component form of `usePrompts`. */
export function PromptHost({ browserId }: { browserId?: string }) {
  usePrompts(browserId)
  return null
}
