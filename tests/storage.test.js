import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Storage, isStorageReadError } from '../src/utils/storage'
import { STORAGE_KEYS } from '../src/utils/constants'

describe('Storage Utils', () => {
  const userId = 'test_user'

  beforeEach(() => {
    vi.clearAllMocks()
    chrome.storage.sync.get.mockResolvedValue({})
    chrome.storage.local.get.mockResolvedValue({})
  })

  it('getFolders returns default structure when empty', async () => {
    const folders = await Storage.getFolders(userId)
    expect(chrome.storage.sync.get).toHaveBeenCalledWith(
      `${userId}_${STORAGE_KEYS.FOLDERS}`
    )
    expect(folders).toEqual({ root: [], uncategorized: [] })
  })

  it('saveFolders saves data to sync storage with sharding', async () => {
    const data = { root: [{ id: '1' }], uncategorized: [] }
    await Storage.saveFolders(userId, data)

    expect(chrome.storage.sync.set).toHaveBeenCalledWith(
      expect.objectContaining({
        [`${userId}_${STORAGE_KEYS.FOLDERS_META}`]: expect.objectContaining({
          chunks: 1,
          size: expect.any(Number),
        }),
        [`${userId}_${STORAGE_KEYS.FOLDERS_V2}_0`]: JSON.stringify(data),
      })
    )
  })

  it('getChannels returns stored channels', async () => {
    chrome.storage.local.get.mockResolvedValue({
      [`${userId}_${STORAGE_KEYS.CHANNELS}`]: { ch1: { name: 'Test' } },
    })
    const channels = await Storage.getChannels(userId)
    expect(channels).toEqual({ ch1: { name: 'Test' } })
  })

  it('clearUserData removes both storages', async () => {
    await Storage.clearUserData(userId)
    expect(chrome.storage.sync.remove).toHaveBeenCalledWith([
      `${userId}_${STORAGE_KEYS.FOLDERS_META}`,
      `${userId}_${STORAGE_KEYS.FOLDERS}`,
      `${userId}_${STORAGE_KEYS.PLAYLIST_FOLDERS_META}`,
      `${userId}_${STORAGE_KEYS.PLAYLIST_FOLDERS}`,
    ])
    expect(chrome.storage.local.remove).toHaveBeenCalledWith([
      `${userId}_${STORAGE_KEYS.CHANNELS}`,
      `${userId}_${STORAGE_KEYS.PLAYLISTS}`,
      `${userId}_${STORAGE_KEYS.FEED_FILTER}`,
    ])
  })

  it('getFeedFilter and saveFeedFilter store and clear active folder filter', async () => {
    await Storage.saveFeedFilter(userId, 'folder_tech')
    expect(chrome.storage.local.set).toHaveBeenCalledWith({
      [`${userId}_${STORAGE_KEYS.FEED_FILTER}`]: 'folder_tech',
    })

    chrome.storage.local.get.mockResolvedValue({
      [`${userId}_${STORAGE_KEYS.FEED_FILTER}`]: 'folder_tech',
    })
    expect(await Storage.getFeedFilter(userId)).toBe('folder_tech')

    await Storage.saveFeedFilter(userId, null)
    expect(chrome.storage.local.remove).toHaveBeenCalledWith(
      `${userId}_${STORAGE_KEYS.FEED_FILTER}`
    )
  })

  it('getPlaylistFolders and savePlaylistFolders use playlist sync keys', async () => {
    const empty = await Storage.getPlaylistFolders(userId)
    expect(empty).toEqual({ root: [], uncategorized: [] })

    const data = {
      root: [{ id: 'f1', type: 'folder', name: 'Music', children: ['PL1'] }],
      uncategorized: [],
    }
    await Storage.savePlaylistFolders(userId, data)

    expect(chrome.storage.sync.set).toHaveBeenCalledWith(
      expect.objectContaining({
        [`${userId}_${STORAGE_KEYS.PLAYLIST_FOLDERS_META}`]:
          expect.objectContaining({
            chunks: 1,
            size: expect.any(Number),
          }),
        [`${userId}_${STORAGE_KEYS.PLAYLIST_FOLDERS_V2}_0`]:
          JSON.stringify(data),
      })
    )
  })

  it('getPlaylists and savePlaylists use playlist local key', async () => {
    const playlists = { PL1: { id: 'PL1', name: 'My Playlist' } }
    await Storage.savePlaylists(userId, playlists)
    expect(chrome.storage.local.set).toHaveBeenCalledWith({
      [`${userId}_${STORAGE_KEYS.PLAYLISTS}`]: playlists,
    })

    chrome.storage.local.get.mockResolvedValue({
      [`${userId}_${STORAGE_KEYS.PLAYLISTS}`]: playlists,
    })
    const loaded = await Storage.getPlaylists(userId)
    expect(loaded).toEqual(playlists)
  })

  it('shards multibyte UTF-8 folder names safely under 8192 bytes per item', async () => {
    const folders = {
      root: Array.from({ length: 120 }, (_, i) => ({
        id: `f_${i}`,
        type: 'folder',
        name: `日本語フォルダ名_${i}_🎵🎮`,
        children: [`UC_${i}`],
      })),
      uncategorized: [],
    }

    await Storage.saveFolders(userId, folders)
    const savedPayload = chrome.storage.sync.set.mock.calls[0][0]
    const meta = savedPayload[`${userId}_${STORAGE_KEYS.FOLDERS_META}`]
    expect(meta.chunks).toBeGreaterThan(1)

    const encoder = new TextEncoder()
    let reconstructed = ''
    for (let i = 0; i < meta.chunks; i++) {
      const key = `${userId}_${STORAGE_KEYS.FOLDERS_V2}_${i}`
      const chunk = savedPayload[key]
      const itemBytes =
        encoder.encode(key).length +
        encoder.encode(JSON.stringify(chunk)).length
      expect(itemBytes).toBeLessThan(8192)
      reconstructed += chunk
    }
    expect(JSON.parse(reconstructed)).toEqual(folders)
  })

  it('does not remove old chunks if chrome.storage.sync.set fails', async () => {
    chrome.storage.sync.get.mockResolvedValue({
      [`${userId}_${STORAGE_KEYS.FOLDERS_META}`]: { chunks: 5 },
    })
    chrome.storage.sync.set.mockRejectedValueOnce(new Error('QUOTA_BYTES'))

    await expect(
      Storage.saveFolders(userId, { root: [], uncategorized: [] })
    ).rejects.toThrow('QUOTA_BYTES')
    expect(chrome.storage.sync.remove).not.toHaveBeenCalled()
  })

  it('returns a read-error sentinel on incomplete chunks, corrupt JSON, or out-of-bounds meta.chunks', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    // 1. Missing shard (partial Chrome Sync replication)
    chrome.storage.sync.get
      .mockResolvedValueOnce({
        [`${userId}_${STORAGE_KEYS.FOLDERS_META}`]: { chunks: 2 },
      })
      .mockResolvedValueOnce({
        [`${userId}_${STORAGE_KEYS.FOLDERS_V2}_0`]: '{"root":[',
      })
    const incomplete = await Storage.getFolders(userId)
    expect(isStorageReadError(incomplete)).toBe(true)
    expect(incomplete).toEqual({ root: [], uncategorized: [] })

    // 2. Corrupt JSON across shards
    chrome.storage.sync.get
      .mockResolvedValueOnce({
        [`${userId}_${STORAGE_KEYS.FOLDERS_META}`]: { chunks: 1 },
      })
      .mockResolvedValueOnce({
        [`${userId}_${STORAGE_KEYS.FOLDERS_V2}_0`]: '{broken json',
      })
    const corrupt = await Storage.getFolders(userId)
    expect(isStorageReadError(corrupt)).toBe(true)

    // 3. Out-of-bounds meta.chunks (> 100)
    chrome.storage.sync.get.mockResolvedValueOnce({
      [`${userId}_${STORAGE_KEYS.FOLDERS_META}`]: { chunks: 999 },
    })
    const invalidMeta = await Storage.getFolders(userId)
    expect(isStorageReadError(invalidMeta)).toBe(true)

    errSpy.mockRestore()
  })

  it('rejects undefined or array payloads in saveFolders without writing to sync storage', async () => {
    await expect(Storage.saveFolders(userId, undefined)).rejects.toThrow()
    await expect(Storage.saveFolders(userId, [])).rejects.toThrow()
    expect(chrome.storage.sync.set).not.toHaveBeenCalled()
  })

  it('returns a read-error sentinel when shard 0 exists without metadata (out-of-order Chrome Sync replication)', async () => {
    chrome.storage.sync.get.mockImplementation(async (keys) => {
      const keyList = Array.isArray(keys) ? keys : [keys]
      const res = {}
      for (const k of keyList) {
        if (k === `${userId}_${STORAGE_KEYS.FOLDERS_V2}_0`) {
          res[k] = '{"root":[{"id":"f_cloud","type":"folder","name":"Intact"'
        }
      }
      return res
    })

    const result = await Storage.getFolders(userId)
    expect(isStorageReadError(result)).toBe(true)
  })

  it('preserves UTF-16 surrogate pairs across shard boundaries without producing lone surrogates', async () => {
    const folders = {
      root: Array.from({ length: 160 }, (_, i) => ({
        id: `f_emoji_${i}`,
        type: 'folder',
        name: `🚀🎬🎵🔥_${i}_` + '😀'.repeat(20),
        children: [`UC_${i}`],
      })),
      uncategorized: [],
    }

    await Storage.saveFolders(userId, folders)
    const savedPayload = chrome.storage.sync.set.mock.calls[0][0]
    const meta = savedPayload[`${userId}_${STORAGE_KEYS.FOLDERS_META}`]
    expect(meta.chunks).toBeGreaterThan(1)

    for (let i = 0; i < meta.chunks; i++) {
      const chunk = savedPayload[`${userId}_${STORAGE_KEYS.FOLDERS_V2}_${i}`]
      expect(chunk.isWellFormed()).toBe(true)
    }
  })

  it('returns a read-error sentinel when an orphan shard _1 exists without metadata or shard _0', async () => {
    chrome.storage.sync.get.mockImplementation(async (keys) => {
      if (keys === null) {
        return {
          [`${userId}_${STORAGE_KEYS.FOLDERS_V2}_1`]: ',"uncategorized":[]}',
        }
      }
      return {}
    })

    const result = await Storage.getFolders(userId)
    expect(isStorageReadError(result)).toBe(true)
  })

  it('accounts for double-JSON-escaped sharded size and rejects combined peer overflow before writing', async () => {
    // 1,900 channel objects: raw JSON is ~96KB (< 102,400), but double-escaped sharded sync bytes exceed 102,400
    const largeFolders = {
      root: [
        {
          id: 'f_big',
          type: 'folder',
          name: 'Large',
          children: Array.from({ length: 1900 }, (_, i) => ({
            id: `UC_${String(i).padStart(20, '0')}`,
            type: 'channel',
          })),
        },
      ],
      uncategorized: [],
    }
    const rawSize = new TextEncoder().encode(
      JSON.stringify(largeFolders)
    ).length
    const shardedSize = Storage.calculateSize(largeFolders)
    expect(rawSize).toBeLessThan(102400)
    expect(shardedSize).toBeGreaterThan(102400)

    await expect(Storage.saveFolders(userId, largeFolders)).rejects.toThrow(
      /exceeds sync storage limit/
    )
    expect(chrome.storage.sync.set).not.toHaveBeenCalled()

    // Combined peer structure overflow (e.g. ~56KB channels + existing 60KB playlists > 102,400)
    const mediumFolders = {
      root: [
        {
          id: 'f_med',
          type: 'folder',
          name: 'Medium',
          children: Array.from({ length: 1000 }, (_, i) => ({
            id: `UC_${String(i).padStart(20, '0')}`,
            type: 'channel',
          })),
        },
      ],
      uncategorized: [],
    }
    chrome.storage.sync.get.mockResolvedValue({
      [`${userId}_${STORAGE_KEYS.PLAYLIST_FOLDERS_META}`]: {
        chunks: 8,
        size: 60000,
      },
    })

    await expect(Storage.saveFolders(userId, mediumFolders)).rejects.toThrow(
      /exceeds sync storage limit/
    )
    expect(chrome.storage.sync.set).not.toHaveBeenCalled()
  })

  it('removes legacy unsharded folder keys after sharded v2 write succeeds', async () => {
    chrome.storage.sync.get.mockResolvedValueOnce({
      [`${userId}_${STORAGE_KEYS.FOLDERS}`]: { root: [], uncategorized: [] },
    })
    await Storage.saveFolders(userId, { root: [], uncategorized: [] })
    expect(chrome.storage.sync.remove).toHaveBeenCalledWith(
      expect.arrayContaining([`${userId}_${STORAGE_KEYS.FOLDERS}`])
    )

    chrome.storage.sync.remove.mockClear()
    chrome.storage.sync.get.mockResolvedValueOnce({
      [`${userId}_${STORAGE_KEYS.PLAYLIST_FOLDERS}`]: {
        root: [],
        uncategorized: [],
      },
    })
    await Storage.savePlaylistFolders(userId, { root: [], uncategorized: [] })
    expect(chrome.storage.sync.remove).toHaveBeenCalledWith(
      expect.arrayContaining([`${userId}_${STORAGE_KEYS.PLAYLIST_FOLDERS}`])
    )
  })

  it('records exact serialized UTF-8 byte size in meta.size and skips redundant first-chunk read when sync is populated', async () => {
    const folders = {
      root: [
        { id: 'f1', type: 'folder', name: '日本語テスト', children: ['UC_1'] },
      ],
      uncategorized: [],
    }
    const result = await Storage.saveFolders(userId, folders)
    const savedPayload = chrome.storage.sync.set.mock.calls[0][0]
    const metaKey = `${userId}_${STORAGE_KEYS.FOLDERS_META}`

    const encoder = new TextEncoder()
    let exactBytes = 0
    for (const [k, v] of Object.entries(savedPayload)) {
      exactBytes +=
        encoder.encode(k).length + encoder.encode(JSON.stringify(v)).length
    }
    expect(savedPayload[metaKey].size).toBe(exactBytes)
    expect(result.size).toBe(exactBytes)

    chrome.storage.sync.get.mockReset()
    chrome.storage.sync.get.mockImplementation(async (keys) => {
      if (keys === null) {
        return { other_user_zen_folders_meta: { chunks: 1, size: 50 } }
      }
      return {}
    })
    const loaded = await Storage.getFolders(userId)
    expect(loaded).toEqual({ root: [], uncategorized: [] })
    expect(chrome.storage.sync.get).not.toHaveBeenCalledWith(
      `${userId}_${STORAGE_KEYS.FOLDERS_V2}_0`
    )
  })

  it('stores and reads local_* user folders in chrome.storage.local without touching chrome.storage.sync', async () => {
    const localUser = 'local_abc123'
    const data = {
      root: [{ id: 'f_loc', type: 'folder', name: 'Offline', children: [] }],
      uncategorized: [],
    }
    const localStore = {}
    chrome.storage.local.set.mockImplementation(async (obj) => {
      Object.assign(localStore, obj)
    })
    chrome.storage.local.get.mockImplementation(async (keys) => {
      if (keys === null) return { ...localStore }
      const keyList = Array.isArray(keys) ? keys : [keys]
      const res = {}
      for (const k of keyList) {
        if (k in localStore) res[k] = localStore[k]
      }
      return res
    })

    const saveRes = await Storage.saveFolders(localUser, data)
    expect(saveRes.saved).toBe(true)
    expect(saveRes.warning).toBe(false)
    expect(chrome.storage.local.set).toHaveBeenCalled()
    expect(chrome.storage.sync.set).not.toHaveBeenCalled()

    const loaded = await Storage.getFolders(localUser)
    expect(loaded).toEqual(data)
    expect(chrome.storage.sync.get).not.toHaveBeenCalled()
  })

  it('falls back to chrome.storage.sync for legacy local_* data and clears both areas in clearUserData', async () => {
    const localUser = 'local_legacy_1'
    const legacyData = {
      root: [
        { id: 'f_leg', type: 'folder', name: 'Legacy Sync', children: [] },
      ],
      uncategorized: [],
    }
    const metaKey = `${localUser}_${STORAGE_KEYS.FOLDERS_META}`
    const chunk0Key = `${localUser}_${STORAGE_KEYS.FOLDERS_V2}_0`
    chrome.storage.sync.get.mockImplementation(async (keys) => {
      const keyList = Array.isArray(keys) ? keys : [keys]
      const res = {}
      if (keyList.includes(metaKey)) res[metaKey] = { chunks: 1, size: 100 }
      if (keyList.includes(chunk0Key))
        res[chunk0Key] = JSON.stringify(legacyData)
      return res
    })

    const loaded = await Storage.getFolders(localUser)
    expect(loaded).toEqual(legacyData)

    await Storage.clearUserData(localUser)
    expect(chrome.storage.sync.remove).toHaveBeenCalledWith(
      expect.arrayContaining([metaKey, chunk0Key])
    )
    expect(chrome.storage.local.remove).toHaveBeenCalledWith(
      expect.arrayContaining([
        metaKey,
        `${localUser}_${STORAGE_KEYS.CHANNELS}`,
        `${localUser}_${STORAGE_KEYS.PLAYLISTS}`,
        `${localUser}_${STORAGE_KEYS.FEED_FILTER}`,
      ])
    )
  })

  it('sweeps orphan shard keys in clearUserData even when metadata is missing', async () => {
    const orphan0 = `${userId}_${STORAGE_KEYS.FOLDERS_V2}_0`
    const orphan1 = `${userId}_${STORAGE_KEYS.FOLDERS_V2}_1`
    const otherUserShard = `other_user_${STORAGE_KEYS.FOLDERS_V2}_0`

    chrome.storage.sync.get.mockImplementation(async (keys) => {
      if (keys === null) {
        return {
          [orphan0]: '{"root":',
          [orphan1]: '[]}',
          [otherUserShard]: '{"root":[]}',
        }
      }
      return {}
    })

    await Storage.clearUserData(userId)

    expect(chrome.storage.sync.remove).toHaveBeenCalledWith(
      expect.arrayContaining([orphan0, orphan1])
    )
    const removedKeys = chrome.storage.sync.remove.mock.calls[0][0]
    expect(removedKeys).not.toContain(otherUserShard)
  })
})
