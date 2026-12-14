import { describe, it, expect, beforeEach, vi } from 'vitest'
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
} from '../src/content/feedFilter'

describe('Subscriptions Feed Filter', () => {
  beforeEach(() => {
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
})
