declare module 'ssh2/lib/protocol/handlers.js' {
  /** Handlers of received messages by type. */
  const handlers: ((protocol: import('./userauth.ts').Protocol, payload: Buffer) => void)[]
  export default handlers
}
