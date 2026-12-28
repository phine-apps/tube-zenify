import { describe, it, expect, beforeEach, vi } from 'vitest'
import { scrapeChannels } from '../src/content/index'

describe('Content Script Scraper', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('returns empty object when no guides found', () => {
    const result = scrapeChannels()
    expect(result.channels).toEqual({})
  })

  it('scrapes valid channel from sidebar', () => {
    document.body.innerHTML = `
      <ytd-guide-section-renderer>
        <ytd-guide-entry-renderer>
          <a id="endpoint" href="/channel/UC123" title="Test Channel">
            <yt-img-shadow>
              <img src="https://example.com/icon.jpg">
            </yt-img-shadow>
            <span class="title">Test Channel</span>
          </a>
        </ytd-guide-entry-renderer>
      </ytd-guide-section-renderer>
    `

    const result = scrapeChannels()
    expect(result.channels['UC123']).toBeDefined() // ID stripped of channel/
    expect(result.channels['UC123'].name).toBe('Test Channel')
    expect(result.channels['UC123'].isLive).toBe(false)
  })

  it('detects live badge via overlay-style', () => {
    document.body.innerHTML = `
      <ytd-guide-section-renderer>
        <ytd-guide-entry-renderer>
          <a href="/channel/UC456" title="Live Channel">
            <yt-img-shadow><img src="https://example.com/icon.jpg"></yt-img-shadow>
            <span class="title">Live Channel</span>
            <div overlay-style="LIVE">LIVE</div> 
          </a>
        </ytd-guide-entry-renderer>
      </ytd-guide-section-renderer>
    `

    const result = scrapeChannels()
    expect(result.channels['UC456'].isLive).toBe(true)
  })

  it('detects live status via class match', () => {
    document.body.innerHTML = `
      <ytd-guide-section-renderer>
         <ytd-guide-entry-renderer>
           <a href="/channel/UC_DARK" title="Dark Mode Live">
             <yt-img-shadow><img src="https://example.com/icon.jpg"></yt-img-shadow>
             <span class="title">Dark Mode Live</span>
             <div class="badge-style-type-live-now-alternate style-scope ytd-badge-supported-renderer"></div>
           </a>
         </ytd-guide-entry-renderer>
      </ytd-guide-section-renderer>
    `
    const result = scrapeChannels()
    expect(result.channels['UC_DARK']).toBeDefined()
    expect(result.channels['UC_DARK'].isLive).toBe(true)
  })

  it('detects new content dot', () => {
    document.body.innerHTML = `
      <ytd-guide-section-renderer>
         <ytd-guide-entry-renderer>
           <a href="/channel/UC_NEW" title="New Content Channel">
             <yt-img-shadow><img src="https://example.com/icon.jpg"></yt-img-shadow>
             <span class="title">New Content Channel</span>
             <div id="newness-dot"></div>
           </a>
         </ytd-guide-entry-renderer>
      </ytd-guide-section-renderer>
    `
    const result = scrapeChannels()
    expect(result.channels['UC_NEW'].hasNewContent).toBe(true)
  })

  it('ignores ytd-channel-renderer and ytd-grid-channel-renderer outside /feed/channels (e.g. on /watch)', () => {
    document.body.innerHTML = `
      <ytd-watch-flexy>
        <ytd-channel-renderer>
          <a id="main-link" href="/@WatchRecommendedChannel">
            <yt-img-shadow><img src="https://example.com/unsubscribed.jpg"></yt-img-shadow>
            <span id="channel-title">Watch Recommended</span>
          </a>
        </ytd-channel-renderer>
      </ytd-watch-flexy>
      <ytd-search hidden>
        <ytd-channel-renderer>
          <a id="main-link" href="/channel/UC_SEARCH_HIDDEN">
            <yt-img-shadow><img src="https://example.com/search.jpg"></yt-img-shadow>
            <span id="channel-title">Hidden Search Channel</span>
          </a>
        </ytd-channel-renderer>
      </ytd-search>
      <ytd-guide-subscriptions-section-renderer>
        <ytd-guide-entry-renderer>
          <a id="endpoint" href="/channel/UC_SUBSCRIBED">
            <yt-img-shadow><img src="https://example.com/sub.jpg"></yt-img-shadow>
            <span class="title">Subscribed Channel</span>
          </a>
        </ytd-guide-entry-renderer>
      </ytd-guide-subscriptions-section-renderer>
      <ytd-guide-section-renderer>
        <ytd-guide-entry-renderer>
          <a id="endpoint" href="/channel/UC_EXPLORE_TOPIC">
            <yt-img-shadow><img src="https://example.com/topic.jpg"></yt-img-shadow>
            <span class="title">Explore Topic</span>
          </a>
        </ytd-guide-entry-renderer>
      </ytd-guide-section-renderer>
    `

    try {
      window.history.pushState({}, '', '/watch?v=abc123')
      const onWatch = scrapeChannels()
      expect(onWatch.channels['@WatchRecommendedChannel']).toBeUndefined()
      expect(onWatch.channels['UC_SEARCH_HIDDEN']).toBeUndefined()
      expect(onWatch.channels['UC_EXPLORE_TOPIC']).toBeUndefined()
      expect(onWatch.channels['UC_SUBSCRIBED']).toBeDefined()

      window.history.pushState({}, '', '/feed/channels')
      const onFeed = scrapeChannels()
      expect(onFeed.channels['@WatchRecommendedChannel']).toBeDefined()
      expect(onFeed.channels['UC_SEARCH_HIDDEN']).toBeUndefined()
      expect(onFeed.channels['UC_SUBSCRIBED']).toBeDefined()
    } finally {
      window.history.pushState({}, '', '/')
    }
  })

  // Add tests for mergeChannels
  describe('mergeChannels', async () => {
    it('merges fetched and scraped data', async () => {
      const fetched = {
        UC1: { id: 'UC1', name: 'Fetched Name', isLive: false },
      }
      const scraped = {
        UC1: { id: 'UC1', name: 'Scraped Name', isLive: true },
      }

      const { mergeChannels } = await import('../src/content/index')
      const merged = mergeChannels(fetched, scraped)

      // Should prefer fetched ID existence, but update status/name from scraped if available
      expect(merged['UC1'].isLive).toBe(true)
      expect(merged['UC1'].name).toBe('Fetched Name')
    })

    it('adds new channels from scraped data if not in fetched', async () => {
      const fetched = {}
      const scraped = {
        UC2: { id: 'UC2', name: 'New Channel' },
      }

      const { mergeChannels } = await import('../src/content/index')
      const merged = mergeChannels(fetched, scraped)

      expect(merged['UC2']).toBeDefined()
      expect(merged['UC2'].name).toBe('New Channel')
    })

    it('does not collide with Object.prototype keys like toString', async () => {
      const scraped = {
        toString: {
          id: 'toString',
          name: 'toString',
          icon: 'https://www.gstatic.com/youtube/img/channels/default_profile_picture_default.png',
          isLive: false,
          hasNewContent: false,
        },
      }

      const { mergeChannels } = await import('../src/content/index')
      const merged = mergeChannels({}, scraped)

      expect(merged.toString).toBeDefined()
      expect(merged.toString.id).toBe('toString')
      expect(merged.toString.url).toBe(
        'https://www.youtube.com/channel/toString'
      )
    })

    it('builds /@handle URL for handle IDs and tolerates non-string scraped name (Regression: Medium #5)', async () => {
      const { mergeChannels } = await import('../src/content/index')
      const merged = mergeChannels({}, [
        {
          id: '@MyCreator',
          name: 'My Creator',
          icon: 'https://example.com/icon.jpg',
        },
        {
          id: 'UC_BAD_NAME',
          name: { runs: [{ text: 'Object Name' }] },
          icon: 'https://example.com/icon.jpg',
        },
      ])

      expect(merged['@MyCreator'].url.endsWith('/@MyCreator')).toBe(true)
      expect(merged['@MyCreator'].url.includes('/channel/')).toBe(false)
      expect(merged['UC_BAD_NAME'].name).toBe('')
    })
  })

  describe('scrapePlaylists and mergePlaylists', () => {
    it('scrapes user playlists from DOM and ignores system playlists (WL/LL) and hidden SPA pages', async () => {
      document.body.innerHTML = `
        <ytd-guide-section-renderer>
          <ytd-guide-entry-renderer>
            <a href="/playlist?list=WL"><span class="title">Watch Later</span></a>
          </ytd-guide-entry-renderer>
          <ytd-guide-entry-renderer>
            <a href="/playlist?list=LL"><span class="title">Liked Videos</span></a>
          </ytd-guide-entry-renderer>
          <ytd-guide-entry-renderer>
            <a href="/playlist?list=PL_CUSTOM_1"><span class="title">Chill Beats</span></a>
          </ytd-guide-entry-renderer>
          <ytd-guide-entry-renderer>
            <a href="/playlist?list=constructor"><span class="title">Reserved Key</span></a>
          </ytd-guide-entry-renderer>
        </ytd-guide-section-renderer>
        <ytd-browse>
          <ytd-grid-playlist-renderer>
            <a href="/playlist?list=PL_GRID_2">
              <img src="https://i.ytimg.com/vi/xyz/default.jpg">
              <span id="video-title">Tech Talks</span>
            </a>
          </ytd-grid-playlist-renderer>
        </ytd-browse>
        <ytd-browse hidden>
          <ytd-grid-playlist-renderer>
            <a href="/playlist?list=PL_HIDDEN_SPA">
              <span id="video-title">Stale Hidden Playlist</span>
            </a>
          </ytd-grid-playlist-renderer>
        </ytd-browse>
      `

      const { scrapePlaylists } = await import('../src/content/index')
      try {
        window.history.pushState({}, '', '/feed/playlists')
        const result = scrapePlaylists()

        expect(result.playlists['WL']).toBeUndefined()
        expect(result.playlists['LL']).toBeUndefined()
        expect(
          Object.prototype.hasOwnProperty.call(result.playlists, 'constructor')
        ).toBe(false)
        expect(result.playlists['PL_HIDDEN_SPA']).toBeUndefined()
        expect(result.playlists['PL_CUSTOM_1']).toEqual({
          id: 'PL_CUSTOM_1',
          name: 'Chill Beats',
          icon: '',
          url: 'https://www.youtube.com/playlist?list=PL_CUSTOM_1',
        })
        expect(result.playlists['PL_GRID_2']).toEqual({
          id: 'PL_GRID_2',
          name: 'Tech Talks',
          icon: 'https://i.ytimg.com/vi/xyz/default.jpg',
          url: 'https://www.youtube.com/playlist?list=PL_GRID_2',
        })
      } finally {
        window.history.pushState({}, '', '/')
      }
    })

    it('merges fetched and scraped playlists preserving API title and falling back to scraped icon/title (Regression: Medium #7)', async () => {
      const { mergePlaylists } = await import('../src/content/index')
      const merged = mergePlaylists(
        {
          PL1: {
            id: 'PL1',
            name: 'Fetched Title',
            icon: '',
            url: 'https://www.youtube.com/playlist?list=PL1',
          },
          PL_NONAME: {
            id: 'PL_NONAME',
            name: '',
            icon: '',
          },
        },
        {
          PL1: {
            id: 'PL1',
            name: 'Noisy DOM Text\nView full playlist',
            icon: 'https://i.ytimg.com/vi/1/default.jpg',
          },
          PL_NONAME: {
            id: 'PL_NONAME',
            name: 'Fallback Scraped Title',
            icon: '',
          },
          PL2: {
            id: 'PL2',
            name: 'Extra Playlist',
            icon: '',
          },
        }
      )

      expect(merged['PL1'].name).toBe('Fetched Title')
      expect(merged['PL1'].icon).toBe('https://i.ytimg.com/vi/1/default.jpg')
      expect(merged['PL_NONAME'].name).toBe('Fallback Scraped Title')
      expect(merged['PL2'].url).toBe(
        'https://www.youtube.com/playlist?list=PL2'
      )
    })

    it('ignores page-body playlist renderers outside /feed/playlists or /feed/library (Regression: High #2)', async () => {
      const { scrapePlaylists } = await import('../src/content/index')
      document.body.innerHTML = `
        <ytd-guide-entry-renderer>
          <a href="/playlist?list=PL_SIDEBAR_OWN"><span class="title">My Sidebar Playlist</span></a>
        </ytd-guide-entry-renderer>
        <yt-lockup-view-model>
          <a href="/watch?v=vid1&list=PL_FEED_WATCH">
            <img src="https://i.ytimg.com/vi/vid1/hq.jpg">
          </a>
          <a class="yt-lockup-metadata-view-model__title" href="/playlist?list=PL_FEED_WATCH">
            Other Creator Playlist
          </a>
        </yt-lockup-view-model>
        <yt-lockup-view-model>
          <a href="/watch?v=vid2&list=PL_WATCH_ONLY">
            <span class="yt-lockup-metadata-view-model__title">Watch Only Mix</span>
          </a>
        </yt-lockup-view-model>
      `

      try {
        window.history.pushState({}, '', '/watch?v=vid2')
        const onWatch = scrapePlaylists()
        expect(onWatch.playlists['PL_SIDEBAR_OWN']).toBeDefined()
        expect(onWatch.playlists['PL_FEED_WATCH']).toBeUndefined()
        expect(onWatch.playlists['PL_WATCH_ONLY']).toBeUndefined()

        window.history.pushState({}, '', '/feed/playlists')
        const onFeed = scrapePlaylists()
        expect(onFeed.playlists['PL_SIDEBAR_OWN']).toBeDefined()
        expect(onFeed.playlists['PL_FEED_WATCH']).toBeDefined()
        expect(onFeed.playlists['PL_WATCH_ONLY']).toEqual({
          id: 'PL_WATCH_ONLY',
          name: 'Watch Only Mix',
          icon: '',
          url: 'https://www.youtube.com/playlist?list=PL_WATCH_ONLY',
        })
      } finally {
        window.history.pushState({}, '', '/')
      }
    })
  })

  describe('notifySyncedLibraryData (Regression: High #3)', () => {
    it('sends CONNECTION_ERROR when logged out and CHANNELS_UPDATED even with 0 channels', async () => {
      const { notifySyncedLibraryData } = await import('../src/content/index')
      chrome.runtime.id = 'test-ext-id'
      chrome.runtime.sendMessage.mockClear()
      chrome.runtime.sendMessage.mockResolvedValue(undefined)

      notifySyncedLibraryData({
        channels: {},
        playlists: {},
        isLoggedIn: false,
        gaiaId: null,
      })

      expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'CONNECTION_ERROR',
          isLoginRequired: true,
        })
      )

      chrome.runtime.sendMessage.mockClear()
      notifySyncedLibraryData({
        channels: {},
        playlists: {},
        isLoggedIn: true,
        gaiaId: 'GAIA_EMPTY',
      })

      expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
        action: 'CHANNELS_UPDATED',
        channels: {},
        isLoggedIn: true,
        gaiaId: 'GAIA_EMPTY',
      })
    })
  })

  describe('resolveYoutubeCredentials (Regression: Bug #2)', () => {
    it('persists gaiaId inside yt_credentials on browse pages and rejects stale cross-account cache on /watch', async () => {
      const { resolveYoutubeCredentials } = await import('../src/content/index')
      chrome.storage.local.set.mockClear()
      chrome.storage.local.get.mockReset()

      // 1. Browse page: should save gaiaId alongside apiKey/context
      document.body.innerHTML = `
        <script>
          ytcfg.set({"INNERTUBE_API_KEY":"KEY_A","INNERTUBE_CLIENT_VERSION":"2.1","INNERTUBE_CONTEXT":{"client":{"clientName":"WEB"},"user":{"onBehalfOfUser":"GAIA_A"}}});
        </script>
      `
      window.history.pushState({}, '', '/')
      const browseCreds = await resolveYoutubeCredentials()
      expect(browseCreds.apiKey).toBe('KEY_A')
      expect(chrome.storage.local.set).toHaveBeenCalledWith({
        yt_credentials: expect.objectContaining({
          apiKey: 'KEY_A',
          gaiaId: 'GAIA_A',
        }),
      })

      // 2. Watch page for Account B while cache holds Account A: must NOT reuse Account A's cached credentials
      document.body.innerHTML = `
        <script>
          ytcfg.set({"INNERTUBE_API_KEY":"KEY_B","INNERTUBE_CLIENT_VERSION":"2.2","INNERTUBE_CONTEXT":{"client":{"clientName":"WEB"},"user":{"onBehalfOfUser":"GAIA_B"}}});
        </script>
      `
      chrome.storage.local.get.mockResolvedValue({
        yt_credentials: {
          apiKey: 'KEY_A',
          context: {
            client: { clientName: 'WEB' },
            user: { onBehalfOfUser: 'GAIA_A' },
          },
          clientVersion: '2.1',
          gaiaId: 'GAIA_A',
        },
      })

      try {
        window.history.pushState({}, '', '/watch?v=xyz')
        const watchCreds = await resolveYoutubeCredentials()
        expect(watchCreds.apiKey).toBe('KEY_B')
        expect(watchCreds.context.user.onBehalfOfUser).toBe('GAIA_B')
      } finally {
        window.history.pushState({}, '', '/')
      }
    })

    it('continues past a null INNERTUBE_CONTEXT stub in the same script tag', async () => {
      const { resolveYoutubeCredentials } = await import('../src/content/index')
      document.body.innerHTML = `
        <script>
          var stub = {"INNERTUBE_CONTEXT":null};
          ytcfg.set({"INNERTUBE_API_KEY":"KEY_STUB","INNERTUBE_CLIENT_VERSION":"2.3","INNERTUBE_CONTEXT":{"client":{"clientName":"WEB"},"user":{"onBehalfOfUser":"GAIA_STUB"}}});
        </script>
      `
      window.history.pushState({}, '', '/')
      const creds = await resolveYoutubeCredentials()
      expect(creds.apiKey).toBe('KEY_STUB')
      expect(creds.context?.user?.onBehalfOfUser).toBe('GAIA_STUB')
    })

    it('never persists sapisid into chrome.storage.local', async () => {
      const { resolveYoutubeCredentials } = await import('../src/content/index')
      chrome.storage.local.set.mockClear()

      document.cookie = 'SAPISID=secret_session_cookie_value'
      document.body.innerHTML = `
        <script>
          ytcfg.set({"INNERTUBE_API_KEY":"KEY_SAFE","INNERTUBE_CLIENT_VERSION":"2.4","INNERTUBE_CONTEXT":{"client":{"clientName":"WEB"},"user":{"onBehalfOfUser":"GAIA_SAFE"}}});
        </script>
      `
      window.history.pushState({}, '', '/')

      const creds = await resolveYoutubeCredentials()
      expect(creds.sapisid).toBe('secret_session_cookie_value')
      expect(chrome.storage.local.set).toHaveBeenCalledTimes(1)
      const persisted = chrome.storage.local.set.mock.calls[0][0].yt_credentials
      expect(persisted.apiKey).toBe('KEY_SAFE')
      expect(persisted.sapisid).toBeUndefined()
    })
  })

  describe('gatherAllLibraryData fallback resilience', () => {
    it('preserves DOM-scraped channels when background fetchChannelsFromFeed rejects', async () => {
      const { gatherAllLibraryData } = await import('../src/content/index')
      document.body.innerHTML = `
        <script>
          ytcfg.set({"INNERTUBE_API_KEY":"KEY_FAIL","INNERTUBE_CLIENT_VERSION":"2.4","INNERTUBE_CONTEXT":{"client":{"clientName":"WEB"},"user":{"onBehalfOfUser":"GAIA_FALLBACK"}}});
        </script>
        <ytd-guide-subscriptions-section-renderer>
          <ytd-guide-entry-renderer>
            <a id="endpoint" href="/channel/UC_LOCAL_OK">
              <yt-img-shadow><img src="https://example.com/local.jpg"></yt-img-shadow>
              <span class="title">Local Scraped Channel</span>
            </a>
          </ytd-guide-entry-renderer>
        </ytd-guide-subscriptions-section-renderer>
      `

      const origSendMessage = chrome.runtime.sendMessage
      chrome.runtime.sendMessage = vi.fn((msg) => {
        if (msg?.action === 'FETCH_CHANNELS_BACKEND') {
          return Promise.reject(new Error('Background network failure'))
        }
        return Promise.resolve({})
      })

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      try {
        window.history.pushState({}, '', '/')
        const result = await gatherAllLibraryData()
        expect(result.isLoggedIn).toBe(true)
        expect(result.gaiaId).toBe('GAIA_FALLBACK')
        expect(result.channels['UC_LOCAL_OK']).toBeDefined()
        expect(result.channels['UC_LOCAL_OK'].name).toBe(
          'Local Scraped Channel'
        )
      } finally {
        warnSpy.mockRestore()
        errSpy.mockRestore()
        chrome.runtime.sendMessage = origSendMessage
        window.history.pushState({}, '', '/')
      }
    })

    it('does not reuse cached credentials on /watch when currentGaiaId is null (logged out)', async () => {
      const { resolveYoutubeCredentials } = await import('../src/content/index')
      chrome.storage.local.get.mockReset()
      document.body.innerHTML = `
        <script>
          ytcfg.set({"INNERTUBE_API_KEY":"LOGGED_OUT_KEY","INNERTUBE_CLIENT_VERSION":"2.9","INNERTUBE_CONTEXT":{"client":{"clientName":"WEB"}}});
        </script>
      `
      chrome.storage.local.get.mockResolvedValue({
        yt_credentials: {
          apiKey: 'STALE_LOGGED_IN_KEY',
          context: {
            client: { clientName: 'WEB' },
            user: { onBehalfOfUser: 'GAIA_PREV' },
          },
          clientVersion: '2.1',
          gaiaId: 'GAIA_PREV',
        },
      })

      try {
        window.history.pushState({}, '', '/watch?v=loggedout')
        const creds = await resolveYoutubeCredentials()
        expect(creds.apiKey).toBe('LOGGED_OUT_KEY')
        expect(creds.context?.user?.onBehalfOfUser).toBeUndefined()
      } finally {
        window.history.pushState({}, '', '/')
      }
    })
  })

  describe('GET_GAIA_ID message handler fallback', () => {
    it('falls back to MAIN-world ytcfg onBehalfOfUser when script tags lack GAIA ID', async () => {
      document.body.innerHTML = ''
      const listener = chrome.runtime.onMessage.addListener.mock.calls[0]?.[0]
      expect(listener).toBeTypeOf('function')

      const onRequest = () => {
        window.dispatchEvent(
          new CustomEvent('TUBE_ZENIFY_RESPONSE_YTCFG', {
            detail: {
              context: { user: { onBehalfOfUser: 'GAIA_FROM_MAIN_WORLD' } },
            },
          })
        )
      }
      window.addEventListener('TUBE_ZENIFY_REQUEST_YTCFG', onRequest)

      try {
        const sendResponse = vi.fn()
        const isAsync = listener({ action: 'GET_GAIA_ID' }, {}, sendResponse)
        expect(isAsync).toBe(true)

        await vi.waitFor(() => {
          expect(sendResponse).toHaveBeenCalledWith({
            gaiaId: 'GAIA_FROM_MAIN_WORLD',
          })
        })
      } finally {
        window.removeEventListener('TUBE_ZENIFY_REQUEST_YTCFG', onRequest)
      }
    })
  })
})
