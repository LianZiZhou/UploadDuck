/** Types of i18n.mjs for the tests. */
export interface Text { text: string; places: string[]; uses: ('ui' | 'engine')[]; plural?: boolean; limit?: number; scopes?: Set<string> }
export interface Problem { kind: 'unknown' | 'built' | 'unwrapped' | 'config' | 'letter' | 'joined'; at: string; text: string }
export type Catalogue = Record<string, string>
export type Scopes = Map<string, string[]>
export function extract(files?: string[]): { texts: Text[]; problems: Problem[] }
export function isName(text: string): boolean
export function mnemonic(label: string): string | undefined
export function mnemonicScopes(texts: Text[]): Scopes
export function sourceCollisions(scopes: Scopes): Problem[]
export function assignMnemonics(tag: string, catalogue: Catalogue, scopes: Scopes): Catalogue
export function pluralForms(tag: string): string[]
export function keysFor(tag: string, texts: Text[]): string[]
export function checkCatalogue(tag: string, catalogue: Catalogue, texts: Text[], scopes: Scopes): { errors: string[]; warnings: string[]; missing: string[]; obsolete: string[] }
export function readCatalogue(tag: string): Catalogue
export function locales(): string[]
export function merge(tag: string, additions: Catalogue, texts: Text[], scopes: Scopes, old?: Catalogue): Catalogue
