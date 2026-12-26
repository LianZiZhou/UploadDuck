import { expect, it } from 'vitest'
import type { PathRef } from '../../src/core/contracts/index.ts'
import { childRef, makeItem, normalizePath, refOf } from '../../src/core/util/paths.ts'

it('keeps every member of a reference', () => {
  // `Required` makes this fail to compile when the contract grows.
  const ref: Required<PathRef> = { path: '/a/b', type: 'file', fileId: '1', parentId: '2', versionId: '3', region: '4', vault: { path: '/a', unlocked: true } }
  expect(refOf(ref)).toEqual(ref)
  expect(refOf(makeItem('/a', 'directory', { size: 1 }))).toEqual({ path: '/a', type: 'directory' })
})
it('addresses children of a certain folder', () => {
  expect(childRef({ path: '/', type: 'directory' }, 'a', 'file')).toEqual({ path: '/a', type: 'file' })
  // Neither the id nor the version of the folder itself belongs to the child, and the engine knows the state of its vault.
  expect(childRef({ path: '/a', type: 'directory', fileId: '1', parentId: '0', versionId: '9', region: 'eu', vault: { path: '/a', unlocked: true } }, 'b', 'directory')).toEqual({ path: '/a/b', type: 'directory', parentId: '1', region: 'eu' })
})
it('normalises paths and never leaves the root', () => {
  expect(['', '/', '//a//b/', '/a/./b/../c', '/../..', 'a'].map(normalizePath)).toEqual(['/', '/', '/a/b', '/a/c', '/', '/a'])
})
