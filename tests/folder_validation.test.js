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
})
