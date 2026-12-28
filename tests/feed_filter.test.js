import { describe, it, expect, beforeEach, vi } from 'vitest'
import { STORAGE_KEYS } from '../src/utils/constants'
import {
  isSubscriptionsPage,
  findFolderById,
  collectFolderChannelIds,
  flattenFoldersWithMeta,
  buildChannelMatcher,
  resolveUcChannelIds,
  parseChannelRssXml,
  fetchFolderRssVideos,
  extractVideosAndContinuation,
  doesVideoMatch,
  fetchSubscriptionsPage,
  renderFeedFilterBar,
  renderFilteredFeedGrid,
  createSubscriptionsFeedController,
} from '../src/content/feedFilter'

describe('Subscriptions Feed Filter', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    document.body.innerHTML = ''
    document.head.innerHTML = ''
    document.documentElement.classList.remove('tz-feed-filtering')
    window.history.pushState({}, '', '/')
  })

  it('detects /feed/subscriptions pathname correctly', () => {
    expect(isSubscriptionsPage('/feed/subscriptions')).toBe(true)
    expect(isSubscriptionsPage('/feed/subscriptions?flow=2')).toBe(true)
    expect(isSubscriptionsPage('/feed/channels')).toBe(false)
    expect(isSubscriptionsPage('/watch')).toBe(false)
  })

  it('recursively collects channel IDs from a folder and nested subfolders', () => {
    const root = [
      {
        id: 'f_tech',
        type: 'folder',
        name: 'Tech',
        icon: '💻',
        color: 'blue',
        children: [
          'UC_ROOT_1',
          {
            id: 'f_frontend',
            type: 'folder',
            name: 'Frontend',
            children: ['UC_SUB_1', { id: '@reactdev', type: 'channel' }],
          },
        ],
      },
    ]

    const techFolder = findFolderById(root, 'f_tech')
    expect(techFolder).toBeTruthy()
    const ids = collectFolderChannelIds(techFolder)
    expect(Array.from(ids)).toEqual(['UC_ROOT_1', 'UC_SUB_1', '@reactdev'])

    const flat = flattenFoldersWithMeta(root)
    expect(flat).toEqual([
      {
        id: 'f_tech',
        name: 'Tech',
        label: 'Tech',
        icon: '💻',
        color: 'blue',
        depth: 0,
        channelCount: 3,
      },
      {
        id: 'f_frontend',
        name: 'Frontend',
        label: 'Tech / Frontend',
        icon: '',
        color: 'amber',
        depth: 1,
        channelCount: 2,
      },
    ])
  })

  it('resolves UC channel IDs and prioritizes live and newly updated channels', () => {
    const channelsMap = {
      UC_PLAIN: { id: 'UC_PLAIN', name: 'Plain' },
      UC_NEW: { id: 'UC_NEW', name: 'New', hasNewContent: true },
      UC_LIVE: { id: 'UC_LIVE', name: 'Live', isLive: true },
      '@handle': { id: 'UC_FROM_HANDLE', name: 'Handle' },
    }

    const ucIds = resolveUcChannelIds(
      ['UC_PLAIN', 'UC_NEW', 'UC_LIVE', '@handle'],
      channelsMap
    )
    expect(ucIds[0]).toBe('UC_LIVE')
    expect(ucIds[1]).toBe('UC_NEW')
    expect(ucIds).toContain('UC_FROM_HANDLE')
    expect(ucIds).toContain('UC_PLAIN')
  })

  it('parses channel RSS XML and merges multiple channels sorted newest-first with caching', async () => {
    const xmlA = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns:yt="urn:yt" xmlns:media="urn:media">
        <entry>
          <yt:videoId>VID_OLD_A</yt:videoId>
          <yt:channelId>UC_CH_A</yt:channelId>
          <title>Older Video A</title>
          <published>2026-12-10T10:00:00+00:00</published>
          <author><name>Channel A</name></author>
          <media:group>
            <media:community><media:statistics views="1200"/></media:community>
          </media:group>
        </entry>
      </feed>`

    const xmlB = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns:yt="urn:yt" xmlns:media="urn:media">
        <entry>
          <yt:videoId>VID_NEW_B</yt:videoId>
          <yt:channelId>UC_CH_B</yt:channelId>
          <title>Newer Video B</title>
          <published>2026-12-14T12:00:00+00:00</published>
          <author><name>Channel B</name></author>
          <media:group>
            <media:community><media:statistics views="54000"/></media:community>
          </media:group>
        </entry>
      </feed>`

    const parsedA = parseChannelRssXml(xmlA, 'UC_CH_A', 'ja')
    expect(parsedA).toHaveLength(1)
    expect(parsedA[0]).toMatchObject({
      videoId: 'VID_OLD_A',
      channelId: 'UC_CH_A',
      channelName: 'Channel A',
      title: 'Older Video A',
      url: '/watch?v=VID_OLD_A',
    })
    expect(parsedA[0].publishedAt).toBe(Date.parse('2026-12-10T10:00:00+00:00'))

    const mockFetch = vi.fn().mockImplementation(async (url) => ({
      ok: true,
      text: async () => (url.includes('UC_CH_A') ? xmlA : xmlB),
    }))
    const cache = new Map()

    const merged = await fetchFolderRssVideos(['UC_CH_A', 'UC_CH_B'], {
      fetchImpl: mockFetch,
      cache,
    })
    expect(merged.map((v) => v.videoId)).toEqual(['VID_NEW_B', 'VID_OLD_A'])
    expect(mockFetch).toHaveBeenCalledTimes(2)

    // Second call uses cache with 0 additional fetches
    const cachedMerged = await fetchFolderRssVideos(['UC_CH_A', 'UC_CH_B'], {
      fetchImpl: mockFetch,
      cache,
    })
    expect(cachedMerged.map((v) => v.videoId)).toEqual([
      'VID_NEW_B',
      'VID_OLD_A',
    ])
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('does not cache HTTP, network, or XML parse errors in RSS cache, while still caching legitimate empty feeds', async () => {
    const xmlGood = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom">
        <entry>
          <yt:videoId>VID_RECOVERED</yt:videoId>
          <yt:channelId>UC_FLAKY</yt:channelId>
          <title>Recovered Video</title>
          <published>2026-04-06T00:00:00+00:00</published>
        </entry>
      </feed>`
    const xmlEmpty = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom"></feed>`

    let flakyAttempts = 0
    const mockFetch = vi.fn(async (url) => {
      if (url.includes('UC_FLAKY')) {
        flakyAttempts++
        if (flakyAttempts === 1) return { ok: false, status: 429 }
        if (flakyAttempts === 2) throw new Error('Network reset')
        if (flakyAttempts === 3) {
          return { ok: true, text: async () => '<html><body>502</body></html>' }
        }
        return { ok: true, text: async () => xmlGood }
      }
      return { ok: true, text: async () => xmlEmpty }
    })

    const cache = new Map()

    // Attempt 1: UC_FLAKY 429 (not cached), UC_EMPTY valid empty (cached)
    const r1 = await fetchFolderRssVideos(['UC_FLAKY', 'UC_EMPTY'], {
      fetchImpl: mockFetch,
      cache,
    })
    expect(r1).toEqual([])
    expect(cache.has('UC_FLAKY')).toBe(false)
    expect(cache.has('UC_EMPTY')).toBe(true)

    // Attempt 2: UC_FLAKY network error (not cached); UC_EMPTY served from cache
    const r2 = await fetchFolderRssVideos(['UC_FLAKY', 'UC_EMPTY'], {
      fetchImpl: mockFetch,
      cache,
    })
    expect(r2).toEqual([])
    expect(cache.has('UC_FLAKY')).toBe(false)

    // Attempt 3: UC_FLAKY invalid XML / parsererror (not cached)
    const r3 = await fetchFolderRssVideos(['UC_FLAKY', 'UC_EMPTY'], {
      fetchImpl: mockFetch,
      cache,
    })
    expect(r3).toEqual([])
    expect(cache.has('UC_FLAKY')).toBe(false)

    // Attempt 4: UC_FLAKY recovers with HTTP 200 valid XML -> cached
    const r4 = await fetchFolderRssVideos(['UC_FLAKY', 'UC_EMPTY'], {
      fetchImpl: mockFetch,
      cache,
    })
    expect(r4.map((v) => v.videoId)).toEqual(['VID_RECOVERED'])
    expect(cache.has('UC_FLAKY')).toBe(true)
    // UC_EMPTY was only fetched once across all 4 calls
    const emptyCalls = mockFetch.mock.calls.filter(([u]) =>
      u.includes('UC_EMPTY')
    )
    expect(emptyCalls).toHaveLength(1)
  })

  it('extracts videos from both videoRenderer and lockupViewModel plus continuation tokens', () => {
    const mockApiResponse = {
      contents: {
        items: [
          {
            richItemRenderer: {
              content: {
                videoRenderer: {
                  videoId: 'VID_CLASSIC_1',
                  title: { runs: [{ text: 'Classic Video' }] },
                  ownerText: {
                    runs: [
                      {
                        text: 'Channel One',
                        navigationEndpoint: {
                          browseEndpoint: {
                            browseId: 'UC_MATCH_1',
                            canonicalBaseUrl: '/@channelone',
                          },
                        },
                      },
                    ],
                  },
                  lengthText: { simpleText: '12:34' },
                  shortViewCountText: { simpleText: '1.2万回視聴' },
                  publishedTimeText: { simpleText: '2時間前' },
                },
              },
            },
          },
          {
            richItemRenderer: {
              content: {
                lockupViewModel: {
                  contentId: 'VID_LOCKUP_2',
                  contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
                  contentImage: {
                    thumbnailViewModel: {
                      overlays: [
                        {
                          thumbnailOverlayBadgeViewModel: {
                            thumbnailBadges: [
                              {
                                thumbnailBadgeViewModel: {
                                  text: 'LIVE',
                                  badgeStyle:
                                    'THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE',
                                },
                              },
                            ],
                          },
                        },
                      ],
                    },
                  },
                  metadata: {
                    lockupMetadataViewModel: {
                      title: { content: 'Modern Lockup Live' },
                      image: {
                        decoratedAvatarViewModel: {
                          rendererContext: {
                            commandContext: {
                              onTap: {
                                innertubeCommand: {
                                  browseEndpoint: {
                                    browseId: 'UC_MATCH_2',
                                    canonicalBaseUrl: '/@TechCreator',
                                  },
                                },
                              },
                            },
                          },
                        },
                      },
                      metadata: {
                        contentMetadataViewModel: {
                          metadataRows: [
                            {
                              metadataParts: [
                                { text: { content: 'Tech Creator' } },
                              ],
                            },
                            {
                              metadataParts: [
                                { text: { content: '500人が視聴中' } },
                              ],
                            },
                          ],
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          {
            continuationItemRenderer: {
              continuationEndpoint: {
                continuationCommand: {
                  token: 'NEXT_PAGE_TOKEN_123',
                },
              },
            },
          },
        ],
      },
    }

    const parsed = extractVideosAndContinuation(mockApiResponse)
    expect(parsed.continuation).toBe('NEXT_PAGE_TOKEN_123')
    expect(parsed.videos).toHaveLength(2)
    expect(parsed.videos[0]).toMatchObject({
      videoId: 'VID_CLASSIC_1',
      title: 'Classic Video',
      channelId: 'UC_MATCH_1',
      channelName: 'Channel One',
      channelUrl: '/@channelone',
      duration: '12:34',
      isLive: false,
    })
    expect(parsed.videos[0].thumbnail).toContain('/vi/VID_CLASSIC_1/')
    expect(parsed.videos[1]).toMatchObject({
      videoId: 'VID_LOCKUP_2',
      title: 'Modern Lockup Live',
      channelId: 'UC_MATCH_2',
      channelName: 'Tech Creator',
      channelUrl: '/@TechCreator',
      isLive: true,
    })

    const matcher = buildChannelMatcher(['UC_MATCH_1', '@TechCreator'], {
      UC_MATCH_1: { id: 'UC_MATCH_1', name: 'Channel One' },
    })
    expect(doesVideoMatch(parsed.videos[0], matcher)).toBe(true)
    expect(doesVideoMatch(parsed.videos[1], matcher)).toBe(true)
    expect(
      doesVideoMatch(
        {
          videoId: 'OTHER',
          channelId: 'UC_OTHER',
          channelName: 'Other Channel',
          channelUrl: '/@other',
        },
        matcher
      )
    ).toBe(false)
  })

  it('fetches FEsubscriptions pages via InnerTube browse API as fallback', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        contents: [
          {
            videoRenderer: {
              videoId: 'V1',
              title: { simpleText: 'Hello' },
              ownerText: {
                runs: [
                  {
                    text: 'Creator',
                    navigationEndpoint: {
                      browseEndpoint: { browseId: 'UC_1' },
                    },
                  },
                ],
              },
            },
          },
        ],
      }),
    })

    const result = await fetchSubscriptionsPage({
      creds: {
        apiKey: 'TEST_KEY',
        context: { client: { clientName: 'WEB', clientVersion: '2.0' } },
        clientVersion: '2.0',
      },
      fetchImpl: mockFetch,
    })

    expect(mockFetch).toHaveBeenCalledTimes(1)
    const [url, options] = mockFetch.mock.calls[0]
    expect(url).toContain('/youtubei/v1/browse?key=TEST_KEY')
    expect(JSON.parse(options.body).browseId).toBe('FEsubscriptions')
    expect(result.videos).toHaveLength(1)
    expect(result.videos[0].videoId).toBe('V1')
  })

  it('renders filter bar, suppresses empty state while loading, and updates counter in place', () => {
    window.history.pushState({}, '', '/feed/subscriptions')
    document.body.innerHTML = `
      <ytd-browse page-subtype="subscriptions">
        <ytd-rich-grid-renderer id="grid"></ytd-rich-grid-renderer>
      </ytd-browse>
    `

    const onSelectFolder = vi.fn()
    const onLoadMore = vi.fn()
    const folders = [
      {
        id: 'f1',
        name: 'Tech',
        label: 'Tech',
        icon: '💻',
        color: 'blue',
        depth: 0,
        channelCount: 2,
      },
    ]

    const bar1 = renderFeedFilterBar({
      doc: document,
      folders,
      activeFolderId: 'f1',
      stats: { total: 30, visible: 0, hidden: 30 },
      isLoading: true,
      hasMore: true,
      onSelectFolder,
      onLoadMore,
    })
    const firstChip = bar1.querySelector('button.tz-chip')
    expect(bar1.querySelector('.tz-count-text').textContent).toBe('0 / 30 ...')
    expect(document.getElementById('tube-zenify-feed-empty-state')).toBeNull()

    const bar2 = renderFeedFilterBar({
      doc: document,
      folders,
      activeFolderId: 'f1',
      stats: { total: 0, visible: 0, hidden: 0 },
      isLoading: false,
      hasMore: false,
      onSelectFolder,
      onLoadMore,
    })
    expect(bar2).toBe(bar1)
    expect(bar2.querySelector('button.tz-chip')).toBe(firstChip)
    expect(document.getElementById('tube-zenify-feed-empty-state')).toBeTruthy()
  })

  it('renders dedicated filtered grid in append-only mode without redrawing existing cards', () => {
    window.history.pushState({}, '', '/feed/subscriptions')
    document.body.innerHTML = `
      <ytd-browse page-subtype="subscriptions">
        <ytd-rich-grid-renderer></ytd-rich-grid-renderer>
      </ytd-browse>
    `

    const bar = renderFeedFilterBar({
      doc: document,
      folders: [
        {
          id: 'f1',
          name: 'Tech',
          label: 'Tech',
          icon: '',
          color: 'blue',
          depth: 0,
          channelCount: 1,
        },
      ],
      activeFolderId: 'f1',
      stats: { total: 2, visible: 1, hidden: 1 },
      isLoading: false,
      hasMore: true,
    })

    const video1 = {
      videoId: 'VID_1',
      title: 'First Video',
      url: '/watch?v=VID_1',
      channelId: 'UC_1',
      channelName: 'Tech One',
      channelUrl: '/channel/UC_1',
      duration: '10:00',
    }
    const video2 = {
      videoId: 'VID_2',
      title: 'Second Video',
      url: '/watch?v=VID_2',
      channelId: 'UC_1',
      channelName: 'Tech One',
      channelUrl: '/channel/UC_1',
      duration: '08:20',
    }

    renderFilteredFeedGrid({
      doc: document,
      bar,
      activeFolderId: 'f1',
      videos: [video1],
      isLoading: true,
      hasMore: true,
    })

    const firstCardRef = document.querySelector('.tz-video-card')
    expect(firstCardRef?.dataset.videoId).toBe('VID_1')

    renderFilteredFeedGrid({
      doc: document,
      bar,
      activeFolderId: 'f1',
      videos: [video1, video2],
      isLoading: false,
      hasMore: true,
      onLoadMore: vi.fn(),
    })

    const cards = document.querySelectorAll('.tz-video-card')
    expect(cards.length).toBe(2)
    expect(cards[0]).toBe(firstCardRef)
    expect(cards[1].dataset.videoId).toBe('VID_2')

    const styleEl = document.getElementById('tube-zenify-feed-filter-style')
    expect(styleEl?.textContent).toContain('align-self: stretch')
    expect(styleEl?.textContent).toContain('minmax(260px, 1fr)')

    renderFilteredFeedGrid({
      doc: document,
      bar,
      activeFolderId: null,
      videos: [],
    })
    expect(document.getElementById('tube-zenify-filtered-view')).toBeNull()
  })

  it('reconciles card order and removes stale cards from removed channels without redrawing kept cards (Regression: Bug #3)', () => {
    window.history.pushState({}, '', '/feed/subscriptions')
    document.body.innerHTML = `
      <ytd-browse page-subtype="subscriptions">
        <ytd-rich-grid-renderer></ytd-rich-grid-renderer>
      </ytd-browse>
    `

    const bar = renderFeedFilterBar({
      doc: document,
      folders: [
        {
          id: 'f1',
          name: 'Tech',
          label: 'Tech',
          icon: '',
          color: 'blue',
          depth: 0,
          channelCount: 2,
        },
      ],
      activeFolderId: 'f1',
      stats: { total: 2, visible: 2, hidden: 0 },
      isLoading: false,
      hasMore: false,
    })

    const v1 = { videoId: 'VID_NEWEST', title: 'Newest', channelId: 'UC_2' }
    const v2 = { videoId: 'VID_MID', title: 'Middle', channelId: 'UC_1' }
    const v3 = { videoId: 'VID_REMOVED', title: 'Removed', channelId: 'UC_OLD' }

    // Initial render: [VID_MID, VID_REMOVED]
    renderFilteredFeedGrid({
      doc: document,
      bar,
      activeFolderId: 'f1',
      videos: [v2, v3],
      isLoading: false,
      hasMore: true,
    })

    const midCardRef = document.querySelector('[data-video-id="VID_MID"]')
    expect(midCardRef).toBeTruthy()

    // Update: newer video inserted at index 0, VID_REMOVED dropped
    renderFilteredFeedGrid({
      doc: document,
      bar,
      activeFolderId: 'f1',
      videos: [v1, v2],
      isLoading: false,
      hasMore: false,
    })

    const cards = Array.from(document.querySelectorAll('.tz-video-card'))
    expect(cards.map((c) => c.dataset.videoId)).toEqual([
      'VID_NEWEST',
      'VID_MID',
    ])
    // Existing kept card DOM node must be reused without redraw
    expect(cards[1]).toBe(midCardRef)
    expect(document.querySelector('[data-video-id="VID_REMOVED"]')).toBeNull()
  })

  it('does not double-fetch on self-written FEED_FILTER or reset pagination on CHANNELS storage change (Regression: Bug #6)', async () => {
    const { createSubscriptionsFeedController } =
      await import('../src/content/feedFilter')
    const { Storage } = await import('../src/utils/storage')

    window.history.pushState({}, '', '/feed/subscriptions')
    document.body.innerHTML = `
      <ytd-browse page-subtype="subscriptions">
        <ytd-rich-grid-renderer></ytd-rich-grid-renderer>
      </ytd-browse>
    `

    let storageChangedListener = null
    chrome.runtime.id = 'test-ext-id'
    chrome.storage.onChanged = {
      addListener: vi.fn((fn) => {
        storageChangedListener = fn
      }),
      removeListener: vi.fn(),
    }
    chrome.storage.local.get.mockResolvedValue({ zen_last_user_id: 'GAIA_1' })

    vi.spyOn(Storage, 'getFolders').mockResolvedValue({
      root: [
        {
          id: 'f1',
          type: 'folder',
          name: 'Tech',
          children: ['UC_1'],
        },
      ],
      uncategorized: [],
    })
    vi.spyOn(Storage, 'getChannels').mockResolvedValue({
      UC_1: { id: 'UC_1', name: 'Channel One', icon: 'https://yt/1.jpg' },
    })
    vi.spyOn(Storage, 'getFeedFilter').mockResolvedValue('f1')

    const entriesXml = Array.from(
      { length: 30 },
      (_, i) => `
      <entry>
        <yt:videoId>VID_${i}</yt:videoId>
        <yt:channelId>UC_1</yt:channelId>
        <title>Video ${i}</title>
        <published>2026-12-${String(30 - i).padStart(2, '0')}T10:00:00+00:00</published>
        <author><name>Channel One</name></author>
      </entry>`
    ).join('')
    const rssXml = `<?xml version="1.0" encoding="UTF-8"?><feed xmlns:yt="urn:yt">${entriesXml}</feed>`

    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      text: async () => rssXml,
    })

    const controller = createSubscriptionsFeedController({
      fetchImpl: mockFetch,
    })
    controller.start()

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.tz-video-card').length).toBe(24)
    })

    // Click "Load more" to reveal all 30 videos
    const loadMoreBtn = document.querySelector('.tz-footer-load-btn')
    expect(loadMoreBtn).toBeTruthy()
    loadMoreBtn.click()
    expect(document.querySelectorAll('.tz-video-card').length).toBe(30)

    const fetchCountBefore = mockFetch.mock.calls.length

    // 1. Same FEED_FILTER echoed back via storage.onChanged must NOT reset or refetch
    await storageChangedListener(
      { GAIA_1_zen_feed_filter: { newValue: 'f1' } },
      'local'
    )
    expect(document.querySelectorAll('.tz-video-card').length).toBe(30)
    expect(mockFetch.mock.calls.length).toBe(fetchCountBefore)

    // 2. CHANNELS metadata update via storage.onChanged must NOT reset pagination back to 24
    await storageChangedListener(
      { GAIA_1_zen_channels: { newValue: {} } },
      'local'
    )
    expect(document.querySelectorAll('.tz-video-card').length).toBe(30)
    expect(mockFetch.mock.calls.length).toBe(fetchCountBefore)
  })

  it('blocks control-character protocol-relative redirects in createVideoCardElement hrefs', () => {
    window.history.pushState({}, '', '/feed/subscriptions')
    document.body.innerHTML =
      '<ytd-browse page-subtype="subscriptions"><ytd-rich-grid-renderer></ytd-rich-grid-renderer></ytd-browse>'

    const bar = renderFeedFilterBar({
      doc: document,
      folders: [{ id: 'f1', label: 'Tech', color: 'blue', icon: '' }],
      activeFolderId: 'f1',
      stats: { total: 1, visible: 1, hidden: 0 },
    })

    renderFilteredFeedGrid({
      doc: document,
      bar,
      activeFolderId: 'f1',
      videos: [
        {
          videoId: 'v_ctrl_1',
          title: 'Control Char Redirect',
          url: '/\t/evil.example.com/phish',
          thumbnail: 'https://i.ytimg.com/vi/v_ctrl_1/hqdefault.jpg',
          channelId: 'UC_CTRL',
          channelName: 'Channel',
          channelUrl: '/\n/evil.example.com/ch',
          channelAvatar: 'https://i.ytimg.com/vi/v_ctrl_1/hqdefault.jpg',
        },
      ],
    })

    expect(document.querySelector('.tz-thumb-link').getAttribute('href')).toBe(
      '/watch?v=v_ctrl_1'
    )
    expect(document.querySelector('.tz-video-title').getAttribute('href')).toBe(
      '/watch?v=v_ctrl_1'
    )
    expect(
      document.querySelector('.tz-channel-name').getAttribute('href')
    ).toBe('/channel/UC_CTRL')
    expect(document.querySelector('.tz-avatar-link').getAttribute('href')).toBe(
      '/channel/UC_CTRL'
    )
  })

  it('blocks protocol-relative external redirects in parseChannelRssXml link href', () => {
    const maliciousXml = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns:yt="urn:youtube" xmlns="urn:atom">
        <entry>
          <yt:videoId>vid_xss_1</yt:videoId>
          <yt:channelId>UC_TEST_1</yt:channelId>
          <title>Test Video</title>
          <link rel="alternate" href="https://www.youtube.com//evil.example.com/channel/UC1"/>
          <author><name>Channel</name></author>
          <published>2026-12-20T12:00:00+00:00</published>
        </entry>
      </feed>`

    const videos = parseChannelRssXml(maliciousXml, 'UC_TEST_1', 'en')
    expect(videos).toHaveLength(1)
    expect(videos[0].url.startsWith('//')).toBe(false)
    expect(videos[0].url).toBe('/watch?v=vid_xss_1')
  })

  it('sanitizes javascript: URLs in video and channel anchors in renderFilteredFeedGrid', () => {
    window.history.pushState({}, '', '/feed/subscriptions')
    document.body.innerHTML =
      '<ytd-browse page-subtype="subscriptions"><ytd-rich-grid-renderer></ytd-rich-grid-renderer></ytd-browse>'

    const bar = renderFeedFilterBar({
      doc: document,
      folders: [{ id: 'f1', label: 'Tech', color: 'blue', icon: '' }],
      activeFolderId: 'f1',
      stats: { total: 1, visible: 1, hidden: 0 },
    })

    const avatar =
      'https://www.gstatic.com/youtube/img/channels/default_profile_picture_default.png'
    renderFilteredFeedGrid({
      doc: document,
      bar,
      activeFolderId: 'f1',
      videos: [
        {
          videoId: 'v123',
          title: 'Malicious Card',
          url: 'javascript:alert(1)',
          thumbnail: avatar,
          channelId: 'UC123',
          channelName: 'Attacker',
          channelUrl: 'javascript:alert(1)',
          channelAvatar: avatar,
        },
      ],
    })

    expect(
      document.querySelector('.tz-thumb-link').getAttribute('href')
    ).not.toMatch(/^javascript:/i)
    expect(
      document.querySelector('.tz-video-title').getAttribute('href')
    ).not.toMatch(/^javascript:/i)
    expect(
      document.querySelector('.tz-channel-name').getAttribute('href')
    ).not.toMatch(/^javascript:/i)
    expect(
      document.querySelector('.tz-avatar-link').getAttribute('href')
    ).not.toMatch(/^javascript:/i)
  })

  it('ignores chrome.storage.onChanged mutations from another GAIA account', async () => {
    window.history.pushState({}, '', '/feed/subscriptions')
    document.body.innerHTML =
      '<ytd-browse page-subtype="subscriptions"><ytd-rich-grid-renderer></ytd-rich-grid-renderer></ytd-browse>'

    global.window.ytcfg = {
      data_: {
        INNERTUBE_CONTEXT: { user: { onBehalfOfUser: 'GAIA_USER_A' } },
      },
    }

    const storageListeners = []
    chrome.runtime.id = 'ext_test_id'
    chrome.storage.onChanged = {
      addListener: vi.fn((fn) => storageListeners.push(fn)),
      removeListener: vi.fn(),
    }

    const syncGetSpy = chrome.storage.sync.get.mockImplementation(
      async (key) => {
        if (key === `GAIA_USER_A_${STORAGE_KEYS.FOLDERS}`) {
          return {
            [key]: {
              root: [
                {
                  id: 'f_shared_id',
                  type: 'folder',
                  name: 'User A Folder',
                  children: ['UC_USER_A_1'],
                },
              ],
              uncategorized: [],
            },
          }
        }
        return {}
      }
    )
    chrome.storage.local.get.mockResolvedValue({})

    const fetchMock = vi.fn(async () => ({
      ok: true,
      text: async () =>
        '<?xml version="1.0" encoding="UTF-8"?><feed xmlns="urn:atom"></feed>',
    }))

    try {
      const controller = createSubscriptionsFeedController({
        fetchImpl: fetchMock,
      })
      controller.start()
      await new Promise((r) => setTimeout(r, 20))

      expect(storageListeners.length).toBeGreaterThan(0)
      fetchMock.mockClear()

      await storageListeners[0](
        {
          [`GAIA_USER_B_${STORAGE_KEYS.FEED_FILTER}`]: {
            oldValue: null,
            newValue: 'f_shared_id',
          },
        },
        'local'
      )
      await new Promise((r) => setTimeout(r, 20))

      const activeChip = document.querySelector(
        '#tube-zenify-feed-filter-bar button.tz-chip[aria-pressed="true"]'
      )
      expect(activeChip?.dataset.folderId).toBe('')
      expect(fetchMock).not.toHaveBeenCalled()
    } finally {
      global.window.ytcfg = undefined
      syncGetSpy.mockReset()
      vi.restoreAllMocks()
    }
  })

  it('does not match Object.prototype keys in buildChannelMatcher when channelsMap is empty', () => {
    const matcher = buildChannelMatcher(['toString', 'constructor'], {})
    expect(matcher.names.size).toBe(0)
    expect(
      doesVideoMatch(
        {
          videoId: 'VID_UNRELATED',
          channelId: 'UC_UNRELATED',
          channelName: 'toString',
          channelUrl: '/channel/UC_UNRELATED',
        },
        matcher
      )
    ).toBe(false)
  })

  it('rejects non-HTTPS thumbnail and avatar image URLs in renderFilteredFeedGrid', () => {
    window.history.pushState({}, '', '/feed/subscriptions')
    document.body.innerHTML =
      '<ytd-browse page-subtype="subscriptions"><ytd-rich-grid-renderer></ytd-rich-grid-renderer></ytd-browse>'

    const bar = renderFeedFilterBar({
      doc: document,
      folders: [{ id: 'f1', label: 'Tech', color: 'blue', icon: '' }],
      activeFolderId: 'f1',
      stats: { total: 1, visible: 1, hidden: 0 },
    })

    renderFilteredFeedGrid({
      doc: document,
      bar,
      activeFolderId: 'f1',
      videos: [
        {
          videoId: 'v_img_1',
          title: 'Insecure Media Card',
          url: '/watch?v=v_img_1',
          thumbnail: 'http://tracker.example.com/pixel.gif',
          channelId: 'UC_IMG',
          channelName: 'Channel',
          channelUrl: '/channel/UC_IMG',
          channelAvatar:
            'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>',
        },
      ],
    })

    const thumbSrc = document
      .querySelector('.tz-thumb-img')
      ?.getAttribute('src')
    expect(thumbSrc).toMatch(/^https:\/\//)
    expect(document.querySelector('.tz-avatar-img')).toBeNull()
  })

  it('does not wipe persisted FEED_FILTER when a non-subscriptions tab loads (Regression: High #1)', async () => {
    const { Storage } = await import('../src/utils/storage')

    window.history.pushState({}, '', '/watch?v=abc123')
    chrome.runtime.id = 'test-ext-id'
    chrome.storage.onChanged = {
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }
    chrome.storage.local.get.mockResolvedValue({ zen_last_user_id: 'GAIA_1' })

    vi.spyOn(Storage, 'getFolders').mockResolvedValue({
      root: [{ id: 'f1', type: 'folder', name: 'Tech', children: ['UC_1'] }],
      uncategorized: [],
    })
    vi.spyOn(Storage, 'getChannels').mockResolvedValue({
      UC_1: { id: 'UC_1', name: 'Channel One' },
    })
    vi.spyOn(Storage, 'getFeedFilter').mockResolvedValue('f1')
    const saveFeedFilterSpy = vi
      .spyOn(Storage, 'saveFeedFilter')
      .mockResolvedValue()

    const controller = createSubscriptionsFeedController({
      fetchImpl: vi.fn(),
    })
    await controller.refreshAll()

    expect(saveFeedFilterSpy).not.toHaveBeenCalled()
  })

  it('does not adopt FEED_FILTER from storage.onChanged on a /watch tab or wipe it on subsequent navigation (Adversarial: High #1)', async () => {
    const { Storage } = await import('../src/utils/storage')

    window.history.pushState({}, '', '/watch?v=first')
    let storageChangedListener = null
    chrome.runtime.id = 'test-ext-id'
    chrome.storage.onChanged = {
      addListener: vi.fn((fn) => {
        storageChangedListener = fn
      }),
      removeListener: vi.fn(),
    }
    chrome.storage.local.get.mockResolvedValue({
      zen_last_user_id: 'GAIA_WATCH_ADV',
    })

    vi.spyOn(Storage, 'getFolders').mockResolvedValue({
      root: [{ id: 'f1', type: 'folder', name: 'Tech', children: ['UC_1'] }],
      uncategorized: [],
    })
    vi.spyOn(Storage, 'getChannels').mockResolvedValue({
      UC_1: { id: 'UC_1', name: 'Channel One' },
    })
    vi.spyOn(Storage, 'getFeedFilter').mockResolvedValue(null)
    const saveFeedFilterSpy = vi
      .spyOn(Storage, 'saveFeedFilter')
      .mockResolvedValue()

    const controller = createSubscriptionsFeedController({
      fetchImpl: vi.fn(),
    })
    controller.start()
    await new Promise((r) => setTimeout(r, 20))

    // Another /feed/subscriptions tab activates folder f1
    await storageChangedListener(
      { [`GAIA_WATCH_ADV_${STORAGE_KEYS.FEED_FILTER}`]: { newValue: 'f1' } },
      'local'
    )

    // User navigates to another video on this /watch tab
    window.history.pushState({}, '', '/watch?v=second')
    window.dispatchEvent(new CustomEvent('yt-navigate-finish'))
    await new Promise((r) => setTimeout(r, 20))

    expect(saveFeedFilterSpy).not.toHaveBeenCalledWith(
      'GAIA_WATCH_ADV',
      expect.anything()
    )
  })

  it('uses distinct empty-state message when no Load More button is available', () => {
    window.history.pushState({}, '', '/feed/subscriptions')
    document.body.innerHTML =
      '<ytd-browse page-subtype="subscriptions"><ytd-rich-grid-renderer></ytd-rich-grid-renderer></ytd-browse>'

    const folders = [
      {
        id: 'f1',
        label: 'EmptyFolder',
        color: 'blue',
        icon: '',
        channelCount: 0,
      },
    ]

    renderFeedFilterBar({
      doc: document,
      folders,
      activeFolderId: 'f1',
      stats: { total: 0, visible: 0, hidden: 0 },
      isLoading: false,
      hasMore: false,
    })
    const emptyNoMore = document.getElementById('tube-zenify-feed-empty-state')
    expect(emptyNoMore?.textContent).not.toContain('Load more')
    expect(emptyNoMore?.querySelector('.tz-empty-load-btn')).toBeNull()
    expect(emptyNoMore?.querySelector('.tz-empty-clear-btn')).toBeTruthy()

    renderFeedFilterBar({
      doc: document,
      folders,
      activeFolderId: 'f1',
      stats: { total: 20, visible: 0, hidden: 20 },
      isLoading: false,
      hasMore: true,
      onLoadMore: vi.fn(),
    })
    const emptyWithMore = document.getElementById(
      'tube-zenify-feed-empty-state'
    )
    expect(emptyWithMore?.querySelector('.tz-empty-load-btn')).toBeTruthy()
  })

  it('hydrates missing avatar and channel name on reused video cards when channelsMap updates', () => {
    window.history.pushState({}, '', '/feed/subscriptions')
    document.body.innerHTML =
      '<ytd-browse page-subtype="subscriptions"><ytd-rich-grid-renderer></ytd-rich-grid-renderer></ytd-browse>'

    const bar = renderFeedFilterBar({
      doc: document,
      folders: [{ id: 'f1', label: 'Tech', color: 'blue', icon: '' }],
      activeFolderId: 'f1',
      stats: { total: 1, visible: 1, hidden: 0 },
    })

    const video = {
      videoId: 'VID_HYDRATE',
      title: 'Hydration Video',
      url: '/watch?v=VID_HYDRATE',
      channelId: 'UC_HYDRATE',
      channelName: '',
      channelUrl: '/channel/UC_HYDRATE',
    }

    renderFilteredFeedGrid({
      doc: document,
      bar,
      activeFolderId: 'f1',
      videos: [video],
      channelsMap: {},
    })
    const cardRef = document.querySelector('.tz-video-card')
    expect(cardRef.querySelector('.tz-avatar-link')).toBeNull()
    expect(cardRef.querySelector('.tz-channel-name')).toBeNull()

    renderFilteredFeedGrid({
      doc: document,
      bar,
      activeFolderId: 'f1',
      videos: [video],
      channelsMap: {
        UC_HYDRATE: {
          id: 'UC_HYDRATE',
          name: 'Hydrated Channel',
          icon: 'https://yt3.ggpht.com/avatar.jpg',
        },
      },
    })
    expect(document.querySelector('.tz-video-card')).toBe(cardRef)
    expect(cardRef.querySelector('.tz-avatar-img')?.getAttribute('src')).toBe(
      'https://yt3.ggpht.com/avatar.jpg'
    )
    expect(cardRef.querySelector('.tz-channel-name')?.textContent).toBe(
      'Hydrated Channel'
    )
  })

  it('short-circuits feed crawling for an empty folder without calling fallback API', async () => {
    const { Storage } = await import('../src/utils/storage')

    window.history.pushState({}, '', '/feed/subscriptions')
    document.body.innerHTML =
      '<ytd-browse page-subtype="subscriptions"><ytd-rich-grid-renderer></ytd-rich-grid-renderer></ytd-browse>'

    chrome.runtime.id = 'test-ext-id'
    chrome.storage.onChanged = {
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }
    chrome.storage.local.get.mockResolvedValue({ zen_last_user_id: 'GAIA_EMP' })
    vi.spyOn(Storage, 'getFolders').mockResolvedValue({
      root: [{ id: 'f_empty', type: 'folder', name: 'Empty', children: [] }],
      uncategorized: [],
    })
    vi.spyOn(Storage, 'getChannels').mockResolvedValue({})
    vi.spyOn(Storage, 'getFeedFilter').mockResolvedValue('f_empty')

    const mockFetch = vi.fn()
    const controller = createSubscriptionsFeedController({
      fetchImpl: mockFetch,
      getCredentials: vi.fn().mockResolvedValue({
        apiKey: 'TEST_KEY',
        context: { client: { clientName: 'WEB' } },
      }),
    })
    controller.start()
    await new Promise((r) => setTimeout(r, 30))

    expect(mockFetch).not.toHaveBeenCalled()
    expect(document.getElementById('tube-zenify-feed-empty-state')).toBeTruthy()
  })

  it('sends CLEAR_FEED_FILTER_IF_NO_SUBSCRIPTIONS_TAB on yt-navigate-finish leaving subscriptions', async () => {
    const { Storage } = await import('../src/utils/storage')

    window.history.pushState({}, '', '/feed/subscriptions')
    document.body.innerHTML =
      '<ytd-browse page-subtype="subscriptions"><ytd-rich-grid-renderer></ytd-rich-grid-renderer></ytd-browse>'

    chrome.runtime.id = 'test-ext-id'
    chrome.storage.onChanged = {
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }
    chrome.storage.local.get.mockResolvedValue({ zen_last_user_id: 'GAIA_NAV' })
    chrome.runtime.sendMessage.mockReturnValue(Promise.resolve())
    vi.spyOn(Storage, 'getFolders').mockResolvedValue({
      root: [{ id: 'f1', type: 'folder', name: 'Tech', children: ['UC_1'] }],
      uncategorized: [],
    })
    vi.spyOn(Storage, 'getChannels').mockResolvedValue({
      UC_1: { id: 'UC_1', name: 'Ch1' },
    })
    vi.spyOn(Storage, 'getFeedFilter').mockResolvedValue('f1')
    const saveFeedFilterSpy = vi
      .spyOn(Storage, 'saveFeedFilter')
      .mockResolvedValue()

    const controller = createSubscriptionsFeedController({
      fetchImpl: vi.fn().mockResolvedValue({
        ok: true,
        text: async () => '<?xml version="1.0"?><feed xmlns="urn:atom"></feed>',
      }),
    })
    controller.start()
    await new Promise((r) => setTimeout(r, 30))

    window.history.pushState({}, '', '/watch?v=leaving')
    window.dispatchEvent(new CustomEvent('yt-navigate-finish'))
    await new Promise((r) => setTimeout(r, 20))

    expect(saveFeedFilterSpy).not.toHaveBeenCalled()
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
      action: 'CLEAR_FEED_FILTER_IF_NO_SUBSCRIPTIONS_TAB',
      userId: 'GAIA_NAV',
    })
  })

  it('prevents stale overwrite on rapid folder chip clicks and honors userIdHint in applyExternalFilter', async () => {
    const { Storage } = await import('../src/utils/storage')

    window.history.pushState({}, '', '/feed/subscriptions')
    document.body.innerHTML = `
      <ytd-browse page-subtype="subscriptions">
        <ytd-rich-grid-renderer><div id="contents"></div></ytd-rich-grid-renderer>
      </ytd-browse>
    `
    chrome.runtime.id = 'ext-race'
    chrome.storage.local.get.mockResolvedValue({ zen_last_user_id: 'GAIA_OLD' })
    const getFoldersSpy = vi.spyOn(Storage, 'getFolders').mockResolvedValue({
      root: [
        { id: 'f1', type: 'folder', name: 'Folder A', children: ['UC_A'] },
        { id: 'f2', type: 'folder', name: 'Folder B', children: ['UC_B'] },
      ],
      uncategorized: [],
    })
    vi.spyOn(Storage, 'getChannels').mockResolvedValue({
      UC_A: { id: 'UC_A', name: 'Ch A' },
      UC_B: { id: 'UC_B', name: 'Ch B' },
    })
    vi.spyOn(Storage, 'getFeedFilter').mockResolvedValue(null)

    const savedOrder = []
    let releaseFirstSave
    vi.spyOn(Storage, 'saveFeedFilter').mockImplementation((uid, fid) => {
      savedOrder.push({ uid, fid })
      if (savedOrder.length === 1) {
        return new Promise((resolve) => {
          releaseFirstSave = resolve
        })
      }
      return Promise.resolve()
    })

    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      text: async () => '<?xml version="1.0"?><feed xmlns="urn:atom"></feed>',
    })

    const controller = createSubscriptionsFeedController({ fetchImpl })
    await controller.applyExternalFilter(null, 'GAIA_HINT')
    // userIdHint must be used when DOM has no GAIA ID instead of stale zen_last_user_id
    expect(getFoldersSpy).toHaveBeenCalledWith('GAIA_HINT')

    const chipA = document.querySelector('button.tz-chip[data-folder-id="f1"]')
    const chipB = document.querySelector('button.tz-chip[data-folder-id="f2"]')
    expect(chipA).not.toBeNull()
    expect(chipB).not.toBeNull()

    // Click Folder A, let its storage write start in-flight, then rapidly click Folder B
    chipA.click()
    await Promise.resolve()
    await Promise.resolve()
    chipB.click()

    releaseFirstSave?.()
    await new Promise((r) => setTimeout(r, 40))

    // Only the latest selection (f2) should remain active and persisted last
    expect(chipB.getAttribute('aria-pressed')).toBe('true')
    expect(chipA.getAttribute('aria-pressed')).toBe('false')
    expect(savedOrder[savedOrder.length - 1]).toEqual({
      uid: 'GAIA_HINT',
      fid: 'f2',
    })
  })

  it('renders non-clickable span instead of href="#" when both channelId and channelUrl are missing', () => {
    window.history.pushState({}, '', '/feed/subscriptions')
    document.body.innerHTML =
      '<ytd-browse page-subtype="subscriptions"><ytd-rich-grid-renderer></ytd-rich-grid-renderer></ytd-browse>'

    const bar = renderFeedFilterBar({
      doc: document,
      folders: [{ id: 'f1', label: 'Tech', color: 'blue', icon: '' }],
      activeFolderId: 'f1',
      stats: { total: 1, visible: 1, hidden: 0 },
    })

    renderFilteredFeedGrid({
      doc: document,
      bar,
      activeFolderId: 'f1',
      videos: [
        {
          videoId: 'v_no_ch',
          title: 'Orphan Channel Video',
          url: '/watch?v=v_no_ch',
          channelId: '',
          channelName: 'Unknown Creator',
          channelUrl: '',
          channelAvatar: 'https://yt3.ggpht.com/avatar.jpg',
        },
      ],
    })

    const channelEl = document.querySelector('.tz-channel-name')
    const avatarEl = document.querySelector('.tz-avatar-link')
    expect(channelEl?.tagName).toBe('SPAN')
    expect(channelEl?.getAttribute('href')).toBeNull()
    expect(avatarEl?.tagName).toBe('SPAN')
    expect(avatarEl?.getAttribute('href')).toBeNull()
  })

  it('ignores stale storage.onChanged echo while rapid-click persistQueue is still draining (Adversarial)', async () => {
    const { Storage } = await import('../src/utils/storage')

    window.history.pushState({}, '', '/feed/subscriptions')
    document.body.innerHTML = `
      <ytd-browse page-subtype="subscriptions">
        <ytd-rich-grid-renderer><div id="contents"></div></ytd-rich-grid-renderer>
      </ytd-browse>
    `
    let storageChangedListener = null
    chrome.runtime.id = 'ext-adv-echo'
    chrome.storage.onChanged = {
      addListener: vi.fn((fn) => {
        storageChangedListener = fn
      }),
      removeListener: vi.fn(),
    }
    chrome.storage.local.get.mockResolvedValue({
      zen_last_user_id: 'GAIA_ECHO',
    })
    vi.spyOn(Storage, 'getFolders').mockResolvedValue({
      root: [
        { id: 'f1', type: 'folder', name: 'Folder A', children: ['UC_A'] },
        { id: 'f2', type: 'folder', name: 'Folder B', children: ['UC_B'] },
      ],
      uncategorized: [],
    })
    vi.spyOn(Storage, 'getChannels').mockResolvedValue({
      UC_A: { id: 'UC_A', name: 'Ch A' },
      UC_B: { id: 'UC_B', name: 'Ch B' },
    })
    vi.spyOn(Storage, 'getFeedFilter').mockResolvedValue(null)

    let releaseFirstSave
    let saveCalls = 0
    vi.spyOn(Storage, 'saveFeedFilter').mockImplementation(() => {
      saveCalls++
      if (saveCalls === 1) {
        return new Promise((resolve) => {
          releaseFirstSave = resolve
        })
      }
      return Promise.resolve()
    })

    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      text: async () => '<?xml version="1.0"?><feed xmlns="urn:atom"></feed>',
    })

    const controller = createSubscriptionsFeedController({ fetchImpl })
    controller.start()
    await vi.waitFor(() => {
      expect(
        document.querySelector('button.tz-chip[data-folder-id="f1"]')
      ).toBeTruthy()
    })

    const chipA = document.querySelector('button.tz-chip[data-folder-id="f1"]')
    const chipB = document.querySelector('button.tz-chip[data-folder-id="f2"]')

    chipA.click()
    await Promise.resolve()
    await Promise.resolve()
    chipB.click()

    const fetchCountAfterB = fetchImpl.mock.calls.length

    // Simulate Chrome echoing f1's write while f2 is still queued in persistQueue
    await storageChangedListener(
      { [`GAIA_ECHO_${STORAGE_KEYS.FEED_FILTER}`]: { newValue: 'f1' } },
      'local'
    )

    // UI must NOT flip back to f1 or trigger a bogus refetch for f1
    expect(chipB.getAttribute('aria-pressed')).toBe('true')
    expect(chipA.getAttribute('aria-pressed')).toBe('false')
    expect(fetchImpl.mock.calls.length).toBe(fetchCountAfterB)

    releaseFirstSave?.()
    await new Promise((r) => setTimeout(r, 30))
    expect(chipB.getAttribute('aria-pressed')).toBe('true')
  })

  it('removes empty #tube-zenify-filtered-view container when 0 videos match and loading is complete', () => {
    window.history.pushState({}, '', '/feed/subscriptions')
    document.body.innerHTML =
      '<ytd-browse page-subtype="subscriptions"><ytd-rich-grid-renderer></ytd-rich-grid-renderer></ytd-browse>'

    const bar = renderFeedFilterBar({
      doc: document,
      folders: [{ id: 'f1', label: 'Empty', color: 'blue', icon: '' }],
      activeFolderId: 'f1',
      stats: { total: 10, visible: 0, hidden: 10 },
      isLoading: true,
      hasMore: false,
    })

    // While loading with 0 videos, container exists to show spinner
    renderFilteredFeedGrid({
      doc: document,
      bar,
      activeFolderId: 'f1',
      videos: [],
      isLoading: true,
      hasMore: false,
    })
    expect(document.getElementById('tube-zenify-filtered-view')).toBeTruthy()

    // Once loading finishes with 0 videos, container must be removed so no blank gap sits above empty-state
    const result = renderFilteredFeedGrid({
      doc: document,
      bar,
      activeFolderId: 'f1',
      videos: [],
      isLoading: false,
      hasMore: false,
    })
    expect(result).toBeNull()
    expect(document.getElementById('tube-zenify-filtered-view')).toBeNull()
  })

  it('clears previous account folderStructure when switching accounts and new account hits a storage read error', async () => {
    window.history.pushState({}, '', '/feed/subscriptions')
    document.body.innerHTML = `
      <ytd-browse page-subtype="subscriptions">
        <ytd-rich-grid-renderer><div id="contents"></div></ytd-rich-grid-renderer>
      </ytd-browse>
    `

    const syncStore = {
      GAIA_ACC_A_zen_folders_meta: { chunks: 1, size: 100, updatedAt: 1 },
      GAIA_ACC_A_zen_folders_v2_0: JSON.stringify({
        root: [
          {
            id: 'f_acc_a',
            type: 'folder',
            name: 'Account A Folder',
            children: ['UC_A'],
          },
        ],
        uncategorized: [],
      }),
      // Account B has broken partial sync (meta says 2 chunks, chunk 1 missing)
      GAIA_ACC_B_zen_folders_meta: { chunks: 2, size: 100, updatedAt: 2 },
      GAIA_ACC_B_zen_folders_v2_0: '{"root":',
    }
    const localStore = {}

    const origSyncGet = chrome.storage.sync.get
    const origLocalGet = chrome.storage.local.get
    const origErr = console.error
    console.error = vi.fn()
    chrome.storage.sync.get = vi.fn(async (keys) => {
      if (keys == null) return { ...syncStore }
      const list = Array.isArray(keys) ? keys : [keys]
      const out = {}
      for (const k of list) {
        if (k in syncStore) out[k] = syncStore[k]
      }
      return out
    })
    chrome.storage.local.get = vi.fn(async (keys) => {
      const list = Array.isArray(keys) ? keys : [keys]
      const out = {}
      for (const k of list) {
        if (k in localStore) out[k] = localStore[k]
      }
      return out
    })

    try {
      const controller = createSubscriptionsFeedController({
        fetchImpl: vi.fn(),
      })

      await controller.applyExternalFilter(null, 'GAIA_ACC_A')
      expect(
        document.getElementById('tube-zenify-feed-filter-bar')?.textContent
      ).toContain('Account A Folder')

      await controller.applyExternalFilter(null, 'GAIA_ACC_B')
      expect(document.getElementById('tube-zenify-feed-filter-bar')).toBeNull()
    } finally {
      console.error = origErr
      chrome.storage.sync.get = origSyncGet
      chrome.storage.local.get = origLocalGet
      window.history.pushState({}, '', '/')
    }
  })

  it('retains valid 11-char video IDs starting with PL or VL while excluding playlist lockups', () => {
    const payload = {
      items: [
        {
          lockupViewModel: {
            contentId: 'PL123456789',
            contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
            metadata: {
              lockupMetadataViewModel: {
                title: { content: 'Video starting with PL' },
              },
            },
          },
        },
        {
          lockupViewModel: {
            contentId: 'VL987654321',
            contentType: 'LOCKUP_CONTENT_TYPE_VIDEO',
            metadata: {
              lockupMetadataViewModel: {
                title: { content: 'Video starting with VL' },
              },
            },
          },
        },
        {
          lockupViewModel: {
            contentId: 'PL1234567890abcdef123456',
            metadata: {
              lockupMetadataViewModel: {
                title: { content: 'Actual playlist ID' },
              },
            },
          },
        },
        {
          lockupViewModel: {
            contentId: 'abc12345678',
            rendererContext: {
              commandContext: {
                onTap: {
                  innertubeCommand: {
                    browseEndpoint: { browseId: 'VLPL999999999999' },
                  },
                },
              },
            },
            metadata: {
              lockupMetadataViewModel: {
                title: { content: 'VL browse playlist' },
              },
            },
          },
        },
      ],
    }

    const { videos } = extractVideosAndContinuation(payload)
    expect(videos.map((v) => v.videoId)).toEqual(['PL123456789', 'VL987654321'])
  })

  it('refreshes filter bar when local_* user folders change in chrome.storage.local', async () => {
    window.history.pushState({}, '', '/feed/subscriptions')
    document.body.innerHTML = `
      <ytd-browse page-subtype="subscriptions">
        <ytd-rich-grid-renderer><div id="contents"></div></ytd-rich-grid-renderer>
      </ytd-browse>
    `

    const localId = 'local_1700000000_abc'
    const initialFolders = {
      root: [
        { id: 'f_1', type: 'folder', name: 'Before Rename', children: [] },
      ],
      uncategorized: [],
    }
    const updatedFolders = {
      root: [{ id: 'f_1', type: 'folder', name: 'After Rename', children: [] }],
      uncategorized: [],
    }

    const localStore = {
      zen_last_user_id: localId,
      [`${localId}_zen_folders_meta`]: { chunks: 1, size: 100 },
      [`${localId}_zen_folders_v2_0`]: JSON.stringify(initialFolders),
      [`${localId}_zen_channels`]: {},
    }

    const origLocalGet = chrome.storage.local.get
    const origSyncGet = chrome.storage.sync.get
    const listeners = []
    const origAddListener = chrome.storage.onChanged.addListener

    chrome.storage.local.get = vi.fn(async (keys) => {
      if (keys === null) return { ...localStore }
      const list = Array.isArray(keys) ? keys : [keys]
      const out = {}
      for (const k of list) {
        if (k in localStore) out[k] = localStore[k]
      }
      return out
    })
    chrome.storage.sync.get = vi.fn(async () => ({}))
    chrome.storage.onChanged.addListener = vi.fn((fn) => {
      listeners.push(fn)
    })

    try {
      const controller = createSubscriptionsFeedController({
        fetchImpl: vi.fn(),
      })
      controller.start()

      await new Promise((r) => setTimeout(r, 30))
      expect(
        document.getElementById('tube-zenify-feed-filter-bar')?.textContent
      ).toContain('Before Rename')

      localStore[`${localId}_zen_folders_v2_0`] = JSON.stringify(updatedFolders)
      for (const fn of listeners) {
        fn(
          {
            [`${localId}_zen_folders_v2_0`]: {
              newValue: localStore[`${localId}_zen_folders_v2_0`],
            },
          },
          'local'
        )
      }

      await new Promise((r) => setTimeout(r, 220))
      expect(
        document.getElementById('tube-zenify-feed-filter-bar')?.textContent
      ).toContain('After Rename')
    } finally {
      chrome.storage.local.get = origLocalGet
      chrome.storage.sync.get = origSyncGet
      chrome.storage.onChanged.addListener = origAddListener
      window.history.pushState({}, '', '/')
    }
  })

  it('does not re-fetch fallback page 1 when switching folders after continuation is exhausted within TTL', async () => {
    const { Storage } = await import('../src/utils/storage')

    window.history.pushState({}, '', '/feed/subscriptions')
    document.body.innerHTML = `
      <ytd-browse page-subtype="subscriptions">
        <ytd-rich-grid-renderer><div id="contents"></div></ytd-rich-grid-renderer>
      </ytd-browse>
    `
    chrome.runtime.id = 'ext-fallback-exhaust'
    chrome.storage.local.get.mockResolvedValue({ zen_last_user_id: 'GAIA_FB' })

    // Use @handle IDs (non-UC) so RSS has 0 UC channels and fallback InnerTube scan is used
    vi.spyOn(Storage, 'getFolders').mockResolvedValue({
      root: [
        { id: 'f_a', type: 'folder', name: 'Alpha', children: ['@alpha'] },
        { id: 'f_b', type: 'folder', name: 'Beta', children: ['@beta'] },
      ],
      uncategorized: [],
    })
    vi.spyOn(Storage, 'getChannels').mockResolvedValue({
      '@alpha': { id: '@alpha', name: 'Alpha' },
      '@beta': { id: '@beta', name: 'Beta' },
    })
    vi.spyOn(Storage, 'getFeedFilter').mockResolvedValue('f_a')
    vi.spyOn(Storage, 'saveFeedFilter').mockResolvedValue()

    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        contents: [
          {
            videoRenderer: {
              videoId: 'VID_ALPHA_1',
              title: { simpleText: 'Alpha Video' },
              ownerText: {
                runs: [
                  {
                    text: 'Alpha',
                    navigationEndpoint: {
                      browseEndpoint: { canonicalBaseUrl: '/@alpha' },
                    },
                  },
                ],
              },
            },
          },
        ],
      }),
    })

    const controller = createSubscriptionsFeedController({
      fetchImpl: mockFetch,
      getCredentials: vi.fn().mockResolvedValue({
        apiKey: 'TEST_KEY',
        context: { client: { clientName: 'WEB', clientVersion: '2.0' } },
        clientVersion: '2.0',
      }),
    })

    await controller.applyExternalFilter('f_a', 'GAIA_FB')
    await vi.waitFor(() => {
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    // Switch to Beta (0 matching videos in exhausted fallback cache, continuation === null)
    // Must NOT re-fetch page 1 of FEsubscriptions
    await controller.applyExternalFilter('f_b', 'GAIA_FB')
    await new Promise((r) => setTimeout(r, 30))
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('fetches the next RSS channel batch on the first Load more click for folders with >36 channels', async () => {
    const { Storage } = await import('../src/utils/storage')

    window.history.pushState({}, '', '/feed/subscriptions')
    document.body.innerHTML = `
      <ytd-browse page-subtype="subscriptions">
        <ytd-rich-grid-renderer><div id="contents"></div></ytd-rich-grid-renderer>
      </ytd-browse>
    `
    chrome.runtime.id = 'ext-rss-batch'
    chrome.storage.local.get.mockResolvedValue({
      zen_last_user_id: 'GAIA_BATCH',
    })

    const channelIds = Array.from({ length: 40 }, (_, i) => `UC_BATCH_${i}`)
    const channelsMap = Object.fromEntries(
      channelIds.map((id) => [id, { id, name: id }])
    )

    vi.spyOn(Storage, 'getFolders').mockResolvedValue({
      root: [
        { id: 'f_big', type: 'folder', name: 'Big', children: channelIds },
      ],
      uncategorized: [],
    })
    vi.spyOn(Storage, 'getChannels').mockResolvedValue(channelsMap)
    vi.spyOn(Storage, 'getFeedFilter').mockResolvedValue('f_big')

    const fetchedIds = []
    const mockFetch = vi.fn().mockImplementation(async (url) => {
      const m = url.match(/channel_id=(UC_BATCH_\d+)/)
      const cid = m ? m[1] : 'UC_UNKNOWN'
      fetchedIds.push(cid)
      const idx = Number(cid.replace('UC_BATCH_', ''))
      // Give each channel 2 videos (36 * 2 = 72 videos initially, so > 24 display limit)
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
        <feed xmlns:yt="urn:yt">
          <entry>
            <yt:videoId>V_${idx}_1</yt:videoId>
            <yt:channelId>${cid}</yt:channelId>
            <title>Video ${idx} A</title>
            <published>2026-12-20T10:00:00+00:00</published>
          </entry>
          <entry>
            <yt:videoId>V_${idx}_2</yt:videoId>
            <yt:channelId>${cid}</yt:channelId>
            <title>Video ${idx} B</title>
            <published>2026-12-19T10:00:00+00:00</published>
          </entry>
        </feed>`
      return { ok: true, text: async () => xml }
    })

    const controller = createSubscriptionsFeedController({
      fetchImpl: mockFetch,
    })
    await controller.applyExternalFilter('f_big', 'GAIA_BATCH')

    // Initial load fetches only the first batch of 36 channels
    await vi.waitFor(() => {
      expect(fetchedIds).toHaveLength(36)
      expect(document.querySelector('.tz-footer-load-btn')).toBeTruthy()
    })
    expect(fetchedIds).not.toContain('UC_BATCH_39')

    // Clicking "Load more" once must immediately fetch remaining channels #37..#40
    const loadMoreBtn = document.querySelector('.tz-footer-load-btn')
    loadMoreBtn.click()

    await vi.waitFor(() => {
      expect(fetchedIds).toHaveLength(40)
    })
    expect(fetchedIds).toContain('UC_BATCH_36')
    expect(fetchedIds).toContain('UC_BATCH_39')
  })

  it('resets fallback video cache when switching accounts within TTL', async () => {
    const { Storage } = await import('../src/utils/storage')

    window.history.pushState({}, '', '/feed/subscriptions')
    document.body.innerHTML = `
      <ytd-browse page-subtype="subscriptions">
        <ytd-rich-grid-renderer><div id="contents"></div></ytd-rich-grid-renderer>
      </ytd-browse>
    `
    chrome.runtime.id = 'ext-fallback-acct-switch'

    vi.spyOn(Storage, 'getFolders').mockImplementation(async (uid) => {
      if (uid === 'GAIA_A') {
        return {
          root: [
            { id: 'f_shared', type: 'folder', name: 'A', children: ['@same'] },
          ],
          uncategorized: [],
        }
      }
      return {
        root: [
          { id: 'f_shared', type: 'folder', name: 'B', children: ['@same'] },
        ],
        uncategorized: [],
      }
    })
    vi.spyOn(Storage, 'getChannels').mockResolvedValue({
      '@same': { id: '@same', name: 'Same' },
    })
    vi.spyOn(Storage, 'getFeedFilter').mockResolvedValue('f_shared')

    let callCount = 0
    const mockFetch = vi.fn().mockImplementation(async () => {
      callCount++
      const videoId = callCount === 1 ? 'VID_ACC_A' : 'VID_ACC_B'
      const title = callCount === 1 ? 'Account A Video' : 'Account B Video'
      return {
        ok: true,
        json: async () => ({
          contents: [
            {
              videoRenderer: {
                videoId,
                title: { simpleText: title },
                ownerText: {
                  runs: [
                    {
                      text: 'Same',
                      navigationEndpoint: {
                        browseEndpoint: { canonicalBaseUrl: '/@same' },
                      },
                    },
                  ],
                },
              },
            },
          ],
        }),
      }
    })

    const controller = createSubscriptionsFeedController({
      fetchImpl: mockFetch,
      getCredentials: vi.fn().mockResolvedValue({
        apiKey: 'TEST_KEY',
        context: { client: { clientName: 'WEB', clientVersion: '2.0' } },
        clientVersion: '2.0',
      }),
    })

    await controller.applyExternalFilter('f_shared', 'GAIA_A')
    await vi.waitFor(() => {
      expect(document.querySelector('[data-video-id="VID_ACC_A"]')).toBeTruthy()
    })

    // Switch to GAIA_B within FEED_CACHE_TTL_MS -> fallback cache must reset and fetch Account B's feed
    await controller.applyExternalFilter('f_shared', 'GAIA_B')
    await vi.waitFor(() => {
      expect(document.querySelector('[data-video-id="VID_ACC_B"]')).toBeTruthy()
    })
    expect(document.querySelector('[data-video-id="VID_ACC_A"]')).toBeNull()
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })
})
