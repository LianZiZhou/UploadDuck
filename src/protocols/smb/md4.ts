/** RFC 1320. NTLM needs it, and neither BoringSSL nor OpenSSL 3 offer it by default. */
export function md4(message: Uint8Array): Buffer {
  const length = message.length
  const padded = Buffer.alloc((length + 72) & ~63)
  padded.set(message)
  padded[length] = 0x80
  padded.writeUInt32LE((length << 3) >>> 0, padded.length - 8)
  padded.writeUInt32LE(Math.floor(length / 0x20000000), padded.length - 4)
  const s = [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476]
  const x = new Int32Array(16)
  for (let block = 0; block < padded.length; block += 64) {
    for (let i = 0; i < 16; i++) x[i] = padded.readInt32LE(block + i * 4)
    const before = [...s]
    for (const round of ROUNDS) {
      for (let i = 0; i < 16; i++) {
        // The register that changes rotates a, d, c, b.
        const r = (16 - i) % 4
        const a = s[r]!, b = s[(r + 1) % 4]!, c = s[(r + 2) % 4]!, d = s[(r + 3) % 4]!
        const sum = (a + round.mix(b, c, d) + x[round.order[i]!]! + round.constant) | 0
        const n = round.shifts[i % 4]!
        s[r] = (sum << n) | (sum >>> (32 - n))
      }
    }
    for (let i = 0; i < 4; i++) s[i] = (s[i]! + before[i]!) | 0
  }
  const out = Buffer.alloc(16)
  s.forEach((v, i) => out.writeInt32LE(v, i * 4))
  return out
}

const ROUNDS = [
  { constant: 0, shifts: [3, 7, 11, 19], order: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], mix: (x: number, y: number, z: number) => (x & y) | (~x & z) },
  { constant: 0x5a827999, shifts: [3, 5, 9, 13], order: [0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14, 3, 7, 11, 15], mix: (x: number, y: number, z: number) => (x & y) | (x & z) | (y & z) },
  { constant: 0x6ed9eba1, shifts: [3, 9, 11, 15], order: [0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15], mix: (x: number, y: number, z: number) => x ^ y ^ z },
]
