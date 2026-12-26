import type { ReactNode } from 'react'
import { t } from '../../../shared/i18n.ts'
import { Button, Dialog, Icon, visibleLines, visibleText } from '../../kit/index.ts'
import './dialogs.css'

export interface PromptButton { label: string; onClick: () => void; default?: boolean; disabled?: boolean }
interface Props {
  caption: string
  icon: string
  heading?: string
  message?: string
  children?: ReactNode
  buttons: PromptButton[]
  /** Lower left corner, e.g. a check box. */
  aside?: ReactNode
  width?: number
  /** Escape and the close button. */
  onClose: () => void
}

/** Standard question layout: large icon, bold heading, explanation, fields and right-aligned buttons. */
export function PromptFrame({ caption, icon, heading, message, children, buttons, aside, width = 420, onClose }: Props) {
  const primary = buttons.find(b => b.default)
  return (
    <Dialog caption={caption} width={width} onClose={onClose} onSubmit={() => { if (!primary?.disabled) primary?.onClick() }} footer={
      <div className="ud-footer">
        <div className="ud-footer-left">{aside}</div>
        {buttons.map(b => <Button key={b.label} label={b.label} default={b.default} disabled={b.disabled} onClick={b.onClick} />)}
      </div>
    }>
      <div className="ud-prompt">
        <Icon name={icon} size={32} />
        <div className="ud-prompt-body">
          {heading && <div className="ud-heading">{visibleText(heading)}</div>}
          {message && <div className="ud-text">{visibleLines(message)}</div>}
          {children}
        </div>
      </div>
    </Dialog>
  )
}

export const cancelButton = (onClick: () => void): PromptButton => ({ label: t('Cancel'), onClick })
