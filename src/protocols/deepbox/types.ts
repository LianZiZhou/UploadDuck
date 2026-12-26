/** Objects of the DeepBox API (https://api.deepbox.swiss/api-docs/deepbox-api), reduced to the fields in use. */

export interface DeepBox { deepBoxNodeId: string; name: string }
export interface BoxAccessPolicy { canListQueue?: boolean; canAddQueue?: boolean; canListFilesRoot?: boolean; canAddFilesRoot?: boolean; canAccessTrash?: boolean }
/** `roots` holds the node ids of the base folders. */
export interface Box { deepBoxNodeId: string; boxNodeId: string; name: string; boxPolicy: BoxAccessPolicy; roots: Record<string, string> }

/** What the user may do with a node. Missing rights are left to the server to decide. */
export interface NodePolicy {
  canListChildren?: boolean; canAddChildren?: boolean; canMoveWithinBox?: boolean; canMoveOutOfBox?: boolean; canDelete?: boolean; canPurge?: boolean
  canRevert?: boolean; canDownload?: boolean; canDirectDownload?: boolean; canRename?: boolean; canRevision?: boolean; canWriteSystemMetadata?: boolean
}
export interface Stamp { time: string }
export interface Node {
  nodeId: string; displayName: string; mimeType: string; type: 'file' | 'folder'; policy: NodePolicy
  created: Stamp; modified: Stamp; deleted?: Stamp | null; size?: number; hidden?: boolean; ownerUser?: { displayName?: string }
}
export interface Pagination { offset?: number; limit?: number }
export interface NodeContent { nodes: Node[]; pagination: Pagination; path: { segments: { nodeId: string; displayName: string }[] } }
export interface FolderAdded { node: Node }
export interface LogEntry { level: string; messageId: string; context?: string | null; info?: string | null }
export interface Download { downloadId: string; status: 'queued' | 'in-progress' | 'ready' | 'ready-with-issues' | 'failed'; downloadUrl?: string | null; logEntries: LogEntry[] }
/** Entry point for people without login: an e-mail address or a web page that takes files. */
export interface Address { addressId: string; addressFrontendUrl?: string | null; validUntil?: string | null }
