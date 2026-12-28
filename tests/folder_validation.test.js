import { describe, it, expect } from 'vitest'
import { validateFolderStructure } from '../src/sidepanel/hooks/useFolderStructure'

describe('validateFolderStructure', () => {
  it('accepts valid channel and playlist structures', () => {
    expect(() =>
      validateFolderStructure({
        root: [
          {
            id: 'f_1',
            type: 'folder',
            name: 'Favorites',
            children: [
              { id: 'UC123', type: 'channel' },
              { id: 'PL456', type: 'playlist' },
              'UC789',
            ],
          },
        ],
        uncategorized: [{ id: 'PL999', type: 'playlist' }],
      })
    ).not.toThrow()
  })

  it('rejects unknown node types and missing root', () => {
    expect(() => validateFolderStructure({})).toThrow()
    expect(() =>
      validateFolderStructure({
        root: [{ id: 'x', type: 'unknown' }],
      })
    ).toThrow(/Invalid node type/)
  })

  it('rejects whitespace-only folder names, folders inside uncategorized, and falsy non-array children', () => {
    expect(() =>
      validateFolderStructure({
        root: [{ id: 'f_ws', type: 'folder', name: '   ', children: [] }],
        uncategorized: [],
      })
    ).toThrow()

    expect(() =>
      validateFolderStructure({
        root: [],
        uncategorized: [
          { id: 'f_sneaky', type: 'folder', name: 'Sneaky', children: [] },
        ],
      })
    ).toThrow()

    expect(() =>
      validateFolderStructure({
        root: [{ id: 'f_bad', type: 'folder', name: 'Bad', children: false }],
        uncategorized: [],
      })
    ).toThrow()
  })

  it('rejects whitespace-only node IDs, empty string leaf IDs, and reserved root folder ID', () => {
    expect(() =>
      validateFolderStructure({
        root: [{ id: '   ', type: 'folder', name: 'Valid Name', children: [] }],
        uncategorized: [],
      })
    ).toThrow()

    expect(() =>
      validateFolderStructure({
        root: [
          { id: 'root', type: 'folder', name: 'Shadow Root', children: [] },
        ],
        uncategorized: [],
      })
    ).toThrow()

    expect(() =>
      validateFolderStructure({
        root: [],
        uncategorized: [{ id: '   ', type: 'channel' }],
      })
    ).toThrow()

    expect(() =>
      validateFolderStructure({
        root: [],
        uncategorized: ['   '],
      })
    ).toThrow()
  })

  it('rejects prototype-polluting node IDs, root-level leaves, and duplicate IDs', () => {
    // Prototype-polluting IDs
    for (const forbidden of ['toString', 'constructor', '__proto__']) {
      expect(() =>
        validateFolderStructure({
          root: [
            { id: 'f_1', type: 'folder', name: 'Safe', children: [forbidden] },
          ],
          uncategorized: [],
        })
      ).toThrow(/reserved key/)

      expect(() =>
        validateFolderStructure({
          root: [
            { id: forbidden, type: 'folder', name: 'Bad Folder', children: [] },
          ],
          uncategorized: [],
        })
      ).toThrow(/reserved key/)
    }

    // Leaf nodes directly under root
    expect(() =>
      validateFolderStructure({
        root: ['UC_vanished_channel'],
        uncategorized: [],
      })
    ).toThrow(/root/)

    expect(() =>
      validateFolderStructure({
        root: [{ id: 'UC_vanished_obj', type: 'channel' }],
        uncategorized: [],
      })
    ).toThrow(/root/)

    // Duplicate folder IDs
    expect(() =>
      validateFolderStructure({
        root: [
          { id: 'f_dup', type: 'folder', name: 'First', children: [] },
          { id: 'f_dup', type: 'folder', name: 'Second', children: [] },
        ],
        uncategorized: [],
      })
    ).toThrow(/duplicate/i)

    // Duplicate item IDs across folders / uncategorized
    expect(() =>
      validateFolderStructure({
        root: [{ id: 'f_a', type: 'folder', name: 'A', children: ['UC_DUP'] }],
        uncategorized: ['UC_DUP'],
      })
    ).toThrow(/duplicate/i)
  })

  it('allows structures exceeding SYNC_LIMIT when skipSyncLimit is true (local-only mode)', () => {
    const largeUncategorized = Array.from(
      { length: 4500 },
      (_, i) => `UC_${String(i).padStart(20, '0')}`
    )
    const largeStruct = { root: [], uncategorized: largeUncategorized }

    expect(() => validateFolderStructure(largeStruct)).toThrow(
      /sync storage limit/i
    )
    expect(() =>
      validateFolderStructure(largeStruct, { skipSyncLimit: true })
    ).not.toThrow()
  })
})
