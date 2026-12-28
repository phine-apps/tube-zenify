import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { Storage, isStorageReadError } from '../../utils/storage'
import { STORAGE_KEYS, SYNC_LIMIT } from '../../utils/constants'
import { ZenContext } from './zenContextValue'
import {
  useFolderStructure,
  validateFolderStructure,
} from '../hooks/useFolderStructure'
import { filterAndSortTree, flattenFolders } from '../utils/treeFilter'

const EMPTY_STRUCTURE = () => ({ root: [], uncategorized: [] })

function safeSendRuntimeMessage(payload) {
  try {
    const maybePromise = chrome.runtime.sendMessage(payload)
    if (maybePromise && typeof maybePromise.catch === 'function') {
      maybePromise.catch(() => {})
    }
  } catch (_e) {
    // Ignore runtime messaging errors
  }
}

function folderContainsId(nodes, folderId, targetId) {
  if (!folderId || !targetId) return false
  if (folderId === targetId) return true

  const findFolder = (list) => {
    for (const node of list || []) {
      if (node && typeof node === 'object' && node.type === 'folder') {
        if (node.id === folderId) return node
        const found = findFolder(node.children)
        if (found) return found
      }
    }
    return null
  }

  const hasDescendant = (list) => {
    for (const node of list || []) {
      if (node && typeof node === 'object' && node.type === 'folder') {
        if (node.id === targetId) return true
        if (hasDescendant(node.children)) return true
      }
    }
    return false
  }

  const folder = findFolder(nodes)
  return folder ? hasDescendant(folder.children) : false
}

function appendMissingItemsToUncategorized(structure, itemsMap, itemType) {
  const baseRoot = Array.isArray(structure?.root) ? structure.root : []
  const baseUncat = Array.isArray(structure?.uncategorized)
    ? structure.uncategorized
    : []
  const itemKeys = Object.keys(itemsMap || {})
  if (itemKeys.length === 0) {
    return { root: baseRoot, uncategorized: baseUncat }
  }

  const existingIds = new Set()
  const traverse = (nodes) => {
    if (!Array.isArray(nodes)) return
    for (const node of nodes) {
      if (typeof node === 'string') {
        existingIds.add(node)
      } else if (node && typeof node === 'object') {
        if (node.type === 'folder') {
          traverse(node.children)
        } else if (node.id) {
          existingIds.add(node.id)
        }
      }
    }
  }
  traverse(baseRoot)
  traverse(baseUncat)

  const missing = []
  for (const id of itemKeys) {
    if (!existingIds.has(id)) {
      missing.push({ id, type: itemType })
    }
  }

  if (missing.length === 0) {
    return { root: baseRoot, uncategorized: baseUncat }
  }
  return {
    root: baseRoot,
    uncategorized: [...baseUncat, ...missing],
  }
}

const getFallbackUserId = () => {
  const storedId = localStorage.getItem('tubezenify_local_user_id')
  if (storedId) {
    return storedId
  }
  const newId = `local_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`
  localStorage.setItem('tubezenify_local_user_id', newId)
  return newId
}

const getInitialActiveTab = () => {
  const saved = localStorage.getItem('tubezenify_active_tab')
  return saved === 'playlists' ? 'playlists' : 'channels'
}

const getInitialSortBy = () => {
  const saved = localStorage.getItem('tubezenify_sort_by')
  return saved === 'name' || saved === 'status' ? saved : 'manual'
}

const getInitialOpenChannelTab = () => {
  const saved = localStorage.getItem('tubezenify_open_channel_tab')
  return saved === 'videos' ? 'videos' : 'home'
}

export const ZenProvider = ({ children }) => {
  const [activeTab, setActiveTabState] = useState(getInitialActiveTab)
  const [sortBy, setSortByState] = useState(getInitialSortBy)
  const [openChannelTab, setOpenChannelTabState] = useState(
    getInitialOpenChannelTab
  )
  const [statusFilter, setStatusFilter] = useState('all')

  const [channels, setChannels] = useState({})
  const [playlists, setPlaylists] = useState({})
  const [channelStructure, setChannelStructure] = useState(EMPTY_STRUCTURE)
  const [playlistStructure, setPlaylistStructure] = useState(EMPTY_STRUCTURE)

  const [userId, setUserId] = useState(null)
  const [loadedUserId, setLoadedUserId] = useState(null)
  const [errorMsg, setErrorMsg] = useState(
    () => chrome.i18n.getMessage('statusOpeningYouTube') || ''
  )
  const [searchTerm, setSearchTerm] = useState('')
  const [storageWarning, setStorageWarning] = useState(null)
  const [selectedFolderId, setSelectedFolderId] = useState(null)
  const [activeFeedFolderId, setActiveFeedFolderId] = useState(null)
  const [isConnecting, setIsConnecting] = useState(true)
  const [isMigrating, setIsMigrating] = useState(false)
  const [isLoginRequired, setIsLoginRequired] = useState(false)
  const [autoSavePaused, setAutoSavePaused] = useState({
    channels: false,
    playlists: false,
  })
  const [reloadNonce, setReloadNonce] = useState(0)

  const isLoaded = Boolean(userId && loadedUserId === userId)
  const userIdRef = useRef(userId)
  useEffect(() => {
    userIdRef.current = userId
  }, [userId])

  const isCloudSyncActive = useMemo(() => {
    return userId && !userId.startsWith('local_')
  }, [userId])

  const setActiveTab = useCallback((tab) => {
    const next = tab === 'playlists' ? 'playlists' : 'channels'
    setActiveTabState(next)
    setSelectedFolderId(null)
    if (next === 'playlists') {
      setStatusFilter('all')
    }
    localStorage.setItem('tubezenify_active_tab', next)
  }, [])

  const setSortBy = useCallback((nextSort) => {
    const valid =
      nextSort === 'name' || nextSort === 'status' ? nextSort : 'manual'
    setSortByState(valid)
    localStorage.setItem('tubezenify_sort_by', valid)
  }, [])

  const setOpenChannelTab = useCallback((mode) => {
    const next = mode === 'videos' ? 'videos' : 'home'
    setOpenChannelTabState(next)
    localStorage.setItem('tubezenify_open_channel_tab', next)
  }, [])

  const channelActions = useFolderStructure(
    channels,
    setChannelStructure,
    channelStructure,
    activeTab === 'channels' ? selectedFolderId : null,
    'channel',
    { isLoaded, isMigrating }
  )

  const playlistActions = useFolderStructure(
    playlists,
    setPlaylistStructure,
    playlistStructure,
    activeTab === 'playlists' ? selectedFolderId : null,
    'playlist',
    { isLoaded, isMigrating }
  )

  const activeStructure =
    activeTab === 'channels' ? channelStructure : playlistStructure
  const activeActions =
    activeTab === 'channels' ? channelActions : playlistActions
  const activeItems = activeTab === 'channels' ? channels : playlists

  // Initialize user ID on mount with retry logic
  useEffect(() => {
    let cancelled = false
    let retryTimer = null
    let retryCount = 0
    const maxRetries = 5

    const initializeUserId = async () => {
      if (cancelled) return
      try {
        const tabs = await chrome.tabs.query({
          url: '*://*.youtube.com/*',
        })
        if (cancelled) return

        if (tabs.length > 0) {
          const orderedTabs = [...tabs].sort((a, b) => {
            if (Boolean(a.active) !== Boolean(b.active)) {
              return a.active ? -1 : 1
            }
            const aWatch = a.url?.includes('/watch') ? 1 : 0
            const bWatch = b.url?.includes('/watch') ? 1 : 0
            return aWatch - bWatch
          })

          const tryTab = (index) => {
            if (cancelled) return
            if (index >= orderedTabs.length) {
              if (retryCount < maxRetries) {
                retryCount++
                retryTimer = setTimeout(initializeUserId, 1500)
                return
              }
              setUserId(getFallbackUserId())
              return
            }

            chrome.tabs.sendMessage(
              orderedTabs[index].id,
              { action: 'GET_GAIA_ID' },
              (response) => {
                if (cancelled) return
                if (chrome.runtime.lastError || !response || !response.gaiaId) {
                  tryTab(index + 1)
                  return
                }
                setUserId(response.gaiaId)
              }
            )
          }

          tryTab(0)
        } else {
          setUserId(getFallbackUserId())
        }
      } catch (e) {
        if (cancelled) return
        console.error('Failed to initialize user ID', e)
        setUserId(getFallbackUserId())
      }
    }
    initializeUserId()

    return () => {
      cancelled = true
      if (retryTimer) clearTimeout(retryTimer)
    }
  }, [])

  // Sequentially migrate (if needed) and load folder structures + cached metadata
  useEffect(() => {
    if (!userId) return
    let cancelled = false

    const migrateAndLoad = async () => {
      try {
        setIsMigrating(false)
        // 1. Migrate from local fallback to GAIA account before loading
        if (!userId.startsWith('local_')) {
          const localId = localStorage.getItem('tubezenify_local_user_id')
          if (localId && localId !== 'null') {
            const [
              localData,
              localChannels,
              localPlaylistData,
              localPlaylists,
              existingGaiaData,
              existingGaiaPlaylists,
            ] = await Promise.all([
              Storage.getFolders(localId),
              Storage.getChannels(localId),
              Storage.getPlaylistFolders(localId),
              Storage.getPlaylists(localId),
              Storage.getFolders(userId),
              Storage.getPlaylistFolders(userId),
            ])
            if (cancelled) return

            const gaiaChannelsReadError = isStorageReadError(existingGaiaData)
            const gaiaPlaylistsReadError = isStorageReadError(
              existingGaiaPlaylists
            )

            const hasLocalChannels =
              !isStorageReadError(localData) &&
              localData &&
              (localData.root?.length > 0 ||
                localData.uncategorized?.length > 0)
            const hasGaiaChannels =
              gaiaChannelsReadError ||
              (existingGaiaData &&
                (existingGaiaData.root?.length > 0 ||
                  existingGaiaData.uncategorized?.length > 0))

            const hasLocalPlaylists =
              !isStorageReadError(localPlaylistData) &&
              localPlaylistData &&
              (localPlaylistData.root?.length > 0 ||
                localPlaylistData.uncategorized?.length > 0)
            const hasGaiaPlaylists =
              gaiaPlaylistsReadError ||
              (existingGaiaPlaylists &&
                (existingGaiaPlaylists.root?.length > 0 ||
                  existingGaiaPlaylists.uncategorized?.length > 0))

            const shouldMigrateChannels = hasLocalChannels && !hasGaiaChannels
            const shouldMigratePlaylists =
              hasLocalPlaylists && !hasGaiaPlaylists
            const hasPendingBlockedMigration =
              (hasLocalChannels && gaiaChannelsReadError) ||
              (hasLocalPlaylists && gaiaPlaylistsReadError)

            if (shouldMigrateChannels || shouldMigratePlaylists) {
              setIsMigrating(true)
              try {
                if (shouldMigrateChannels) {
                  await Storage.saveFolders(userId, localData)
                  await Storage.saveChannels(userId, localChannels)
                }
                if (cancelled) return
                if (shouldMigratePlaylists) {
                  await Storage.savePlaylistFolders(userId, localPlaylistData)
                  await Storage.savePlaylists(userId, localPlaylists)
                }
                if (cancelled) return
                if (!hasPendingBlockedMigration) {
                  try {
                    await Storage.clearUserData(localId)
                  } catch (cleanupErr) {
                    console.warn(
                      'Failed to clear migrated local user data',
                      cleanupErr
                    )
                  }
                  localStorage.removeItem('tubezenify_local_user_id')
                }
              } finally {
                if (!cancelled) setIsMigrating(false)
              }
            }
          }
        }

        if (cancelled) return

        // 2. Load folder structures and cached metadata
        const [
          savedChannelsStruct,
          savedPlaylistsStruct,
          cachedChannels,
          cachedPlaylists,
          savedFeedFilter,
        ] = await Promise.all([
          Storage.getFolders(userId),
          Storage.getPlaylistFolders(userId),
          Storage.getChannels(userId),
          Storage.getPlaylists(userId),
          Storage.getFeedFilter(userId),
        ])
        if (cancelled) return

        const channelReadError = isStorageReadError(savedChannelsStruct)
        const playlistReadError = isStorageReadError(savedPlaylistsStruct)

        setAutoSavePaused({
          channels: channelReadError,
          playlists: playlistReadError,
        })

        if (!channelReadError) {
          const loadedChannels = savedChannelsStruct || EMPTY_STRUCTURE()
          lastSavedChannelsJsonRef.current = JSON.stringify(loadedChannels)
          setChannelStructure(loadedChannels)
        }
        if (!playlistReadError) {
          const loadedPlaylists = savedPlaylistsStruct || EMPTY_STRUCTURE()
          lastSavedPlaylistsJsonRef.current = JSON.stringify(loadedPlaylists)
          setPlaylistStructure(loadedPlaylists)
        }

        if (channelReadError || playlistReadError) {
          setStorageWarning({
            error: true,
            message:
              chrome.i18n.getMessage('errorLoadFolders') ||
              'Failed to load synced folders (partial sync). Auto-save is paused to protect your cloud data.',
          })
        } else {
          setStorageWarning((prev) => (prev?.error ? null : prev))
        }
        let hasSubscriptionsTab = false
        try {
          const subTabs = await chrome.tabs?.query?.({
            url: '*://*.youtube.com/feed/subscriptions*',
          })
          hasSubscriptionsTab = Array.isArray(subTabs) && subTabs.length > 0
        } catch (_e) {
          hasSubscriptionsTab = false
        }
        if (hasSubscriptionsTab) {
          setActiveFeedFolderId(savedFeedFilter || null)
        } else {
          setActiveFeedFolderId(null)
          if (savedFeedFilter) {
            Storage.saveFeedFilter(userId, null).catch(() => {})
          }
        }

        try {
          const p = chrome.storage.local.set({ zen_last_user_id: userId })
          if (p && typeof p.catch === 'function') p.catch(() => {})
        } catch (_e) {
          // Ignore storage error
        }

        if (cachedChannels && Object.keys(cachedChannels).length > 0) {
          setChannels((prev) =>
            Object.keys(prev).length > 0 ? prev : cachedChannels
          )
        }
        if (cachedPlaylists && Object.keys(cachedPlaylists).length > 0) {
          setPlaylists((prev) =>
            Object.keys(prev).length > 0 ? prev : cachedPlaylists
          )
        }
        setLoadedUserId(userId)
      } catch (e) {
        if (cancelled) return
        console.error('Failed to migrate/load folders', e)
        setIsMigrating(false)
        setAutoSavePaused({ channels: true, playlists: true })
        const loadErrMsg =
          chrome.i18n.getMessage('errorLoadFoldersGeneric') ||
          chrome.i18n.getMessage('errorLoadFolders') ||
          'Failed to load folders. Auto-save is paused to protect your data.'
        setErrorMsg(loadErrMsg)
        setStorageWarning({
          error: true,
          message: loadErrMsg,
        })
        setLoadedUserId(userId)
      }
    }

    migrateAndLoad()

    return () => {
      cancelled = true
      setIsMigrating(false)
    }
  }, [userId, reloadNonce])

  const isAnyAutoSavePaused =
    autoSavePaused.channels || autoSavePaused.playlists

  const updateStorageWarningFromTotal = useCallback(
    (totalSize) => {
      if (isAnyAutoSavePaused) return
      if (!isCloudSyncActive) {
        setStorageWarning(null)
        return
      }
      if (totalSize > SYNC_LIMIT * 0.8) {
        setStorageWarning({
          error: false,
          percentage: Math.round((totalSize / SYNC_LIMIT) * 100),
          size: totalSize,
          limit: SYNC_LIMIT,
        })
      } else {
        setStorageWarning(null)
      }
    },
    [isAnyAutoSavePaused, isCloudSyncActive]
  )

  const lastSizesRef = useRef({ ch: 0, pl: 0 })
  const lastSavedChannelsJsonRef = useRef(null)
  const lastSavedPlaylistsJsonRef = useRef(null)

  // Auto-save channel folder structure (only when actually changed)
  useEffect(() => {
    if (!isLoaded || !userId || isMigrating || autoSavePaused.channels) return
    const serialized = JSON.stringify(channelStructure)
    if (serialized === lastSavedChannelsJsonRef.current) return

    let cancelled = false
    const save = async () => {
      try {
        const result = await Storage.saveFolders(userId, channelStructure)
        if (cancelled) return
        lastSavedChannelsJsonRef.current = serialized
        const totalSize =
          typeof result?.totalSize === 'number'
            ? result.totalSize
            : (result?.size || 0) + lastSizesRef.current.pl
        lastSizesRef.current.ch = result?.size || 0
        updateStorageWarningFromTotal(totalSize)
      } catch (e) {
        if (cancelled) return
        console.error('Failed to save folders', e)
        setStorageWarning({
          error: true,
          message: e.message,
        })
      }
    }

    const timer = setTimeout(save, 500)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [
    channelStructure,
    userId,
    isLoaded,
    isMigrating,
    autoSavePaused.channels,
    updateStorageWarningFromTotal,
  ])

  // Auto-save playlist folder structure (only when actually changed)
  useEffect(() => {
    if (!isLoaded || !userId || isMigrating || autoSavePaused.playlists) return
    const serialized = JSON.stringify(playlistStructure)
    if (serialized === lastSavedPlaylistsJsonRef.current) return

    let cancelled = false
    const save = async () => {
      try {
        const result = await Storage.savePlaylistFolders(
          userId,
          playlistStructure
        )
        if (cancelled) return
        lastSavedPlaylistsJsonRef.current = serialized
        const totalSize =
          typeof result?.totalSize === 'number'
            ? result.totalSize
            : lastSizesRef.current.ch + (result?.size || 0)
        lastSizesRef.current.pl = result?.size || 0
        updateStorageWarningFromTotal(totalSize)
      } catch (e) {
        if (cancelled) return
        console.error('Failed to save playlist folders', e)
        setStorageWarning({
          error: true,
          message: e.message,
        })
      }
    }

    const timer = setTimeout(save, 500)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [
    playlistStructure,
    userId,
    isLoaded,
    isMigrating,
    autoSavePaused.playlists,
    updateStorageWarningFromTotal,
  ])

  // Auto-save channels metadata (local storage)
  useEffect(() => {
    if (
      !isLoaded ||
      !userId ||
      isMigrating ||
      Object.keys(channels).length === 0
    )
      return
    Storage.saveChannels(userId, channels).catch((e) =>
      console.error('Failed to save channels', e)
    )
  }, [channels, userId, isLoaded, isMigrating])

  // Auto-save playlists metadata (local storage)
  useEffect(() => {
    if (
      !isLoaded ||
      !userId ||
      isMigrating ||
      Object.keys(playlists).length === 0
    )
      return
    Storage.savePlaylists(userId, playlists).catch((e) =>
      console.error('Failed to save playlists', e)
    )
  }, [playlists, userId, isLoaded, isMigrating])

  // Communication with content script / background
  useEffect(() => {
    const handleMessage = (request, _sender, _sendResponse) => {
      const maybeSwitchUserId = (gaiaId) => {
        if (!gaiaId) return false
        const prev = userIdRef.current
        if (!prev || prev !== gaiaId) {
          const switched = Boolean(prev && prev !== gaiaId)
          userIdRef.current = gaiaId
          setUserId(gaiaId)
          if (switched) {
            lastSizesRef.current = { ch: 0, pl: 0 }
            lastSavedChannelsJsonRef.current = null
            lastSavedPlaylistsJsonRef.current = null
            setLoadedUserId(null)
            setChannelStructure(EMPTY_STRUCTURE())
            setPlaylistStructure(EMPTY_STRUCTURE())
            setActiveFeedFolderId(null)
            setSelectedFolderId(null)
            setAutoSavePaused({ channels: false, playlists: false })
            setStorageWarning(null)
          }
          return switched
        }
        return false
      }

      const isStaleCacheForOtherAccount = (source, gaiaId) => {
        if (source !== 'internal_cache') return false
        const current = userIdRef.current
        if (!current) return true
        return (
          Boolean(gaiaId) && !current.startsWith('local_') && current !== gaiaId
        )
      }

      if (request.action === 'CHANNELS_UPDATED') {
        if (isStaleCacheForOtherAccount(request.source, request.gaiaId)) {
          return
        }
        const discovered = request.channels || {}
        const accountSwitched = maybeSwitchUserId(request.gaiaId)
        if (accountSwitched) {
          setPlaylists({})
        }
        setChannels((prev) => {
          if (accountSwitched || Object.keys(prev).length === 0) {
            return discovered
          }
          // Protect against partial DOM scrape overwriting a full feed fetch
          const prevCount = Object.keys(prev).length
          const nextCount = Object.keys(discovered).length
          if (nextCount < prevCount * 0.5) {
            return { ...prev, ...discovered }
          }
          return discovered
        })
        setIsConnecting(false)
        setErrorMsg('')
        setIsLoginRequired(false)
      } else if (request.action === 'PLAYLISTS_UPDATED') {
        if (isStaleCacheForOtherAccount(request.source, request.gaiaId)) {
          return
        }
        const discovered = request.playlists || {}
        const accountSwitched = maybeSwitchUserId(request.gaiaId)
        if (accountSwitched) {
          setChannels({})
        }
        if (request.isComplete && Object.keys(discovered).length === 0) {
          setPlaylists({})
          const uid = request.gaiaId || userIdRef.current
          if (uid) {
            Storage.savePlaylists(uid, {}).catch(() => {})
          }
        } else {
          setPlaylists((prev) => {
            if (
              accountSwitched ||
              request.isComplete ||
              Object.keys(prev).length === 0
            ) {
              return discovered
            }
            const prevCount = Object.keys(prev).length
            const nextCount = Object.keys(discovered).length
            if (nextCount < prevCount * 0.5) {
              return { ...prev, ...discovered }
            }
            return discovered
          })
        }
      } else if (request.action === 'CONNECTION_ERROR') {
        setErrorMsg(
          request.error || chrome.i18n.getMessage('statusConnectionFailed')
        )
        setIsConnecting(false)
        if (request.isLoginRequired) {
          setIsLoginRequired(true)
        }
      } else if (request.action === 'SET_CONNECTING') {
        setIsConnecting(true)
        setErrorMsg(chrome.i18n.getMessage('statusOpeningYouTube'))
      }
    }

    chrome.runtime.onMessage.addListener(handleMessage)
    return () => chrome.runtime.onMessage.removeListener(handleMessage)
  }, [])

  const retryStorageLoad = useCallback(() => {
    setReloadNonce((n) => n + 1)
  }, [])

  const retryConnection = useCallback(() => {
    setIsConnecting(true)
    setErrorMsg(chrome.i18n.getMessage('statusOpeningYouTube'))
    setReloadNonce((n) => n + 1)
    safeSendRuntimeMessage({ action: 'START_SCRAPE' })
  }, [])

  useEffect(() => {
    safeSendRuntimeMessage({ action: 'START_SCRAPE' })
  }, [])

  // Prevent infinite connecting spinner if YouTube tab is closed or fails to respond
  useEffect(() => {
    if (!isConnecting) return
    const timer = setTimeout(() => {
      setIsConnecting(false)
      setErrorMsg(
        chrome.i18n.getMessage('statusConnectionFailedDetail') ||
          chrome.i18n.getMessage('statusConnectionFailed') ||
          'Connection failed. Please check if YouTube is open.'
      )
    }, 15000)
    return () => clearTimeout(timer)
  }, [isConnecting])

  // Keep activeFeedFolderId synced when user clicks filter chips directly on YouTube
  useEffect(() => {
    if (!userId || !chrome?.storage?.onChanged?.addListener) return
    const feedFilterKey = `${userId}_${STORAGE_KEYS.FEED_FILTER}`
    const handleStorageChange = (changes, areaName) => {
      if (areaName !== 'local') return
      if (Object.prototype.hasOwnProperty.call(changes, feedFilterKey)) {
        const nextVal = changes[feedFilterKey]?.newValue
        setActiveFeedFolderId(
          typeof nextVal === 'string' && nextVal ? nextVal : null
        )
      }
    }
    chrome.storage.onChanged.addListener(handleStorageChange)

    const clearFilterIfNoSubscriptionsTab = async () => {
      try {
        const subTabs = await chrome.tabs?.query?.({
          url: '*://*.youtube.com/feed/subscriptions*',
        })
        if (Array.isArray(subTabs) && subTabs.length > 0) {
          return
        }
      } catch (_e) {
        return
      }
      setActiveFeedFolderId((prev) => {
        if (prev) {
          Storage.saveFeedFilter(userId, null).catch(() => {})
        }
        return null
      })
    }

    const handleTabUpdated = (_tabId, changeInfo, tab) => {
      if (!tab?.active) return
      if (typeof changeInfo?.url === 'string') {
        if (!changeInfo.url.includes('youtube.com/feed/subscriptions')) {
          clearFilterIfNoSubscriptionsTab()
        }
        return
      }
      // When navigating away from YouTube, host_permissions redact changeInfo.url/tab.url.
      // Re-check subscriptions tabs once navigation completes.
      if (
        changeInfo?.status === 'complete' &&
        (!tab.url || !tab.url.includes('youtube.com/feed/subscriptions'))
      ) {
        clearFilterIfNoSubscriptionsTab()
      }
    }

    const handleTabRemoved = () => {
      clearFilterIfNoSubscriptionsTab()
    }

    chrome.tabs?.onUpdated?.addListener?.(handleTabUpdated)
    chrome.tabs?.onRemoved?.addListener?.(handleTabRemoved)

    return () => {
      chrome.storage.onChanged.removeListener(handleStorageChange)
      chrome.tabs?.onUpdated?.removeListener?.(handleTabUpdated)
      chrome.tabs?.onRemoved?.removeListener?.(handleTabRemoved)
    }
  }, [userId])

  // Auto-recover from partial-sync read errors once Chrome Sync delivers updated shards
  useEffect(() => {
    if (
      !userId ||
      (!autoSavePaused.channels && !autoSavePaused.playlists) ||
      !chrome?.storage?.onChanged?.addListener
    ) {
      return
    }

    const prefix = `${userId}_`
    const chMeta = `${prefix}${STORAGE_KEYS.FOLDERS_META}`
    const chV2 = `${prefix}${STORAGE_KEYS.FOLDERS_V2}_`
    const chLegacy = `${prefix}${STORAGE_KEYS.FOLDERS}`
    const plMeta = `${prefix}${STORAGE_KEYS.PLAYLIST_FOLDERS_META}`
    const plV2 = `${prefix}${STORAGE_KEYS.PLAYLIST_FOLDERS_V2}_`
    const plLegacy = `${prefix}${STORAGE_KEYS.PLAYLIST_FOLDERS}`

    const expectedArea = userId.startsWith('local_') ? 'local' : 'sync'

    const handleSyncRecovery = (changes, areaName) => {
      if (areaName !== expectedArea) return
      const keys = Object.keys(changes || {})
      const chChanged =
        autoSavePaused.channels &&
        keys.some((k) => k === chMeta || k === chLegacy || k.startsWith(chV2))
      const plChanged =
        autoSavePaused.playlists &&
        keys.some((k) => k === plMeta || k === plLegacy || k.startsWith(plV2))
      if (chChanged || plChanged) {
        setReloadNonce((n) => n + 1)
      }
    }

    chrome.storage.onChanged.addListener(handleSyncRecovery)
    return () => chrome.storage.onChanged.removeListener(handleSyncRecovery)
  }, [userId, autoSavePaused.channels, autoSavePaused.playlists])

  const notifySubscriptionsTabs = useCallback((folderId, uid) => {
    if (!chrome?.tabs?.query) return
    let dispatched = false
    const sendToTabs = (tabs) => {
      if (dispatched || !Array.isArray(tabs)) return
      dispatched = true
      tabs.forEach((tab) => {
        if (tab?.id) {
          chrome.tabs.sendMessage(
            tab.id,
            { action: 'APPLY_FEED_FILTER', folderId, userId: uid },
            () => {
              void chrome.runtime.lastError
            }
          )
        }
      })
    }
    try {
      const result = chrome.tabs.query(
        { url: '*://*.youtube.com/feed/subscriptions*' },
        sendToTabs
      )
      if (result && typeof result.then === 'function') {
        result.then(sendToTabs).catch(() => {})
      }
    } catch (_e) {
      // Ignore tab messaging errors
    }
  }, [])

  const openFolderFeed = useCallback(async (folderId, event) => {
    const nextFolderId = folderId || null
    setActiveFeedFolderId(nextFolderId)
    const uid = userIdRef.current
    if (uid) {
      try {
        await Storage.saveFeedFilter(uid, nextFolderId)
      } catch (e) {
        console.error('Failed to save feed filter', e)
      }
    }

    const feedUrl = 'https://www.youtube.com/feed/subscriptions'
    if (event?.ctrlKey || event?.metaKey || event?.button === 1) {
      chrome.tabs.create({ url: feedUrl })
      return
    }

    try {
      const tabs = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      })
      const activeTabObj = Array.isArray(tabs) ? tabs[0] : null
      if (activeTabObj?.url?.includes('youtube.com/feed/subscriptions')) {
        chrome.tabs.sendMessage(
          activeTabObj.id,
          {
            action: 'APPLY_FEED_FILTER',
            folderId: nextFolderId,
            userId: uid,
          },
          () => {
            void chrome.runtime.lastError
          }
        )
        return
      }
      if (activeTabObj?.id !== undefined) {
        await chrome.tabs.update(activeTabObj.id, { url: feedUrl })
      } else {
        await chrome.tabs.create({ url: feedUrl })
      }
    } catch (_e) {
      try {
        await chrome.tabs.create({ url: feedUrl })
      } catch (_err) {
        // Ignore tab creation error
      }
    }
  }, [])

  const clearFeedFilter = useCallback(async () => {
    setActiveFeedFolderId(null)
    const uid = userIdRef.current
    if (uid) {
      try {
        await Storage.saveFeedFilter(uid, null)
      } catch (e) {
        console.error('Failed to clear feed filter', e)
      }
    }
    notifySubscriptionsTabs(null, uid)
  }, [notifySubscriptionsTabs])

  const openYouTube = useCallback(() => {
    chrome.tabs.create({ url: 'https://www.youtube.com/feed/subscriptions' })
  }, [])

  const reloadWithClear = useCallback(() => {
    setReloadNonce((n) => n + 1)
    safeSendRuntimeMessage({ action: 'CLEAR_AND_SCRAPE' })
  }, [])

  const exportSettings = useCallback(() => {
    const payload = {
      version: 2,
      channels: channelStructure,
      playlists: playlistStructure,
    }
    const data = JSON.stringify(payload, null, 2)
    const blob = new Blob([data], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const now = new Date()
    const localDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    const a = document.createElement('a')
    a.href = url
    a.download = `tubezenify_folders_${localDate}.json`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }, [channelStructure, playlistStructure])

  const importSettings = useCallback(
    (jsonString) => {
      try {
        if (jsonString.length > 10 * 1024 * 1024) {
          throw new Error(
            chrome.i18n.getMessage('errorImportFileTooLarge') ||
              'Import file is too large (max 10MB).'
          )
        }

        const parsed = JSON.parse(jsonString)
        if (!parsed || typeof parsed !== 'object') {
          throw new Error(
            chrome.i18n.getMessage('errorImportInvalidStructure') ||
              'Invalid backup file format.'
          )
        }

        // v2 format: { channels, playlists }
        const hasV2Channels =
          Object.prototype.hasOwnProperty.call(parsed, 'channels') &&
          parsed.channels !== undefined
        const hasV2Playlists =
          Object.prototype.hasOwnProperty.call(parsed, 'playlists') &&
          parsed.playlists !== undefined
        const isLocalOnly = Boolean(userIdRef.current?.startsWith('local_'))
        // Defer sync-limit enforcement to the localized combined-size check below
        const validationOptions = { skipSyncLimit: true }

        if (hasV2Channels || hasV2Playlists) {
          let nextChannelsStruct = null
          let nextPlaylistsStruct = null
          let totalSize = 0
          if (hasV2Channels) {
            validateFolderStructure(parsed.channels, validationOptions)
            nextChannelsStruct = appendMissingItemsToUncategorized(
              parsed.channels,
              channels,
              'channel'
            )
            totalSize += Storage.calculateSize(nextChannelsStruct)
          } else {
            totalSize += Storage.calculateSize(channelStructure)
          }
          if (hasV2Playlists) {
            validateFolderStructure(parsed.playlists, validationOptions)
            nextPlaylistsStruct = appendMissingItemsToUncategorized(
              parsed.playlists,
              playlists,
              'playlist'
            )
            totalSize += Storage.calculateSize(nextPlaylistsStruct)
          } else {
            totalSize += Storage.calculateSize(playlistStructure)
          }
          if (!isLocalOnly && totalSize > SYNC_LIMIT) {
            const sizeKb = (totalSize / 1024).toFixed(1)
            const limitKb = String(SYNC_LIMIT / 1024)
            throw new Error(
              chrome.i18n.getMessage('errorSyncLimitExceeded', [
                sizeKb,
                limitKb,
              ]) ||
                `Combined data size (${sizeKb}KB) exceeds sync storage limit (${limitKb}KB).`
            )
          }

          if (
            confirm(
              chrome.i18n.getMessage('confirmImportSwaps') ||
                'Importing will overwrite your current folder structure. Continue?'
            )
          ) {
            if (nextChannelsStruct) {
              setChannelStructure(nextChannelsStruct)
              setAutoSavePaused((prev) => ({ ...prev, channels: false }))
              if (activeFeedFolderId) {
                clearFeedFilter()
              }
            }
            if (nextPlaylistsStruct) {
              setPlaylistStructure(nextPlaylistsStruct)
              setAutoSavePaused((prev) => ({ ...prev, playlists: false }))
            }
            setSelectedFolderId(null)
            alert(
              chrome.i18n.getMessage('importSuccess') || 'Import successful!'
            )
          }
          return
        }

        // Legacy v1 format: { root, uncategorized } (channels only)
        validateFolderStructure(parsed, validationOptions)
        const nextV1ChannelsStruct = appendMissingItemsToUncategorized(
          parsed,
          channels,
          'channel'
        )
        const v1TotalSize =
          Storage.calculateSize(nextV1ChannelsStruct) +
          Storage.calculateSize(playlistStructure)
        if (!isLocalOnly && v1TotalSize > SYNC_LIMIT) {
          const sizeKb = (v1TotalSize / 1024).toFixed(1)
          const limitKb = String(SYNC_LIMIT / 1024)
          throw new Error(
            chrome.i18n.getMessage('errorSyncLimitExceeded', [
              sizeKb,
              limitKb,
            ]) ||
              `Combined data size (${sizeKb}KB) exceeds sync storage limit (${limitKb}KB).`
          )
        }
        if (
          confirm(
            chrome.i18n.getMessage('confirmImportSwaps') ||
              'Importing will overwrite your current folder structure. Continue?'
          )
        ) {
          setChannelStructure(nextV1ChannelsStruct)
          setAutoSavePaused((prev) => ({ ...prev, channels: false }))
          setSelectedFolderId(null)
          if (activeFeedFolderId) {
            clearFeedFilter()
          }
          alert(chrome.i18n.getMessage('importSuccess') || 'Import successful!')
        }
      } catch (e) {
        console.error('Import failed', e)
        alert(
          (chrome.i18n.getMessage('importFailed') || 'Failed to import: ') +
            e.message
        )
      }
    },
    [
      channels,
      playlists,
      channelStructure,
      playlistStructure,
      activeFeedFolderId,
      clearFeedFilter,
    ]
  )

  const filteredStructure = useMemo(
    () =>
      filterAndSortTree(activeStructure, activeItems, {
        searchTerm,
        statusFilter,
        sortBy,
        activeTab,
      }),
    [activeStructure, activeItems, searchTerm, statusFilter, sortBy, activeTab]
  )

  const availableFolders = useMemo(
    () => flattenFolders(activeStructure.root),
    [activeStructure.root]
  )

  const statusCounts = useMemo(() => {
    let live = 0
    let newContent = 0
    Object.values(channels).forEach((ch) => {
      if (ch?.isLive) live++
      if (ch?.hasNewContent) newContent++
    })
    return { live, newContent }
  }, [channels])

  return (
    <ZenContext.Provider
      value={{
        activeTab,
        setActiveTab,
        channels,
        playlists,
        items: activeItems,
        folderStructure: filteredStructure,
        availableFolders,
        moveItem: activeActions.moveItem,
        moveItemsBatch: activeActions.moveItemsBatch,
        createFolder: activeActions.createFolder,
        renameFolder: (id, name) =>
          activeActions.renameFolder(id, activeStructure, name),
        updateFolderAppearance: activeActions.updateFolderAppearance,
        deleteFolder: (id) => {
          const affectsFeedFilter =
            activeTab === 'channels' &&
            Boolean(activeFeedFolderId) &&
            folderContainsId(channelStructure.root, id, activeFeedFolderId)
          const affectsSelected =
            Boolean(selectedFolderId) &&
            folderContainsId(activeStructure.root, id, selectedFolderId)

          activeActions.deleteFolder(id)
          if (affectsFeedFilter) {
            clearFeedFilter()
          }
          if (affectsSelected) {
            setSelectedFolderId(null)
          }
        },
        toggleAllFolders: activeActions.toggleAllFolders,
        toggleFolder: activeActions.toggleFolder,
        exportSettings,
        importSettings,
        searchTerm,
        setSearchTerm,
        statusFilter,
        setStatusFilter,
        statusCounts,
        sortBy,
        setSortBy,
        openChannelTab,
        setOpenChannelTab,
        errorMsg,
        storageWarning,
        setStorageWarning,
        selectedFolderId,
        selectFolder: setSelectedFolderId,
        activeFeedFolderId,
        openFolderFeed,
        clearFeedFilter,
        isConnecting,
        isLoaded,
        isMigrating,
        isLoginRequired,
        isAutoSavePaused: isAnyAutoSavePaused,
        retryStorageLoad,
        retryConnection,
        openYouTube,
        reloadWithClear,
        isCloudSyncActive,
      }}
    >
      {children}
    </ZenContext.Provider>
  )
}
