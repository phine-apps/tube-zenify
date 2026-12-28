import { Identity, extractBalancedJsonObject } from '../utils/identity.js'
import { SYSTEM_PLAYLIST_IDS } from '../utils/constants.js'
import {
  fetchPlaylistsPipeline,
  normalizePlaylistId,
  sanitizeApiKey,
  PLAYLIST_FETCH_AUTHORITATIVE,
} from '../background/library.js'
import { createSubscriptionsFeedController } from './feedFilter.js'

const feedController = createSubscriptionsFeedController({
  getCredentials: resolveYoutubeCredentials,
})

// Helper to extract channel data from the DOM (fallback for visible items)
export function scrapeChannels() {
  const channels = {}
  const pathname = window.location?.pathname || '/'
  const isChannelsFeedPage = pathname.startsWith('/feed/channels')
  const hasSubscriptionsSection = Boolean(
    document.querySelector('ytd-guide-subscriptions-section-renderer')
  )

  const guideSelector = hasSubscriptionsSection
    ? 'ytd-guide-subscriptions-section-renderer ytd-guide-entry-renderer'
    : 'ytd-guide-renderer ytd-guide-entry-renderer, ytd-guide-section-renderer ytd-guide-entry-renderer'

  // Only scrape ytd-channel-renderer / ytd-grid-channel-renderer on /feed/channels.
  // On /watch, /results, or channel pages, those renderers represent unsubscribed
  // channels (or stale hidden SPA pages retained by ytd-page-manager).
  const selector = isChannelsFeedPage
    ? `${guideSelector}, ytd-channel-renderer, ytd-grid-channel-renderer`
    : guideSelector

  const items = document.querySelectorAll(selector)

  items.forEach((item) => {
    if (
      item.closest(
        'ytd-browse[hidden], ytd-search[hidden], ytd-watch-flexy[hidden]'
      )
    ) {
      return
    }

    const anchor = item.querySelector('a') || item.querySelector('#main-link')
    const titleSpan =
      item.querySelector('.title') ||
      item.querySelector('#text') ||
      item.querySelector('#channel-title')

    if (!anchor || !titleSpan) return

    const href = anchor.getAttribute('href')
    if (!href || !/^\/(channel\/|@)/.test(href)) return
    if (href.includes('/feed/') || href.includes('/playlist')) return

    const cleanPath = href.split(/[?#]/)[0]
    let id = cleanPath.startsWith('/') ? cleanPath.substring(1) : cleanPath
    if (id.startsWith('channel/')) {
      id = id.split('/')[1] || ''
    } else if (id.startsWith('@')) {
      id = id.split('/')[0]
    }

    // Strict filter: User channels typically start with UC
    // System channels (Music, Sports, Gaming) also start with UC but usually come from
    // different sections. We'll rely on background feed for authoritative list,
    // but here we filter obvious garbage.
    // 1. Strict ID Format Check (White List)
    // Only allow standard Channel IDs (start with 'UC') or Handles (start with '@').
    // This blocks navigation items like 'Home' (/), 'History' (/feed/history), etc.
    // without maintaining a blacklist.
    if (!id.startsWith('UC') && !id.startsWith('@')) return

    const name = titleSpan.textContent.trim()
    if (!name) return

    // Simple status check for visible items
    const isLive =
      !!item.querySelector("[overlay-style='LIVE']") ||
      !!item.querySelector('[class*="badge-style-type-live-now"]')
    const hasNewContent =
      !!item.querySelector('#newness-dot') ||
      item.getAttribute('line-end-style') === 'dot'

    // Filter out items that match system ID patterns or lack proper visuals.

    const img = item.querySelector('yt-img-shadow img')
    const ytImgShadow = item.querySelector('yt-img-shadow')

    // STRICT FILTER: Real channels have a visible avatar image.
    // System items (Report History, Music, etc) often hide the img-shadow
    // and use an SVG icon instead, OR they have no src.
    if (ytImgShadow && ytImgShadow.hasAttribute('hidden')) return

    const iconSrc = img?.src

    // Must have a valid HTTPS image source.
    // Data URIs or empty sources usually indicate a loading state or a system icon.
    if (!iconSrc || !iconSrc.startsWith('https://')) {
      return
    }

    const icon = iconSrc

    channels[id] = {
      id,
      name,
      icon,
      isLive,
      hasNewContent,
      url: href.startsWith('http') ? href : `https://www.youtube.com${href}`,
    }
  })

  return { channels }
}

// Helper to extract playlist data from the DOM (fallback for visible items)
export function scrapePlaylists() {
  const playlists = {}
  const pathname = window.location?.pathname || '/'
  const isPlaylistsFeedPage =
    pathname.startsWith('/feed/playlists') ||
    pathname.startsWith('/feed/library')

  // Only scrape page-body playlist renderers on /feed/playlists or /feed/library.
  // On /watch, /results, Home, or other channels, those renderers belong to
  // unrelated third-party playlists or stale hidden SPA pages.
  const selector = isPlaylistsFeedPage
    ? 'ytd-guide-entry-renderer, ytd-grid-playlist-renderer, ytd-playlist-renderer, yt-lockup-view-model'
    : 'ytd-guide-entry-renderer'

  const items = document.querySelectorAll(selector)

  items.forEach((item) => {
    if (
      item.closest(
        'ytd-browse[hidden], ytd-search[hidden], ytd-watch-flexy[hidden]'
      )
    ) {
      return
    }

    const anchor =
      item.querySelector('a[href*="/playlist?list="]') ||
      item.querySelector('a[href*="list="]') ||
      item.querySelector('a')
    if (!anchor) return

    const href = anchor.getAttribute('href')
    if (!href) return

    const isPlaylistUrl = href.includes('/playlist')
    const isFeedWatchPlaylist = isPlaylistsFeedPage && href.includes('list=')
    if (!isPlaylistUrl && !isFeedWatchPlaylist) return

    let rawListId = null
    try {
      const urlObj = new URL(href, 'https://www.youtube.com')
      rawListId = urlObj.searchParams.get('list')
    } catch (_e) {
      return
    }

    const listId = normalizePlaylistId(rawListId)
    if (!listId) return

    const titleEl =
      item.querySelector('.title') ||
      item.querySelector('#video-title') ||
      item.querySelector('.yt-lockup-metadata-view-model__title') ||
      item.querySelector('h3') ||
      anchor
    const name = titleEl?.textContent?.trim()
    if (!name) return

    const img = item.querySelector('img')
    const iconSrc = img?.src
    const icon = iconSrc && iconSrc.startsWith('https://') ? iconSrc : ''

    playlists[listId] = {
      id: listId,
      name,
      icon,
      url: `https://www.youtube.com/playlist?list=${listId}`,
    }
  })

  return { playlists }
}

function extractSapisid() {
  try {
    const cookies = document.cookie ? document.cookie.split(';') : []
    let secure3p = ''
    for (const part of cookies) {
      const [rawKey, ...rest] = part.trim().split('=')
      if (rawKey === 'SAPISID') {
        return decodeURIComponent(rest.join('='))
      }
      if (rawKey === '__Secure-3PAPISID' && !secure3p) {
        secure3p = decodeURIComponent(rest.join('='))
      }
    }
    return secure3p
  } catch (_e) {
    return ''
  }
}

/**
 * Extracts YouTube internal configuration for API calls from <script> tags
 */
function extractYouTubeConfig() {
  const scripts = document.querySelectorAll('script')
  let apiKey = ''
  let context = {}
  let clientVersion = ''

  for (const script of scripts) {
    const text = script.textContent
    if (!text) continue

    if (!apiKey && text.includes('INNERTUBE_API_KEY')) {
      const apiMatch = text.match(/"INNERTUBE_API_KEY":"([^"]+)"/)
      if (apiMatch) apiKey = apiMatch[1]
    }

    if (!clientVersion && text.includes('INNERTUBE_CLIENT_VERSION')) {
      const versionMatch = text.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/)
      if (versionMatch) clientVersion = versionMatch[1]
    }

    if (
      Object.keys(context).length === 0 &&
      text.includes('INNERTUBE_CONTEXT')
    ) {
      const startKey = '"INNERTUBE_CONTEXT":'
      let searchFrom = 0
      while (searchFrom < text.length) {
        const startIdx = text.indexOf(startKey, searchFrom)
        if (startIdx === -1) break
        const valueStart = startIdx + startKey.length
        const afterKey = text.substring(valueStart).trim()
        const parsed = extractBalancedJsonObject(afterKey)
        if (parsed && Object.keys(parsed).length > 0) {
          context = parsed
          break
        }
        searchFrom = valueStart
      }
    }

    if (apiKey && clientVersion && Object.keys(context).length > 0) break
  }

  const sapisid = extractSapisid()
  return { apiKey, context, clientVersion, sapisid }
}

export async function resolveYoutubeCredentials() {
  const ytcfg = await requestFromPageContext(
    'TUBE_ZENIFY_REQUEST_YTCFG',
    'TUBE_ZENIFY_RESPONSE_YTCFG',
    {},
    350
  )

  const hasYtcfg =
    Boolean(ytcfg?.apiKey) &&
    Boolean(ytcfg?.context && Object.keys(ytcfg.context).length > 0)
  const domConfig = hasYtcfg
    ? {
        apiKey: '',
        context: {},
        clientVersion: '',
        sapisid: extractSapisid(),
      }
    : extractYouTubeConfig()

  let apiKey = sanitizeApiKey(ytcfg?.apiKey) || sanitizeApiKey(domConfig.apiKey)
  let context =
    ytcfg?.context && Object.keys(ytcfg.context).length > 0
      ? ytcfg.context
      : domConfig.context
  let clientVersion = ytcfg?.clientVersion || domConfig.clientVersion
  let sapisid = domConfig.sapisid
  let sessionIndex = ytcfg?.sessionIndex
  let delegatedSessionId = ytcfg?.delegatedSessionId || ''
  let visitorData = ytcfg?.visitorData || ''

  const currentGaiaId =
    Identity.extractGaiaId() || context?.user?.onBehalfOfUser || null

  const isWatchPage = window.location.pathname.startsWith('/watch')
  if (apiKey && Object.keys(context).length > 0 && !isWatchPage) {
    // Never persist SAPISID session cookies to disk (chrome.storage.local)
    Promise.resolve(
      chrome.storage.local.set({
        yt_credentials: {
          apiKey,
          context,
          clientVersion,
          sessionIndex,
          delegatedSessionId,
          visitorData,
          gaiaId: currentGaiaId,
          timestamp: Date.now(),
        },
      })
    ).catch(() => {})
  }

  // If on Watch page, prefer cached credentials (which are likely from Home/Browse)
  // because the Watch page context is often polluted and fails to fetch the Guide.
  // Never reuse cached credentials from a different GAIA account.
  if (isWatchPage) {
    try {
      const cached = await chrome.storage.local.get('yt_credentials')
      const cachedCreds = cached?.yt_credentials
      const cachedApiKey = sanitizeApiKey(cachedCreds?.apiKey)
      const isSameAccount = Boolean(
        currentGaiaId &&
        cachedCreds?.gaiaId &&
        cachedCreds.gaiaId === currentGaiaId
      )
      if (cachedCreds && cachedApiKey && cachedCreds.context && isSameAccount) {
        apiKey = cachedApiKey
        context = cachedCreds.context
        clientVersion = cachedCreds.clientVersion
        if (sessionIndex === undefined) {
          sessionIndex = cachedCreds.sessionIndex
        }
        delegatedSessionId =
          delegatedSessionId || cachedCreds.delegatedSessionId || ''
        visitorData = visitorData || cachedCreds.visitorData || ''
      }
    } catch (_e) {
      // Ignore fallback error
    }
  }

  return {
    apiKey,
    context,
    clientVersion,
    sapisid,
    sessionIndex,
    delegatedSessionId,
    visitorData,
  }
}

/**
 * Delegates fetching to background script to bypass CSP
 */
export async function fetchChannelsFromFeed(preResolvedCreds) {
  const {
    apiKey,
    context,
    clientVersion,
    sapisid,
    sessionIndex,
    delegatedSessionId,
    visitorData,
  } = preResolvedCreds || (await resolveYoutubeCredentials())

  if (!apiKey) {
    console.warn('TubeZenify: Could not find API key for background fetch.')
    return {}
  }

  try {
    const response = await chrome.runtime.sendMessage({
      action: 'FETCH_CHANNELS_BACKEND',
      apiKey,
      context,
      clientVersion,
      sapisid,
      sessionIndex,
      delegatedSessionId,
      visitorData,
    })

    if (response && response.channels) {
      return response.channels
    } else if (response && response.error) {
      throw new Error(response.error)
    }
  } catch (e) {
    console.error('TubeZenify: Background fetch failed', e)
    throw e
  }

  return {}
}

/**
 * Fetches playlists directly from the same-origin YouTube tab first,
 * falling back to the background service worker if needed.
 */
function markPlaylistsAuthoritative(playlists) {
  Object.defineProperty(playlists, PLAYLIST_FETCH_AUTHORITATIVE, {
    value: true,
    enumerable: false,
  })
  return playlists
}

export async function fetchPlaylistsFromFeed(preResolvedCreds) {
  const {
    apiKey,
    context,
    clientVersion,
    sapisid,
    sessionIndex,
    delegatedSessionId,
    visitorData,
  } = preResolvedCreds || (await resolveYoutubeCredentials())

  let authoritative = false

  try {
    const directPlaylists = await fetchPlaylistsPipeline({
      apiKey,
      context,
      clientVersion,
      sapisid,
      sessionIndex,
      delegatedSessionId,
      visitorData,
      sourceLabel: 'content',
    })
    if (directPlaylists?.[PLAYLIST_FETCH_AUTHORITATIVE]) {
      authoritative = true
    }
    if (Object.keys(directPlaylists).length > 0) {
      return directPlaylists
    }
  } catch (e) {
    console.warn('TubeZenify: Direct playlist fetch failed', e)
  }

  if (!apiKey) {
    return authoritative ? markPlaylistsAuthoritative({}) : {}
  }

  try {
    const response = await chrome.runtime.sendMessage({
      action: 'FETCH_PLAYLISTS_BACKEND',
      apiKey,
      context,
      clientVersion,
      sapisid,
      sessionIndex,
      delegatedSessionId,
      visitorData,
    })

    if (response && response.playlists) {
      if (response.isComplete) authoritative = true
      return authoritative
        ? markPlaylistsAuthoritative({ ...response.playlists })
        : response.playlists
    }
  } catch (e) {
    console.warn('TubeZenify: Background playlist fetch failed', e)
  }

  return authoritative ? markPlaylistsAuthoritative({}) : {}
}

const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype'])

// Helper to merge channels from multiple sources
export function mergeChannels(fetched, scraped) {
  const merged = { ...fetched }
  const nameToId = Object.create(null)
  const hasOwn = (obj, key) =>
    key != null && Object.prototype.hasOwnProperty.call(obj, key)

  // 1. Map names to IDs from the most reliable source (API/Fetched)
  Object.values(fetched).forEach((ch) => {
    if (ch.name) {
      const normalized = ch.name.toLowerCase().replace(/\s+/g, ' ').trim()
      nameToId[normalized] = ch.id
    }
  })

  // 2. Merge Scraped data (potentially handles vs IDs)
  if (scraped) {
    const scrapedList = Array.isArray(scraped)
      ? scraped
      : Object.values(scraped)
    scrapedList.forEach((scrapedChannel) => {
      if (
        !scrapedChannel?.id ||
        typeof scrapedChannel.id !== 'string' ||
        FORBIDDEN_IDS.has(scrapedChannel.id)
      ) {
        return
      }
      const safeName =
        typeof scrapedChannel.name === 'string' ? scrapedChannel.name : ''
      const normalizedName = safeName
        ? safeName.toLowerCase().replace(/\s+/g, ' ').trim()
        : ''
      const canonicalId = hasOwn(merged, scrapedChannel.id)
        ? scrapedChannel.id
        : normalizedName
          ? nameToId[normalizedName]
          : undefined

      if (canonicalId && hasOwn(merged, canonicalId)) {
        // Update existing
        merged[canonicalId] = {
          ...merged[canonicalId],
          isLive: merged[canonicalId].isLive || scrapedChannel.isLive,
          hasNewContent:
            merged[canonicalId].hasNewContent || scrapedChannel.hasNewContent,
          // Preserve API name/icon when present; fall back to scraped values
          name: merged[canonicalId].name || safeName,
          icon: merged[canonicalId].icon || scrapedChannel.icon,
        }
      } else {
        // Add as new (this covers channel handles that didn't match any fetched ID)
        const fallbackUrl = scrapedChannel.id.startsWith('@')
          ? `https://www.youtube.com/${scrapedChannel.id}`
          : `https://www.youtube.com/channel/${scrapedChannel.id}`
        merged[scrapedChannel.id] = {
          ...scrapedChannel,
          name: safeName,
          url: scrapedChannel.url || fallbackUrl,
        }
        if (normalizedName) {
          nameToId[normalizedName] = scrapedChannel.id
        }
      }
    })
  }

  return merged
}

// Helper to merge playlists from multiple sources
export function mergePlaylists(fetched, scraped) {
  const merged = { ...fetched }
  if (!scraped) return merged

  const scrapedList = Array.isArray(scraped) ? scraped : Object.values(scraped)
  scrapedList.forEach((item) => {
    if (
      !item?.id ||
      typeof item.id !== 'string' ||
      SYSTEM_PLAYLIST_IDS.has(item.id) ||
      FORBIDDEN_IDS.has(item.id)
    ) {
      return
    }
    if (Object.prototype.hasOwnProperty.call(merged, item.id)) {
      merged[item.id] = {
        ...merged[item.id],
        name: merged[item.id].name || item.name,
        icon: merged[item.id].icon || item.icon || '',
        videoCount: merged[item.id].videoCount || item.videoCount || '',
      }
    } else {
      merged[item.id] = {
        ...item,
        url: item.url || `https://www.youtube.com/playlist?list=${item.id}`,
      }
    }
  })

  return merged
}

function requestFromPageContext(
  requestEventName,
  responseEventName,
  fallback = [],
  timeoutMs = 2000
) {
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      window.removeEventListener(responseEventName, handler)
      resolve(fallback)
    }, timeoutMs)

    const handler = (event) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      window.removeEventListener(responseEventName, handler)
      try {
        resolve(event.detail ?? fallback)
      } catch (_e) {
        resolve(fallback)
      }
    }
    window.addEventListener(responseEventName, handler)

    window.dispatchEvent(new CustomEvent(requestEventName))
  })
}

export async function gatherAllLibraryData() {
  const creds = await resolveYoutubeCredentials()
  const [
    scrapedChannelsResult,
    fetchedChannels,
    pageContextChannels,
    scrapedPlaylistsResult,
    fetchedPlaylists,
    pageContextPlaylists,
  ] = await Promise.all([
    Promise.resolve(scrapeChannels()),
    fetchChannelsFromFeed(creds).catch((e) => {
      console.warn(
        'TubeZenify: Background channel fetch failed, falling back to DOM/guide data',
        e
      )
      return {}
    }),
    requestFromPageContext(
      'TUBE_ZENIFY_REQUEST_GUIDE_DATA',
      'TUBE_ZENIFY_RESPONSE_GUIDE_DATA'
    ),
    Promise.resolve(scrapePlaylists()),
    fetchPlaylistsFromFeed(creds).catch(() => ({})),
    requestFromPageContext(
      'TUBE_ZENIFY_REQUEST_PLAYLISTS_DATA',
      'TUBE_ZENIFY_RESPONSE_PLAYLISTS_DATA'
    ),
  ])

  let finalChannels = mergeChannels(
    fetchedChannels,
    scrapedChannelsResult.channels
  )
  finalChannels = mergeChannels(finalChannels, pageContextChannels)

  let finalPlaylists = mergePlaylists(
    fetchedPlaylists,
    scrapedPlaylistsResult.playlists
  )
  finalPlaylists = mergePlaylists(finalPlaylists, pageContextPlaylists)

  const gaiaId =
    Identity.extractGaiaId() || creds?.context?.user?.onBehalfOfUser || null
  const masthead = document.querySelector('ytd-masthead')
  const hasLoginButton = Boolean(
    document.querySelector(
      'ytd-masthead #buttons ytd-button-renderer a[href*="ServiceLogin"]'
    )
  )
  const isLoggedIn = Boolean(
    gaiaId ||
    Object.keys(finalChannels).length > 0 ||
    (masthead && !hasLoginButton)
  )

  return {
    channels: finalChannels,
    playlists: finalPlaylists,
    playlistsAuthoritative: Boolean(
      fetchedPlaylists?.[PLAYLIST_FETCH_AUTHORITATIVE]
    ),
    isLoggedIn,
    gaiaId,
  }
}

// Listen for messages from Side Panel
chrome.runtime.onMessage.addListener((request, _sender, sendResponse) => {
  if (request.action === 'GET_CHANNELS') {
    ;(async () => {
      try {
        const result = await gatherAllLibraryData()
        sendResponse(result)
      } catch (e) {
        console.error('TubeZenify: GET_CHANNELS Error:', e)
        sendResponse({
          channels: {},
          playlists: {},
          isLoggedIn: false,
          error: e.message || e.toString(),
        })
      }
    })()
    return true
  }

  if (request.action === 'GET_GAIA_ID') {
    ;(async () => {
      try {
        let gaiaId = Identity.extractGaiaId()
        if (!gaiaId) {
          const ytcfg = await requestFromPageContext(
            'TUBE_ZENIFY_REQUEST_YTCFG',
            'TUBE_ZENIFY_RESPONSE_YTCFG',
            {},
            350
          )
          gaiaId = ytcfg?.context?.user?.onBehalfOfUser || null
        }
        sendResponse({ gaiaId })
      } catch (e) {
        console.error('TubeZenify: Failed to get GAIA ID', e)
        sendResponse({ gaiaId: null })
      }
    })()
    return true
  }

  if (request.action === 'APPLY_FEED_FILTER') {
    ;(async () => {
      try {
        await feedController.applyExternalFilter(
          request.folderId ?? null,
          request.userId
        )
        sendResponse({ ok: true })
      } catch (e) {
        console.error('TubeZenify: APPLY_FEED_FILTER Error:', e)
        sendResponse({ ok: false, error: e.message || e.toString() })
      }
    })()
    return true
  }
})

export function notifySyncedLibraryData({
  channels,
  playlists,
  playlistsAuthoritative = false,
  isLoggedIn,
  gaiaId,
}) {
  if (!chrome.runtime?.id) return

  const safeSend = (payload) => {
    try {
      const maybePromise = chrome.runtime.sendMessage(payload)
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch(() => {
          // Ignore if sidepanel is closed
        })
      }
    } catch (_e) {
      // Ignore runtime unavailable errors
    }
  }

  if (!isLoggedIn) {
    safeSend({
      action: 'CONNECTION_ERROR',
      error:
        chrome.i18n?.getMessage?.('statusLoginRequired') ||
        'Login to YouTube required.',
      isLoginRequired: true,
    })
    return
  }

  safeSend({
    action: 'CHANNELS_UPDATED',
    channels: channels || {},
    isLoggedIn,
    gaiaId,
  })

  if (
    playlists &&
    (Object.keys(playlists).length > 0 || playlistsAuthoritative)
  ) {
    safeSend({
      action: 'PLAYLISTS_UPDATED',
      playlists,
      isComplete: Boolean(playlistsAuthoritative),
      gaiaId,
    })
  }
}

// Setup MutationObserver to detect when the guide is loaded/changed
let debounceTimer
const syncChannels = () => {
  if (!chrome.runtime?.id) {
    return
  }
  clearTimeout(debounceTimer)
  debounceTimer = setTimeout(async () => {
    try {
      const data = await gatherAllLibraryData()
      notifySyncedLibraryData(data)
    } catch (e) {
      console.error('TubeZenify: syncChannels failed', e)
    }
  }, 2000)
}

const observer = new MutationObserver((_mutations) => {
  syncChannels()
})
const observedGuideNodes = new WeakSet()

function startObserving() {
  const guide = document.querySelector('ytd-guide-renderer')
  const miniGuide = document.querySelector('ytd-mini-guide-renderer')

  if (guide && !observedGuideNodes.has(guide)) {
    observer.observe(guide, { childList: true, subtree: true })
    observedGuideNodes.add(guide)
  }
  if (miniGuide && !observedGuideNodes.has(miniGuide)) {
    observer.observe(miniGuide, { childList: true, subtree: true })
    observedGuideNodes.add(miniGuide)
  }
  // Keep bodyObserver active until the main guide renderer is attached
  return Boolean(guide)
}

const bodyObserver = new MutationObserver((mutations) => {
  for (const mutation of mutations) {
    if (mutation.addedNodes.length) {
      for (const node of mutation.addedNodes) {
        if (
          node.nodeType === 1 &&
          (node.tagName === 'YTD-GUIDE-RENDERER' ||
            node.tagName === 'YTD-MINI-GUIDE-RENDERER' ||
            node.querySelector?.('ytd-guide-renderer, ytd-mini-guide-renderer'))
        ) {
          if (startObserving()) {
            bodyObserver.disconnect()
          }
          syncChannels()
          return
        }
      }
    }
  }
})

if (!startObserving() && document.body) {
  bodyObserver.observe(document.body, { childList: true, subtree: true })
}

window.addEventListener('yt-navigate-finish', () => {
  syncChannels()
})

syncChannels()
feedController.start()
