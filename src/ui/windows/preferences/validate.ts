import { t } from '../../../shared/i18n.ts'

/** Returns a translated message when `text` is not acceptable. */
export type Validator = (text: string) => string | undefined

export const integer = (min: number, max: number): Validator => text =>
  /^-?\d+$/.test(text.trim()) && Number(text) >= min && Number(text) <= max ? undefined : t('Enter a whole number between {0} and {1}.', min, max)

export const decimal = (min: number, max: number): Validator => text =>
  /^-?\d+(\.\d+)?$/.test(text.trim()) && Number(text) >= min && Number(text) <= max ? undefined : t('Enter a number between {0} and {1}.', min, max)

/** Also accepts no value. */
export const optional = (validate: Validator): Validator => text => text.trim() ? validate(text) : undefined

export const number: Validator = text => /^-?\d+(\.\d+)?$/.test(text.trim()) ? undefined : t('Enter a number.')

export const regex: Validator = text => {
  try { new RegExp(text); return undefined } catch (e) { return t('Invalid regular expression: {0}', String((e as Error).message).replace(/^Invalid regular expression: (\/.*\/\w*: )?/s, '')) }
}

export const octal: Validator = text => /^[0-7]{3,4}$/.test(text.trim()) ? undefined : t('Enter permissions as three or four octal digits, for example 644.')

export const email: Validator = text => /^[^\s@]+@[^\s@]+$/.test(text.trim()) ? undefined : t('Enter an e-mail address.')

/** At least one of the placeholders has to be there, otherwise all files get the same name. */
export const pattern = (...placeholders: string[]): Validator => text =>
  /[\\/]/.test(text) ? t('The name must not contain slashes.')
    : placeholders.every(p => text.includes(p)) ? undefined : t('The format must contain {0}.', placeholders.join(', '))

export const byteList: Validator = text =>
  text.split(',').every(x => /^\s*[1-9]\d*\s*$/.test(x)) ? undefined : t('Enter numbers of bytes separated by commas.')

/** `http://host:8080` or `socks5://user@host:1080`; empty uses the proxy of the system. */
export const proxyUrl: Validator = text => {
  if (!text) return undefined
  const url = /^(https?|socks[45]):\/\/[^/\s]+\/?$/i.test(text) && URL.canParse(text) ? new URL(text) : undefined
  if (!url?.hostname) return t('Enter an address such as http://proxy.example.net:8080 or socks5://proxy.example.net:1080.')
  return url.password ? t('Leave out the password; it is asked for when it is needed.') : undefined
}

export const webUrl: Validator = text =>
  !text || (/^https?:\/\/[^/\s]/i.test(text) && URL.canParse(text)) ? undefined : t('Enter an address that starts with https://.')

export const boolean: Validator = text => text === 'true' || text === 'false' ? undefined : t('Enter true or false.')

export const oneOf = (values: string[]): Validator => text =>
  values.includes(text) ? undefined : t('Enter one of: {0}', values.map(v => v || t('(empty)')).join(', '))
