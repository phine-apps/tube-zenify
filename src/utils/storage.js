import { STORAGE_KEYS, SYNC_LIMIT, MAX_CHUNK_SIZE } from './constants.js'

/**
 * Storage management for TubeZenify
 * Separates folder structure (sync) from channel/playlist metadata (local)
 * Scoped by User ID (GAIA ID)
 * Supports data sharding for chrome.storage.sync (8KB per item limit)
 */

const getScopedKey = (userId, key) => `${userId}_${key}`
const isLocalOnlyUser = (userId) =>
  typeof userId === 'string' && userId.startsWith('local_')
const DEFAULT_STRUCTURE = () => ({ root: [], uncategorized: [] })
const MAX_SHARD_CHUNKS = 100
const isValidChunkCount = (chunks) =>
  Number.isInteger(chunks) && chunks > 0 && chunks <= MAX_SHARD_CHUNKS

export const STORAGE_READ_ERROR = Symbol('STORAGE_READ_ERROR')

export function isStorageReadError(value) {
  return Boolean(value && value[STORAGE_READ_ERROR] === true)
}

function createReadErrorStructure(reason) {
  const fallback = DEFAULT_STRUCTURE()
  Object.defineProperty(fallback, STORAGE_READ_ERROR, {
    value: true,
    enumerable: false,
  })
  Object.defineProperty(fallback, 'readErrorReason', {
    value: reason,
    enumerable: false,
  })
  return fallback
}

async function getShardedFoldersFromArea(
  storageArea,
  userId,
  metaKeyName,
  v2KeyName,
  legacyKeyName
) {
  const metaKey = getScopedKey(userId, metaKeyName)
  const metaResult = await storageArea.get(metaKey)
  const meta = metaResult[metaKey]

  if (meta !== undefined && meta !== null) {
    if (!isValidChunkCount(meta.chunks)) {
      console.error('Invalid sharded folders metadata', meta)
      return { found: true, data: createReadErrorStructure('invalid_meta') }
    }

    const chunkKeys = []
    for (let i = 0; i < meta.chunks; i++) {
      chunkKeys.push(getScopedKey(userId, `${v2KeyName}_${i}`))
    }

    const chunksResult = await storageArea.get(chunkKeys)
    const hasMissingChunk = chunkKeys.some(
      (k) => typeof chunksResult[k] !== 'string'
    )
    if (hasMissingChunk) {
      console.error('Incomplete sharded folders replication detected', {
        expectedChunks: meta.chunks,
      })
      return {
        found: true,
        data: createReadErrorStructure('incomplete_chunks'),
      }
    }

    const dataString = chunkKeys.map((k) => chunksResult[k]).join('')

    try {
      const parsed = JSON.parse(dataString)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {
          found: true,
          data: createReadErrorStructure('invalid_payload'),
        }
      }
      return { found: true, data: parsed }
    } catch (e) {
      console.error('Failed to parse sharded folders', e)
      return { found: true, data: createReadErrorStructure('parse_error') }
    }
  }

  const chunkPrefix = getScopedKey(userId, `${v2KeyName}_`)
  const allArea = await storageArea.get(null)
  const hasAllAreaKeys =
    allArea && typeof allArea === 'object' && Object.keys(allArea).length > 0
  if (hasAllAreaKeys) {
    const orphanKey = Object.keys(allArea).find(
      (k) => k.startsWith(chunkPrefix) && typeof allArea[k] === 'string'
    )
    if (orphanKey) {
      console.error('Orphan sharded folder chunk found without metadata', {
        orphanKey,
      })
      return { found: true, data: createReadErrorStructure('missing_meta') }
    }
  } else {
    const firstChunkKey = `${chunkPrefix}0`
    const firstChunkResult = await storageArea.get(firstChunkKey)
    if (typeof firstChunkResult?.[firstChunkKey] === 'string') {
      console.error('Orphan sharded folder chunk found without metadata', {
        firstChunkKey,
      })
      return { found: true, data: createReadErrorStructure('missing_meta') }
    }
  }

  if (legacyKeyName) {
    const legacyKey = getScopedKey(userId, legacyKeyName)
    const legacyResult = await storageArea.get(legacyKey)
    if (legacyResult[legacyKey]) {
      return { found: true, data: legacyResult[legacyKey] }
    }
  }

  return { found: false, data: DEFAULT_STRUCTURE() }
}

async function getShardedFolders(
  userId,
  metaKeyName,
  v2KeyName,
  legacyKeyName
) {
  if (!userId) throw new Error('User ID required for storage access')

  if (isLocalOnlyUser(userId)) {
    const localResult = await getShardedFoldersFromArea(
      chrome.storage.local,
      userId,
      metaKeyName,
      v2KeyName,
      legacyKeyName
    )
    if (localResult.found) return localResult.data

    // Read fallback for legacy local_* data stored in chrome.storage.sync
    const legacySyncResult = await getShardedFoldersFromArea(
      chrome.storage.sync,
      userId,
      metaKeyName,
      v2KeyName,
      legacyKeyName
    )
    return legacySyncResult.data
  }

  const syncResult = await getShardedFoldersFromArea(
    chrome.storage.sync,
    userId,
    metaKeyName,
    v2KeyName,
    legacyKeyName
  )
  return syncResult.data
}

const encoder = new TextEncoder()

/**
 * Splits a string into chunks whose JSON-serialized UTF-8 byte length stays
 * safely below Chrome's 8,192-byte QUOTA_BYTES_PER_ITEM limit without splitting
 * UTF-16 surrogate pairs.
 */
function splitStringByByteLimit(str, maxBytes = MAX_CHUNK_SIZE) {
  if (!str) return ['']
  const chunks = []
  let start = 0
  let currentBytes = 0

  for (let i = 0; i < str.length;) {
    const codePoint = str.codePointAt(i)
    const charLen = codePoint > 0xffff ? 2 : 1
    const ch = str.slice(i, i + charLen)
    // Account for JSON.stringify escaping (quotes/backslashes/control chars)
    const serialized = JSON.stringify(ch)
    const charBytes = encoder.encode(serialized).length - 2

    if (currentBytes + charBytes > maxBytes && i > start) {
      chunks.push(str.slice(start, i))
      start = i
      currentBytes = 0
    }

    currentBytes += charBytes
    i += charLen
  }

  if (start < str.length) {
    chunks.push(str.slice(start))
  }

  return chunks
}

const DEFAULT_KEY_OVERHEAD_BYTES = 48
const META_ENTRY_OVERHEAD_BYTES = 128

function measureSyncStorageObjectBytes(storageObj) {
  let total = 0
  for (const [key, value] of Object.entries(storageObj)) {
    total +=
      encoder.encode(key).length + encoder.encode(JSON.stringify(value)).length
  }
  return total
}

function estimateShardedSyncBytes(data) {
  const dataString = JSON.stringify(data)
  if (typeof dataString !== 'string') return 0
  const chunks = splitStringByByteLimit(dataString, MAX_CHUNK_SIZE)
  let total = META_ENTRY_OVERHEAD_BYTES
  for (const chunk of chunks) {
    total +=
      DEFAULT_KEY_OVERHEAD_BYTES + encoder.encode(JSON.stringify(chunk)).length
  }
  return total
}

async function saveShardedFolders(
  userId,
  folders,
  metaKeyName,
  v2KeyName,
  peerMetaKeyName,
  legacyKeyName
) {
  if (!userId) throw new Error('User ID required for storage access')
  if (!folders || typeof folders !== 'object' || Array.isArray(folders)) {
    throw new Error('Invalid folder structure payload')
  }
  const localOnly = isLocalOnlyUser(userId)
  const storageArea = localOnly ? chrome.storage.local : chrome.storage.sync
  const metaKey = getScopedKey(userId, metaKeyName)

  const dataString = JSON.stringify(folders)
  if (typeof dataString !== 'string') {
    throw new Error('Failed to serialize folder structure')
  }

  // Reserve room for key name + JSON quotes so each item stays well under 8192 bytes
  const chunks = splitStringByByteLimit(dataString, MAX_CHUNK_SIZE)

  const storageObj = {
    [metaKey]: {
      chunks: chunks.length,
      size: 0,
      updatedAt: Date.now(),
    },
  }

  chunks.forEach((chunk, index) => {
    const key = getScopedKey(userId, `${v2KeyName}_${index}`)
    storageObj[key] = chunk
  })

  for (let pass = 0; pass < 3; pass++) {
    const measured = measureSyncStorageObjectBytes(storageObj)
    if (measured === storageObj[metaKey].size) break
    storageObj[metaKey].size = measured
  }
  const size = storageObj[metaKey].size
  const warningThreshold = SYNC_LIMIT * 0.8

  const legacyKey = legacyKeyName ? getScopedKey(userId, legacyKeyName) : null
  const keysToFetch = [metaKey]
  if (peerMetaKeyName) {
    keysToFetch.push(getScopedKey(userId, peerMetaKeyName))
  }
  if (legacyKey) {
    keysToFetch.push(legacyKey)
  }
  const metaResult = await storageArea.get(keysToFetch)
  const oldMeta = metaResult?.[metaKey]
  const peerMeta = peerMetaKeyName
    ? metaResult?.[getScopedKey(userId, peerMetaKeyName)]
    : null
  const peerSize =
    typeof peerMeta?.size === 'number' && Number.isFinite(peerMeta.size)
      ? peerMeta.size
      : 0

  if (!localOnly && size + peerSize > SYNC_LIMIT) {
    throw new Error(
      `Data size (${((size + peerSize) / 1024).toFixed(1)}KB) exceeds sync storage limit (${SYNC_LIMIT / 1024}KB).`
    )
  }

  // Write new chunks + metadata FIRST so a quota/network error never deletes old data
  await storageArea.set(storageObj)

  const keysToRemove = []
  if (
    oldMeta &&
    isValidChunkCount(oldMeta.chunks) &&
    oldMeta.chunks > chunks.length
  ) {
    for (let i = chunks.length; i < oldMeta.chunks; i++) {
      keysToRemove.push(getScopedKey(userId, `${v2KeyName}_${i}`))
    }
  }
  if (legacyKey && metaResult?.[legacyKey] !== undefined) {
    keysToRemove.push(legacyKey)
  }
  if (keysToRemove.length > 0) {
    await storageArea.remove(keysToRemove)
  }

  const totalSize = size + peerSize
  return {
    saved: true,
    size,
    totalSize,
    warning: !localOnly && totalSize > warningThreshold,
  }
}

async function collectAreaKeysToRemove(
  storageArea,
  userId,
  metaKeyName,
  v2KeyName,
  legacyKeyName
) {
  const metaKey = getScopedKey(userId, metaKeyName)
  const chunkPrefix = getScopedKey(userId, `${v2KeyName}_`)
  const metaResult = await storageArea.get(metaKey)
  const meta = metaResult?.[metaKey]

  const keys = new Set([metaKey])
  if (legacyKeyName) {
    keys.add(getScopedKey(userId, legacyKeyName))
  }
  if (meta && isValidChunkCount(meta.chunks)) {
    for (let i = 0; i < meta.chunks; i++) {
      keys.add(`${chunkPrefix}${i}`)
    }
  }

  // Also sweep any orphan shard keys when metadata is missing or corrupted
  try {
    const allArea = await storageArea.get(null)
    if (allArea && typeof allArea === 'object') {
      for (const key of Object.keys(allArea)) {
        if (key.startsWith(chunkPrefix)) {
          keys.add(key)
        }
      }
    }
  } catch (_e) {
    // Ignore if storageArea.get(null) is unavailable
  }

  return Array.from(keys)
}

export const Storage = {
  /**
   * Get channel folder structure (chrome.storage.sync for GAIA users; chrome.storage.local for local_* users)
   * Supports both legacy single-key and sharded storage
   * @param {string} userId
   * @returns {Promise<Object>} Folder structure
   */
  getFolders(userId) {
    return getShardedFolders(
      userId,
      STORAGE_KEYS.FOLDERS_META,
      STORAGE_KEYS.FOLDERS_V2,
      STORAGE_KEYS.FOLDERS
    )
  },

  /**
   * Get playlist folder structure (chrome.storage.sync for GAIA users; chrome.storage.local for local_* users)
   * @param {string} userId
   * @returns {Promise<Object>} Playlist folder structure
   */
  getPlaylistFolders(userId) {
    return getShardedFolders(
      userId,
      STORAGE_KEYS.PLAYLIST_FOLDERS_META,
      STORAGE_KEYS.PLAYLIST_FOLDERS_V2,
      STORAGE_KEYS.PLAYLIST_FOLDERS
    )
  },

  /**
   * Calculate actual sharded chrome.storage.sync byte footprint (including JSON escaping and key overhead)
   * @param {any} data
   * @returns {number} Size in bytes
   */
  calculateSize(data) {
    return estimateShardedSyncBytes(data)
  },

  /**
   * Save channel folder structure with sharding (chrome.storage.sync for GAIA users; chrome.storage.local for local_* users)
   * @param {string} userId
   * @param {Object} folders Folder structure
   * @returns {Promise<{saved: boolean, size: number, totalSize: number, warning: boolean}>}
   */
  saveFolders(userId, folders) {
    return saveShardedFolders(
      userId,
      folders,
      STORAGE_KEYS.FOLDERS_META,
      STORAGE_KEYS.FOLDERS_V2,
      STORAGE_KEYS.PLAYLIST_FOLDERS_META,
      STORAGE_KEYS.FOLDERS
    )
  },

  /**
   * Save playlist folder structure with sharding (chrome.storage.sync for GAIA users; chrome.storage.local for local_* users)
   * @param {string} userId
   * @param {Object} folders Playlist folder structure
   * @returns {Promise<{saved: boolean, size: number, totalSize: number, warning: boolean}>}
   */
  savePlaylistFolders(userId, folders) {
    return saveShardedFolders(
      userId,
      folders,
      STORAGE_KEYS.PLAYLIST_FOLDERS_META,
      STORAGE_KEYS.PLAYLIST_FOLDERS_V2,
      STORAGE_KEYS.FOLDERS_META,
      STORAGE_KEYS.PLAYLIST_FOLDERS
    )
  },

  /**
   * Get channel metadata from local storage
   * @param {string} userId
   * @returns {Promise<Object>} Channel metadata map
   */
  async getChannels(userId) {
    if (!userId) throw new Error('User ID required for storage access')
    const key = getScopedKey(userId, STORAGE_KEYS.CHANNELS)
    const result = await chrome.storage.local.get(key)
    return result[key] || {}
  },

  /**
   * Save channel metadata to local storage
   * @param {string} userId
   * @param {Object} channels Channel metadata map
   */
  async saveChannels(userId, channels) {
    if (!userId) throw new Error('User ID required for storage access')
    const key = getScopedKey(userId, STORAGE_KEYS.CHANNELS)
    await chrome.storage.local.set({ [key]: channels })
  },

  /**
   * Get playlist metadata from local storage
   * @param {string} userId
   * @returns {Promise<Object>} Playlist metadata map
   */
  async getPlaylists(userId) {
    if (!userId) throw new Error('User ID required for storage access')
    const key = getScopedKey(userId, STORAGE_KEYS.PLAYLISTS)
    const result = await chrome.storage.local.get(key)
    return result[key] || {}
  },

  /**
   * Save playlist metadata to local storage
   * @param {string} userId
   * @param {Object} playlists Playlist metadata map
   */
  async savePlaylists(userId, playlists) {
    if (!userId) throw new Error('User ID required for storage access')
    const key = getScopedKey(userId, STORAGE_KEYS.PLAYLISTS)
    await chrome.storage.local.set({ [key]: playlists })
  },

  /**
   * Get active subscriptions feed folder filter ID from local storage
   * @param {string} userId
   * @returns {Promise<string | null>}
   */
  async getFeedFilter(userId) {
    if (!userId) return null
    const key = getScopedKey(userId, STORAGE_KEYS.FEED_FILTER)
    const result = await chrome.storage.local.get(key)
    const val = result?.[key]
    return typeof val === 'string' && val ? val : null
  },

  /**
   * Save active subscriptions feed folder filter ID to local storage
   * @param {string} userId
   * @param {string | null} folderId
   */
  async saveFeedFilter(userId, folderId) {
    if (!userId) return
    const key = getScopedKey(userId, STORAGE_KEYS.FEED_FILTER)
    if (!folderId) {
      await chrome.storage.local.remove(key)
    } else {
      await chrome.storage.local.set({ [key]: folderId })
    }
  },

  /**
   * Clear all data for a user
   * @param {string} userId
   */
  async clearUserData(userId) {
    if (!userId) return

    const [channelSyncKeys, playlistSyncKeys] = await Promise.all([
      collectAreaKeysToRemove(
        chrome.storage.sync,
        userId,
        STORAGE_KEYS.FOLDERS_META,
        STORAGE_KEYS.FOLDERS_V2,
        STORAGE_KEYS.FOLDERS
      ),
      collectAreaKeysToRemove(
        chrome.storage.sync,
        userId,
        STORAGE_KEYS.PLAYLIST_FOLDERS_META,
        STORAGE_KEYS.PLAYLIST_FOLDERS_V2,
        STORAGE_KEYS.PLAYLIST_FOLDERS
      ),
    ])

    const syncKeysToRemove = [...channelSyncKeys, ...playlistSyncKeys]
    const localKeysToRemove = [
      getScopedKey(userId, STORAGE_KEYS.CHANNELS),
      getScopedKey(userId, STORAGE_KEYS.PLAYLISTS),
      getScopedKey(userId, STORAGE_KEYS.FEED_FILTER),
    ]

    if (isLocalOnlyUser(userId)) {
      const [channelLocalKeys, playlistLocalKeys] = await Promise.all([
        collectAreaKeysToRemove(
          chrome.storage.local,
          userId,
          STORAGE_KEYS.FOLDERS_META,
          STORAGE_KEYS.FOLDERS_V2,
          STORAGE_KEYS.FOLDERS
        ),
        collectAreaKeysToRemove(
          chrome.storage.local,
          userId,
          STORAGE_KEYS.PLAYLIST_FOLDERS_META,
          STORAGE_KEYS.PLAYLIST_FOLDERS_V2,
          STORAGE_KEYS.PLAYLIST_FOLDERS
        ),
      ])
      localKeysToRemove.push(...channelLocalKeys, ...playlistLocalKeys)
    }

    await chrome.storage.sync.remove(syncKeysToRemove)
    await chrome.storage.local.remove(localKeysToRemove)
  },
}
