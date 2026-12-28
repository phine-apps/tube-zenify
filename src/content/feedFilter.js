import { Identity } from '../utils/identity.js'
import { Storage, isStorageReadError } from '../utils/storage.js'
import { STORAGE_KEYS } from '../utils/constants.js'
import { sanitizeYouTubeUrl } from '../utils/navigation.js'
import {
  buildSanitizedContext,
  buildYouTubeAuthHeaders,
  sanitizeApiKey,
} from '../background/library.js'

const FILTER_BAR_ID = 'tube-zenify-feed-filter-bar'
const STYLE_ELEMENT_ID = 'tube-zenify-feed-filter-style'
const FILTERED_VIEW_ID = 'tube-zenify-filtered-view'
const FILTERED_GRID_ID = 'tube-zenify-filtered-grid'
const EMPTY_STATE_ID = 'tube-zenify-feed-empty-state'
const FILTERING_ROOT_CLASS = 'tz-feed-filtering'

const DISPLAY_PAGE_SIZE = 24
const RSS_CONCURRENCY = 6
const RSS_INITIAL_CHANNEL_BATCH = 36
const RSS_LOAD_MORE_CHANNEL_BATCH = 24
const RSS_CACHE_TTL_MS = 5 * 60 * 1000

const INITIAL_FALLBACK_MAX_PAGES = 10
const LOAD_MORE_FALLBACK_MAX_PAGES = 8
const FEED_CACHE_TTL_MS = 2 * 60 * 1000

const FOLDER_DOT_COLORS = {
  amber: '#eab308',
  violet: '#8b5cf6',
  blue: '#3b82f6',
  emerald: '#10b981',
  rose: '#f43f5e',
  slate: '#64748b',
}

function getMessage(key, fallback) {
  try {
    return chrome?.i18n?.getMessage?.(key) || fallback
  } catch (_e) {
    return fallback
  }
}

function getUiLocale() {
  try {
    return (
      chrome?.i18n?.getUILanguage?.() ||
      (typeof navigator !== 'undefined' ? navigator.language : 'en') ||
      'en'
    )
  } catch (_e) {
    return 'en'
  }
}

function extractText(field) {
  if (!field) return ''
  if (typeof field === 'string') return field
  if (field.simpleText) return field.simpleText
  if (Array.isArray(field.runs)) {
    return field.runs.map((r) => r.text || '').join('')
  }
  if (field.content) return field.content
  return ''
}

function hasControlChars(str) {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function getOwnChannel(channelsMap, id) {
  if (!channelsMap || !id || typeof id !== 'string') return null
  return Object.prototype.hasOwnProperty.call(channelsMap, id)
    ? channelsMap[id]
    : null
}

function normalizeHttpsUrl(url) {
  if (!url || typeof url !== 'string') return ''
  const trimmed = url.trim()
  if (!trimmed || hasControlChars(trimmed)) return ''
  if (trimmed.startsWith('//')) return `https:${trimmed}`
  return trimmed.startsWith('https://') ? trimmed : ''
}

function extractThumbnailUrl(thumbnailObj) {
  const thumbs = thumbnailObj?.thumbnails || thumbnailObj?.sources
  if (!Array.isArray(thumbs) || thumbs.length === 0) return ''
  const candidate = thumbs[thumbs.length - 1]?.url || thumbs[0]?.url
  return normalizeHttpsUrl(candidate)
}

function extractContinuationToken(obj) {
  const endpoint = obj?.continuationItemRenderer?.continuationEndpoint
  if (!endpoint) return null
  if (endpoint.continuationCommand?.token) {
    return endpoint.continuationCommand.token
  }
  const cmds = endpoint.commandExecutorCommand?.commands
  if (Array.isArray(cmds)) {
    for (const cmd of cmds) {
      if (cmd?.continuationCommand?.token) {
        return cmd.continuationCommand.token
      }
    }
  }
  return null
}

export function formatRelativeTime(isoDate, nowMs = Date.now(), locale) {
  if (!isoDate) return ''
  const ts = Date.parse(isoDate)
  if (!Number.isFinite(ts)) return ''
  const diffSec = Math.round((ts - nowMs) / 1000)
  const absSec = Math.abs(diffSec)
  const lang = locale || getUiLocale()

  try {
    const rtf = new Intl.RelativeTimeFormat(lang, { numeric: 'auto' })
    if (absSec < 60) return rtf.format(diffSec, 'second')
    const diffMin = Math.round(diffSec / 60)
    if (Math.abs(diffMin) < 60) return rtf.format(diffMin, 'minute')
    const diffHour = Math.round(diffSec / 3600)
    if (Math.abs(diffHour) < 24) return rtf.format(diffHour, 'hour')
    const diffDay = Math.round(diffSec / 86400)
    if (Math.abs(diffDay) < 30) return rtf.format(diffDay, 'day')
    const diffMonth = Math.round(diffDay / 30)
    if (Math.abs(diffMonth) < 12) return rtf.format(diffMonth, 'month')
    const diffYear = Math.round(diffDay / 365)
    return rtf.format(diffYear, 'year')
  } catch (_e) {
    return isoDate.slice(0, 10)
  }
}

export function formatCompactViews(rawViews, locale) {
  const num = Number(rawViews)
  if (!Number.isFinite(num) || num <= 0) return ''
  const lang = locale || getUiLocale()
  try {
    const formatted = new Intl.NumberFormat(lang, {
      notation: 'compact',
      maximumFractionDigits: 1,
    }).format(num)
    if (lang.startsWith('ja')) return `${formatted}回視聴`
    if (lang.startsWith('zh')) return `${formatted}次观看`
    return `${formatted} views`
  } catch (_e) {
    return `${num}`
  }
}

export function isSubscriptionsPage(
  pathname = typeof window !== 'undefined' ? window.location?.pathname : ''
) {
  return (
    typeof pathname === 'string' && pathname.startsWith('/feed/subscriptions')
  )
}

export function normalizeChannelName(name) {
  if (!name || typeof name !== 'string') return ''
  return name.toLowerCase().replace(/\s+/g, ' ').trim()
}

export function extractIdentifiersFromHref(href) {
  const ids = []
  const handles = []
  if (!href || typeof href !== 'string') return { ids, handles }

  let pathname = href
  try {
    if (href.startsWith('http://') || href.startsWith('https://')) {
      pathname = new URL(href).pathname
    } else {
      pathname = href.split(/[?#]/)[0]
    }
  } catch (_e) {
    pathname = href.split(/[?#]/)[0]
  }

  let decoded = pathname
  try {
    decoded = decodeURIComponent(pathname)
  } catch (_e) {
    // Keep raw pathname if malformed encoding
  }

  const trimmed = decoded.replace(/^\/+|\/+$/g, '')
  if (!trimmed) return { ids, handles }

  const segments = trimmed.split('/')
  if (segments[0] === 'channel' && segments[1]) {
    ids.push(segments[1].toLowerCase())
  } else if (segments[0].startsWith('@')) {
    handles.push(segments[0].toLowerCase())
  } else if ((segments[0] === 'c' || segments[0] === 'user') && segments[1]) {
    handles.push(`${segments[0]}/${segments[1]}`.toLowerCase())
  }

  return { ids, handles }
}

export function findFolderById(nodes, folderId) {
  if (!Array.isArray(nodes) || !folderId) return null
  for (const node of nodes) {
    if (node && typeof node === 'object' && node.type === 'folder') {
      if (node.id === folderId) return node
      const found = findFolderById(node.children, folderId)
      if (found) return found
    }
  }
  return null
}

export function collectFolderChannelIds(folderNode) {
  const result = new Set()
  if (!folderNode) return result

  const walk = (nodes) => {
    if (!Array.isArray(nodes)) return
    for (const node of nodes) {
      if (typeof node === 'string') {
        result.add(node)
      } else if (node && typeof node === 'object') {
        if (node.type === 'folder') {
          walk(node.children)
        } else if (node.id) {
          result.add(node.id)
        }
      }
    }
  }

  walk(folderNode.children)
  return result
}

export function flattenFoldersWithMeta(rootNodes, prefix = '', depth = 0) {
  if (!Array.isArray(rootNodes)) return []
  const result = []

  for (const node of rootNodes) {
    if (node && typeof node === 'object' && node.type === 'folder') {
      const label = prefix ? `${prefix} / ${node.name}` : node.name
      const channelIds = collectFolderChannelIds(node)
      result.push({
        id: node.id,
        name: node.name,
        label,
        icon: node.icon || '',
        color: node.color || 'amber',
        depth,
        channelCount: channelIds.size,
      })
      if (node.children?.length) {
        result.push(...flattenFoldersWithMeta(node.children, label, depth + 1))
      }
    }
  }

  return result
}

export function buildChannelMatcher(channelIds, channelsMap = {}) {
  const ids = new Set()
  const handles = new Set()
  const names = new Set()

  const idList = Array.isArray(channelIds)
    ? channelIds
    : Array.from(channelIds || [])

  for (const rawId of idList) {
    if (!rawId || typeof rawId !== 'string') continue
    const lowerId = rawId.toLowerCase()
    if (lowerId.startsWith('@')) {
      handles.add(lowerId)
    } else {
      ids.add(lowerId)
    }

    const meta = getOwnChannel(channelsMap, rawId)
    if (meta) {
      if (meta.url) {
        const parsed = extractIdentifiersFromHref(meta.url)
        parsed.ids.forEach((v) => ids.add(v))
        parsed.handles.forEach((v) => handles.add(v))
      }
      const normName = normalizeChannelName(meta.name)
      if (normName) names.add(normName)
    }
  }

  return { ids, handles, names }
}

/**
 * Resolves canonical UC... channel IDs for direct RSS fetching, prioritizing
 * channels currently marked live or with new content in channelsMap.
 */
export function resolveUcChannelIds(channelIds, channelsMap = {}) {
  const ucIds = []
  const seen = new Set()

  const idList = Array.isArray(channelIds)
    ? channelIds
    : Array.from(channelIds || [])

  for (const rawId of idList) {
    if (!rawId || typeof rawId !== 'string') continue
    let ucId = ''
    if (rawId.startsWith('UC')) {
      ucId = rawId
    } else {
      const meta = getOwnChannel(channelsMap, rawId)
      if (meta?.id?.startsWith('UC')) {
        ucId = meta.id
      } else if (meta?.url) {
        const match = meta.url.match(/\/channel\/(UC[A-Za-z0-9_-]+)/)
        if (match) ucId = match[1]
      }
    }

    if (ucId && !seen.has(ucId)) {
      seen.add(ucId)
      ucIds.push(ucId)
    }
  }

  // Prioritize live and newly-updated channels so freshest videos arrive first
  ucIds.sort((a, b) => {
    const metaA = getOwnChannel(channelsMap, a) || {}
    const metaB = getOwnChannel(channelsMap, b) || {}
    const scoreA = (metaA.isLive ? 2 : 0) + (metaA.hasNewContent ? 1 : 0)
    const scoreB = (metaB.isLive ? 2 : 0) + (metaB.hasNewContent ? 1 : 0)
    return scoreB - scoreA
  })

  return ucIds
}

/**
 * Parses a YouTube channel Atom RSS XML feed (/feeds/videos.xml?channel_id=UC...)
 * into normalized video objects with exact publishedAt timestamps for accurate sorting.
 */
function parseChannelRssXmlResult(xmlText, fallbackChannelId = '', locale) {
  if (!xmlText || typeof xmlText !== 'string') {
    return { ok: false, videos: [] }
  }
  if (typeof DOMParser === 'undefined') return { ok: false, videos: [] }

  const parser = new DOMParser()
  const doc = parser.parseFromString(xmlText, 'text/xml')
  if (
    !doc ||
    doc.querySelector('parsererror') ||
    doc.documentElement?.localName?.toLowerCase() !== 'feed'
  ) {
    return { ok: false, videos: [] }
  }

  const entries = Array.from(doc.getElementsByTagName('entry'))
  const videos = []

  for (const entry of entries) {
    const videoId =
      entry.getElementsByTagNameNS('*', 'videoId')[0]?.textContent?.trim() || ''
    if (!videoId) continue

    const channelId =
      entry.getElementsByTagNameNS('*', 'channelId')[0]?.textContent?.trim() ||
      fallbackChannelId

    const title =
      entry.getElementsByTagName('title')[0]?.textContent?.trim() || ''
    if (!title) continue

    const published =
      entry.getElementsByTagName('published')[0]?.textContent?.trim() || ''
    const publishedAt = Date.parse(published) || 0

    const authorEl = entry.getElementsByTagName('author')[0]
    const channelName =
      authorEl?.getElementsByTagName('name')[0]?.textContent?.trim() || ''

    const linkEl = entry.getElementsByTagName('link')[0]
    const rawHref = linkEl?.getAttribute('href') || ''
    let url = `/watch?v=${videoId}`
    if (rawHref) {
      const safeAbsUrl = sanitizeYouTubeUrl(rawHref)
      if (safeAbsUrl) {
        try {
          const parsed = new URL(safeAbsUrl)
          if (
            parsed.pathname.startsWith('/') &&
            !parsed.pathname.startsWith('//')
          ) {
            url = `${parsed.pathname}${parsed.search}` || url
          }
        } catch (_e) {
          // Keep default watch URL
        }
      }
    }

    const thumbEl = entry.getElementsByTagNameNS('*', 'thumbnail')[0]
    const thumbnail =
      normalizeHttpsUrl(thumbEl?.getAttribute('url')) ||
      `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`

    const statsEl = entry.getElementsByTagNameNS('*', 'statistics')[0]
    const views = formatCompactViews(statsEl?.getAttribute('views'), locale)

    videos.push({
      videoId,
      title,
      url,
      thumbnail,
      channelId,
      channelName,
      channelUrl: channelId ? `/channel/${channelId}` : '',
      channelAvatar: '',
      duration: '',
      isLive: false,
      views,
      publishedTime: formatRelativeTime(published, Date.now(), locale),
      publishedAt,
    })
  }

  return { ok: true, videos }
}

export function parseChannelRssXml(xmlText, fallbackChannelId = '', locale) {
  return parseChannelRssXmlResult(xmlText, fallbackChannelId, locale).videos
}

async function fetchChannelRssVideosResult(channelId, fetchImpl = fetch) {
  if (!channelId || !channelId.startsWith('UC')) {
    return { ok: false, videos: [] }
  }
  try {
    const res = await fetchImpl(
      `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`,
      { credentials: 'omit' }
    )
    if (!res.ok) return { ok: false, videos: [] }
    const xmlText = await res.text()
    return parseChannelRssXmlResult(xmlText, channelId)
  } catch (_e) {
    return { ok: false, videos: [] }
  }
}

/**
 * Fetches a single channel's latest 15 videos directly via YouTube's same-origin RSS feed.
 */
export async function fetchChannelRssVideos(channelId, fetchImpl = fetch) {
  const result = await fetchChannelRssVideosResult(channelId, fetchImpl)
  return result.videos
}

/**
 * Fetches RSS feeds for multiple channels in controlled parallel batches.
 */
export async function fetchFolderRssVideos(
  ucChannelIds,
  { fetchImpl = fetch, cache = null, concurrency = RSS_CONCURRENCY } = {}
) {
  if (!Array.isArray(ucChannelIds) || ucChannelIds.length === 0) return []

  const resultsByChannel = new Array(ucChannelIds.length)
  let nextIdx = 0

  const worker = async () => {
    while (nextIdx < ucChannelIds.length) {
      const idx = nextIdx++
      const cid = ucChannelIds[idx]

      if (cache) {
        const cached = cache.get(cid)
        if (cached && Date.now() - cached.ts < RSS_CACHE_TTL_MS) {
          resultsByChannel[idx] = cached.videos
          continue
        }
      }

      const { ok, videos } = await fetchChannelRssVideosResult(cid, fetchImpl)
      if (cache && ok) {
        cache.set(cid, { videos, ts: Date.now() })
      }
      resultsByChannel[idx] = videos
    }
  }

  const workerCount = Math.min(concurrency, ucChannelIds.length)
  await Promise.all(Array.from({ length: workerCount }, () => worker()))

  const merged = []
  const seen = new Set()
  for (const list of resultsByChannel) {
    if (!Array.isArray(list)) continue
    for (const v of list) {
      if (!v?.videoId || seen.has(v.videoId)) continue
      seen.add(v.videoId)
      merged.push(v)
    }
  }

  merged.sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0))
  return merged
}

function extractVideoFromClassicRenderer(v) {
  if (!v || !v.videoId) return null
  const videoId = v.videoId
  const title = extractText(v.title)
  if (!title) return null

  const ownerRun =
    v.ownerText?.runs?.[0] ||
    v.longBylineText?.runs?.[0] ||
    v.shortBylineText?.runs?.[0]
  const channelName =
    extractText(v.ownerText) ||
    extractText(v.longBylineText) ||
    extractText(v.shortBylineText)

  const thumbLinkRenderer =
    v.channelThumbnailSupportedRenderers?.channelThumbnailWithLinkRenderer
  const browseEndpoint =
    ownerRun?.navigationEndpoint?.browseEndpoint ||
    thumbLinkRenderer?.navigationEndpoint?.browseEndpoint

  const channelId = browseEndpoint?.browseId || ''
  const channelUrl =
    browseEndpoint?.canonicalBaseUrl ||
    ownerRun?.navigationEndpoint?.commandMetadata?.webCommandMetadata?.url ||
    thumbLinkRenderer?.navigationEndpoint?.commandMetadata?.webCommandMetadata
      ?.url ||
    (channelId ? `/channel/${channelId}` : '')

  const channelAvatar =
    extractThumbnailUrl(thumbLinkRenderer?.thumbnail) ||
    extractThumbnailUrl(v.channelThumbnail)

  const thumbnail =
    extractThumbnailUrl(v.thumbnail) ||
    `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`

  let duration = extractText(v.lengthText)
  let isLive = false

  if (Array.isArray(v.badges)) {
    isLive = v.badges.some(
      (b) => b?.metadataBadgeRenderer?.style === 'BADGE_STYLE_TYPE_LIVE_NOW'
    )
  }
  if (Array.isArray(v.thumbnailOverlays)) {
    for (const overlay of v.thumbnailOverlays) {
      const ts = overlay?.thumbnailOverlayTimeStatusRenderer
      if (!ts) continue
      if (ts.style === 'LIVE') isLive = true
      if (!duration) duration = extractText(ts.text)
    }
  }

  const views =
    extractText(v.shortViewCountText) || extractText(v.viewCountText)
  const publishedTime = extractText(v.publishedTimeText)
  const navUrl =
    v.navigationEndpoint?.commandMetadata?.webCommandMetadata?.url ||
    `/watch?v=${videoId}`

  return {
    videoId,
    title,
    url: navUrl,
    thumbnail,
    channelId,
    channelName,
    channelUrl,
    channelAvatar,
    duration,
    isLive,
    views,
    publishedTime,
  }
}

function extractVideoFromLockupViewModel(lockup) {
  if (!lockup || typeof lockup !== 'object') return null
  if (lockup.contentType === 'LOCKUP_CONTENT_TYPE_PLAYLIST') return null

  const onTap = lockup.rendererContext?.commandContext?.onTap
  const tapCommand =
    onTap?.innertubeCommand ||
    onTap?.serialCommand?.commands?.find((c) => c?.innertubeCommand)
      ?.innertubeCommand ||
    null

  const videoId = lockup.contentId || tapCommand?.watchEndpoint?.videoId || ''
  const isPlaylistTarget =
    Boolean(tapCommand?.browseEndpoint?.browseId?.startsWith('VL')) ||
    ((videoId.startsWith('PL') || videoId.startsWith('VL')) &&
      videoId.length !== 11)
  if (!videoId || isPlaylistTarget) {
    return null
  }

  const metaVm = lockup.metadata?.lockupMetadataViewModel
  const title = extractText(metaVm?.title)
  if (!title) return null

  const thumbVm = lockup.contentImage?.thumbnailViewModel
  const thumbnail =
    extractThumbnailUrl(thumbVm?.image) ||
    `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`

  let duration = ''
  let isLive = false
  if (Array.isArray(thumbVm?.overlays)) {
    for (const overlay of thumbVm.overlays) {
      const badges =
        overlay?.thumbnailOverlayBadgeViewModel?.thumbnailBadges || []
      for (const b of badges) {
        const badgeVm = b?.thumbnailBadgeViewModel
        if (!badgeVm) continue
        if (badgeVm.badgeStyle === 'THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE') {
          isLive = true
        }
        if (!duration && badgeVm.text) {
          duration = badgeVm.text
        }
      }
    }
  }

  const avatarVm = metaVm?.image?.decoratedAvatarViewModel
  const channelAvatar = extractThumbnailUrl(
    avatarVm?.avatar?.avatarViewModel?.image
  )
  const avatarCommand =
    avatarVm?.rendererContext?.commandContext?.onTap?.innertubeCommand

  let channelId = avatarCommand?.browseEndpoint?.browseId || ''
  let channelUrl =
    avatarCommand?.browseEndpoint?.canonicalBaseUrl ||
    avatarCommand?.commandMetadata?.webCommandMetadata?.url ||
    ''

  const rows =
    metaVm?.metadata?.contentMetadataViewModel?.metadataRows ||
    metaVm?.metadata?.contentMetadataViewModel?.contentRows ||
    []

  let channelName = ''
  let views = ''
  let publishedTime = ''

  if (rows[0]?.metadataParts?.[0]) {
    channelName = extractText(rows[0].metadataParts[0].text)
    const runs = rows[0].metadataParts[0].text?.commandRuns || []
    for (const run of runs) {
      const cmd = run?.onTap?.innertubeCommand
      if (!channelId && cmd?.browseEndpoint?.browseId) {
        channelId = cmd.browseEndpoint.browseId
      }
      if (!channelUrl && cmd?.browseEndpoint?.canonicalBaseUrl) {
        channelUrl = cmd.browseEndpoint.canonicalBaseUrl
      }
      if (!channelUrl && cmd?.commandMetadata?.webCommandMetadata?.url) {
        channelUrl = cmd.commandMetadata.webCommandMetadata.url
      }
    }
  }

  if (rows[1]?.metadataParts?.length) {
    views = extractText(rows[1].metadataParts[0]?.text)
    publishedTime = extractText(rows[1].metadataParts[1]?.text)
  }

  if (!channelUrl && channelId) {
    channelUrl = `/channel/${channelId}`
  }

  const url =
    tapCommand?.commandMetadata?.webCommandMetadata?.url ||
    `/watch?v=${videoId}`

  return {
    videoId,
    title,
    url,
    thumbnail,
    channelId,
    channelName,
    channelUrl,
    channelAvatar,
    duration,
    isLive,
    views,
    publishedTime,
  }
}

/**
 * Extracts normalized video entries and the next continuation token from
 * an InnerTube FEsubscriptions browse/continuation JSON response.
 */
export function extractVideosAndContinuation(
  data,
  results = { videos: [], continuation: null }
) {
  const seenIds = new Set(results.videos.map((v) => v.videoId))
  const visited = new WeakSet()

  const walk = (obj) => {
    if (!obj || typeof obj !== 'object' || visited.has(obj)) return
    visited.add(obj)

    if (obj.videoRenderer || obj.gridVideoRenderer) {
      const parsed = extractVideoFromClassicRenderer(
        obj.videoRenderer || obj.gridVideoRenderer
      )
      if (parsed && !seenIds.has(parsed.videoId)) {
        seenIds.add(parsed.videoId)
        results.videos.push(parsed)
      }
      return
    }

    if (obj.lockupViewModel) {
      const parsed = extractVideoFromLockupViewModel(obj.lockupViewModel)
      if (parsed && !seenIds.has(parsed.videoId)) {
        seenIds.add(parsed.videoId)
        results.videos.push(parsed)
      }
      return
    }

    if (obj.continuationItemRenderer) {
      const token = extractContinuationToken(obj)
      if (token) results.continuation = token
    }

    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) {
        walk(obj[i])
      }
      return
    }

    const keys = Object.keys(obj)
    for (let i = 0; i < keys.length; i++) {
      walk(obj[keys[i]])
    }
  }

  walk(data)
  return results
}

export function doesVideoMatch(video, matcher) {
  if (!matcher) return true
  if (!video) return false

  if (video.channelId && matcher.ids.has(video.channelId.toLowerCase())) {
    return true
  }

  if (video.channelUrl) {
    const parsed = extractIdentifiersFromHref(video.channelUrl)
    for (const id of parsed.ids) {
      if (matcher.ids.has(id)) return true
    }
    for (const handle of parsed.handles) {
      if (matcher.handles.has(handle)) return true
    }
  }

  const normName = normalizeChannelName(video.channelName)
  if (normName && matcher.names.has(normName)) {
    return true
  }

  return false
}

/**
 * Fallback: fetches one page of YouTube's Subscriptions feed (FEsubscriptions)
 * via InnerTube JSON API in memory.
 */
export async function fetchSubscriptionsPage({
  creds,
  continuation = null,
  fetchImpl = fetch,
}) {
  const safeKey = sanitizeApiKey(creds?.apiKey)
  if (!safeKey || !creds?.context) {
    throw new Error('Missing YouTube API credentials')
  }

  const sanitizedContext = buildSanitizedContext(creds.context)
  const authHeaders = await buildYouTubeAuthHeaders(creds.sapisid, {
    sessionIndex: creds.sessionIndex,
    delegatedSessionId: creds.delegatedSessionId,
    visitorData: creds.visitorData,
  })

  const body = continuation
    ? { context: sanitizedContext, continuation }
    : { context: sanitizedContext, browseId: 'FEsubscriptions' }

  const res = await fetchImpl(
    `https://www.youtube.com/youtubei/v1/browse?key=${encodeURIComponent(safeKey)}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Youtube-Client-Name': '1',
        'X-Youtube-Client-Version': creds.clientVersion || '2.20240315.01.00',
        ...authHeaders,
      },
      body: JSON.stringify(body),
      credentials: 'include',
    }
  )

  if (!res.ok) {
    throw new Error(`Subscriptions API returned HTTP ${res.status}`)
  }

  const json = await res.json()
  return extractVideosAndContinuation(json)
}

function setRootFilteringClass(doc, active) {
  const rootEl = doc?.documentElement
  if (!rootEl) return
  if (active) {
    if (!rootEl.classList.contains(FILTERING_ROOT_CLASS)) {
      rootEl.classList.add(FILTERING_ROOT_CLASS)
    }
  } else if (rootEl.classList.contains(FILTERING_ROOT_CLASS)) {
    rootEl.classList.remove(FILTERING_ROOT_CLASS)
  }
}

function ensureFilterStyles(doc = document) {
  if (doc.getElementById(STYLE_ELEMENT_ID)) return
  const style = doc.createElement('style')
  style.id = STYLE_ELEMENT_ID
  style.textContent = `
    /*
     * Zero-flicker folder feed mode:
     * Hide YouTube's native #contents grid completely while a folder filter is active,
     * and display only pre-filtered matching videos in our dedicated clean grid.
     */
    html.${FILTERING_ROOT_CLASS} ytd-browse[page-subtype="subscriptions"] ytd-rich-grid-renderer > #contents,
    html.${FILTERING_ROOT_CLASS} ytd-browse[page-subtype="subscriptions"] ytd-section-list-renderer > #contents {
      display: none !important;
    }

    #${FILTER_BAR_ID} {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
      width: calc(100% - 32px);
      align-self: stretch;
      padding: 10px 16px;
      margin: 8px 16px 4px 16px;
      border-radius: 12px;
      background: #f2f2f2;
      color: #0f0f0f;
      border: 1px solid #e0e0e0;
      font-family: "Roboto", "Arial", sans-serif;
      font-size: 13px;
      line-height: 1.4;
      box-sizing: border-box;
    }
    #${FILTER_BAR_ID} .tz-bar-label {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-weight: 600;
      font-size: 12px;
      color: #444444;
      margin-right: 4px;
      user-select: none;
    }
    #${FILTER_BAR_ID} .tz-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 12px;
      border-radius: 999px;
      border: 1px solid #d0d0d0;
      background: #ffffff;
      color: #0f0f0f;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      transition: background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease;
    }
    #${FILTER_BAR_ID} .tz-chip:hover {
      background: #e5e5e5;
    }
    #${FILTER_BAR_ID} .tz-chip[aria-pressed="true"] {
      background: #0f0f0f;
      color: #ffffff;
      border-color: #0f0f0f;
      font-weight: 600;
    }
    #${FILTER_BAR_ID} .tz-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      flex-shrink: 0;
    }
    #${FILTER_BAR_ID} .tz-count {
      margin-left: auto;
      font-size: 12px;
      color: #555555;
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }
    #${FILTER_BAR_ID} .tz-load-btn {
      padding: 4px 10px;
      border-radius: 999px;
      border: 1px solid #065fd4;
      background: transparent;
      color: #065fd4;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    #${FILTER_BAR_ID} .tz-load-btn:hover {
      background: rgba(6, 95, 212, 0.1);
    }
    #${FILTER_BAR_ID} .tz-load-btn:disabled {
      opacity: 0.5;
      cursor: default;
    }

    #${FILTERED_VIEW_ID} {
      width: 100%;
      align-self: stretch;
      padding: 12px 16px 36px 16px;
      box-sizing: border-box;
      font-family: "Roboto", "Arial", sans-serif;
    }
    #${FILTERED_GRID_ID} {
      width: 100%;
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
      gap: 24px 16px;
    }
    #${FILTERED_GRID_ID} .tz-video-card {
      display: flex;
      flex-direction: column;
      min-width: 0;
    }
    #${FILTERED_GRID_ID} .tz-thumb-link {
      position: relative;
      display: block;
      width: 100%;
      aspect-ratio: 16 / 9;
      border-radius: 12px;
      overflow: hidden;
      background: #e5e5e5;
      text-decoration: none;
    }
    #${FILTERED_GRID_ID} .tz-thumb-img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    #${FILTERED_GRID_ID} .tz-badge {
      position: absolute;
      right: 6px;
      bottom: 6px;
      padding: 2px 6px;
      border-radius: 4px;
      background: rgba(0, 0, 0, 0.82);
      color: #ffffff;
      font-size: 12px;
      font-weight: 600;
      line-height: 1.3;
    }
    #${FILTERED_GRID_ID} .tz-badge.tz-badge-live {
      background: #cc0000;
    }
    #${FILTERED_GRID_ID} .tz-card-body {
      display: flex;
      gap: 12px;
      margin-top: 10px;
      min-width: 0;
    }
    #${FILTERED_GRID_ID} .tz-avatar-link {
      flex-shrink: 0;
      width: 36px;
      height: 36px;
      border-radius: 50%;
      overflow: hidden;
      background: #d9d9d9;
      display: block;
    }
    #${FILTERED_GRID_ID} .tz-avatar-img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    #${FILTERED_GRID_ID} .tz-card-meta {
      display: flex;
      flex-direction: column;
      min-width: 0;
      flex: 1;
    }
    #${FILTERED_GRID_ID} .tz-video-title {
      color: #0f0f0f;
      font-size: 15px;
      font-weight: 600;
      line-height: 1.35;
      text-decoration: none;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
      margin-bottom: 4px;
    }
    #${FILTERED_GRID_ID} .tz-video-title:hover {
      text-decoration: underline;
    }
    #${FILTERED_GRID_ID} .tz-channel-name {
      color: #606060;
      font-size: 13px;
      line-height: 1.4;
      text-decoration: none;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    #${FILTERED_GRID_ID} .tz-channel-name:hover {
      color: #0f0f0f;
    }
    #${FILTERED_GRID_ID} .tz-video-stats {
      color: #606060;
      font-size: 13px;
      line-height: 1.4;
    }

    #${FILTERED_VIEW_ID} .tz-grid-footer {
      display: flex;
      justify-content: center;
      align-items: center;
      gap: 12px;
      padding-top: 24px;
    }
    #${FILTERED_VIEW_ID} .tz-loading-pill {
      font-size: 13px;
      color: #555555;
      padding: 8px 16px;
      border-radius: 999px;
      background: #f2f2f2;
      border: 1px solid #e0e0e0;
    }
    #${FILTERED_VIEW_ID} .tz-footer-load-btn {
      padding: 8px 20px;
      border-radius: 999px;
      border: 1px solid #065fd4;
      background: transparent;
      color: #065fd4;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
    }
    #${FILTERED_VIEW_ID} .tz-footer-load-btn:hover {
      background: rgba(6, 95, 212, 0.1);
    }

    #${EMPTY_STATE_ID} {
      width: calc(100% - 32px);
      align-self: stretch;
      box-sizing: border-box;
      margin: 12px 16px;
      padding: 16px 20px;
      border-radius: 12px;
      background: #f2f2f2;
      color: #333333;
      border: 1px solid #e0e0e0;
      font-family: "Roboto", "Arial", sans-serif;
      font-size: 14px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
    #${EMPTY_STATE_ID} .tz-empty-actions {
      display: flex;
      gap: 8px;
    }
    #${EMPTY_STATE_ID} .tz-empty-load-btn {
      padding: 6px 12px;
      border-radius: 999px;
      border: 1px solid #065fd4;
      background: transparent;
      color: #065fd4;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
    }
    #${EMPTY_STATE_ID} .tz-empty-clear-btn {
      padding: 6px 12px;
      border-radius: 999px;
      border: 1px solid #0f0f0f;
      background: #0f0f0f;
      color: #ffffff;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
    }

    /* YouTube Dark Theme overrides */
    html[dark] #${FILTER_BAR_ID},
    ytd-app[dark] #${FILTER_BAR_ID} {
      background: #212121;
      color: #f1f1f1;
      border-color: rgba(255, 255, 255, 0.16);
    }
    html[dark] #${FILTER_BAR_ID} .tz-bar-label,
    ytd-app[dark] #${FILTER_BAR_ID} .tz-bar-label,
    html[dark] #${FILTER_BAR_ID} .tz-count,
    ytd-app[dark] #${FILTER_BAR_ID} .tz-count {
      color: #aaaaaa;
    }
    html[dark] #${FILTER_BAR_ID} .tz-chip,
    ytd-app[dark] #${FILTER_BAR_ID} .tz-chip {
      background: #303030;
      color: #f1f1f1;
      border-color: rgba(255, 255, 255, 0.24);
    }
    html[dark] #${FILTER_BAR_ID} .tz-chip:hover,
    ytd-app[dark] #${FILTER_BAR_ID} .tz-chip:hover {
      background: #424242;
    }
    html[dark] #${FILTER_BAR_ID} .tz-chip[aria-pressed="true"],
    ytd-app[dark] #${FILTER_BAR_ID} .tz-chip[aria-pressed="true"] {
      background: #f1f1f1;
      color: #0f0f0f;
      border-color: #f1f1f1;
    }
    html[dark] #${FILTER_BAR_ID} .tz-load-btn,
    ytd-app[dark] #${FILTER_BAR_ID} .tz-load-btn,
    html[dark] #${FILTERED_VIEW_ID} .tz-footer-load-btn,
    ytd-app[dark] #${FILTERED_VIEW_ID} .tz-footer-load-btn,
    html[dark] #${EMPTY_STATE_ID} .tz-empty-load-btn,
    ytd-app[dark] #${EMPTY_STATE_ID} .tz-empty-load-btn {
      color: #3ea6ff;
      border-color: rgba(62, 166, 255, 0.6);
    }
    html[dark] #${FILTER_BAR_ID} .tz-load-btn:hover,
    ytd-app[dark] #${FILTER_BAR_ID} .tz-load-btn:hover,
    html[dark] #${FILTERED_VIEW_ID} .tz-footer-load-btn:hover,
    ytd-app[dark] #${FILTERED_VIEW_ID} .tz-footer-load-btn:hover,
    html[dark] #${EMPTY_STATE_ID} .tz-empty-load-btn:hover,
    ytd-app[dark] #${EMPTY_STATE_ID} .tz-empty-load-btn:hover {
      background: rgba(62, 166, 255, 0.16);
    }
    html[dark] #${FILTERED_GRID_ID} .tz-thumb-link,
    ytd-app[dark] #${FILTERED_GRID_ID} .tz-thumb-link,
    html[dark] #${FILTERED_GRID_ID} .tz-avatar-link,
    ytd-app[dark] #${FILTERED_GRID_ID} .tz-avatar-link {
      background: #272727;
    }
    html[dark] #${FILTERED_GRID_ID} .tz-video-title,
    ytd-app[dark] #${FILTERED_GRID_ID} .tz-video-title {
      color: #f1f1f1;
    }
    html[dark] #${FILTERED_GRID_ID} .tz-channel-name,
    ytd-app[dark] #${FILTERED_GRID_ID} .tz-channel-name,
    html[dark] #${FILTERED_GRID_ID} .tz-video-stats,
    ytd-app[dark] #${FILTERED_GRID_ID} .tz-video-stats {
      color: #aaaaaa;
    }
    html[dark] #${FILTERED_GRID_ID} .tz-channel-name:hover,
    ytd-app[dark] #${FILTERED_GRID_ID} .tz-channel-name:hover {
      color: #f1f1f1;
    }
    html[dark] #${FILTERED_VIEW_ID} .tz-loading-pill,
    ytd-app[dark] #${FILTERED_VIEW_ID} .tz-loading-pill,
    html[dark] #${EMPTY_STATE_ID},
    ytd-app[dark] #${EMPTY_STATE_ID} {
      background: #212121;
      color: #e5e5e5;
      border-color: rgba(255, 255, 255, 0.16);
    }
    html[dark] #${EMPTY_STATE_ID} .tz-empty-clear-btn,
    ytd-app[dark] #${EMPTY_STATE_ID} .tz-empty-clear-btn {
      background: #f1f1f1;
      color: #0f0f0f;
      border-color: #f1f1f1;
    }
  `
  ;(doc.head || doc.documentElement).appendChild(style)
}

function findFilterBarMountTarget(doc = document) {
  const subBrowse = doc.querySelector(
    'ytd-browse[page-subtype="subscriptions"]:not([hidden])'
  )
  const scope = subBrowse || doc.querySelector('ytd-browse:not([hidden])')
  if (!scope) return null

  const primary =
    scope.querySelector('ytd-rich-grid-renderer') ||
    scope.querySelector('ytd-section-list-renderer') ||
    scope.querySelector('#primary') ||
    scope.querySelector('ytd-two-column-browse-results-renderer')
  return primary || scope
}

function buildFoldersKey(folders) {
  return folders
    .map((f) => `${f.id}|${f.label}|${f.icon || ''}|${f.color || ''}`)
    .join(';')
}

function sanitizeFeedHref(rawUrl, fallback) {
  if (!rawUrl || typeof rawUrl !== 'string') return fallback
  const trimmed = rawUrl.trim()
  if (!trimmed || hasControlChars(trimmed)) return fallback
  const validated = sanitizeYouTubeUrl(trimmed)
  if (!validated) return fallback
  try {
    const parsed = new URL(validated)
    if (!parsed.pathname.startsWith('/') || parsed.pathname.startsWith('//')) {
      return fallback
    }
    if (trimmed.startsWith('/')) {
      return `${parsed.pathname}${parsed.search}${parsed.hash}`
    }
  } catch (_e) {
    return fallback
  }
  return validated
}

function createVideoCardElement(doc, video, channelsMap = {}) {
  const card = doc.createElement('article')
  card.className = 'tz-video-card'
  card.dataset.videoId = video.videoId

  const defaultVideoUrl = `/watch?v=${encodeURIComponent(video.videoId)}`
  const safeVideoUrl = sanitizeFeedHref(video.url, defaultVideoUrl)
  const defaultChannelUrl = video.channelId
    ? video.channelId.startsWith('@')
      ? `/@${encodeURIComponent(video.channelId.slice(1))}`
      : `/channel/${encodeURIComponent(video.channelId)}`
    : ''
  const safeChannelUrl = sanitizeFeedHref(video.channelUrl, defaultChannelUrl)

  const thumbLink = doc.createElement('a')
  thumbLink.className = 'tz-thumb-link'
  thumbLink.href = safeVideoUrl

  const img = doc.createElement('img')
  img.className = 'tz-thumb-img'
  img.src =
    normalizeHttpsUrl(video.thumbnail) ||
    `https://i.ytimg.com/vi/${encodeURIComponent(video.videoId)}/hqdefault.jpg`
  img.alt = video.title || ''
  img.loading = 'lazy'
  thumbLink.appendChild(img)

  if (video.isLive) {
    const liveBadge = doc.createElement('span')
    liveBadge.className = 'tz-badge tz-badge-live'
    liveBadge.textContent = getMessage('filterLive', 'LIVE')
    thumbLink.appendChild(liveBadge)
  } else if (video.duration) {
    const durBadge = doc.createElement('span')
    durBadge.className = 'tz-badge'
    durBadge.textContent = video.duration
    thumbLink.appendChild(durBadge)
  }

  card.appendChild(thumbLink)

  const body = doc.createElement('div')
  body.className = 'tz-card-body'

  const fallbackMeta = getOwnChannel(channelsMap, video.channelId)
  const avatarUrl =
    normalizeHttpsUrl(video.channelAvatar) ||
    normalizeHttpsUrl(fallbackMeta?.icon) ||
    ''
  if (avatarUrl) {
    const avatarLink = doc.createElement(safeChannelUrl ? 'a' : 'span')
    avatarLink.className = 'tz-avatar-link'
    if (safeChannelUrl) avatarLink.href = safeChannelUrl
    const avatarImg = doc.createElement('img')
    avatarImg.className = 'tz-avatar-img'
    avatarImg.src = avatarUrl
    avatarImg.alt = video.channelName || ''
    avatarImg.loading = 'lazy'
    avatarLink.appendChild(avatarImg)
    body.appendChild(avatarLink)
  }

  const meta = doc.createElement('div')
  meta.className = 'tz-card-meta'

  const titleLink = doc.createElement('a')
  titleLink.className = 'tz-video-title'
  titleLink.href = safeVideoUrl
  titleLink.title = video.title || ''
  titleLink.textContent = video.title || ''
  meta.appendChild(titleLink)

  const displayChannel = video.channelName || fallbackMeta?.name || ''
  if (displayChannel) {
    const channelLink = doc.createElement(safeChannelUrl ? 'a' : 'span')
    channelLink.className = 'tz-channel-name'
    if (safeChannelUrl) channelLink.href = safeChannelUrl
    channelLink.textContent = displayChannel
    meta.appendChild(channelLink)
  }

  const statParts = [video.views, video.publishedTime].filter(Boolean)
  if (statParts.length > 0) {
    const statsEl = doc.createElement('div')
    statsEl.className = 'tz-video-stats'
    statsEl.textContent = statParts.join(' • ')
    meta.appendChild(statsEl)
  }

  body.appendChild(meta)
  card.appendChild(body)

  return card
}

/**
 * Renders the dedicated filtered video grid in an append-only manner so
 * existing cards are never redrawn when additional videos are revealed.
 */
export function renderFilteredFeedGrid({
  doc = document,
  bar = null,
  activeFolderId = null,
  videos = [],
  channelsMap = {},
  isLoading = false,
  hasMore = false,
  onLoadMore = null,
}) {
  const existingView = doc.getElementById(FILTERED_VIEW_ID)

  if (
    !activeFolderId ||
    !bar ||
    !bar.isConnected ||
    (!isLoading && videos.length === 0)
  ) {
    existingView?.remove()
    return null
  }

  let view = existingView
  let grid = view?.querySelector(`#${FILTERED_GRID_ID}`)
  let footer = view?.querySelector('.tz-grid-footer')

  if (!view || !grid || !footer) {
    view = view || doc.createElement('div')
    view.id = FILTERED_VIEW_ID
    view.textContent = ''

    grid = doc.createElement('div')
    grid.id = FILTERED_GRID_ID
    view.appendChild(grid)

    footer = doc.createElement('div')
    footer.className = 'tz-grid-footer'
    view.appendChild(footer)
  }

  if (view.previousElementSibling !== bar) {
    bar.insertAdjacentElement('afterend', view)
  }

  // Reset grid cards if the active folder changed
  if (grid.dataset.folderId !== activeFolderId) {
    grid.dataset.folderId = activeFolderId
    grid.textContent = ''
  }

  // Deduplicate desired videos while preserving sorted order
  const desiredVideos = []
  const desiredIds = new Set()
  for (const video of videos) {
    if (!video?.videoId || desiredIds.has(video.videoId)) continue
    desiredIds.add(video.videoId)
    desiredVideos.push(video)
  }

  // Index existing cards and remove any cards no longer in the desired list
  const existingCards = new Map()
  Array.from(grid.querySelectorAll('.tz-video-card')).forEach((el) => {
    const vid = el.dataset.videoId
    if (!vid || !desiredIds.has(vid) || existingCards.has(vid)) {
      el.remove()
    } else {
      existingCards.set(vid, el)
    }
  })

  // Reconcile DOM order in place, reusing existing card elements without redrawing them
  for (let i = 0; i < desiredVideos.length; i++) {
    const video = desiredVideos[i]
    const existingCard = existingCards.get(video.videoId)
    let card = existingCard
    if (card) {
      // Hydrate missing avatar or channel name when channelsMap updates asynchronously
      const fallbackMeta = getOwnChannel(channelsMap, video.channelId)
      const avatarUrl =
        normalizeHttpsUrl(video.channelAvatar) ||
        normalizeHttpsUrl(fallbackMeta?.icon) ||
        ''
      const defaultChannelUrl = video.channelId
        ? video.channelId.startsWith('@')
          ? `/@${encodeURIComponent(video.channelId.slice(1))}`
          : `/channel/${encodeURIComponent(video.channelId)}`
        : ''
      const safeChannelUrl = sanitizeFeedHref(
        video.channelUrl,
        defaultChannelUrl
      )
      const body = card.querySelector('.tz-card-body')
      if (body && avatarUrl && !body.querySelector('.tz-avatar-link')) {
        const avatarLink = doc.createElement(safeChannelUrl ? 'a' : 'span')
        avatarLink.className = 'tz-avatar-link'
        if (safeChannelUrl) avatarLink.href = safeChannelUrl
        const avatarImg = doc.createElement('img')
        avatarImg.className = 'tz-avatar-img'
        avatarImg.src = avatarUrl
        avatarImg.alt = video.channelName || fallbackMeta?.name || ''
        avatarImg.loading = 'lazy'
        avatarLink.appendChild(avatarImg)
        body.prepend(avatarLink)
      }
      const meta = card.querySelector('.tz-card-meta')
      const displayChannel = video.channelName || fallbackMeta?.name || ''
      if (meta && displayChannel && !meta.querySelector('.tz-channel-name')) {
        const channelLink = doc.createElement(safeChannelUrl ? 'a' : 'span')
        channelLink.className = 'tz-channel-name'
        if (safeChannelUrl) channelLink.href = safeChannelUrl
        channelLink.textContent = displayChannel
        const statsEl = meta.querySelector('.tz-video-stats')
        if (statsEl) meta.insertBefore(channelLink, statsEl)
        else meta.appendChild(channelLink)
      }
    } else {
      card = createVideoCardElement(doc, video, channelsMap)
    }
    const currentAtIndex = grid.children[i] || null
    if (currentAtIndex !== card) {
      grid.insertBefore(card, currentAtIndex)
    }
  }

  // Update footer state cleanly
  footer.textContent = ''
  if (isLoading) {
    const pill = doc.createElement('span')
    pill.className = 'tz-loading-pill'
    pill.textContent = getMessage(
      'feedFilterLoading',
      'Scanning subscriptions...'
    )
    footer.appendChild(pill)
  } else if (hasMore && onLoadMore && videos.length > 0) {
    const loadMoreBtn = doc.createElement('button')
    loadMoreBtn.type = 'button'
    loadMoreBtn.className = 'tz-footer-load-btn'
    loadMoreBtn.textContent = getMessage('feedFilterLoadMore', 'Load more')
    loadMoreBtn.addEventListener('click', (e) => {
      e.preventDefault()
      onLoadMore()
    })
    footer.appendChild(loadMoreBtn)
  }

  return view
}

export function renderFeedFilterBar({
  doc = document,
  folders = [],
  activeFolderId = null,
  stats = { total: 0, visible: 0, hidden: 0 },
  isLoading = false,
  hasMore = false,
  onSelectFolder,
  onLoadMore,
}) {
  const existingBar = doc.getElementById(FILTER_BAR_ID)
  const existingEmpty = doc.getElementById(EMPTY_STATE_ID)

  if (
    !isSubscriptionsPage(doc.defaultView?.location?.pathname) ||
    folders.length === 0
  ) {
    existingBar?.remove()
    existingEmpty?.remove()
    doc.getElementById(FILTERED_VIEW_ID)?.remove()
    return null
  }

  const mountTarget = findFilterBarMountTarget(doc)
  if (!mountTarget) return null

  ensureFilterStyles(doc)

  const foldersKey = buildFoldersKey(folders)
  let bar = existingBar
  const needsRebuild =
    !bar ||
    !bar.isConnected ||
    bar.parentElement !== mountTarget ||
    bar.dataset.foldersKey !== foldersKey

  if (needsRebuild) {
    bar = bar || doc.createElement('div')
    bar.id = FILTER_BAR_ID
    bar.dataset.foldersKey = foldersKey
    bar.setAttribute('role', 'region')
    bar.setAttribute(
      'aria-label',
      getMessage('feedFilterAriaLabel', 'TubeZenify Folder Filter')
    )
    bar.textContent = ''

    const label = doc.createElement('span')
    label.className = 'tz-bar-label'
    label.textContent = 'TubeZenify'
    bar.appendChild(label)

    const createChip = ({ id, text, icon, color }) => {
      const btn = doc.createElement('button')
      btn.type = 'button'
      btn.className = 'tz-chip'
      btn.dataset.folderId = id || ''
      btn.setAttribute('aria-pressed', 'false')

      if (icon) {
        const iconSpan = doc.createElement('span')
        iconSpan.textContent = icon
        btn.appendChild(iconSpan)
      } else if (color && id) {
        const dot = doc.createElement('span')
        dot.className = 'tz-dot'
        dot.style.backgroundColor =
          FOLDER_DOT_COLORS[color] || FOLDER_DOT_COLORS.amber
        btn.appendChild(dot)
      }

      const textSpan = doc.createElement('span')
      textSpan.textContent = text
      btn.appendChild(textSpan)

      btn.addEventListener('click', (e) => {
        e.preventDefault()
        e.stopPropagation()
        onSelectFolder?.(id)
      })

      return btn
    }

    bar.appendChild(
      createChip({
        id: null,
        text: getMessage('feedFilterAll', 'All'),
      })
    )

    folders.forEach((folder) => {
      bar.appendChild(
        createChip({
          id: folder.id,
          text: folder.label,
          icon: folder.icon,
          color: folder.color,
        })
      )
    })

    const countWrap = doc.createElement('span')
    countWrap.className = 'tz-count'
    countWrap.style.display = 'none'

    const countText = doc.createElement('span')
    countText.className = 'tz-count-text'
    countWrap.appendChild(countText)

    const loadBtn = doc.createElement('button')
    loadBtn.type = 'button'
    loadBtn.className = 'tz-load-btn'
    loadBtn.textContent = getMessage('feedFilterLoadMore', 'Load more')
    loadBtn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      onLoadMore?.()
    })
    countWrap.appendChild(loadBtn)

    bar.appendChild(countWrap)

    if (!bar.isConnected || bar.parentElement !== mountTarget) {
      mountTarget.prepend(bar)
    }
  }

  // Update active chip state and counter IN PLACE without rebuilding the bar DOM
  const activeKey = activeFolderId || ''
  bar.querySelectorAll('button.tz-chip').forEach((chip) => {
    const shouldPress = chip.dataset.folderId === activeKey ? 'true' : 'false'
    if (chip.getAttribute('aria-pressed') !== shouldPress) {
      chip.setAttribute('aria-pressed', shouldPress)
    }
  })

  const countWrap = bar.querySelector('.tz-count')
  if (countWrap) {
    if (activeFolderId) {
      if (countWrap.style.display !== 'inline-flex') {
        countWrap.style.display = 'inline-flex'
      }
      const countText = countWrap.querySelector('.tz-count-text')
      const nextText = isLoading
        ? `${stats.visible} / ${stats.total} ...`
        : `${stats.visible} / ${stats.total}`
      if (countText && countText.textContent !== nextText) {
        countText.textContent = nextText
      }
      const loadBtn = countWrap.querySelector('.tz-load-btn')
      if (loadBtn) {
        const showLoad = Boolean(onLoadMore && hasMore)
        loadBtn.style.display = showLoad ? '' : 'none'
        loadBtn.disabled = Boolean(isLoading)
      }
    } else if (countWrap.style.display !== 'none') {
      countWrap.style.display = 'none'
    }
  }

  // Only show empty-state banner once loading has finished and 0 matches remain
  const shouldShowEmpty = Boolean(
    activeFolderId && !isLoading && stats.visible === 0
  )
  if (shouldShowEmpty) {
    const emptyKey = `${activeFolderId}|${hasMore && onLoadMore ? 1 : 0}`
    if (
      !existingEmpty ||
      !existingEmpty.isConnected ||
      existingEmpty.dataset.renderKey !== emptyKey
    ) {
      const emptyEl = existingEmpty || doc.createElement('div')
      emptyEl.id = EMPTY_STATE_ID
      emptyEl.dataset.renderKey = emptyKey
      emptyEl.textContent = ''

      const canLoadMore = Boolean(hasMore && onLoadMore)
      const msg = doc.createElement('span')
      msg.textContent = canLoadMore
        ? getMessage(
            'feedFilterNoMatches',
            'No matching videos found in the scanned subscriptions. Click "Load more" to scan older videos.'
          )
        : getMessage(
            'feedFilterNoMatchesAllScanned',
            'No matching videos found in this folder.'
          )
      emptyEl.appendChild(msg)

      const actions = doc.createElement('div')
      actions.className = 'tz-empty-actions'

      if (hasMore && onLoadMore) {
        const loadMoreBtn = doc.createElement('button')
        loadMoreBtn.type = 'button'
        loadMoreBtn.className = 'tz-empty-load-btn'
        loadMoreBtn.textContent = getMessage('feedFilterLoadMore', 'Load more')
        loadMoreBtn.addEventListener('click', () => onLoadMore())
        actions.appendChild(loadMoreBtn)
      }

      const clearBtn = doc.createElement('button')
      clearBtn.type = 'button'
      clearBtn.className = 'tz-empty-clear-btn'
      clearBtn.textContent = getMessage('feedFilterClear', 'Clear filter')
      clearBtn.addEventListener('click', () => onSelectFolder?.(null))
      actions.appendChild(clearBtn)

      emptyEl.appendChild(actions)

      bar.insertAdjacentElement('afterend', emptyEl)
    }
  } else {
    existingEmpty?.remove()
  }

  return bar
}

export function createSubscriptionsFeedController({
  getCredentials = null,
  fetchImpl = fetch,
} = {}) {
  let activeUserId = null
  let folderStructure = { root: [], uncategorized: [] }
  let channelsMap = {}
  let activeFolderId = null
  let mountObserver = null
  let mountTimer = null
  let syncRefreshTimer = null

  // Per-channel RSS cache: channelId -> { videos, ts }
  const channelRssCache = new Map()

  // Current folder's assembled direct feed state
  let currentFolderVideos = []
  let currentDisplayLimit = DISPLAY_PAGE_SIZE
  let loadedChannelBatchCount = 0
  let allFolderUcIds = []
  let usingFallbackMode = false

  // Fallback InnerTube FEsubscriptions cache (used only if RSS yields nothing)
  let fallbackVideos = []
  let fallbackVideoIds = new Set()
  let fallbackContinuation = null
  let fallbackFetchedInitial = false
  let fallbackTimestamp = 0

  let isLoading = false
  let scanToken = 0
  let persistToken = 0
  let pendingPersistCount = 0
  let persistQueue = Promise.resolve()

  function resetFallbackCache() {
    fallbackVideos = []
    fallbackVideoIds = new Set()
    fallbackContinuation = null
    fallbackFetchedInitial = false
    fallbackTimestamp = 0
  }

  function appendFallbackVideos(videos) {
    for (const v of videos) {
      if (!v?.videoId || fallbackVideoIds.has(v.videoId)) continue
      fallbackVideoIds.add(v.videoId)
      fallbackVideos.push(v)
    }
  }

  async function resolveActiveUserId() {
    const gaiaId = Identity.extractGaiaId()
    if (gaiaId) return gaiaId

    if (getCredentials) {
      try {
        const creds = await getCredentials()
        const onBehalf = creds?.context?.user?.onBehalfOfUser
        if (onBehalf) return String(onBehalf)
      } catch (_e) {
        // Ignore credential fallback errors
      }
    }

    try {
      const res = await chrome.storage.local.get('zen_last_user_id')
      if (res?.zen_last_user_id) return res.zen_last_user_id
    } catch (_e) {
      // Ignore storage read errors
    }
    return null
  }

  async function loadState(userIdHint = null) {
    if (!chrome?.runtime?.id) return
    const gaiaId = Identity.extractGaiaId()
    const uid = gaiaId || userIdHint || (await resolveActiveUserId())
    if (!uid) return
    const switchedAccount = Boolean(activeUserId && activeUserId !== uid)
    activeUserId = uid
    if (switchedAccount) {
      folderStructure = { root: [], uncategorized: [] }
      currentFolderVideos = []
      currentDisplayLimit = DISPLAY_PAGE_SIZE
      loadedChannelBatchCount = 0
      allFolderUcIds = []
      usingFallbackMode = false
      resetFallbackCache()
    }

    try {
      const [folders, channels, feedFilter] = await Promise.all([
        Storage.getFolders(uid),
        Storage.getChannels(uid),
        Storage.getFeedFilter(uid),
      ])
      if (!isStorageReadError(folders)) {
        folderStructure = folders || { root: [], uncategorized: [] }
      }
      channelsMap = channels || {}
      if (isSubscriptionsPage()) {
        activeFolderId = feedFilter || null
      } else {
        activeFolderId = null
      }
    } catch (e) {
      console.warn('TubeZenify: Failed to load feed filter state', e)
    }
  }

  function getActiveFolderContext() {
    if (!activeFolderId) {
      return {
        effectiveFolderId: null,
        matcher: null,
        ucIds: [],
        channelCount: 0,
      }
    }
    const folderNode = findFolderById(folderStructure.root, activeFolderId)
    if (!folderNode) {
      return {
        effectiveFolderId: null,
        matcher: null,
        ucIds: [],
        channelCount: 0,
      }
    }
    const channelIds = collectFolderChannelIds(folderNode)
    return {
      effectiveFolderId: activeFolderId,
      matcher: buildChannelMatcher(channelIds, channelsMap),
      ucIds: resolveUcChannelIds(channelIds, channelsMap),
      channelCount: channelIds.size,
    }
  }

  function renderUI() {
    if (!isSubscriptionsPage()) {
      setRootFilteringClass(document, false)
      document.getElementById(FILTER_BAR_ID)?.remove()
      document.getElementById(FILTERED_VIEW_ID)?.remove()
      document.getElementById(EMPTY_STATE_ID)?.remove()
      return
    }

    ensureFilterStyles(document)
    const flatFolders = flattenFoldersWithMeta(folderStructure.root)
    const { effectiveFolderId, matcher } = getActiveFolderContext()

    setRootFilteringClass(document, Boolean(matcher))

    let visibleVideos = []
    let totalCount = 0
    let hasMore = false

    if (effectiveFolderId) {
      if (usingFallbackMode) {
        const matched = fallbackVideos.filter((v) => doesVideoMatch(v, matcher))
        visibleVideos = matched
        totalCount = fallbackVideos.length
        hasMore = Boolean(!fallbackFetchedInitial || fallbackContinuation)
      } else {
        visibleVideos = currentFolderVideos.slice(0, currentDisplayLimit)
        totalCount = currentFolderVideos.length
        hasMore =
          currentDisplayLimit < currentFolderVideos.length ||
          loadedChannelBatchCount < allFolderUcIds.length
      }
    }

    const stats = {
      total: totalCount,
      visible: visibleVideos.length,
      hidden: Math.max(0, totalCount - visibleVideos.length),
    }

    const bar = renderFeedFilterBar({
      doc: document,
      folders: flatFolders,
      activeFolderId: effectiveFolderId,
      stats,
      isLoading,
      hasMore,
      onSelectFolder: handleSelectFolder,
      onLoadMore: handleLoadMore,
    })

    renderFilteredFeedGrid({
      doc: document,
      bar,
      activeFolderId: effectiveFolderId,
      videos: visibleVideos,
      channelsMap,
      isLoading,
      hasMore,
      onLoadMore: handleLoadMore,
    })
  }

  async function scanFallbackFeed(myToken, matcher, maxPages) {
    if (
      !fallbackFetchedInitial ||
      Date.now() - fallbackTimestamp > FEED_CACHE_TTL_MS
    ) {
      resetFallbackCache()
    }

    if (fallbackFetchedInitial) {
      const existingMatched = fallbackVideos.filter((v) =>
        doesVideoMatch(v, matcher)
      ).length
      if (existingMatched >= currentDisplayLimit || !fallbackContinuation) {
        renderUI()
        return
      }
    }

    let creds = getCredentials ? await getCredentials() : null
    if (!creds?.apiKey && getCredentials) {
      await new Promise((r) => setTimeout(r, 400))
      if (myToken !== scanToken) return
      creds = await getCredentials()
    }
    if (!creds?.apiKey) return

    let pagesFetched = 0
    while (pagesFetched < maxPages) {
      if (myToken !== scanToken || !isSubscriptionsPage()) return
      if (fallbackFetchedInitial && !fallbackContinuation) break

      const page = await fetchSubscriptionsPage({
        creds,
        continuation: fallbackFetchedInitial ? fallbackContinuation : null,
        fetchImpl,
      })

      if (myToken !== scanToken || !isSubscriptionsPage()) return

      fallbackFetchedInitial = true
      fallbackTimestamp = Date.now()
      appendFallbackVideos(page.videos)
      fallbackContinuation = page.continuation
      pagesFetched++

      renderUI()

      const matchedCount = fallbackVideos.filter((v) =>
        doesVideoMatch(v, matcher)
      ).length
      if (matchedCount >= currentDisplayLimit || !fallbackContinuation) {
        break
      }
    }
  }

  async function loadFolderFeed({ reset = true } = {}) {
    const myToken = ++scanToken
    const { effectiveFolderId, matcher, ucIds, channelCount } =
      getActiveFolderContext()

    if (!effectiveFolderId || !matcher || !isSubscriptionsPage()) {
      isLoading = false
      renderUI()
      return
    }

    if (channelCount === 0) {
      currentFolderVideos = []
      currentDisplayLimit = DISPLAY_PAGE_SIZE
      loadedChannelBatchCount = 0
      allFolderUcIds = []
      usingFallbackMode = false
      isLoading = false
      renderUI()
      return
    }

    if (reset) {
      currentFolderVideos = []
      currentDisplayLimit = DISPLAY_PAGE_SIZE
      loadedChannelBatchCount = 0
      allFolderUcIds = ucIds
      usingFallbackMode = ucIds.length === 0
    }

    isLoading = true
    renderUI()

    try {
      if (!usingFallbackMode) {
        const nextLimit = Math.min(
          allFolderUcIds.length,
          loadedChannelBatchCount === 0
            ? RSS_INITIAL_CHANNEL_BATCH
            : loadedChannelBatchCount + RSS_LOAD_MORE_CHANNEL_BATCH
        )
        const channelsToFetch = allFolderUcIds.slice(0, nextLimit)
        const videos = await fetchFolderRssVideos(channelsToFetch, {
          fetchImpl,
          cache: channelRssCache,
        })

        if (myToken !== scanToken || !isSubscriptionsPage()) return

        loadedChannelBatchCount = nextLimit
        currentFolderVideos = videos

        // If RSS returned 0 videos even though the folder has channels, fall back to FEsubscriptions
        if (
          currentFolderVideos.length === 0 &&
          loadedChannelBatchCount >= allFolderUcIds.length
        ) {
          usingFallbackMode = true
          await scanFallbackFeed(myToken, matcher, INITIAL_FALLBACK_MAX_PAGES)
        }
      } else {
        await scanFallbackFeed(
          myToken,
          matcher,
          reset ? INITIAL_FALLBACK_MAX_PAGES : LOAD_MORE_FALLBACK_MAX_PAGES
        )
      }
    } catch (e) {
      console.warn('TubeZenify: Failed to load folder feed', e)
    } finally {
      if (myToken === scanToken) {
        isLoading = false
        renderUI()
      }
    }
  }

  function handleSelectFolder(nextFolderId) {
    const targetFolderId = nextFolderId || null
    activeFolderId = targetFolderId
    const myPersistToken = ++persistToken

    if (activeFolderId) {
      loadFolderFeed({ reset: true })
    } else {
      scanToken++
      isLoading = false
      renderUI()
    }

    if (activeUserId && chrome?.runtime?.id) {
      const uid = activeUserId
      pendingPersistCount++
      persistQueue = persistQueue
        .catch(() => {})
        .then(async () => {
          try {
            if (myPersistToken !== persistToken) return
            await Storage.saveFeedFilter(uid, targetFolderId)
          } catch (e) {
            console.warn('TubeZenify: Failed to persist feed filter', e)
          } finally {
            pendingPersistCount = Math.max(0, pendingPersistCount - 1)
          }
        })
    }
  }

  function handleLoadMore() {
    if (isLoading || !activeFolderId) return

    if (!usingFallbackMode) {
      currentDisplayLimit += DISPLAY_PAGE_SIZE
      if (loadedChannelBatchCount < allFolderUcIds.length) {
        loadFolderFeed({ reset: false })
      } else {
        // Instant reveal of next batch already sorted in memory (0ms, 0 network requests)
        renderUI()
      }
      return
    }

    currentDisplayLimit += DISPLAY_PAGE_SIZE
    loadFolderFeed({ reset: false })
  }

  async function refreshAll() {
    await loadState()
    if (activeFolderId && isSubscriptionsPage()) {
      loadFolderFeed({ reset: true })
    } else {
      renderUI()
    }
  }

  async function applyExternalFilter(folderId, userIdHint) {
    const normalizedFolderId = folderId || null
    if (
      activeUserId &&
      (!userIdHint || activeUserId === userIdHint) &&
      activeFolderId === normalizedFolderId &&
      isLoading &&
      isSubscriptionsPage()
    ) {
      return
    }
    const myToken = ++scanToken
    await loadState(userIdHint)
    if (myToken !== scanToken) return
    activeFolderId = normalizedFolderId
    isLoading = false
    if (activeFolderId && isSubscriptionsPage()) {
      loadFolderFeed({ reset: true })
    } else {
      renderUI()
    }
  }

  function start() {
    if (typeof document === 'undefined') return

    refreshAll()

    if (document.body && !mountObserver) {
      mountObserver = new MutationObserver(() => {
        if (!isSubscriptionsPage()) return
        if (
          folderStructure.root.length > 0 &&
          !document.getElementById(FILTER_BAR_ID)
        ) {
          clearTimeout(mountTimer)
          mountTimer = setTimeout(() => {
            renderUI()
          }, 150)
        }
      })
      mountObserver.observe(document.body, { childList: true, subtree: true })
    }

    window.addEventListener('yt-navigate-finish', () => {
      if (isSubscriptionsPage()) {
        resetFallbackCache()
        refreshAll()
      } else {
        const hadFilter = Boolean(activeFolderId)
        activeFolderId = null
        scanToken++
        isLoading = false
        if (hadFilter && activeUserId && chrome?.runtime?.id) {
          // Ask background to clear persisted filter only if no other /feed/subscriptions tab remains open
          try {
            const maybePromise = chrome.runtime.sendMessage({
              action: 'CLEAR_FEED_FILTER_IF_NO_SUBSCRIPTIONS_TAB',
              userId: activeUserId,
            })
            if (maybePromise && typeof maybePromise.catch === 'function') {
              maybePromise.catch(() => {})
            }
          } catch (_e) {
            // Ignore runtime messaging errors
          }
        }
        setRootFilteringClass(document, false)
        document.getElementById(FILTER_BAR_ID)?.remove()
        document.getElementById(FILTERED_VIEW_ID)?.remove()
        document.getElementById(EMPTY_STATE_ID)?.remove()
      }
    })

    if (chrome?.storage?.onChanged) {
      chrome.storage.onChanged.addListener(async (changes, areaName) => {
        if (areaName !== 'sync' && areaName !== 'local') return
        const keys = Object.keys(changes || {})

        if (
          areaName === 'local' &&
          keys.includes('zen_last_user_id') &&
          (!activeUserId || !Identity.extractGaiaId())
        ) {
          refreshAll()
          return
        }

        if (!activeUserId) return

        const prefix = `${activeUserId}_`
        const folderMetaKey = `${prefix}${STORAGE_KEYS.FOLDERS_META}`
        const folderV2Prefix = `${prefix}${STORAGE_KEYS.FOLDERS_V2}_`
        const folderLegacyKey = `${prefix}${STORAGE_KEYS.FOLDERS}`
        const channelsKey = `${prefix}${STORAGE_KEYS.CHANNELS}`
        const feedFilterKey = `${prefix}${STORAGE_KEYS.FEED_FILTER}`

        const foldersChanged = keys.some(
          (k) =>
            k === folderMetaKey ||
            k === folderLegacyKey ||
            k.startsWith(folderV2Prefix)
        )

        if (areaName === 'sync') {
          if (foldersChanged) {
            clearTimeout(syncRefreshTimer)
            syncRefreshTimer = setTimeout(() => {
              refreshAll()
            }, 150)
          }
          return
        }

        if (activeUserId.startsWith('local_') && foldersChanged) {
          clearTimeout(syncRefreshTimer)
          syncRefreshTimer = setTimeout(() => {
            refreshAll()
          }, 150)
        }

        if (Object.prototype.hasOwnProperty.call(changes, feedFilterKey)) {
          if (!isSubscriptionsPage()) {
            activeFolderId = null
            return
          }
          // Ignore stale echoes while our own rapid-click persistQueue is still draining
          if (pendingPersistCount > 0) return
          const rawNext = changes[feedFilterKey]?.newValue
          const nextFolderId =
            typeof rawNext === 'string' && rawNext ? rawNext : null
          // Skip redundant reload if this controller already applied the same folder
          if (nextFolderId !== activeFolderId) {
            activeFolderId = nextFolderId
            scanToken++
            isLoading = false
            if (activeFolderId) {
              loadFolderFeed({ reset: true })
            } else {
              renderUI()
            }
          }
        }

        if (Object.prototype.hasOwnProperty.call(changes, channelsKey)) {
          try {
            const nextChannels = await Storage.getChannels(activeUserId)
            channelsMap = nextChannels || {}
            renderUI()
          } catch (_e) {
            // Ignore channel cache refresh errors
          }
        }
      })
    }
  }

  return {
    start,
    refreshAll,
    applyNow: renderUI,
    applyExternalFilter,
  }
}
