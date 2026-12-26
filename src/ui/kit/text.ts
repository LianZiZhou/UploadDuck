/**
 * Control characters, and characters that are invisible or reverse the order of others. With them a file name could imitate
 * another extension: `photo\u202Egpj.exe` reads `photoexe.jpg`. Joiners stay, because scripts and emoji need them.
 */
const DECEPTIVE = /[\p{Cc}\u00ad\u061c\u115f\u1160\u180e\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0]/gu

/** One line of text from a server, with a visible replacement for every deceptive character. */
export const visibleText = (text: string): string => text.replace(DECEPTIVE, '\ufffd')
/** The same for messages of several lines. */
export const visibleLines = (text: string): string => text.split(/\r?\n/).map(visibleText).join('\n')
