import type { CertificateInfo } from '../../../shared/api.ts'
import { t } from '../../../shared/i18n.ts'
import { formatDateLong } from './format.ts'

/** Common name (or organisation) of a distinguished name in `CN=a, O=b` or line separated form. */
export function shortName(name: string): string {
  const part = (key: string) => new RegExp(`(?:^|[,\\n/+])\\s*${key}\\s*=\\s*("[^"]*"|[^,\\n/+]+)`, 'i').exec(name)?.[1]?.replace(/^"|"$/g, '').trim()
  return part('CN') ?? part('O') ?? part('OU') ?? name
}

export function validity(c: Pick<CertificateInfo, 'validFrom' | 'validTo'>, now = Date.now()): { valid: boolean; text: string } {
  if (now > c.validTo) return { valid: false, text: t('This certificate expired on {0}.', formatDateLong(c.validTo)) }
  if (now < c.validFrom) return { valid: false, text: t('This certificate is not valid before {0}.', formatDateLong(c.validFrom)) }
  return { valid: true, text: t('This certificate is valid until {0}.', formatDateLong(c.validTo)) }
}

/** `AB:CD:EF` */
export function colonHex(hex: string): string {
  const digits = hex.replace(/[^0-9a-f]/gi, '').toUpperCase()
  return digits.padStart(digits.length + digits.length % 2, '0').match(/../g)?.join(':') ?? hex
}
