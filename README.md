# TubeZenify

TubeZenify is a Chrome Extension that brings a "Zen" Chrome Side Panel to YouTube. It lets you organize your subscribed channels and playlists into nested folders, filter your YouTube Subscriptions feed by folder, and sync your folder structure across devices.

## Features

- **Zen Side Panel**: A clean, distraction-free Chrome Side Panel that works alongside YouTube.
- **Channels & Playlists**: Organize both subscribed channels and created/saved playlists into nested folders via drag-and-drop, plus a Quick Access bar for Watch Later, Liked Videos, History, and All Playlists.
- **Subscriptions Feed Filter**: Filter YouTube's Subscriptions feed (`/feed/subscriptions`) directly by any channel folder with a dedicated clean video grid.
- **Filtering, Sorting & Batch Move**: Filter by **LIVE** or **New** status (Channels tab), sort by Manual, Name (A-Z), or Live & New first (Channels tab), customize folder colors and emoji icons, and batch-select multiple uncategorized items to move at once.
- **Preferences & Dark Mode**: Choose whether clicking a channel opens its **Home** or **Videos** tab, with automatic dark mode adapting to your system theme.
- **Inbox System**: A dedicated Uncategorized section to keep newly subscribed channels and playlists tidy.
- **Data Sync & Backup**: Sharded Chrome Sync across devices, plus manual JSON import/export to back up and transfer your channel and playlist folder settings.

## Permissions

- **`sidePanel`**: Required to display the custom folder interface within the browser's side panel.
- **`storage`**: Necessary to store your folder structure and extension settings.
- **`*://*.youtube.com/*` (Host Permission)**: Used to integrate seamlessly with YouTube, allowing the extension to detect navigation and enhance the user interface on YouTube pages only.

## Data Sync & Security

TubeZenify leverages your browser's built-in sync capabilities (`chrome.storage.sync`, with automatic sharding to stay within per-item limits) to keep your channel and playlist folder structures consistent across devices.

### ✅ What Syncs Automatically

- **Same Browser & Account**: Your channel and playlist folder structures sync automatically if you use Chrome on multiple computers and are signed in with the same Google account.
  **To ensure sync works:**
  1. Open `chrome://settings/syncSetup`.
  2. Ensure **Sync is On**.
  3. Verify that **Extensions** are checked in the sync settings.

### ⚠️ What Does Not Sync Automatically

- **Different Accounts**: Data does not sync between different Google accounts.
- **Channel/Playlist Metadata & Active Feed Filter**: Channel names, icons, playlist metadata, and the currently active Subscriptions feed folder filter are stored locally (`chrome.storage.local`) on each device to ensure speed and privacy. Metadata is re-fetched when you open YouTube on that device.
- **UI Preferences**: Active tab, sort order, and channel link target (`Home` vs. `Videos`) are stored per device in `localStorage`.

### 🛡️ Security & Privacy

- **Local-First**: If you do not have browser sync enabled (e.g., signed out of Chrome), your data is stored **only on your specific device**. It is never sent to any external server.
- **No Third-Party Cloud**: TubeZenify does not use any proprietary servers. Your data stays within your browser's ecosystem.

### 🔄 Manual Import/Export

To back up or transfer your channel and playlist folder settings between browsers:

1. Click the **Settings (Gear)** icon in the extension header.
2. Select **"Export Settings"** to download a JSON file (v2 format containing both channel and playlist folders).
3. On the other browser, select **"Import Settings"** and choose the downloaded file (legacy v1 channel-only files are also supported).

## Development

This project is built with React + Vite.

### Setup

1. **Install dependencies:**
   ```bash
   npm install
   ```
2. **Perform initial build:**
   ```bash
   npm run build
   ```
   This generates the initial `dist` folder required for the extension to be recognized by the browser.

3. **Load the extension into your browser:**
   - Open Google Chrome.
   - Go to the extensions management page (`chrome://extensions`).
   - Turn on **Developer mode**.
   - Click **Load unpacked** and select the `dist` folder.

4. **Start development mode (HMR):**
   ```bash
   npm run dev
   ```
   Keep this command running while developing. Changes to your code will be reflected in the extension automatically.
   > Note: Production builds (`npm run build`) bundle the isolated content script as a standalone IIFE (`dist/assets/content-index.js`), whereas `npm run dev` uses CRXJS's HMR loader. Always verify with a production build before releasing.

5. **Format, lint, test, and verify the built bundle:**
   ```bash
   npm run format
   npm run lint
   npm test
   node scripts/verify/doctor.mjs
   node scripts/verify/smoke-dist.mjs
   ```

## Authors

- **phine-apps** - [GitHub](https://github.com/phine-apps)

## License

This project is licensed under the GNU Affero General Public License v3.0 or later (`AGPL-3.0-or-later`) - see the [LICENSE](LICENSE) file for details.
