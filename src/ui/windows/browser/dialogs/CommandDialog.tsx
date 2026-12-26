import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { t } from '../../../../shared/i18n.ts'
import { Button, Dialog, Field, ProgressBar, TextBox } from '../../../kit/index.ts'
import { errorText } from '../../shared/errors.ts'
import type { CommandRequest } from '../ui.ts'

/** Sends commands of the protocol (FTP) or the shell (SSH) and shows the answers. Arrow up brings back earlier commands. */
export function CommandDialog({ host, cwd, run, onOutput, onClose }: CommandRequest & { onClose: () => void }) {
  const [text, setText] = useState('')
  const [lines, setLines] = useState<{ text: string; kind: 'input' | 'output' | 'error' }[]>([])
  const [running, setRunning] = useState(false)
  const past = useRef<string[]>([])
  const at = useRef(0)
  const view = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLDivElement>(null)
  const append = (line: string, kind: 'input' | 'output' | 'error') => setLines(old => [...old.slice(-1999), { text: line, kind }])
  useEffect(() => onOutput(line => append(line, 'output')), [])
  useLayoutEffect(() => { view.current!.scrollTop = view.current!.scrollHeight }, [lines])
  useEffect(() => { if (!running) input.current?.querySelector('input')?.focus() }, [running])
  async function send() {
    const command = text.trim()
    if (!command || running) return
    past.current = [...past.current.filter(c => c !== command), command]
    at.current = past.current.length
    append(`> ${command}`, 'input')
    setText('')
    setRunning(true)
    try { await run(command) } catch (e) { append(errorText(e).message, 'error') } finally { setRunning(false) }
  }
  const onKeyDown = (e: KeyboardEvent) => {
    const step = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0
    if (!step) return
    e.preventDefault()
    at.current = Math.max(0, Math.min(past.current.length, at.current + step))
    setText(past.current[at.current] ?? '')
  }
  return (
    <Dialog caption={t('Send Command - {0}', host.nickname || host.hostname)} icon="command" width={560} onClose={onClose} onSubmit={() => void send()} footer={<>
      {running && <ProgressBar width={120} style={{ marginRight: 'auto' }} />}
      <Button label={t('&Send')} default disabled={!text.trim() || running} onClick={() => void send()} />
      <Button label={t('Close')} onClick={onClose} />
    </>}>
      <div className="ub-dialog">
        <div className="ub-console k-selectable" ref={view}>{lines.map((l, i) => <div key={i} className={`ub-console-${l.kind}`}>{l.text || '\u00a0'}</div>)}</div>
        <div ref={input}><Field label={t('&Command:')}><TextBox width="100%" autoFocus value={text} disabled={running} onChange={setText} onKeyDown={onKeyDown} /></Field></div>
        <div className="ub-muted">{t('Folder: {0}', cwd)}</div>
      </div>
    </Dialog>
  )
}
