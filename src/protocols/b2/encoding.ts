/**
 * Percent-encoding of file names and file info in HTTP headers and URL paths. B2 leaves `. _ - / ~ ! $ ' ( ) * ; = : @` alone.
 * Spaces become `%20`: B2 accepts that as well as `+`, and other software reads it correctly in shared links.
 */
export function encodeB2(value: string): string {
  return encodeURIComponent(value.toWellFormed()).replace(/%(2F|24|3B|3D|3A|40)/g, escaped => decodeURIComponent(escaped))
}

/** URL parsers resolve `.` and `..` segments even when escaped, so such files cannot be addressed by name. */
export function hasDotSegment(fileName: string): boolean {
  return /(^|\/)\.\.?(\/|$)/.test(fileName)
}
