/** Input for the extractor, never run. */
import { t, tn } from '../../../src/shared/i18n.ts'

const STATES = { on: 'Switched on', off: 'Switched off' }
const TABS = [{ id: 'a', label: 'First tab' }, { id: 'b', label: 'Second tab' }]
const WIDTH = 90
const counted = (n: number, one: string, many: string) => tn(n, one, many)
function problem(empty: boolean): string | undefined {
  if (empty) return 'Nothing entered.'
  return undefined
}

export function Sample({ state, name, server }: { state: keyof typeof STATES; name: string; server: { greeting: string } }) {
  const reason = problem(!name)
  return (
    <div title="Not wrapped">
      Loose text
      <Field label={t('&Name:')} labelWidth={WIDTH} />
      <Field label={t('N&umber:')} />
      {t(STATES[state])} {t(TABS[name ? 0 : 1]!.label)} {reason && t(reason)} {t(name ? 'Named' : 'Nameless')}
      {counted(2, '1 apple', '{0} apples')}
      {t(server.greeting)} {t(`Hello ${name}`)}
    </div>
  )
}
function Field(_: { label: string; labelWidth?: number }) { return null }
