import {
  findChannelsAndContinuation,
  fetchSidebarGuide,
  fetchPlaylistsPipeline,
  buildYouTubeAuthHeaders,
  buildSanitizedContext,
  parseYtInitialData,
  sanitizeApiKey,
  PLAYLIST_FETCH_AUTHORITATIVE,
} from './library.js'
import { Storage } from '../utils/storage.js'
import { extractGaiaIdFromText } from '../utils/identity.js'

function persistSessionSapisid(sapisid) {
  if (!sapisid || typeof sapisid !== 'string') return
  try {
    const p = chrome.storage?.session?.set?.({ yt_sapisid: sapisid })
    if (p && typeof p.catch === 'function') p.catch(() => {})
  } catch (_e) {
    // Ignore if session storage is unavailable
  }
}

async function getSessionSapisid() {
  try {
    const res = await chrome.storage?.session?.get?.('yt_sapisid')
    return typeof res?.yt_sapisid === 'string' ? res.yt_sapisid : ''
  } catch (_e) {
    return ''
  }
}

function clearCachedCredentials(done) {
  try {
    const p = chrome.storage?.session?.remove?.('yt_sapisid')
    if (p && typeof p.catch === 'function') p.catch(() => {})
  } catch (_e) {
    // Ignore
  }

  let finished = false
  const finish = () => {
    if (finished) return
    finished = true
    done()
  }

  try {
    const maybePromise = chrome.storage.local.remove('yt_credentials')
    if (maybePromise && typeof maybePromise.then === 'function') {
      maybePromise.then(finish, finish)
    } else {
      finish()
    }
  } catch (_e) {
    finish()
  }
}

function safeSendRuntimeMessage(payload) {
  try {
    const maybePromise = chrome.runtime.sendMessage(payload)
    if (maybePromise && typeof maybePromise.catch === 'function') {
      maybePromise.catch(() => {
        // Side panel may be closed when async background fetch completes
      })
    }
  } catch (_e) {
    // Ignore runtime unavailable errors
  }
}

// Fetches ALL subscribed channels by following continuation tokens
// Called from background to bypass CSP
async function fetchChannelsFromFeed(
  apiKey,
  context,
  clientVersion,
  sapisid,
  accountMeta = {}
) {
  const allChannels = {}
  let continuationToken = null

  try {
    const safeKey = sanitizeApiKey(apiKey)
    const authHeaders = await buildYouTubeAuthHeaders(sapisid, accountMeta)
    const sanitizedContext = context ? buildSanitizedContext(context) : context

    // Step 1: Initial Page Load
    // For Brand Accounts (delegatedSessionId set), prefer InnerTube FEchannels with X-Goog-PageId
    // because plain HTML /feed/channels cannot carry X-Goog-PageId and may return the primary account.
    const isBrandAccount = Boolean(accountMeta?.delegatedSessionId)
    let loadedViaBrandApi = false
    if (isBrandAccount && safeKey && sanitizedContext) {
      const brandRes = await fetch(
        `https://www.youtube.com/youtubei/v1/browse?key=${encodeURIComponent(safeKey)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Youtube-Client-Name': '1',
            'X-Youtube-Client-Version': clientVersion || '2.20240315.01.00',
            ...authHeaders,
          },
          body: JSON.stringify({
            context: sanitizedContext,
            browseId: 'FEchannels',
          }),
          credentials: 'include',
        }
      )
      if (brandRes.ok) {
        const brandData = await brandRes.json()
        const result = findChannelsAndContinuation(brandData)
        Object.assign(allChannels, result.channels)
        continuationToken = result.continuation
        loadedViaBrandApi = true
      }
    }

    if (!loadedViaBrandApi) {
      const sessionIndex = accountMeta?.sessionIndex
      const feedUrl =
        sessionIndex !== undefined &&
        sessionIndex !== null &&
        String(sessionIndex) !== '' &&
        String(sessionIndex) !== '0'
          ? `https://www.youtube.com/feed/channels?authuser=${encodeURIComponent(String(sessionIndex))}`
          : 'https://www.youtube.com/feed/channels'
      const response = await fetch(feedUrl, {
        credentials: 'include',
      })
      if (response.ok) {
        const text = await response.text()
        if (accountMeta?.expectedGaiaId) {
          const responseGaiaId = extractGaiaIdFromText(text)
          if (responseGaiaId && responseGaiaId !== accountMeta.expectedGaiaId) {
            return {}
          }
        }
        const data = parseYtInitialData(text)

        if (data) {
          const result = findChannelsAndContinuation(data)
          Object.assign(allChannels, result.channels)
          continuationToken = result.continuation
        }
      }
    }

    // Step 2: Follow Continuations (Pagination)
    let pageCount = 1
    const maxPages = 20

    while (continuationToken && pageCount < maxPages && safeKey) {
      pageCount++
      const res = await fetch(
        `https://www.youtube.com/youtubei/v1/browse?key=${encodeURIComponent(safeKey)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Youtube-Client-Name': '1',
            'X-Youtube-Client-Version': clientVersion || '2.20240315.01.00',
            ...authHeaders,
          },
          body: JSON.stringify({
            context: sanitizedContext,
            continuation: continuationToken,
          }),
          credentials: 'include',
        }
      )

      if (!res.ok) break
      const batchData = await res.json()
      const result = findChannelsAndContinuation(batchData)
      Object.assign(allChannels, result.channels)
      continuationToken = result.continuation
    }

    // Step 3: Augment with Guide Data (for accurate Status) regardless of feed failure
    if (safeKey) {
      try {
        const guideChannels = await fetchSidebarGuide(
          safeKey,
          context,
          clientVersion,
          sapisid,
          accountMeta
        )

        Object.values(guideChannels).forEach((gChannel) => {
          if (allChannels[gChannel.id]) {
            // Existing channel: Update status only
            allChannels[gChannel.id].isLive =
              allChannels[gChannel.id].isLive || gChannel.isLive
            allChannels[gChannel.id].hasNewContent =
              allChannels[gChannel.id].hasNewContent || gChannel.hasNewContent
          } else {
            // It's in Guide but not in Feed.
            // Filter by checking if it has a valid-looking icon.
            const hasValidIcon =
              gChannel.icon &&
              !gChannel.icon.includes('/default_profile_picture_') &&
              gChannel.icon.startsWith('https://')

            if (hasValidIcon) {
              allChannels[gChannel.id] = gChannel
            }
          }
        })
      } catch (e) {
        console.warn(
          'TubeZenify: Guide fetch failed, continuing with feed data',
          e
        )
      }
    }
    return allChannels
  } catch (e) {
    console.error('TubeZenify: Error during background fetch:', e)
    throw e // Throw so the caller knows it failed
  }
}

// Fetches user's saved/created playlists from /feed/playlists and guide API
async function fetchPlaylistsFromFeed(
  apiKey,
  context,
  clientVersion,
  sapisid,
  accountMeta = {}
) {
  return fetchPlaylistsPipeline({
    apiKey,
    context,
    clientVersion,
    sapisid,
    sessionIndex: accountMeta?.sessionIndex,
    delegatedSessionId: accountMeta?.delegatedSessionId,
    visitorData: accountMeta?.visitorData,
    expectedGaiaId: accountMeta?.expectedGaiaId,
    sourceLabel: 'background',
  })
}

// Allow opening side panel by clicking the extension icon
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((error) => console.error(error))

// Handle fetch requests from content script and sidepanel orchestration
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (!request || typeof request !== 'object') return false

  if (request.action === 'FETCH_CHANNELS_BACKEND') {
    persistSessionSapisid(request.sapisid)
    fetchChannelsFromFeed(
      request.apiKey,
      request.context,
      request.clientVersion,
      request.sapisid,
      {
        sessionIndex: request.sessionIndex,
        delegatedSessionId: request.delegatedSessionId,
        visitorData: request.visitorData,
      }
    )
      .then((channels) => {
        sendResponse({ channels })
      })
      .catch((error) => {
        sendResponse({ error: error.message || 'Failed to fetch' })
      })
    return true
  }

  if (request.action === 'FETCH_PLAYLISTS_BACKEND') {
    persistSessionSapisid(request.sapisid)
    fetchPlaylistsFromFeed(
      request.apiKey,
      request.context,
      request.clientVersion,
      request.sapisid,
      {
        sessionIndex: request.sessionIndex,
        delegatedSessionId: request.delegatedSessionId,
        visitorData: request.visitorData,
      }
    )
      .then((playlists) => {
        sendResponse({
          playlists,
          isComplete: Boolean(playlists?.[PLAYLIST_FETCH_AUTHORITATIVE]),
        })
      })
      .catch((error) => {
        sendResponse({ error: error.message || 'Failed to fetch playlists' })
      })
    return true
  }

  if (request.action === 'CLEAR_FEED_FILTER_IF_NO_SUBSCRIPTIONS_TAB') {
    const uid = typeof request.userId === 'string' ? request.userId : ''
    if (!uid) {
      sendResponse({ cleared: false })
      return false
    }
    const senderTabId = sender?.tab?.id
    chrome.tabs.query(
      { url: '*://*.youtube.com/feed/subscriptions*' },
      (tabs) => {
        const remainingSubTabs = Array.isArray(tabs)
          ? tabs.filter((t) => t?.id !== senderTabId)
          : []
        if (remainingSubTabs.length > 0) {
          sendResponse({ cleared: false })
          return
        }
        Storage.saveFeedFilter(uid, null)
          .then(() => sendResponse({ cleared: true }))
          .catch(() => sendResponse({ cleared: false }))
      }
    )
    return true
  }

  if (
    request.action === 'START_SCRAPE' ||
    request.action === 'CLEAR_AND_SCRAPE'
  ) {
    const isClearAndScrape = request.action === 'CLEAR_AND_SCRAPE'
    safeSendRuntimeMessage({ action: 'SET_CONNECTING' })

    let tabScrapeSettled = false

    const runCachedFetch = () => {
      chrome.storage.local.get(['yt_credentials'], async (result) => {
        const creds = result?.yt_credentials
        if (creds && creds.apiKey && creds.context && creds.gaiaId) {
          const sessionSapisid =
            (await getSessionSapisid()) || creds.sapisid || ''
          const accountMeta = {
            sessionIndex: creds.sessionIndex,
            delegatedSessionId: creds.delegatedSessionId,
            visitorData: creds.visitorData,
            expectedGaiaId: creds.gaiaId,
          }
          // Use the CACHED context which is known to be "clean" (from Home/Browse)
          fetchChannelsFromFeed(
            creds.apiKey,
            creds.context,
            creds.clientVersion,
            sessionSapisid,
            accountMeta
          )
            .then((channels) => {
              if (tabScrapeSettled) return
              if (Object.keys(channels).length > 0) {
                safeSendRuntimeMessage({
                  action: 'CHANNELS_UPDATED',
                  channels: channels,
                  isLoggedIn: true,
                  gaiaId: creds.gaiaId,
                  source: 'internal_cache',
                })
              }
            })
            .catch((e) => {
              if (tabScrapeSettled) {
                console.warn(
                  'TubeZenify: Cached background fetch failed after tab scrape settled',
                  e
                )
                return
              }
              console.error('TubeZenify: Background fetch failed', e)
              safeSendRuntimeMessage({
                action: 'CONNECTION_ERROR',
                error: e.message || 'Background fetch failed',
                isLoginRequired: false,
              })
            })

          fetchPlaylistsFromFeed(
            creds.apiKey,
            creds.context,
            creds.clientVersion,
            sessionSapisid,
            accountMeta
          )
            .then((playlists) => {
              if (tabScrapeSettled) return
              const isComplete = Boolean(
                playlists?.[PLAYLIST_FETCH_AUTHORITATIVE]
              )
              if (Object.keys(playlists).length > 0 || isComplete) {
                safeSendRuntimeMessage({
                  action: 'PLAYLISTS_UPDATED',
                  playlists,
                  isComplete,
                  gaiaId: creds.gaiaId,
                  source: 'internal_cache',
                })
              }
            })
            .catch((e) => {
              console.warn('TubeZenify: Background playlist fetch failed', e)
            })
        }
      })
    }

    // 2. Tab-based Scrape/Fetch (prefer active/non-watch tab; reload a single non-watch tab only if all tabs fail to respond)
    const runTabScrape = () =>
      chrome.tabs.query({ url: '*://*.youtube.com/*' }, (tabs) => {
        if (tabs.length > 0) {
          const orderedTabs = [...tabs].sort((a, b) => {
            if (a.active !== b.active) return a.active ? -1 : 1
            const aWatch = a.url?.includes('/watch') ? 1 : 0
            const bWatch = b.url?.includes('/watch') ? 1 : 0
            return aWatch - bWatch
          })

          const tryTab = (index) => {
            if (index >= orderedTabs.length) {
              // All open YouTube tabs failed to respond (e.g. content script orphaned after extension reload).
              // Reload only a single non-watch tab (or the first tab) so the content script can re-inject.
              const reloadCandidate =
                orderedTabs.find((t) => !t.url?.includes('/watch')) ||
                orderedTabs[0]
              if (reloadCandidate?.id) {
                chrome.tabs.reload(reloadCandidate.id)
              }
              return
            }
            const tab = orderedTabs[index]
            chrome.tabs.sendMessage(
              tab.id,
              { action: 'GET_CHANNELS' },
              (response) => {
                if (chrome.runtime.lastError) {
                  console.warn('TubeZenify: Target tab not responding', tab.id)
                  tryTab(index + 1)
                  return
                }
                if (!response) {
                  safeSendRuntimeMessage({
                    action: 'CONNECTION_ERROR',
                    error:
                      chrome.i18n?.getMessage?.('statusConnectionFailed') ||
                      'Connection failed',
                    isLoginRequired: false,
                  })
                  return
                }
                if (response.error) {
                  safeSendRuntimeMessage({
                    action: 'CONNECTION_ERROR',
                    error: response.error,
                    isLoginRequired: false,
                  })
                  return
                }
                if (response.isLoggedIn === false) {
                  tabScrapeSettled = true
                  safeSendRuntimeMessage({
                    action: 'CONNECTION_ERROR',
                    error:
                      chrome.i18n?.getMessage?.('statusLoginRequired') ||
                      'Login to YouTube required.',
                    isLoginRequired: true,
                  })
                  return
                }
                tabScrapeSettled = true
                safeSendRuntimeMessage({
                  action: 'CHANNELS_UPDATED',
                  channels: response.channels || {},
                  isLoggedIn: response.isLoggedIn,
                  gaiaId: response.gaiaId,
                  source: 'tab',
                })
                if (
                  response.playlists &&
                  (Object.keys(response.playlists).length > 0 ||
                    response.playlistsAuthoritative)
                ) {
                  safeSendRuntimeMessage({
                    action: 'PLAYLISTS_UPDATED',
                    playlists: response.playlists,
                    isComplete: Boolean(response.playlistsAuthoritative),
                    gaiaId: response.gaiaId,
                    source: 'tab',
                  })
                }
              }
            )
          }

          tryTab(0)
        } else {
          // No YouTube tab found. Open it so we can fetch channels.
          chrome.tabs.create({
            url: 'https://www.youtube.com/feed/subscriptions',
          })
        }
      })

    if (isClearAndScrape) {
      clearCachedCredentials(runTabScrape)
    } else {
      // 1. Proactive Background Fetch (using cached credentials bound to a GAIA ID)
      runCachedFetch()
      runTabScrape()
    }
    return false
  }
})
