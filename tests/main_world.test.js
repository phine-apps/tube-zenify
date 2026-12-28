import { describe, it, expect, beforeEach } from 'vitest'

let mainWorldLoaded = false
async function ensureMainWorldLoaded() {
  if (mainWorldLoaded) return
  await import('../src/content/main-world.js')
  mainWorldLoaded = true
}

function requestMainWorld(requestEvent, responseEvent) {
  return new Promise((resolve) => {
    const handler = (e) => {
      window.removeEventListener(responseEvent, handler)
      resolve(e.detail)
    }
    window.addEventListener(responseEvent, handler)
    window.dispatchEvent(new CustomEvent(requestEvent))
  })
}

describe('MAIN World Script (src/content/main-world.js)', () => {
  beforeEach(async () => {
    document.body.innerHTML = ''
    delete window.ytInitialData
    delete window.ytcfg
    window.history.replaceState({}, '', '/')
    await ensureMainWorldLoaded()
  })

  it('extracts channels from ytd-guide-renderer even when __data__ contains circular references and DOM nodes', async () => {
    const guide = document.createElement('ytd-guide-renderer')
    const circularData = {
      sections: [
        {
          guideSubscriptionsSectionRenderer: {
            items: [
              {
                guideEntryRenderer: {
                  channelId: 'UC_CIRCULAR',
                  formattedTitle: { simpleText: 'Circular Channel' },
                  thumbnail: {
                    thumbnails: [{ url: 'https://yt3.ggpht.com/avatar.jpg' }],
                  },
                  badges: { liveBroadcasting: true },
                },
              },
            ],
          },
        },
      ],
      hostElement: guide,
    }
    circularData.self = circularData
    guide.__data__ = circularData
    document.body.appendChild(guide)

    const result = await requestMainWorld(
      'TUBE_ZENIFY_REQUEST_GUIDE_DATA',
      'TUBE_ZENIFY_RESPONSE_GUIDE_DATA'
    )

    expect(result).toEqual([
      {
        id: 'UC_CIRCULAR',
        name: 'Circular Channel',
        icon: 'https://yt3.ggpht.com/avatar.jpg',
        isLive: true,
        hasNewContent: false,
      },
    ])
  })

  it('extracts channels only from guideSubscriptionsSectionRenderer when present', async () => {
    const guide = document.createElement('ytd-guide-renderer')
    guide.__data__ = {
      items: [
        {
          guideSubscriptionsSectionRenderer: {
            items: [
              {
                guideEntryRenderer: {
                  channelId: 'UC_SUB_1',
                  formattedTitle: { simpleText: 'Subscribed One' },
                  thumbnail: {
                    thumbnails: [{ url: 'https://yt3.ggpht.com/sub1.jpg' }],
                  },
                },
              },
            ],
          },
        },
        {
          guideSectionRenderer: {
            items: [
              {
                guideEntryRenderer: {
                  channelId: 'UC_EXPLORE_1',
                  formattedTitle: { simpleText: 'Explore Music' },
                  thumbnail: {
                    thumbnails: [{ url: 'https://yt3.ggpht.com/explore.jpg' }],
                  },
                },
              },
            ],
          },
        },
      ],
    }
    document.body.appendChild(guide)

    const result = await requestMainWorld(
      'TUBE_ZENIFY_REQUEST_GUIDE_DATA',
      'TUBE_ZENIFY_RESPONSE_GUIDE_DATA'
    )

    expect(result).toEqual([
      {
        id: 'UC_SUB_1',
        name: 'Subscribed One',
        icon: 'https://yt3.ggpht.com/sub1.jpg',
        isLive: false,
        hasNewContent: false,
      },
    ])
  })

  it('scans ytd-browse on /feed/playlists even when window.ytInitialData is absent and __data has cycles', async () => {
    window.history.replaceState({}, '', '/feed/playlists')

    const browse = document.createElement('ytd-browse')
    const cyclicBrowseData = {
      items: [
        {
          lockupViewModel: {
            contentType: 'LOCKUP_CONTENT_TYPE_PLAYLIST',
            contentId: 'PL_SPA_123',
            metadata: {
              lockupMetadataViewModel: {
                title: { content: 'SPA Playlist' },
              },
            },
            contentImage: {
              collectionThumbnailViewModel: {
                primaryThumbnail: {
                  thumbnailViewModel: {
                    image: {
                      sources: [{ url: 'https://i.ytimg.com/vi/abc/hq.jpg' }],
                    },
                  },
                },
              },
            },
          },
        },
      ],
      el: browse,
    }
    cyclicBrowseData.parent = cyclicBrowseData
    browse.__data = cyclicBrowseData
    document.body.appendChild(browse)

    const result = await requestMainWorld(
      'TUBE_ZENIFY_REQUEST_PLAYLISTS_DATA',
      'TUBE_ZENIFY_RESPONSE_PLAYLISTS_DATA'
    )

    expect(result).toEqual([
      {
        id: 'PL_SPA_123',
        name: 'SPA Playlist',
        icon: 'https://i.ytimg.com/vi/abc/hq.jpg',
        url: 'https://www.youtube.com/playlist?list=PL_SPA_123',
      },
    ])
  })

  it('returns ytcfg metadata via TUBE_ZENIFY_REQUEST_YTCFG', async () => {
    const map = {
      INNERTUBE_API_KEY: 'KEY_123',
      INNERTUBE_CONTEXT: { client: { clientName: 'WEB' } },
      INNERTUBE_CLIENT_VERSION: '2.20260101',
      SESSION_INDEX: '1',
      DELEGATED_SESSION_ID: 'BRAND_99',
      VISITOR_DATA: 'VIS_1',
    }
    window.ytcfg = { get: (k) => map[k] }

    const result = await requestMainWorld(
      'TUBE_ZENIFY_REQUEST_YTCFG',
      'TUBE_ZENIFY_RESPONSE_YTCFG'
    )

    expect(result).toEqual({
      apiKey: 'KEY_123',
      context: { client: { clientName: 'WEB' } },
      clientVersion: '2.20260101',
      sessionIndex: '1',
      delegatedSessionId: 'BRAND_99',
      visitorData: 'VIS_1',
    })
  })

  it('extracts string title when guideEntryRenderer uses runs-based title (Regression: Medium #5)', async () => {
    const guide = document.createElement('ytd-guide-renderer')
    guide.__data__ = {
      sections: [
        {
          guideSubscriptionsSectionRenderer: {
            items: [
              {
                guideEntryRenderer: {
                  channelId: '@RunsChannel',
                  title: { runs: [{ text: 'Runs ' }, { text: 'Channel' }] },
                  thumbnail: {
                    thumbnails: [{ url: 'https://yt3.ggpht.com/avatar.jpg' }],
                  },
                },
              },
            ],
          },
        },
      ],
    }
    document.body.appendChild(guide)

    const result = await requestMainWorld(
      'TUBE_ZENIFY_REQUEST_GUIDE_DATA',
      'TUBE_ZENIFY_RESPONSE_GUIDE_DATA'
    )

    expect(result).toEqual([
      {
        id: '@RunsChannel',
        name: 'Runs Channel',
        icon: 'https://yt3.ggpht.com/avatar.jpg',
        isLive: false,
        hasNewContent: false,
      },
    ])
  })

  it('does not throw when badge label is an empty object structure', async () => {
    const guide = document.createElement('ytd-guide-renderer')
    guide.__data__ = {
      sections: [
        {
          guideSubscriptionsSectionRenderer: {
            items: [
              {
                guideEntryRenderer: {
                  channelId: 'UC_BADGE_OBJ',
                  formattedTitle: { simpleText: 'Badge Object Channel' },
                  thumbnail: {
                    thumbnails: [{ url: 'https://yt3.ggpht.com/avatar.jpg' }],
                  },
                  badges: [
                    {
                      metadataBadgeRenderer: {
                        style: 'BADGE_STYLE_TYPE_VERIFIED',
                        label: { runs: [] },
                      },
                    },
                    {
                      metadataBadgeRenderer: {
                        style: 'BADGE_STYLE_TYPE_SIMPLE',
                        label: { simpleText: '' },
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      ],
    }
    document.body.appendChild(guide)

    const result = await requestMainWorld(
      'TUBE_ZENIFY_REQUEST_GUIDE_DATA',
      'TUBE_ZENIFY_RESPONSE_GUIDE_DATA'
    )

    expect(result).toEqual([
      {
        id: 'UC_BADGE_OBJ',
        name: 'Badge Object Channel',
        icon: 'https://yt3.ggpht.com/avatar.jpg',
        isLive: false,
        hasNewContent: false,
      },
    ])
  })

  it('normalizes protocol-relative channel icon URLs to https', async () => {
    const guide = document.createElement('ytd-guide-renderer')
    guide.data = {
      items: [
        {
          guideSubscriptionsSectionRenderer: {
            items: [
              {
                guideEntryRenderer: {
                  navigationEndpoint: {
                    browseEndpoint: { browseId: 'UC_PROTO_REL' },
                  },
                  formattedTitle: { simpleText: 'Proto Rel Channel' },
                  thumbnail: {
                    thumbnails: [{ url: '//yt3.ggpht.com/avatar.jpg' }],
                  },
                },
              },
            ],
          },
        },
      ],
    }
    document.body.appendChild(guide)

    const result = await requestMainWorld(
      'TUBE_ZENIFY_REQUEST_GUIDE_DATA',
      'TUBE_ZENIFY_RESPONSE_GUIDE_DATA'
    )

    expect(result).toEqual([
      {
        id: 'UC_PROTO_REL',
        name: 'Proto Rel Channel',
        icon: 'https://yt3.ggpht.com/avatar.jpg',
        isLive: false,
        hasNewContent: false,
      },
    ])
  })

  it('matches LIVE badges with word boundaries and Chinese 直播 without false-positiving on substrings', async () => {
    const guide = document.createElement('ytd-guide-renderer')
    const avatarUrl = 'https://yt3.ggpht.com/avatar.jpg'
    guide.__data__ = {
      sections: [
        {
          guideSubscriptionsSectionRenderer: {
            items: [
              {
                guideEntryRenderer: {
                  channelId: 'UC_ZH_LIVE',
                  formattedTitle: { simpleText: 'ZH Live' },
                  thumbnail: { thumbnails: [{ url: avatarUrl }] },
                  badges: [{ metadataBadgeRenderer: { label: '直播中' } }],
                },
              },
              {
                guideEntryRenderer: {
                  channelId: 'UC_EN_LIVE',
                  formattedTitle: { simpleText: 'EN Live' },
                  thumbnail: { thumbnails: [{ url: avatarUrl }] },
                  badges: [{ metadataBadgeRenderer: { label: 'LIVE NOW' } }],
                },
              },
              {
                guideEntryRenderer: {
                  channelId: 'UC_DELIVER',
                  formattedTitle: { simpleText: 'Deliver Channel' },
                  thumbnail: { thumbnails: [{ url: avatarUrl }] },
                  badges: [
                    { metadataBadgeRenderer: { label: 'Fast Delivery' } },
                  ],
                },
              },
              {
                guideEntryRenderer: {
                  channelId: 'UC_OLIVE',
                  formattedTitle: { simpleText: 'Olive Kitchen' },
                  thumbnail: { thumbnails: [{ url: avatarUrl }] },
                  badges: [
                    { metadataBadgeRenderer: { label: 'Olive Member' } },
                  ],
                },
              },
            ],
          },
        },
      ],
    }
    document.body.appendChild(guide)

    const result = await requestMainWorld(
      'TUBE_ZENIFY_REQUEST_GUIDE_DATA',
      'TUBE_ZENIFY_RESPONSE_GUIDE_DATA'
    )

    const byId = Object.fromEntries(result.map((c) => [c.id, c.isLive]))
    expect(byId).toEqual({
      UC_ZH_LIVE: true,
      UC_EN_LIVE: true,
      UC_DELIVER: false,
      UC_OLIVE: false,
    })
  })
})
