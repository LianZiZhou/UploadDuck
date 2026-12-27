declare const __VERSION__: string
/** False in release bundles. */
declare const __DEV__: boolean
declare module '*.css'
declare module '*.png' { const url: string; export default url }
/** Files without extension are texts. */
declare module '*/LICENSE' { const text: string; export default text }
