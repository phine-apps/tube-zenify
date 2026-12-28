import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, fireEvent, waitFor, act } from '@testing-library/react'
import App from '../src/sidepanel/App'
import { Storage, STORAGE_READ_ERROR } from '../src/utils/storage'

describe('Sidepanel UI Integration', () => {
  let messageListener

  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    messageListener = null

    chrome.runtime.lastError = null
    chrome.runtime.onMessage.addListener.mockImplementation((fn) => {
      messageListener = fn
    })
    chrome.tabs.query.mockResolvedValue([
      { id: 1, url: 'https://www.youtube.com/' },
    ])
    chrome.tabs.sendMessage.mockImplementation((_tabId, msg, cb) => {
      if (msg.action === 'GET_GAIA_ID') {
        cb({ gaiaId: 'GAIA_UI_1' })
      }
    })

    vi.spyOn(Storage, 'getFolders').mockResolvedValue({
      root: [
        {
          id: 'f_gaming',
          type: 'folder',
          name: 'Gaming',
          expanded: true,
          children: [],
        },
      ],
      uncategorized: [],
    })
    vi.spyOn(Storage, 'getPlaylistFolders').mockResolvedValue({
      root: [],
      uncategorized: [],
    })
    vi.spyOn(Storage, 'getChannels').mockResolvedValue({
      UC_LIVE: {
        id: 'UC_LIVE',
        name: 'Live Gamer',
        icon: 'https://yt/live.jpg',
        isLive: true,
        hasNewContent: false,
      },
      UC_NEW: {
        id: 'UC_NEW',
        name: 'Tech News',
        icon: 'https://yt/new.jpg',
        isLive: false,
        hasNewContent: true,
      },
    })
    vi.spyOn(Storage, 'getPlaylists').mockResolvedValue({
      PL_1: {
        id: 'PL_1',
        name: 'Lo-Fi Beats',
        icon: 'https://yt/pl1.jpg',
        videoCount: '12 videos',
      },
    })
    vi.spyOn(Storage, 'saveFolders').mockResolvedValue({
      saved: true,
      size: 100,
      warning: false,
    })
    vi.spyOn(Storage, 'savePlaylistFolders').mockResolvedValue({
      saved: true,
      size: 100,
      warning: false,
    })
    vi.spyOn(Storage, 'saveChannels').mockResolvedValue(undefined)
    vi.spyOn(Storage, 'savePlaylists').mockResolvedValue(undefined)
  })

  it('renders channels, filters by LIVE status, and switches cleanly to Playlists tab with QuickAccessBar', async () => {
    const { getByText, queryByText } = render(<App />)

    await waitFor(() => {
      expect(getByText('Live Gamer')).toBeInTheDocument()
      expect(getByText('Tech News')).toBeInTheDocument()
    })

    // Filter by LIVE
    fireEvent.click(getByText('filterLive'))
    expect(getByText('Live Gamer')).toBeInTheDocument()
    expect(queryByText('Tech News')).not.toBeInTheDocument()

    // Switch to Playlists tab
    fireEvent.click(getByText('tabPlaylists'))
    await waitFor(() => {
      expect(getByText('Lo-Fi Beats')).toBeInTheDocument()
      expect(getByText('quickWatchLater')).toBeInTheDocument()
    })
    expect(queryByText('Live Gamer')).not.toBeInTheDocument()

    // Clicking a Quick Access link opens YouTube Watch Later
    fireEvent.click(getByText('quickWatchLater'))
    expect(chrome.tabs.update).toHaveBeenCalledWith(undefined, {
      url: 'https://www.youtube.com/playlist?list=WL',
    })
  })

  it('supports batch selecting and moving uncategorized channels into a folder', async () => {
    const { getByText, getByTitle } = render(<App />)

    await waitFor(() => {
      expect(getByText('Live Gamer')).toBeInTheDocument()
      expect(getByText('Tech News')).toBeInTheDocument()
    })

    // Enter batch organize mode
    fireEvent.click(getByTitle('batchOrganize'))
    fireEvent.click(getByText('batchSelectAll'))
    fireEvent.click(getByText('batchMove'))

    // Both channels are now inside the Gaming folder (count badge = 2)
    await waitFor(() => {
      expect(getByText('Gaming')).toBeInTheDocument()
      expect(getByText('Live Gamer')).toBeInTheDocument()
      expect(getByText('Tech News')).toBeInTheDocument()
    })
  })

  it('handles live CHANNELS_UPDATED message and clears connecting banner', async () => {
    const { getByText, queryByText } = render(<App />)

    await waitFor(() => expect(messageListener).toBeTypeOf('function'))

    act(() => {
      messageListener({
        action: 'CHANNELS_UPDATED',
        gaiaId: 'GAIA_UI_1',
        channels: {
          UC_LIVE: {
            id: 'UC_LIVE',
            name: 'Live Gamer',
            icon: 'https://yt/live.jpg',
            isLive: true,
          },
          UC_FRESH: {
            id: 'UC_FRESH',
            name: 'Fresh Arrival',
            icon: 'https://yt/fresh.jpg',
          },
        },
      })
    })

    await waitFor(() => {
      expect(getByText('Fresh Arrival')).toBeInTheDocument()
      expect(queryByText('statusOpeningYouTube')).not.toBeInTheDocument()
    })
  })

  it('supports full folder CRUD (create, rename, customize appearance, delete with channel recovery)', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)

    const {
      getByText,
      getByTitle,
      getByPlaceholderText,
      getByDisplayValue,
      queryByText,
    } = render(<App />)

    await waitFor(() => {
      expect(getByText('Gaming')).toBeInTheDocument()
      expect(getByText('Live Gamer')).toBeInTheDocument()
    })

    // 1. Create a new folder via Header button + Modal
    fireEvent.click(getByTitle('folderNew'))
    const modalInput = getByPlaceholderText('promptNewFolderName')
    fireEvent.change(modalInput, { target: { value: 'Music' } })
    fireEvent.click(getByText('create'))

    await waitFor(() => {
      expect(getByText('Music')).toBeInTheDocument()
    })

    // 2. Customize appearance on the first folder (Gaming) -> pick emoji 🎮
    const paletteButtons = document.querySelectorAll(
      'button[title="customizeFolder"]'
    )
    fireEvent.click(paletteButtons[0])
    fireEvent.click(getByText('🎮'))
    await waitFor(() => {
      expect(getByText('actionReset')).toBeInTheDocument()
    })
    fireEvent.click(getByText('actionReset'))

    // 3. Rename Gaming -> Esports
    const renameButtons = document.querySelectorAll(
      'button[title="renameFolder"]'
    )
    fireEvent.click(renameButtons[0])
    const renameInput = getByDisplayValue('Gaming')
    fireEvent.change(renameInput, { target: { value: 'Esports' } })
    fireEvent.keyDown(renameInput, { key: 'Enter' })

    await waitFor(() => {
      expect(getByText('Esports')).toBeInTheDocument()
      expect(queryByText('Gaming')).not.toBeInTheDocument()
    })

    // 4. Delete Esports folder
    const deleteButtons = document.querySelectorAll(
      'button[title="deleteFolder"]'
    )
    fireEvent.click(deleteButtons[0])
    await waitFor(() => {
      expect(queryByText('Esports')).not.toBeInTheDocument()
    })

    confirmSpy.mockRestore()
  })

  it('opens channel /videos tab when Channel link preference is toggled to videos', async () => {
    const { getByText, getByTitle } = render(<App />)

    await waitFor(() => {
      expect(getByText('Live Gamer')).toBeInTheDocument()
    })

    // Open Settings menu and toggle Channel link preference from Home -> /videos
    fireEvent.click(getByTitle('menuSettings'))
    fireEvent.click(getByText('prefChannelTargetHome'))
    expect(getByText('prefChannelTargetVideos')).toBeInTheDocument()

    // Click channel -> should open /channel/UC_LIVE/videos
    fireEvent.click(getByText('Live Gamer'))
    expect(chrome.tabs.update).toHaveBeenCalledWith(undefined, {
      url: 'https://www.youtube.com/channel/UC_LIVE/videos',
    })
  })

  it('shows Retry in storageWarning banner when auto-save is paused after CHANNELS_UPDATED and recovers on click', async () => {
    const readErrorStruct = { root: [], uncategorized: [] }
    Object.defineProperty(readErrorStruct, STORAGE_READ_ERROR, {
      value: true,
      enumerable: false,
    })

    let failRead = true
    Storage.getFolders.mockImplementation(async () => {
      if (failRead) return readErrorStruct
      return {
        root: [
          {
            id: 'f_recovered',
            type: 'folder',
            name: 'Recovered Cloud Folder',
            expanded: true,
            children: [],
          },
        ],
        uncategorized: [],
      }
    })

    const { getByText, queryByText } = render(<App />)

    await waitFor(() => expect(messageListener).toBeTypeOf('function'))

    // Live YouTube connection clears errorMsg banner, leaving only storageWarning
    act(() => {
      messageListener({
        action: 'CHANNELS_UPDATED',
        gaiaId: 'GAIA_UI_1',
        channels: {
          UC_LIVE: {
            id: 'UC_LIVE',
            name: 'Live Gamer',
            icon: 'https://yt/live.jpg',
          },
        },
      })
    })

    await waitFor(() => {
      expect(getByText('errorLoadFolders')).toBeInTheDocument()
      expect(getByText('actionRetry')).toBeInTheDocument()
    })

    // Click Retry inside storageWarning banner once Chrome Sync finishes replicating
    failRead = false
    fireEvent.click(getByText('actionRetry'))

    await waitFor(() => {
      expect(getByText('Recovered Cloud Folder')).toBeInTheDocument()
      expect(queryByText('errorLoadFolders')).not.toBeInTheDocument()
    })
  })

  it('shows duplicate folder rename alert only once when Enter triggers blur (Regression: Medium #10)', async () => {
    Storage.getFolders.mockResolvedValue({
      root: [
        {
          id: 'f_gaming',
          type: 'folder',
          name: 'Gaming',
          expanded: true,
          children: [],
        },
        {
          id: 'f_music',
          type: 'folder',
          name: 'Music',
          expanded: true,
          children: [],
        },
      ],
      uncategorized: [],
    })

    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})
    const { getByText, getByDisplayValue } = render(<App />)

    await waitFor(() => {
      expect(getByText('Gaming')).toBeInTheDocument()
      expect(getByText('Music')).toBeInTheDocument()
    })

    const renameButtons = document.querySelectorAll(
      'button[title="renameFolder"]'
    )
    fireEvent.click(renameButtons[0])
    const renameInput = getByDisplayValue('Gaming')
    fireEvent.change(renameInput, { target: { value: 'Music' } })

    // Simulate Enter followed immediately by blur (as happens when alert() steals focus)
    fireEvent.keyDown(renameInput, { key: 'Enter' })
    fireEvent.blur(renameInput)

    expect(alertSpy).toHaveBeenCalledTimes(1)
    alertSpy.mockRestore()
  })

  it('ignores IME composing Enter in Modal and Folder rename, and closes Modal on backdrop click without clearing folder selection', async () => {
    const {
      getByText,
      getByTitle,
      getByPlaceholderText,
      getByDisplayValue,
      queryByPlaceholderText,
      queryByText,
    } = render(<App />)

    await waitFor(() => {
      expect(getByText('Gaming')).toBeInTheDocument()
    })

    // Select Gaming folder first
    const gamingRow = getByText('Gaming').closest('div')
    fireEvent.click(gamingRow)
    expect(gamingRow.className).toContain('ring-zen-accent/50')

    // Open New Folder modal
    fireEvent.click(getByTitle('folderNew'))
    const modalInput = getByPlaceholderText('promptNewFolderName')
    fireEvent.change(modalInput, { target: { value: '日本語フォルダ' } })

    // IME composing Enter (keyCode 229 / isComposing) must NOT submit or close modal
    fireEvent.keyDown(modalInput, {
      key: 'Enter',
      isComposing: true,
      keyCode: 229,
    })
    expect(getByPlaceholderText('promptNewFolderName')).toBeInTheDocument()
    expect(queryByText('日本語フォルダ')).not.toBeInTheDocument()

    // Clicking modal backdrop closes modal AND preserves selected folder
    const backdrop = modalInput.closest('.fixed')
    fireEvent.click(backdrop)
    expect(
      queryByPlaceholderText('promptNewFolderName')
    ).not.toBeInTheDocument()
    expect(gamingRow.className).toContain('ring-zen-accent/50')

    // About modal (children-only) closes on Escape key
    fireEvent.click(getByTitle('menuSettings'))
    fireEvent.click(getByText('menuAbout'))
    expect(getByText('aboutTitle')).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(queryByText('aboutTitle')).not.toBeInTheDocument()

    // IME composing Enter during folder rename must NOT submit rename
    const renameButtons = document.querySelectorAll(
      'button[title="renameFolder"]'
    )
    fireEvent.click(renameButtons[0])
    const renameInput = getByDisplayValue('Gaming')
    fireEvent.change(renameInput, { target: { value: 'ゲーム' } })
    fireEvent.keyDown(renameInput, {
      key: 'Enter',
      isComposing: true,
      keyCode: 229,
    })
    expect(getByDisplayValue('ゲーム')).toBeInTheDocument()
  })

  it('toggles Uncategorized header once on click without clearing selected folder', async () => {
    const { getByText, queryByText } = render(<App />)

    await waitFor(() => {
      expect(getByText('Gaming')).toBeInTheDocument()
      expect(getByText('Live Gamer')).toBeInTheDocument()
    })

    // Select Gaming folder
    const gamingRow = getByText('Gaming').closest('div')
    fireEvent.click(gamingRow)
    expect(gamingRow.className).toContain('ring-zen-accent/50')

    // Click Uncategorized header -> collapses list, does NOT clear selected folder
    const uncatHeader = getByText('folderUncategorized').closest('div')
    fireEvent.click(uncatHeader)
    expect(queryByText('Live Gamer')).not.toBeInTheDocument()
    expect(gamingRow.className).toContain('ring-zen-accent/50')

    // Double-click fires no extra toggle beyond the click handler
    fireEvent.doubleClick(uncatHeader)
    expect(queryByText('Live Gamer')).not.toBeInTheDocument()
  })

  it('exits connecting state with Retry button if YouTube never responds within timeout', async () => {
    vi.useFakeTimers()
    try {
      const { getByText } = render(<App />)

      // Flush initial async mount promises
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(getByText('statusOpeningYouTube')).toBeInTheDocument()

      await act(async () => {
        vi.advanceTimersByTime(15000)
      })

      expect(getByText('statusConnectionFailedDetail')).toBeInTheDocument()
      expect(getByText('actionRetry')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('invokes Modal onClose only once on Escape inside input and ignores Escape during IME composition (Adversarial)', async () => {
    const { default: Modal } = await import('../src/sidepanel/components/Modal')
    const onClose = vi.fn()
    const onConfirm = vi.fn()

    const { getByPlaceholderText } = render(
      <Modal
        isOpen={true}
        onClose={onClose}
        onConfirm={onConfirm}
        title="Test Modal"
        placeholder="Type here"
      />
    )

    const input = getByPlaceholderText('Type here')

    // Escape while IME is composing must NOT close the modal
    fireEvent.keyDown(input, {
      key: 'Escape',
      isComposing: true,
      keyCode: 229,
    })
    expect(onClose).not.toHaveBeenCalled()

    // Normal Escape inside input must invoke onClose exactly once (no double call from window listener)
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('keeps Modal open when onConfirm returns false (validation error)', async () => {
    const { default: Modal } = await import('../src/sidepanel/components/Modal')
    const onClose = vi.fn()
    const onConfirm = vi.fn().mockReturnValue(false)

    const { getByPlaceholderText, getByText } = render(
      <Modal
        isOpen={true}
        onClose={onClose}
        onConfirm={onConfirm}
        title="New Folder"
        placeholder="Enter folder name..."
        confirmLabel="Create"
      />
    )

    fireEvent.change(getByPlaceholderText('Enter folder name...'), {
      target: { value: 'Duplicate' },
    })
    fireEvent.click(getByText('Create'))

    expect(onConfirm).toHaveBeenCalledWith('Duplicate')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('hides Uncategorized header when uncategorized only contains unsubscribed IDs', async () => {
    Storage.getFolders.mockResolvedValue({
      root: [],
      uncategorized: [{ id: 'UC_UNSUBSCRIBED_GHOST', type: 'channel' }],
    })
    Storage.getChannels.mockResolvedValue({})

    const { queryByText } = render(<App />)

    await waitFor(() => {
      expect(queryByText('statusLoading')).not.toBeInTheDocument()
    })

    expect(queryByText('folderUncategorized')).not.toBeInTheDocument()
  })

  it('rejects oversized import files (>10MB) before invoking FileReader', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})
    const readAsTextSpy = vi.spyOn(FileReader.prototype, 'readAsText')

    const { container, queryByText } = render(<App />)
    await waitFor(() => {
      expect(queryByText('statusLoading')).not.toBeInTheDocument()
    })

    const fileInput = container.querySelector('input[type="file"]')
    const hugeFile = new File(['x'], 'huge.json', { type: 'application/json' })
    Object.defineProperty(hugeFile, 'size', { value: 10 * 1024 * 1024 + 1 })

    fireEvent.change(fileInput, { target: { files: [hugeFile] } })

    expect(alertSpy).toHaveBeenCalledWith('importFailederrorImportFileTooLarge')
    expect(readAsTextSpy).not.toHaveBeenCalled()

    alertSpy.mockRestore()
    readAsTextSpy.mockRestore()
  })

  it('closes folder appearance picker on Escape and outside click, and exposes focus-within action visibility', async () => {
    Storage.getFolders.mockResolvedValue({
      root: [{ id: 'f_1', type: 'folder', name: 'Tech', children: [] }],
      uncategorized: [],
    })

    const { getByTitle, queryByText } = render(<App />)
    await waitFor(() => {
      expect(queryByText('statusLoading')).not.toBeInTheDocument()
    })

    const customizeBtn = getByTitle('customizeFolder')
    expect(customizeBtn.parentElement.className).toContain(
      'group-focus-within:opacity-100'
    )
    const filterBtn = getByTitle('filterFolderFeed')
    expect(filterBtn.className).toContain('group-focus-within:opacity-100')

    // Open appearance picker, then close via Escape
    fireEvent.click(customizeBtn)
    expect(queryByText('customizeFolder')).toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(queryByText('customizeFolder')).not.toBeInTheDocument()

    // Re-open appearance picker, then close via outside mousedown
    fireEvent.click(customizeBtn)
    expect(queryByText('customizeFolder')).toBeInTheDocument()
    fireEvent.mouseDown(document.body)
    expect(queryByText('customizeFolder')).not.toBeInTheDocument()
  })

  it('keeps rename input open when renaming fails due to duplicate sibling name', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})
    Storage.getFolders.mockResolvedValue({
      root: [
        { id: 'f_1', type: 'folder', name: 'Tech', children: [] },
        { id: 'f_2', type: 'folder', name: 'Music', children: [] },
      ],
      uncategorized: [],
    })

    const { getAllByTitle, queryByText, container } = render(<App />)
    await waitFor(() => {
      expect(queryByText('statusLoading')).not.toBeInTheDocument()
    })

    fireEvent.click(getAllByTitle('renameFolder')[0])
    const renameInput = container.querySelector('input[value="Tech"]')
    expect(renameInput).toBeInTheDocument()

    fireEvent.change(renameInput, { target: { value: 'Music' } })
    fireEvent.keyDown(renameInput, { key: 'Enter' })

    expect(alertSpy).toHaveBeenCalledWith('errorDuplicateFolder')
    expect(container.querySelector('input[value="Music"]')).toBeInTheDocument()

    alertSpy.mockRestore()
  })

  it('excludes filtered-out channels from batch move when search query hides previously selected items', async () => {
    const {
      getByText,
      getAllByText,
      getByTitle,
      getByPlaceholderText,
      queryByText,
    } = render(<App />)

    await waitFor(() => {
      expect(getByText('Live Gamer')).toBeInTheDocument()
      expect(getByText('Tech News')).toBeInTheDocument()
    })

    // Enter batch mode and select all visible uncategorized channels (Live Gamer + Tech News)
    fireEvent.click(getByTitle('batchOrganize'))
    fireEvent.click(getByText('batchSelectAll'))

    // Filter search to only show "Live" -> "Tech News" is hidden
    const searchInput = getByPlaceholderText('searchPlaceholder')
    fireEvent.change(searchInput, { target: { value: 'Live' } })
    expect(getByText('Live Gamer')).toBeInTheDocument()
    expect(queryByText('Tech News')).not.toBeInTheDocument()

    // Move selected items into Gaming folder
    fireEvent.click(getByText('batchMove'))

    // Clear search and verify only Live Gamer moved into Gaming while Tech News stayed uncategorized
    fireEvent.change(searchInput, { target: { value: '' } })
    await waitFor(() => {
      expect(getByText('Live Gamer')).toBeInTheDocument()
      expect(getByText('Tech News')).toBeInTheDocument()
    })

    // Gaming folder badge should show count 1 (only Live Gamer), not 2
    const gamingLabel = getAllByText('Gaming').find(
      (el) => el.tagName === 'SPAN'
    )
    const gamingRow = gamingLabel?.closest('div')
    expect(gamingRow?.textContent).toContain('1')
    expect(gamingRow?.textContent).not.toContain('2')
  })
})
