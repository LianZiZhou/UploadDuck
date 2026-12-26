/** WinSCP record: every byte is inverted and combined with 0xA3. */
export function hideWinscp(bytes: (number | string)[]): string {
  return Buffer.concat(bytes.map(b => typeof b === 'number' ? Buffer.of(b) : Buffer.from(b))).map(b => ~b ^ 0xa3).reduce((hex, b) => hex + b.toString(16).padStart(2, '0').toUpperCase(), '')
}
