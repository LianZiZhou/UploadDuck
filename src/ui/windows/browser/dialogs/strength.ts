/** Cryptomator refuses shorter passphrases. */
export const MIN_PASSPHRASE = 8
const LABELS = ['Too short', 'Weak', 'Fair', 'Strong', 'Very strong']

/** Rough estimate from the length, the kinds of characters and the number of different ones. */
export function strength(passphrase: string): { value: number; label: string } {
  if (!passphrase) return { value: 0, label: '' }
  if (passphrase.length < MIN_PASSPHRASE) return { value: 0.05, label: LABELS[0]! }
  const pool = [[/[a-z]/, 26], [/[A-Z]/, 26], [/\d/, 10], [/[^a-zA-Z\d]/, 33]].reduce((sum, [test, n]) => sum + ((test as RegExp).test(passphrase) ? n as number : 0), 0)
  const different = new Set(passphrase).size
  const bits = Math.min(passphrase.length, different * 2) * Math.log2(pool)
  const level = bits < 45 ? 1 : bits < 60 ? 2 : bits < 80 ? 3 : 4
  return { value: Math.min(1, bits / 90), label: LABELS[level]! }
}
