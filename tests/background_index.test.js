import { describe, it, expect, vi, beforeEach } from 'vitest'

describe('Background Service Worker (src/background/index.js)', () => {
  let onMessageHandler

  beforeEach(async () => {
    vi.resetModules()
    vi.clearAllMocks()

    chrome.runtime.lastError = null
    chrome.runtime.onMessage.addListener.mockImplementation((fn) => {
      onMessageHandler = fn
    })
    chrome.storage.local.get.mockImplementation((_keys, cb) => cb({}))
    chrome.tabs.query.mockImplementation((_q, cb) => cb([]))
    chrome.tabs.sendMessage.mockImplementation((_id, _msg, cb) => cb({}))
    chrome.runtime.sendMessage.mockReturnValue(Promise.resolve())
    global.fetch = vi.fn()

    await import('../src/background/index.js')
  })

  it('reloads only a single non-watch tab when ALL YouTube tabs fail to respond (Regression #2)', () => {
    chrome.tabs.query.mockImplementation((_q, cb) =>
      cb([
        { id: 10, active: true, url: 'https://www.youtube.com/watch?v=abc' },
        { id: 20, active: false, url: 'https://www.youtube.com/' },
        {
          id: 30,
          active: false,
          url: 'https://www.youtube.com/feed/subscriptions',
        },
      ])
    )
    chrome.tabs.sendMessage.mockImplementation((_id, _msg, cb) => {
      chrome.runtime.lastError = { message: 'Receiving end does not exist.' }
      cb(undefined)
      chrome.runtime.lastError = null
    })

    onMessageHandler({ action: 'START_SCRAPE' }, {}, vi.fn())

    expect(chrome.tabs.sendMessage).toHaveBeenCalledTimes(3)
    expect(chrome.tabs.reload).toHaveBeenCalledTimes(1)
    expect(chrome.tabs.reload).toHaveBeenCalledWith(20)
  })

  it('falls back to the next tab without reloading when a secondary tab responds', () => {
    chrome.tabs.query.mockImplementation((_q, cb) =>
      cb([
        { id: 10, active: true, url: 'https://www.youtube.com/watch?v=abc' },
        { id: 20, active: false, url: 'https://www.youtube.com/' },
      ])
    )
    chrome.tabs.sendMessage.mockImplementation((tabId, _msg, cb) => {
      if (tabId === 10) {
        chrome.runtime.lastError = { message: 'Tab asleep' }
        cb(undefined)
      } else {
        chrome.runtime.lastError = null
        cb({
          channels: { UC1: { id: 'UC1', name: 'Working Channel' } },
          playlists: { PL1: { id: 'PL1', name: 'My Playlist' } },
          isLoggedIn: true,
          gaiaId: 'GAIA_1',
        })
      }
    })

    onMessageHandler({ action: 'START_SCRAPE' }, {}, vi.fn())

    expect(chrome.tabs.reload).not.toHaveBeenCalled()
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'CHANNELS_UPDATED',
        gaiaId: 'GAIA_1',
      })
    )
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'PLAYLISTS_UPDATED',
        gaiaId: 'GAIA_1',
      })
    )
  })

  it('passes authuser query param for multi-account sessionIndex in FETCH_CHANNELS_BACKEND', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      text: async () =>
        '<script>var ytInitialData = {"contents":{"gridChannelRenderer":{"channelId":"UC_MULTI","title":{"simpleText":"Multi Account Ch"}}}};</script>',
      json: async () => ({}),
    })

    const sendResponse = vi.fn()
    const isAsync = onMessageHandler(
      {
        action: 'FETCH_CHANNELS_BACKEND',
        apiKey: 'TEST_KEY',
        context: { client: { clientName: 'WEB' } },
        clientVersion: '2.20250101.00.00',
        sessionIndex: '2',
      },
      {},
      sendResponse
    )

    expect(isAsync).toBe(true)
    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalled())

    expect(global.fetch).toHaveBeenCalledWith(
      'https://www.youtube.com/feed/channels?authuser=2',
      expect.objectContaining({ credentials: 'include' })
    )
    expect(sendResponse).toHaveBeenCalledWith({
      channels: expect.objectContaining({
        UC_MULTI: expect.objectContaining({ name: 'Multi Account Ch' }),
      }),
    })
  })

  it('does not produce unhandled rejections when sidepanel is closed during START_SCRAPE', () => {
    chrome.runtime.sendMessage.mockReturnValue(
      Promise.reject(new Error('Receiving end does not exist'))
    )
    expect(() =>
      onMessageHandler({ action: 'START_SCRAPE' }, {}, vi.fn())
    ).not.toThrow()
  })

  it('clears cached yt_credentials instead of fetching from stale cache on CLEAR_AND_SCRAPE', () => {
    chrome.storage.local.remove = vi.fn()
    onMessageHandler({ action: 'CLEAR_AND_SCRAPE' }, {}, vi.fn())

    expect(chrome.storage.local.remove).toHaveBeenCalledWith('yt_credentials')
    expect(chrome.storage.local.get).not.toHaveBeenCalled()
  })

  it('sends CONNECTION_ERROR with isLoginRequired when YouTube tab reports logged-out state (Regression: Bug #4)', () => {
    chrome.tabs.query.mockImplementation((_q, cb) =>
      cb([{ id: 11, active: true, url: 'https://www.youtube.com/' }])
    )
    chrome.tabs.sendMessage.mockImplementation((_tabId, _msg, cb) => {
      cb({ channels: {}, playlists: {}, isLoggedIn: false, gaiaId: null })
    })

    onMessageHandler({ action: 'START_SCRAPE' }, {}, vi.fn())

    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'CONNECTION_ERROR',
        isLoginRequired: true,
      })
    )
  })

  it('sends CONNECTION_ERROR when GET_CHANNELS returns an error payload (Regression: Bug #4)', () => {
    chrome.tabs.query.mockImplementation((_q, cb) =>
      cb([{ id: 12, active: true, url: 'https://www.youtube.com/' }])
    )
    chrome.tabs.sendMessage.mockImplementation((_tabId, _msg, cb) => {
      cb({
        channels: {},
        playlists: {},
        isLoggedIn: false,
        error: 'Fetch failed',
      })
    })

    onMessageHandler({ action: 'START_SCRAPE' }, {}, vi.fn())

    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'CONNECTION_ERROR',
        error: 'Fetch failed',
        isLoginRequired: false,
      })
    )
  })

  it('still emits CHANNELS_UPDATED when logged-in user has 0 subscriptions so spinner clears (Regression: Bug #4)', () => {
    chrome.tabs.query.mockImplementation((_q, cb) =>
      cb([{ id: 13, active: true, url: 'https://www.youtube.com/' }])
    )
    chrome.tabs.sendMessage.mockImplementation((_tabId, _msg, cb) => {
      cb({ channels: {}, playlists: {}, isLoggedIn: true, gaiaId: 'GAIA_ZERO' })
    })

    onMessageHandler({ action: 'START_SCRAPE' }, {}, vi.fn())

    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'CHANNELS_UPDATED',
        channels: {},
        isLoggedIn: true,
        gaiaId: 'GAIA_ZERO',
      })
    )
  })

  it('waits for chrome.storage.local.remove Promise to settle before querying tabs on CLEAR_AND_SCRAPE', async () => {
    let resolveRemove
    chrome.storage.local.remove = vi.fn(
      () =>
        new Promise((res) => {
          resolveRemove = res
        })
    )

    onMessageHandler({ action: 'CLEAR_AND_SCRAPE' }, {}, vi.fn())

    expect(chrome.storage.local.remove).toHaveBeenCalledWith('yt_credentials')
    expect(chrome.tabs.query).not.toHaveBeenCalled()

    resolveRemove()
    await vi.waitFor(() => expect(chrome.tabs.query).toHaveBeenCalledTimes(1))
  })

  it('safely ignores null or non-object runtime messages', () => {
    expect(() => onMessageHandler(null, {}, vi.fn())).not.toThrow()
    expect(() => onMessageHandler('invalid', {}, vi.fn())).not.toThrow()
  })

  it('does not emit CONNECTION_ERROR when cached fetch fails after tab scrape already succeeded (Regression: Medium #6)', async () => {
    let rejectCachedFetch
    global.fetch.mockImplementation(
      () =>
        new Promise((_res, rej) => {
          rejectCachedFetch = rej
        })
    )

    chrome.storage.local.get.mockImplementation((_keys, cb) =>
      cb({
        yt_credentials: {
          apiKey: 'STALE_KEY',
          context: { client: { clientName: 'WEB' } },
          clientVersion: '2.0',
          gaiaId: 'GAIA_1',
        },
      })
    )
    chrome.tabs.query.mockImplementation((_q, cb) =>
      cb([{ id: 15, active: true, url: 'https://www.youtube.com/' }])
    )
    chrome.tabs.sendMessage.mockImplementation((_tabId, _msg, cb) => {
      cb({
        channels: { UC1: { id: 'UC1', name: 'Healthy Channel' } },
        playlists: {},
        isLoggedIn: true,
        gaiaId: 'GAIA_1',
      })
    })

    onMessageHandler({ action: 'START_SCRAPE' }, {}, vi.fn())

    await vi.waitFor(() => expect(rejectCachedFetch).toBeTypeOf('function'))
    rejectCachedFetch(new Error('Stale cached credentials network error'))
    await new Promise((r) => setTimeout(r, 20))

    const errorCalls = chrome.runtime.sendMessage.mock.calls.filter(
      ([msg]) => msg?.action === 'CONNECTION_ERROR'
    )
    expect(errorCalls).toHaveLength(0)
  })

  it('does not overwrite isLoginRequired when cached fetch settles after tab scrape reports logged out (Adversarial: Medium #6)', async () => {
    let rejectCachedFetch
    global.fetch.mockImplementation(
      () =>
        new Promise((_res, rej) => {
          rejectCachedFetch = rej
        })
    )

    chrome.storage.local.get.mockImplementation((_keys, cb) =>
      cb({
        yt_credentials: {
          apiKey: 'STALE_KEY',
          context: { client: { clientName: 'WEB' } },
          clientVersion: '2.0',
          gaiaId: 'GAIA_1',
        },
      })
    )
    chrome.tabs.query.mockImplementation((_q, cb) =>
      cb([{ id: 16, active: true, url: 'https://www.youtube.com/' }])
    )
    chrome.tabs.sendMessage.mockImplementation((_tabId, _msg, cb) => {
      cb({
        channels: {},
        playlists: {},
        isLoggedIn: false,
        gaiaId: null,
      })
    })

    onMessageHandler({ action: 'START_SCRAPE' }, {}, vi.fn())

    await vi.waitFor(() => expect(rejectCachedFetch).toBeTypeOf('function'))
    rejectCachedFetch(new Error('Stale cached credentials network error'))
    await new Promise((r) => setTimeout(r, 20))

    const errorCalls = chrome.runtime.sendMessage.mock.calls.filter(
      ([msg]) => msg?.action === 'CONNECTION_ERROR'
    )
    expect(errorCalls).toHaveLength(1)
    expect(errorCalls[0][0].isLoginRequired).toBe(true)
  })

  it('clears persisted feed filter only when no /feed/subscriptions tab remains open', async () => {
    chrome.storage.local.remove = vi.fn().mockResolvedValue()

    // Case 1: Another subscriptions tab is still open -> keep filter
    chrome.tabs.query.mockImplementation((_q, cb) =>
      cb([
        {
          id: 40,
          url: 'https://www.youtube.com/feed/subscriptions',
        },
      ])
    )
    const sendKeep = vi.fn()
    onMessageHandler(
      { action: 'CLEAR_FEED_FILTER_IF_NO_SUBSCRIPTIONS_TAB', userId: 'GAIA_1' },
      {},
      sendKeep
    )
    await vi.waitFor(() => expect(sendKeep).toHaveBeenCalled())
    expect(sendKeep).toHaveBeenCalledWith({ cleared: false })
    expect(chrome.storage.local.remove).not.toHaveBeenCalled()

    // Case 2: Only the sender tab still transiently reports /feed/subscriptions (SPA URL race) -> clear filter
    chrome.tabs.query.mockImplementation((_q, cb) =>
      cb([
        {
          id: 41,
          url: 'https://www.youtube.com/feed/subscriptions',
        },
      ])
    )
    const sendRaceClear = vi.fn()
    onMessageHandler(
      { action: 'CLEAR_FEED_FILTER_IF_NO_SUBSCRIPTIONS_TAB', userId: 'GAIA_1' },
      { tab: { id: 41 } },
      sendRaceClear
    )
    await vi.waitFor(() => expect(sendRaceClear).toHaveBeenCalled())
    expect(sendRaceClear).toHaveBeenCalledWith({ cleared: true })
    expect(chrome.storage.local.remove).toHaveBeenCalledWith(
      'GAIA_1_zen_feed_filter'
    )

    // Case 3: 0 subscriptions tabs remain -> clear filter
    chrome.storage.local.remove.mockClear()
    chrome.tabs.query.mockImplementation((_q, cb) => cb([]))
    const sendClear = vi.fn()
    onMessageHandler(
      { action: 'CLEAR_FEED_FILTER_IF_NO_SUBSCRIPTIONS_TAB', userId: 'GAIA_1' },
      {},
      sendClear
    )
    await vi.waitFor(() => expect(sendClear).toHaveBeenCalled())
    expect(sendClear).toHaveBeenCalledWith({ cleared: true })
    expect(chrome.storage.local.remove).toHaveBeenCalledWith(
      'GAIA_1_zen_feed_filter'
    )
  })

  it('uses InnerTube FEchannels with X-Goog-PageId for Brand Accounts in FETCH_CHANNELS_BACKEND', async () => {
    global.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        contents: {
          gridChannelRenderer: {
            channelId: 'UC_BRAND_CH',
            title: { simpleText: 'Brand Channel' },
          },
        },
      }),
    })

    const sendResponse = vi.fn()
    onMessageHandler(
      {
        action: 'FETCH_CHANNELS_BACKEND',
        apiKey: 'TEST_KEY',
        context: { client: { clientName: 'WEB' } },
        clientVersion: '2.20250101.00.00',
        delegatedSessionId: '99887766',
      },
      {},
      sendResponse
    )

    await vi.waitFor(() => expect(sendResponse).toHaveBeenCalled())

    expect(global.fetch.mock.calls[0][0]).toContain(
      '/youtubei/v1/browse?key=TEST_KEY'
    )
    expect(global.fetch.mock.calls[0][1].headers['X-Goog-PageId']).toBe(
      '99887766'
    )
    expect(JSON.parse(global.fetch.mock.calls[0][1].body).browseId).toBe(
      'FEchannels'
    )
    expect(sendResponse).toHaveBeenCalledWith({
      channels: expect.objectContaining({
        UC_BRAND_CH: expect.objectContaining({ name: 'Brand Channel' }),
      }),
    })
  })

  it('drops cached fetch results when HTML response GAIA ID mismatches cached creds.gaiaId', async () => {
    chrome.storage.local.get.mockImplementation((_keys, cb) =>
      cb({
        yt_credentials: {
          apiKey: 'TEST_KEY',
          context: { client: { clientName: 'WEB' } },
          clientVersion: '2.0',
          gaiaId: 'GAIA_OLD_A',
        },
      })
    )
    // Keep tab scrape pending so cached fetch settles first
    chrome.tabs.query.mockImplementation((_q, cb) =>
      cb([{ id: 50, active: true, url: 'https://www.youtube.com/' }])
    )
    chrome.tabs.sendMessage.mockImplementation(() => {})

    global.fetch.mockImplementation(async (url) => {
      if (String(url).includes('/feed/channels')) {
        return {
          ok: true,
          text: async () =>
            '<script>ytcfg.set({"INNERTUBE_CONTEXT":{"user":{"onBehalfOfUser":"GAIA_NEW_B"}}}); var ytInitialData = {"contents":{"gridChannelRenderer":{"channelId":"UC_ACC_B","title":{"simpleText":"Account B Channel"}}}};</script>',
        }
      }
      if (String(url).includes('/feed/playlists')) {
        return {
          ok: true,
          text: async () =>
            '<script>ytcfg.set({"DATASYNC_ID":"GAIA_NEW_B||"}); var ytInitialData = {"contents":{"gridPlaylistRenderer":{"playlistId":"PL_ACC_B","title":{"simpleText":"Account B Playlist"}}}};</script>',
        }
      }
      return { ok: false, json: async () => ({}) }
    })

    onMessageHandler({ action: 'START_SCRAPE' }, {}, vi.fn())
    await new Promise((r) => setTimeout(r, 40))

    const channelUpdates = chrome.runtime.sendMessage.mock.calls.filter(
      ([msg]) => msg?.action === 'CHANNELS_UPDATED'
    )
    const playlistUpdates = chrome.runtime.sendMessage.mock.calls.filter(
      ([msg]) => msg?.action === 'PLAYLISTS_UPDATED'
    )
    expect(channelUpdates).toHaveLength(0)
    expect(playlistUpdates).toHaveLength(0)
  })

  it('includes isComplete: true in cached PLAYLISTS_UPDATED when fetch is authoritative', async () => {
    chrome.storage.local.get.mockImplementation((_keys, cb) =>
      cb({
        yt_credentials: {
          apiKey: 'TEST_KEY',
          context: { client: { clientName: 'WEB' } },
          clientVersion: '2.0',
          gaiaId: 'GAIA_1',
        },
      })
    )
    chrome.tabs.query.mockImplementation((_q, cb) =>
      cb([{ id: 51, active: true, url: 'https://www.youtube.com/' }])
    )
    chrome.tabs.sendMessage.mockImplementation(() => {})

    global.fetch.mockImplementation(async (url) => {
      if (String(url).includes('/feed/playlists')) {
        return {
          ok: true,
          text: async () =>
            '<script>ytcfg.set({"DATASYNC_ID":"GAIA_1||"}); var ytInitialData = {"contents":{"gridPlaylistRenderer":{"playlistId":"PL_1","title":{"simpleText":"My List"}}}};</script>',
        }
      }
      return {
        ok: true,
        text: async () => '',
        json: async () => ({}),
      }
    })

    onMessageHandler({ action: 'START_SCRAPE' }, {}, vi.fn())

    await vi.waitFor(() => {
      expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'PLAYLISTS_UPDATED',
          isComplete: true,
          gaiaId: 'GAIA_1',
          source: 'internal_cache',
        })
      )
    })
  })
})
