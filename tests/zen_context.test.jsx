import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, act, waitFor } from '@testing-library/react'
import { ZenProvider } from '../src/sidepanel/context/ZenContext'
import { useZen } from '../src/sidepanel/context/useZen'
import { Storage, STORAGE_READ_ERROR } from '../src/utils/storage'

function createDeferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('ZenContext & useFolderStructure Integration', () => {
  let messageListener
  let latestZen

  const Inspector = () => {
    const zen = useZen()
    latestZen = zen
    return (
      <div>
        <span data-testid="loaded">{String(zen.isLoaded)}</span>
        <span data-testid="connecting">{String(zen.isConnecting)}</span>
        <span data-testid="channel-count">
          {Object.keys(zen.channels).length}
        </span>
        <span data-testid="uncat-count">
          {zen.folderStructure.uncategorized.length}
        </span>
        <span data-testid="root-count">{zen.folderStructure.root.length}</span>
      </div>
    )
  }

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    latestZen = null
    messageListener = null

    chrome.runtime.lastError = null
    chrome.runtime.onMessage.addListener.mockImplementation((fn) => {
      messageListener = fn
    })
    chrome.tabs.query.mockResolvedValue([
      { id: 1, url: 'https://www.youtube.com/' },
    ])
    chrome.tabs.sendMessage.mockImplementation((_tabId, msg, cb) => {
      if (msg.action === 'GET_GAIA_ID') {
        cb({ gaiaId: 'GAIA_USER_1' })
      }
    })

    vi.spyOn(Storage, 'getFolders').mockResolvedValue({
      root: [],
      uncategorized: [],
    })
    vi.spyOn(Storage, 'getPlaylistFolders').mockResolvedValue({
      root: [],
      uncategorized: [],
    })
    vi.spyOn(Storage, 'getChannels').mockResolvedValue({})
    vi.spyOn(Storage, 'getPlaylists').mockResolvedValue({})
    vi.spyOn(Storage, 'saveFolders').mockResolvedValue({
      saved: true,
      size: 64,
      warning: false,
    })
    vi.spyOn(Storage, 'savePlaylistFolders').mockResolvedValue({
      saved: true,
      size: 64,
      warning: false,
    })
    vi.spyOn(Storage, 'saveChannels').mockResolvedValue(undefined)
    vi.spyOn(Storage, 'savePlaylists').mockResolvedValue(undefined)
    vi.spyOn(Storage, 'clearUserData').mockResolvedValue(undefined)
  })

  it('keeps channels in uncategorized when CHANNELS_UPDATED arrives BEFORE Storage.getFolders resolves (Regression #1)', async () => {
    const deferredFolders = createDeferred()
    Storage.getFolders.mockReturnValueOnce(deferredFolders.promise)

    const { getByTestId } = render(
      <ZenProvider>
        <Inspector />
      </ZenProvider>
    )

    // Wait for message listener to attach
    await waitFor(() => expect(messageListener).toBeTypeOf('function'))

    // Channels arrive BEFORE storage finishes loading
    act(() => {
      messageListener({
        action: 'CHANNELS_UPDATED',
        gaiaId: 'GAIA_USER_1',
        channels: {
          UC_1: { id: 'UC_1', name: 'Channel One', icon: 'https://yt/1.jpg' },
          UC_2: { id: 'UC_2', name: 'Channel Two', icon: 'https://yt/2.jpg' },
        },
      })
    })

    expect(getByTestId('channel-count').textContent).toBe('2')

    // Now storage resolves with an empty structure
    await act(async () => {
      deferredFolders.resolve({ root: [], uncategorized: [] })
      await deferredFolders.promise
    })

    await waitFor(() => {
      expect(getByTestId('loaded').textContent).toBe('true')
      expect(getByTestId('uncat-count').textContent).toBe('2')
    })
  })

  it('restores cached channels on initial load before live scrape arrives', async () => {
    Storage.getChannels.mockResolvedValueOnce({
      UC_CACHED: {
        id: 'UC_CACHED',
        name: 'Cached Channel',
        icon: 'https://yt/c.jpg',
      },
    })

    const { getByTestId } = render(
      <ZenProvider>
        <Inspector />
      </ZenProvider>
    )

    await waitFor(() => {
      expect(getByTestId('loaded').textContent).toBe('true')
      expect(getByTestId('channel-count').textContent).toBe('1')
      expect(getByTestId('uncat-count').textContent).toBe('1')
    })
  })

  it('completes local-to-GAIA migration before loading so migrated folders are preserved', async () => {
    localStorage.setItem('tubezenify_local_user_id', 'local_old_123')

    const migratedFolders = {
      root: [
        {
          id: 'f_mig',
          type: 'folder',
          name: 'Migrated Folder',
          children: ['UC_1'],
        },
      ],
      uncategorized: [],
    }

    let gaiaFoldersStored = { root: [], uncategorized: [] }
    Storage.getFolders.mockImplementation(async (uid) => {
      if (uid === 'local_old_123') return migratedFolders
      return gaiaFoldersStored
    })
    Storage.saveFolders.mockImplementation(async (uid, data) => {
      if (uid === 'GAIA_USER_1') gaiaFoldersStored = data
      return { saved: true, size: 120, warning: false }
    })

    const { getByTestId } = render(
      <ZenProvider>
        <Inspector />
      </ZenProvider>
    )

    await waitFor(() => {
      expect(getByTestId('loaded').textContent).toBe('true')
      expect(getByTestId('root-count').textContent).toBe('1')
    })

    expect(latestZen.folderStructure.root[0].name).toBe('Migrated Folder')
    expect(Storage.saveFolders).toHaveBeenCalledWith(
      'GAIA_USER_1',
      migratedFolders
    )
    expect(Storage.clearUserData).toHaveBeenCalledWith('local_old_123')
    expect(localStorage.getItem('tubezenify_local_user_id')).toBeNull()
    expect(latestZen.isMigrating).toBe(false)
  })

  it('still finishes loading if clearing migrated local user data fails', async () => {
    localStorage.setItem('tubezenify_local_user_id', 'local_cleanup_err')
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    Storage.clearUserData.mockRejectedValueOnce(new Error('cleanup failed'))

    const migratedFolders = {
      root: [{ id: 'f_mig', type: 'folder', name: 'Migrated', children: [] }],
      uncategorized: [],
    }
    let gaiaFoldersStored = { root: [], uncategorized: [] }
    Storage.getFolders.mockImplementation(async (uid) => {
      if (uid === 'local_cleanup_err') return migratedFolders
      return gaiaFoldersStored
    })
    Storage.saveFolders.mockImplementation(async (uid, data) => {
      if (uid === 'GAIA_USER_1') gaiaFoldersStored = data
      return { saved: true, size: 120, warning: false }
    })

    const { getByTestId } = render(
      <ZenProvider>
        <Inspector />
      </ZenProvider>
    )

    await waitFor(() => {
      expect(getByTestId('loaded').textContent).toBe('true')
      expect(latestZen.folderStructure.root[0]?.name).toBe('Migrated')
    })
    expect(latestZen.isMigrating).toBe(false)
    expect(localStorage.getItem('tubezenify_local_user_id')).toBeNull()
    expect(warnSpy).toHaveBeenCalled()
    warnSpy.mockRestore()
  })

  it('resets isMigrating and skips local cleanup if migration is cancelled by account switch', async () => {
    localStorage.setItem('tubezenify_local_user_id', 'local_cancel_1')
    const deferredSave = createDeferred()

    Storage.getFolders.mockImplementation(async (uid) => {
      if (uid === 'local_cancel_1') {
        return {
          root: [{ id: 'f_loc', type: 'folder', name: 'Local', children: [] }],
          uncategorized: [],
        }
      }
      if (uid === 'GAIA_USER_2') {
        return {
          root: [{ id: 'f_u2', type: 'folder', name: 'User2', children: [] }],
          uncategorized: [],
        }
      }
      return { root: [], uncategorized: [] }
    })
    Storage.saveFolders.mockImplementationOnce(() => deferredSave.promise)

    const { getByTestId } = render(
      <ZenProvider>
        <Inspector />
      </ZenProvider>
    )

    await waitFor(() => {
      expect(latestZen?.isMigrating).toBe(true)
    })

    // Switch account while GAIA_USER_1 migration save is still in flight
    act(() => {
      messageListener({
        action: 'CHANNELS_UPDATED',
        gaiaId: 'GAIA_USER_2',
        channels: { UC_2: { id: 'UC_2', name: 'User 2 Ch' } },
      })
    })

    await waitFor(() => {
      expect(getByTestId('loaded').textContent).toBe('true')
      expect(latestZen.isMigrating).toBe(false)
      expect(latestZen.folderStructure.root[0]?.name).toBe('User2')
    })

    // Even after the cancelled save resolves, local_cancel_1 must NOT be cleared
    await act(async () => {
      deferredSave.resolve({ saved: true, size: 64, warning: false })
      await deferredSave.promise
    })
    expect(Storage.clearUserData).not.toHaveBeenCalled()
    expect(localStorage.getItem('tubezenify_local_user_id')).toBe(
      'local_cancel_1'
    )
  })

  it('protects against partial scrape overwrite on the same account, but replaces on account switch', async () => {
    const { getByTestId } = render(
      <ZenProvider>
        <Inspector />
      </ZenProvider>
    )

    await waitFor(() => expect(getByTestId('loaded').textContent).toBe('true'))

    // Full feed arrives (4 channels)
    act(() => {
      messageListener({
        action: 'CHANNELS_UPDATED',
        gaiaId: 'GAIA_USER_1',
        channels: {
          UC_1: { id: 'UC_1', name: 'One' },
          UC_2: { id: 'UC_2', name: 'Two' },
          UC_3: { id: 'UC_3', name: 'Three' },
          UC_4: { id: 'UC_4', name: 'Four' },
        },
      })
    })
    expect(getByTestId('channel-count').textContent).toBe('4')

    // Partial DOM scrape arrives for same account (only 1 channel -> < 50%)
    act(() => {
      messageListener({
        action: 'CHANNELS_UPDATED',
        gaiaId: 'GAIA_USER_1',
        channels: {
          UC_1: { id: 'UC_1', name: 'One (Live)', isLive: true },
        },
      })
    })
    // Must merge instead of wiping out the other 3 channels
    expect(getByTestId('channel-count').textContent).toBe('4')
    expect(latestZen.channels.UC_1.isLive).toBe(true)

    // Account switch to a different GAIA ID replaces channels cleanly
    act(() => {
      messageListener({
        action: 'CHANNELS_UPDATED',
        gaiaId: 'GAIA_USER_2',
        channels: {
          UC_NEW: { id: 'UC_NEW', name: 'Account 2 Channel' },
        },
      })
    })

    await waitFor(() => {
      expect(getByTestId('channel-count').textContent).toBe('1')
      expect(latestZen.channels.UC_NEW.name).toBe('Account 2 Channel')
    })
  })

  it('imports v2 and legacy v1 settings payloads and rejects invalid JSON safely', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})

    const { getByTestId } = render(
      <ZenProvider>
        <Inspector />
      </ZenProvider>
    )

    await waitFor(() => expect(getByTestId('loaded').textContent).toBe('true'))

    // 1. Valid v2 import (channels + playlists)
    const v2Json = JSON.stringify({
      version: 2,
      channels: {
        root: [
          { id: 'f_v2_ch', type: 'folder', name: 'V2 Channels', children: [] },
        ],
        uncategorized: [{ id: 'UC_1', type: 'channel' }],
      },
      playlists: {
        root: [
          {
            id: 'f_v2_pl',
            type: 'folder',
            name: 'V2 Playlists',
            children: ['PL_1'],
          },
        ],
        uncategorized: [],
      },
    })

    act(() => {
      latestZen.importSettings(v2Json)
    })

    await waitFor(() => {
      expect(getByTestId('root-count').textContent).toBe('1')
      expect(latestZen.folderStructure.root[0].name).toBe('V2 Channels')
    })

    // Switch to playlists tab to verify v2 playlists were imported too
    act(() => {
      latestZen.setActiveTab('playlists')
    })
    await waitFor(() => {
      expect(latestZen.folderStructure.root[0]?.name).toBe('V2 Playlists')
    })

    // 2. Legacy v1 import (channels only)
    act(() => {
      latestZen.setActiveTab('channels')
    })
    const v1Json = JSON.stringify({
      root: [{ id: 'f_v1', type: 'folder', name: 'Legacy V1', children: [] }],
      uncategorized: [],
    })
    act(() => {
      latestZen.importSettings(v1Json)
    })

    await waitFor(() => {
      expect(latestZen.folderStructure.root[0]?.name).toBe('Legacy V1')
    })

    // 3. Invalid JSON must alert and leave current structure intact
    alertSpy.mockClear()
    act(() => {
      latestZen.importSettings('{ invalid json')
    })
    expect(alertSpy).toHaveBeenCalled()
    expect(latestZen.folderStructure.root[0]?.name).toBe('Legacy V1')

    confirmSpy.mockRestore()
    alertSpy.mockRestore()
  })

  it('does not leak Account 1 playlists into Account 2 storage on account switch (Regression: Bug #1)', async () => {
    Storage.getPlaylists.mockImplementation(async (uid) => {
      if (uid === 'GAIA_USER_1') {
        return { PL_A1: { id: 'PL_A1', name: 'Account 1 Playlist' } }
      }
      return {}
    })

    const { getByTestId } = render(
      <ZenProvider>
        <Inspector />
      </ZenProvider>
    )

    await waitFor(() => {
      expect(getByTestId('loaded').textContent).toBe('true')
      expect(Object.keys(latestZen.playlists)).toEqual(['PL_A1'])
    })

    Storage.savePlaylists.mockClear()

    // Switch to Account 2 via CHANNELS_UPDATED
    act(() => {
      messageListener({
        action: 'CHANNELS_UPDATED',
        gaiaId: 'GAIA_USER_2',
        channels: {
          UC_B1: { id: 'UC_B1', name: 'Account 2 Channel' },
        },
      })
    })

    await waitFor(() => {
      expect(getByTestId('loaded').textContent).toBe('true')
      expect(Object.keys(latestZen.channels)).toEqual(['UC_B1'])
    })

    // Account 1 playlists must NEVER be saved under Account 2 or remain in state
    expect(Object.keys(latestZen.playlists)).toEqual([])
    const leakedCalls = Storage.savePlaylists.mock.calls.filter(
      ([uid, pls]) => uid === 'GAIA_USER_2' && pls && pls.PL_A1
    )
    expect(leakedCalls).toHaveLength(0)
  })

  it('preserves active feed filter during loading events and while a subscriptions tab stays open (Regression: Bug #5)', async () => {
    let tabUpdatedListener = null
    chrome.storage.onChanged = {
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }
    chrome.tabs.onUpdated = {
      addListener: vi.fn((fn) => {
        tabUpdatedListener = fn
      }),
      removeListener: vi.fn(),
    }

    chrome.tabs.query.mockImplementation(async (q) => {
      if (q?.url?.includes('subscriptions')) {
        return [{ id: 2, url: 'https://www.youtube.com/feed/subscriptions' }]
      }
      return [{ id: 1, url: 'https://www.youtube.com/' }]
    })
    vi.spyOn(Storage, 'getFeedFilter').mockResolvedValue('f_tech')
    const saveFeedFilterSpy = vi
      .spyOn(Storage, 'saveFeedFilter')
      .mockResolvedValue(undefined)

    const { getByTestId } = render(
      <ZenProvider>
        <Inspector />
      </ZenProvider>
    )

    await waitFor(() => {
      expect(getByTestId('loaded').textContent).toBe('true')
      expect(latestZen.activeFeedFolderId).toBe('f_tech')
      expect(tabUpdatedListener).toBeTypeOf('function')
    })

    saveFeedFilterSpy.mockClear()

    // 1. Intermediate loading event without changeInfo.url must NOT clear filter
    await act(async () => {
      tabUpdatedListener(
        1,
        { status: 'loading' },
        { active: true, url: 'https://www.youtube.com/watch?v=old' }
      )
    })
    expect(latestZen.activeFeedFolderId).toBe('f_tech')
    expect(saveFeedFilterSpy).not.toHaveBeenCalled()

    // 2. Navigating another tab to /watch while /feed/subscriptions tab is still open must NOT clear filter
    await act(async () => {
      tabUpdatedListener(
        1,
        { url: 'https://www.youtube.com/watch?v=new' },
        { active: true, url: 'https://www.youtube.com/watch?v=new' }
      )
    })
    expect(latestZen.activeFeedFolderId).toBe('f_tech')
    expect(saveFeedFilterSpy).not.toHaveBeenCalled()
  })

  it('pauses auto-save and skips migration on partial-sync read error until a clean retry succeeds', async () => {
    localStorage.setItem('tubezenify_local_user_id', 'local_fallback_1')

    const makeReadError = () => {
      const errStruct = { root: [], uncategorized: [] }
      Object.defineProperty(errStruct, STORAGE_READ_ERROR, {
        value: true,
        enumerable: false,
      })
      return errStruct
    }

    let gaiaReadShouldFail = true
    Storage.getFolders.mockImplementation(async (uid) => {
      if (uid === 'local_fallback_1') {
        return {
          root: [
            { id: 'f_local', type: 'folder', name: 'Local', children: [] },
          ],
          uncategorized: [],
        }
      }
      if (gaiaReadShouldFail) return makeReadError()
      return {
        root: [
          {
            id: 'f_cloud',
            type: 'folder',
            name: 'Cloud Intact',
            children: ['UC_1'],
          },
        ],
        uncategorized: [],
      }
    })

    const { getByTestId } = render(
      <ZenProvider>
        <Inspector />
      </ZenProvider>
    )

    await waitFor(() => {
      expect(getByTestId('loaded').textContent).toBe('true')
      expect(latestZen.isAutoSavePaused).toBe(true)
      expect(latestZen.storageWarning?.error).toBe(true)
    })

    // Incoming channels must NOT trigger cloud overwrite while auto-save is paused
    act(() => {
      messageListener({
        action: 'CHANNELS_UPDATED',
        gaiaId: 'GAIA_USER_1',
        channels: {
          UC_1: { id: 'UC_1', name: 'One' },
        },
      })
    })

    await act(async () => {
      await new Promise((r) => setTimeout(r, 650))
    })
    expect(Storage.saveFolders).not.toHaveBeenCalled()

    // Once Chrome Sync finishes replicating, retryConnection performs a clean read and resumes auto-save
    gaiaReadShouldFail = false
    act(() => {
      latestZen.retryConnection()
    })

    await waitFor(() => {
      expect(latestZen.isAutoSavePaused).toBe(false)
      expect(latestZen.folderStructure.root[0]?.name).toBe('Cloud Intact')
    })
  })

  it('clears descendant activeFeedFolderId and selectedFolderId on parent delete and resets both on account switch', async () => {
    chrome.tabs.query.mockImplementation(async (q) => {
      if (q?.url?.includes('subscriptions')) {
        return [{ id: 2, url: 'https://www.youtube.com/feed/subscriptions' }]
      }
      return [{ id: 1, url: 'https://www.youtube.com/' }]
    })

    const nestedFolders = {
      root: [
        {
          id: 'f_parent',
          type: 'folder',
          name: 'Parent',
          children: [
            {
              id: 'f_child',
              type: 'folder',
              name: 'Child',
              children: ['UC_1'],
            },
          ],
        },
        {
          id: 'f_sibling',
          type: 'folder',
          name: 'Sibling',
          children: [],
        },
      ],
      uncategorized: [],
    }

    Storage.getFolders.mockResolvedValue(nestedFolders)
    vi.spyOn(Storage, 'getFeedFilter').mockResolvedValue('f_child')
    const saveFeedFilterSpy = vi
      .spyOn(Storage, 'saveFeedFilter')
      .mockResolvedValue(undefined)

    const { getByTestId } = render(
      <ZenProvider>
        <Inspector />
      </ZenProvider>
    )

    await waitFor(() => {
      expect(getByTestId('loaded').textContent).toBe('true')
      expect(latestZen.activeFeedFolderId).toBe('f_child')
    })

    act(() => {
      latestZen.selectFolder('f_child')
    })
    expect(latestZen.selectedFolderId).toBe('f_child')

    saveFeedFilterSpy.mockClear()

    // Deleting f_parent must clear descendant f_child from both activeFeedFolderId and selectedFolderId
    act(() => {
      latestZen.deleteFolder('f_parent')
    })

    await waitFor(() => {
      expect(latestZen.activeFeedFolderId).toBeNull()
      expect(latestZen.selectedFolderId).toBeNull()
    })
    expect(saveFeedFilterSpy).toHaveBeenCalledWith('GAIA_USER_1', null)

    // Set filter & selection on remaining folder, then switch account -> both must reset immediately
    act(() => {
      latestZen.selectFolder('f_sibling')
      latestZen.openFolderFeed('f_sibling')
    })
    await waitFor(() => {
      expect(latestZen.selectedFolderId).toBe('f_sibling')
      expect(latestZen.activeFeedFolderId).toBe('f_sibling')
    })

    vi.spyOn(Storage, 'getFeedFilter').mockResolvedValue(null)
    act(() => {
      messageListener({
        action: 'CHANNELS_UPDATED',
        gaiaId: 'GAIA_USER_2',
        channels: { UC_2: { id: 'UC_2', name: 'User 2 Channel' } },
      })
    })

    await waitFor(() => {
      expect(latestZen.activeFeedFolderId).toBeNull()
      expect(latestZen.selectedFolderId).toBeNull()
    })
  })

  it('auto-recovers from autoSavePaused when chrome.storage.onChanged delivers sync shards for the paused user', async () => {
    const syncListeners = []
    chrome.storage.onChanged = {
      addListener: vi.fn((fn) => syncListeners.push(fn)),
      removeListener: vi.fn(),
    }

    const readErrorStruct = { root: [], uncategorized: [] }
    Object.defineProperty(readErrorStruct, STORAGE_READ_ERROR, {
      value: true,
      enumerable: false,
    })

    let failRead = true
    Storage.getFolders.mockImplementation(async () => {
      if (failRead) return readErrorStruct
      return {
        root: [
          {
            id: 'f_synced',
            type: 'folder',
            name: 'Synced Folder',
            children: [],
          },
        ],
        uncategorized: [],
      }
    })

    const { getByTestId } = render(
      <ZenProvider>
        <Inspector />
      </ZenProvider>
    )

    await waitFor(() => {
      expect(getByTestId('loaded').textContent).toBe('true')
      expect(latestZen.isAutoSavePaused).toBe(true)
      // Wait until the sync-recovery useEffect has registered its onChanged listener
      expect(syncListeners.length).toBeGreaterThanOrEqual(2)
    })

    // Simulate Chrome Sync completing shard delivery for GAIA_USER_1
    failRead = false
    act(() => {
      syncListeners.forEach((fn) =>
        fn({ GAIA_USER_1_zen_folders_v2_1: { newValue: 'chunk1' } }, 'sync')
      )
    })

    await waitFor(() => {
      expect(latestZen.isAutoSavePaused).toBe(false)
      expect(latestZen.folderStructure.root[0]?.name).toBe('Synced Folder')
    })
  })

  it('keeps storageWarning error banner visible when channels auto-save is paused and healthy playlist auto-save completes', async () => {
    const readErrorStruct = { root: [], uncategorized: [] }
    Object.defineProperty(readErrorStruct, STORAGE_READ_ERROR, {
      value: true,
      enumerable: false,
    })

    Storage.getFolders.mockResolvedValue(readErrorStruct)
    Storage.getPlaylistFolders.mockResolvedValue({
      root: [{ id: 'f_pl', type: 'folder', name: 'Music', children: [] }],
      uncategorized: [],
    })

    const { getByTestId } = render(
      <ZenProvider>
        <Inspector />
      </ZenProvider>
    )

    await waitFor(() => {
      expect(getByTestId('loaded').textContent).toBe('true')
      expect(latestZen.isAutoSavePaused).toBe(true)
      expect(latestZen.storageWarning?.error).toBe(true)
    })

    // Mutate playlist folders so a real playlist auto-save fires
    act(() => {
      latestZen.setActiveTab('playlists')
    })
    await waitFor(() => expect(latestZen.activeTab).toBe('playlists'))
    act(() => {
      latestZen.createFolder('Podcasts')
    })

    // Wait past the 500ms playlist auto-save debounce
    await act(async () => {
      await new Promise((r) => setTimeout(r, 650))
    })

    // Playlist auto-save must NOT clear the active channel partial-sync error warning
    expect(Storage.savePlaylistFolders).toHaveBeenCalled()
    expect(Storage.saveFolders).not.toHaveBeenCalled()
    expect(latestZen.isAutoSavePaused).toBe(true)
    expect(latestZen.storageWarning?.error).toBe(true)
  })

  it('does not allow a stale internal_cache CHANNELS_UPDATED to hijack an active account established by a live tab', async () => {
    const { getByTestId } = render(
      <ZenProvider>
        <Inspector />
      </ZenProvider>
    )

    await waitFor(() => {
      expect(getByTestId('loaded').textContent).toBe('true')
      expect(messageListener).toBeTypeOf('function')
    })

    // Live tab establishes Account 2
    act(() => {
      messageListener({
        action: 'CHANNELS_UPDATED',
        gaiaId: 'GAIA_USER_2',
        source: 'tab',
        channels: {
          UC_B1: { id: 'UC_B1', name: 'Account 2 Live Channel' },
        },
      })
    })

    await waitFor(() => {
      expect(latestZen.channels.UC_B1?.name).toBe('Account 2 Live Channel')
    })

    // Delayed background internal_cache fetch for stale Account 1 arrives out-of-order
    act(() => {
      messageListener({
        action: 'CHANNELS_UPDATED',
        gaiaId: 'GAIA_USER_1',
        source: 'internal_cache',
        channels: {
          UC_A1: { id: 'UC_A1', name: 'Stale Account 1 Channel' },
        },
      })
    })

    // Active account and channels must remain Account 2
    expect(latestZen.channels.UC_B1?.name).toBe('Account 2 Live Channel')
    expect(latestZen.channels.UC_A1).toBeUndefined()
  })

  it('clears activeFeedFolderId on non-YouTube navigation (redacted URL) and when subscriptions tab is closed', async () => {
    let tabUpdatedListener = null
    let tabRemovedListener = null
    chrome.storage.onChanged = {
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }
    chrome.tabs.onUpdated = {
      addListener: vi.fn((fn) => {
        tabUpdatedListener = fn
      }),
      removeListener: vi.fn(),
    }
    chrome.tabs.onRemoved = {
      addListener: vi.fn((fn) => {
        tabRemovedListener = fn
      }),
      removeListener: vi.fn(),
    }

    let hasSubsTab = true
    chrome.tabs.query.mockImplementation(async (q) => {
      if (q?.url?.includes('subscriptions')) {
        return hasSubsTab
          ? [{ id: 2, url: 'https://www.youtube.com/feed/subscriptions' }]
          : []
      }
      return [{ id: 1, url: 'https://www.youtube.com/' }]
    })
    vi.spyOn(Storage, 'getFeedFilter').mockResolvedValue('f_tech')
    const saveFeedFilterSpy = vi
      .spyOn(Storage, 'saveFeedFilter')
      .mockResolvedValue(undefined)

    const { getByTestId } = render(
      <ZenProvider>
        <Inspector />
      </ZenProvider>
    )

    await waitFor(() => {
      expect(getByTestId('loaded').textContent).toBe('true')
      expect(latestZen.activeFeedFolderId).toBe('f_tech')
      expect(tabUpdatedListener).toBeTypeOf('function')
      expect(tabRemovedListener).toBeTypeOf('function')
    })

    // 1. Active tab navigates to non-YouTube URL (Chrome redacts changeInfo.url & tab.url)
    hasSubsTab = false
    saveFeedFilterSpy.mockClear()
    await act(async () => {
      tabUpdatedListener(2, { status: 'complete' }, { active: true })
    })
    await waitFor(() => {
      expect(latestZen.activeFeedFolderId).toBeNull()
    })
    expect(saveFeedFilterSpy).toHaveBeenCalledWith('GAIA_USER_1', null)

    // 2. Re-activate filter, then close the subscriptions tab -> onRemoved clears filter
    hasSubsTab = true
    act(() => {
      latestZen.openFolderFeed('f_tech')
    })
    await waitFor(() => {
      expect(latestZen.activeFeedFolderId).toBe('f_tech')
    })

    hasSubsTab = false
    saveFeedFilterSpy.mockClear()
    await act(async () => {
      tabRemovedListener(2)
    })
    await waitFor(() => {
      expect(latestZen.activeFeedFolderId).toBeNull()
    })
    expect(saveFeedFilterSpy).toHaveBeenCalledWith('GAIA_USER_1', null)
  })

  it('falls back to secondary/active YouTube tab when first tab fails GET_GAIA_ID (Regression: Medium #8)', async () => {
    chrome.tabs.query.mockResolvedValue([
      { id: 10, active: false, url: 'https://www.youtube.com/watch?v=dead' },
      { id: 20, active: true, url: 'https://www.youtube.com/' },
    ])
    chrome.tabs.sendMessage.mockImplementation((tabId, msg, cb) => {
      if (msg.action !== 'GET_GAIA_ID') return
      if (tabId === 10) {
        chrome.runtime.lastError = { message: 'Tab discarded' }
        cb(undefined)
        chrome.runtime.lastError = null
      } else {
        cb({ gaiaId: 'GAIA_ACTIVE_TAB' })
      }
    })

    const { getByTestId } = render(
      <ZenProvider>
        <Inspector />
      </ZenProvider>
    )

    await waitFor(() => {
      expect(getByTestId('loaded').textContent).toBe('true')
      expect(latestZen.isCloudSyncActive).toBe(true)
    })
    expect(Storage.getFolders).toHaveBeenCalledWith('GAIA_ACTIVE_TAB')
  })

  it('uses combined totalSize from Storage.saveFolders for 80% storage warning (Regression: Medium #9)', async () => {
    const { getByTestId } = render(
      <ZenProvider>
        <Inspector />
      </ZenProvider>
    )

    await waitFor(() => {
      expect(getByTestId('loaded').textContent).toBe('true')
    })

    // Wait for initial mount auto-saves to settle
    await act(async () => {
      await new Promise((r) => setTimeout(r, 600))
    })

    // Now only channels auto-save runs, returning combined totalSize > 80% (90KB)
    Storage.saveFolders.mockResolvedValue({
      saved: true,
      size: 50000,
      totalSize: 90000,
      warning: true,
    })

    act(() => {
      latestZen.createFolder('Big Folder')
    })

    await act(async () => {
      await new Promise((r) => setTimeout(r, 600))
    })

    expect(latestZen.storageWarning).toEqual(
      expect.objectContaining({
        error: false,
        size: 90000,
      })
    )
  })

  it('does not trigger redundant sync auto-saves on initial mount when structures are unchanged', async () => {
    Storage.getFolders.mockResolvedValue({
      root: [{ id: 'f_1', type: 'folder', name: 'Tech', children: [] }],
      uncategorized: [],
    })
    Storage.getPlaylistFolders.mockResolvedValue({
      root: [{ id: 'f_pl', type: 'folder', name: 'Music', children: [] }],
      uncategorized: [],
    })

    const { getByTestId } = render(
      <ZenProvider>
        <Inspector />
      </ZenProvider>
    )

    await waitFor(() => expect(getByTestId('loaded').textContent).toBe('true'))

    await act(async () => {
      await new Promise((r) => setTimeout(r, 650))
    })

    expect(Storage.saveFolders).not.toHaveBeenCalled()
    expect(Storage.savePlaylistFolders).not.toHaveBeenCalled()
  })

  it('clears selectedFolderId and activeFeedFolderId when importing settings', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})
    const saveFeedFilterSpy = vi
      .spyOn(Storage, 'saveFeedFilter')
      .mockResolvedValue(undefined)
    vi.spyOn(Storage, 'getFeedFilter').mockResolvedValue('f_old')
    Storage.getFolders.mockResolvedValue({
      root: [{ id: 'f_old', type: 'folder', name: 'Old', children: [] }],
      uncategorized: [],
    })

    const { getByTestId } = render(
      <ZenProvider>
        <Inspector />
      </ZenProvider>
    )

    await waitFor(() => {
      expect(getByTestId('loaded').textContent).toBe('true')
      expect(latestZen.activeFeedFolderId).toBe('f_old')
    })

    act(() => {
      latestZen.selectFolder('f_old')
    })
    expect(latestZen.selectedFolderId).toBe('f_old')

    saveFeedFilterSpy.mockClear()
    act(() => {
      latestZen.importSettings(
        JSON.stringify({
          version: 2,
          channels: {
            root: [{ id: 'f_new', type: 'folder', name: 'New', children: [] }],
            uncategorized: [],
          },
        })
      )
    })

    await waitFor(() => {
      expect(latestZen.selectedFolderId).toBeNull()
      expect(latestZen.activeFeedFolderId).toBeNull()
      expect(latestZen.folderStructure.root[0]?.id).toBe('f_new')
    })
    expect(saveFeedFilterSpy).toHaveBeenCalledWith('GAIA_USER_1', null)

    confirmSpy.mockRestore()
    alertSpy.mockRestore()
  })

  it('clears cached playlists when an authoritative empty PLAYLISTS_UPDATED arrives', async () => {
    Storage.getPlaylists.mockResolvedValue({
      PL_OLD: { id: 'PL_OLD', name: 'Deleted Playlist' },
    })

    const { getByTestId } = render(
      <ZenProvider>
        <Inspector />
      </ZenProvider>
    )

    await waitFor(() => {
      expect(getByTestId('loaded').textContent).toBe('true')
      expect(Object.keys(latestZen.playlists)).toEqual(['PL_OLD'])
    })

    // Non-authoritative empty update must NOT wipe cached playlists
    act(() => {
      messageListener({
        action: 'PLAYLISTS_UPDATED',
        gaiaId: 'GAIA_USER_1',
        playlists: {},
        isComplete: false,
      })
    })
    expect(Object.keys(latestZen.playlists)).toEqual(['PL_OLD'])

    // Authoritative empty update MUST clear stale playlists and persist {}
    act(() => {
      messageListener({
        action: 'PLAYLISTS_UPDATED',
        gaiaId: 'GAIA_USER_1',
        playlists: {},
        isComplete: true,
      })
    })
    await waitFor(() => {
      expect(Object.keys(latestZen.playlists)).toEqual([])
    })
    expect(Storage.savePlaylists).toHaveBeenCalledWith('GAIA_USER_1', {})
  })

  it('preserves currently subscribed channels and playlists in uncategorized when importing a partial backup', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})
    try {
      Storage.getFolders.mockResolvedValue({ root: [], uncategorized: [] })
      Storage.getPlaylistFolders.mockResolvedValue({
        root: [],
        uncategorized: [],
      })
      Storage.getChannels.mockResolvedValue({
        UC_IN_BACKUP: { id: 'UC_IN_BACKUP', name: 'In Backup' },
        UC_NEW_SUB: { id: 'UC_NEW_SUB', name: 'New Sub' },
      })
      Storage.getPlaylists.mockResolvedValue({
        PL_IN_BACKUP: { id: 'PL_IN_BACKUP', name: 'In Backup PL' },
        PL_NEW_SUB: { id: 'PL_NEW_SUB', name: 'New PL' },
      })

      const { getByTestId } = render(
        <ZenProvider>
          <Inspector />
        </ZenProvider>
      )

      await waitFor(() => {
        expect(getByTestId('loaded').textContent).toBe('true')
        expect(Object.keys(latestZen.channels)).toContain('UC_NEW_SUB')
      })

      act(() => {
        latestZen.importSettings(
          JSON.stringify({
            version: 2,
            channels: {
              root: [
                {
                  id: 'f_imp',
                  type: 'folder',
                  name: 'Imported',
                  children: ['UC_IN_BACKUP'],
                },
              ],
              uncategorized: [],
            },
            playlists: {
              root: [
                {
                  id: 'fp_imp',
                  type: 'folder',
                  name: 'Imported PL',
                  children: ['PL_IN_BACKUP'],
                },
              ],
              uncategorized: [],
            },
          })
        )
      })

      await waitFor(() => {
        const uncatIds = latestZen.folderStructure.uncategorized.map((u) =>
          typeof u === 'string' ? u : u.id
        )
        expect(uncatIds).toContain('UC_NEW_SUB')
        expect(uncatIds).not.toContain('UC_IN_BACKUP')
      })

      act(() => {
        latestZen.setActiveTab('playlists')
      })

      await waitFor(() => {
        const plUncatIds = latestZen.folderStructure.uncategorized.map((u) =>
          typeof u === 'string' ? u : u.id
        )
        expect(plUncatIds).toContain('PL_NEW_SUB')
        expect(plUncatIds).not.toContain('PL_IN_BACKUP')
      })
    } finally {
      confirmSpy.mockRestore()
      alertSpy.mockRestore()
    }
  })

  it('preserves localId data when channels migrate but playlists GAIA read hits STORAGE_READ_ERROR', async () => {
    localStorage.setItem('tubezenify_local_user_id', 'local_partial_err')

    const readErrorStruct = { root: [], uncategorized: [] }
    Object.defineProperty(readErrorStruct, STORAGE_READ_ERROR, {
      value: true,
      enumerable: false,
    })

    const localChannels = {
      root: [
        { id: 'f_loc_ch', type: 'folder', name: 'Local Ch', children: [] },
      ],
      uncategorized: [],
    }
    const localPlaylists = {
      root: [
        { id: 'f_loc_pl', type: 'folder', name: 'Local PL', children: [] },
      ],
      uncategorized: [],
    }

    Storage.getFolders.mockImplementation(async (uid) => {
      if (uid === 'local_partial_err') return localChannels
      return { root: [], uncategorized: [] }
    })
    Storage.getPlaylistFolders.mockImplementation(async (uid) => {
      if (uid === 'local_partial_err') return localPlaylists
      return readErrorStruct
    })

    const { getByTestId } = render(
      <ZenProvider>
        <Inspector />
      </ZenProvider>
    )

    await waitFor(() => {
      expect(getByTestId('loaded').textContent).toBe('true')
    })

    // Channels migrated, but playlists read failed so local data MUST NOT be cleared
    expect(Storage.saveFolders).toHaveBeenCalledWith(
      'GAIA_USER_1',
      localChannels
    )
    expect(Storage.savePlaylistFolders).not.toHaveBeenCalled()
    expect(Storage.clearUserData).not.toHaveBeenCalled()
    expect(localStorage.getItem('tubezenify_local_user_id')).toBe(
      'local_partial_err'
    )
  })

  it('reports localized errorSyncLimitExceeded when a single imported structure exceeds sync quota', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})
    try {
      const { getByTestId } = render(
        <ZenProvider>
          <Inspector />
        </ZenProvider>
      )

      await waitFor(() =>
        expect(getByTestId('loaded').textContent).toBe('true')
      )

      // Build a single valid v1 payload exceeding 100KB SYNC_LIMIT
      const hugeRoot = Array.from({ length: 1200 }, (_, i) => ({
        id: `f_big_${i}`,
        type: 'folder',
        name: `Folder_${i}_${'x'.repeat(60)}`,
        children: [],
      }))

      act(() => {
        latestZen.importSettings(
          JSON.stringify({ root: hugeRoot, uncategorized: [] })
        )
      })

      expect(alertSpy).toHaveBeenCalledWith(
        expect.stringContaining('errorSyncLimitExceeded')
      )
      expect(confirmSpy).not.toHaveBeenCalled()
    } finally {
      confirmSpy.mockRestore()
      alertSpy.mockRestore()
    }
  })

  it('replaces playlists when authoritative isComplete update drops count below 50%', async () => {
    Storage.getPlaylists.mockResolvedValue({
      PL_1: { id: 'PL_1', name: 'Playlist 1' },
      PL_2: { id: 'PL_2', name: 'Playlist 2' },
      PL_3: { id: 'PL_3', name: 'Playlist 3' },
      PL_4: { id: 'PL_4', name: 'Playlist 4' },
    })

    const { getByTestId } = render(
      <ZenProvider>
        <Inspector />
      </ZenProvider>
    )

    await waitFor(() => {
      expect(getByTestId('loaded').textContent).toBe('true')
      expect(Object.keys(latestZen.playlists)).toHaveLength(4)
    })

    // Non-authoritative partial update (< 50%) merges to protect existing playlists
    act(() => {
      messageListener({
        action: 'PLAYLISTS_UPDATED',
        gaiaId: 'GAIA_USER_1',
        playlists: { PL_1: { id: 'PL_1', name: 'Playlist 1 Updated' } },
        isComplete: false,
      })
    })
    expect(Object.keys(latestZen.playlists)).toHaveLength(4)

    // Authoritative complete update (< 50%) replaces cleanly so deleted playlists are removed
    act(() => {
      messageListener({
        action: 'PLAYLISTS_UPDATED',
        gaiaId: 'GAIA_USER_1',
        playlists: { PL_1: { id: 'PL_1', name: 'Playlist 1 Only' } },
        isComplete: true,
      })
    })
    expect(Object.keys(latestZen.playlists)).toEqual(['PL_1'])
    expect(latestZen.playlists.PL_1.name).toBe('Playlist 1 Only')
  })

  it('resets stale local fallback cache and UI state when switching from local_* to GAIA', async () => {
    // Start with no YouTube tabs so ZenProvider falls back to local_* userId
    chrome.tabs.query.mockResolvedValue([])
    Storage.getFolders.mockImplementation(async (uid) => {
      if (uid.startsWith('local_')) {
        return {
          root: [{ id: 'f_loc', type: 'folder', name: 'Local', children: [] }],
          uncategorized: [],
        }
      }
      return {
        root: [{ id: 'f_gaia', type: 'folder', name: 'Gaia', children: [] }],
        uncategorized: [],
      }
    })
    Storage.getChannels.mockImplementation(async (uid) => {
      if (uid.startsWith('local_')) {
        return {
          UC_L1: { id: 'UC_L1', name: 'Local 1' },
          UC_L2: { id: 'UC_L2', name: 'Local 2' },
          UC_L3: { id: 'UC_L3', name: 'Local 3' },
          UC_L4: { id: 'UC_L4', name: 'Local 4' },
        }
      }
      return {}
    })

    const { getByTestId } = render(
      <ZenProvider>
        <Inspector />
      </ZenProvider>
    )

    await waitFor(() => {
      expect(getByTestId('loaded').textContent).toBe('true')
      expect(Object.keys(latestZen.channels)).toHaveLength(4)
    })

    act(() => {
      latestZen.selectFolder('f_loc')
    })
    expect(latestZen.selectedFolderId).toBe('f_loc')

    // GAIA account arrives with only 1 channel (< 50% of local cache)
    act(() => {
      messageListener({
        action: 'CHANNELS_UPDATED',
        gaiaId: 'GAIA_REAL_1',
        channels: { UC_G1: { id: 'UC_G1', name: 'Gaia Channel 1' } },
      })
    })

    await waitFor(() => {
      expect(getByTestId('loaded').textContent).toBe('true')
      expect(Object.keys(latestZen.channels)).toEqual(['UC_G1'])
      expect(latestZen.selectedFolderId).toBeNull()
      expect(latestZen.folderStructure.root[0]?.id).toBe('f_gaia')
    })
  })

  it('exports settings with local YYYY-MM-DD filename and defers Object URL revocation', async () => {
    const createUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:mock-export')
    const revokeUrlSpy = vi
      .spyOn(URL, 'revokeObjectURL')
      .mockImplementation(() => {})
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {})

    let capturedDownload = ''
    const origAppend = document.body.appendChild.bind(document.body)
    const appendSpy = vi
      .spyOn(document.body, 'appendChild')
      .mockImplementation((node) => {
        if (node?.tagName === 'A') {
          capturedDownload = node.download
        }
        return origAppend(node)
      })

    try {
      const { getByTestId } = render(
        <ZenProvider>
          <Inspector />
        </ZenProvider>
      )
      await waitFor(() =>
        expect(getByTestId('loaded').textContent).toBe('true')
      )

      act(() => {
        latestZen.exportSettings()
      })

      const now = new Date()
      const expectedDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
      expect(capturedDownload).toBe(`tubezenify_folders_${expectedDate}.json`)
      expect(clickSpy).toHaveBeenCalledTimes(1)
      // Must NOT revoke synchronously right after click
      expect(revokeUrlSpy).not.toHaveBeenCalled()

      await new Promise((r) => setTimeout(r, 1100))
      expect(revokeUrlSpy).toHaveBeenCalledWith('blob:mock-export')
    } finally {
      createUrlSpy.mockRestore()
      revokeUrlSpy.mockRestore()
      clickSpy.mockRestore()
      appendSpy.mockRestore()
    }
  })

  it('ignores internal_cache messages arriving before initial userId is established', async () => {
    let resolveGaiaCallback = null
    chrome.tabs.sendMessage.mockImplementation((_tabId, msg, cb) => {
      if (msg.action === 'GET_GAIA_ID') {
        resolveGaiaCallback = cb
      }
    })

    const { getByTestId } = render(
      <ZenProvider>
        <Inspector />
      </ZenProvider>
    )

    await waitFor(() => {
      expect(messageListener).toBeTypeOf('function')
      expect(resolveGaiaCallback).toBeTypeOf('function')
    })

    // Stale internal_cache arrives while initial GET_GAIA_ID is still pending (userIdRef.current === null)
    act(() => {
      messageListener({
        action: 'CHANNELS_UPDATED',
        gaiaId: 'GAIA_STALE_A',
        source: 'internal_cache',
        channels: {
          UC_STALE: { id: 'UC_STALE', name: 'Stale Account A Channel' },
        },
      })
    })

    expect(Object.keys(latestZen.channels)).toHaveLength(0)
    expect(Storage.getFolders).not.toHaveBeenCalledWith('GAIA_STALE_A')

    // Now the live tab establishes Account B
    act(() => {
      resolveGaiaCallback({ gaiaId: 'GAIA_LIVE_B' })
    })

    await waitFor(() => {
      expect(getByTestId('loaded').textContent).toBe('true')
      expect(Storage.getFolders).toHaveBeenCalledWith('GAIA_LIVE_B')
    })
  })

  it('ignores stale in-flight auto-save completion after switching accounts', async () => {
    const deferredSave = createDeferred()
    Storage.getFolders.mockImplementation(async (uid) => {
      if (uid === 'GAIA_USER_2') {
        return {
          root: [{ id: 'f_u2', type: 'folder', name: 'User2', children: [] }],
          uncategorized: [],
        }
      }
      return { root: [], uncategorized: [] }
    })
    Storage.saveFolders.mockImplementationOnce(() => deferredSave.promise)

    const { getByTestId } = render(
      <ZenProvider>
        <Inspector />
      </ZenProvider>
    )

    await waitFor(() => {
      expect(getByTestId('loaded').textContent).toBe('true')
    })

    // Mutate Account 1 folders and wait past 500ms debounce so saveFolders is in flight
    act(() => {
      latestZen.createFolder('Acc1 Folder')
    })

    await waitFor(
      () => {
        expect(Storage.saveFolders).toHaveBeenCalledTimes(1)
      },
      { timeout: 1500 }
    )

    // Switch to Account 2 while Account 1 save is still in flight
    act(() => {
      messageListener({
        action: 'CHANNELS_UPDATED',
        gaiaId: 'GAIA_USER_2',
        source: 'tab',
        channels: { UC_2: { id: 'UC_2', name: 'Acc2 Channel' } },
      })
    })

    await waitFor(() => {
      expect(getByTestId('loaded').textContent).toBe('true')
      expect(latestZen.folderStructure.root[0]?.id).toBe('f_u2')
    })

    // Resolve the stale Account 1 save with an >80% warning payload
    await act(async () => {
      deferredSave.resolve({
        saved: true,
        size: 95000,
        totalSize: 95000,
        warning: true,
      })
      await deferredSave.promise
    })

    // Account 2 must NOT receive Account 1's storageWarning
    expect(latestZen.storageWarning).toBeNull()
  })
})
