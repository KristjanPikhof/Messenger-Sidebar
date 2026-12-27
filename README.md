<img src="assets/icon.svg" width="64" height="64" alt="Side Panel for Facebook Messenger icon">

# Side Panel for Facebook Messenger

A Manifest V3 browser extension that opens Facebook Messenger (`https://www.facebook.com/messages/t/`) in a compact side panel or a persistent popout window so you can reply without switching tabs.

## Keyboard shortcut and display modes

Press `Alt+Shift+M` (`Option+Shift+M` on macOS) from any tab to toggle Facebook Messenger. The shortcut runs the same action as clicking the toolbar icon (`_execute_action`), and you can rebind it at `chrome://extensions/shortcuts`.

Right-click the toolbar icon to switch between the two click modes (saved in `chrome.storage.local`):

| Mode | Behavior |
| --- | --- |
| "Open in Side Panel" (default) | Opens the browser's native side panel. Closing a native Chromium side panel destroys its view, so reopening reloads the page. The extension restores your last open chat thread automatically and skips service worker startup waits when its rules are already active. |
| "Open in Persistent Popout" | Opens a 420px window docked along the right edge of your current browser window. Clicking the icon or pressing `Alt+Shift+M` minimizes the window when it is focused, and brings it back into focus with zero page reload. |

If your browser does not support `chrome.sidePanel` (such as Ardia), "Open in Side Panel" is disabled in the menu and the extension falls back to Persistent Popout mode automatically.

## Unread message badge

The toolbar icon displays a red badge (`#e41e3f`) for unread Messages: `1` to `99`, `99+` above 99, and hidden at `0`. Signing out of Facebook clears the badge immediately.

The badge updates live whenever the side panel, the persistent popout window, or a regular `https://www.facebook.com/messages/*` tab is open. On regular `/messages/*` tabs, the extension only reads the unread count and leaves the page layout unchanged. It ignores general `facebook.com` feed tabs outside `/messages/*`.

The extension does not poll Facebook in the background when every Messages view is closed. End-to-end encrypted (E2EE) unread state lives inside `facebook.com`'s browser IndexedDB, which an extension service worker cannot read from a background fetch, and timer-driven background polling with session cookies risks Meta account checkpoints. When you close the side panel with no popout window or `/messages/*` tab open, the badge holds the last known count until you open a Messages view again or sign out. If you want live unread updates while Messages is out of sight, use Persistent Popout mode: minimizing the popout keeps Meta's client running in memory so the badge keeps updating in the background.

## How it works

The extension reuses your existing browser session on `facebook.com`. It never asks for or stores your password. When you open the side panel, it checks whether the `c_user` and `xs` session cookies exist. If you are signed out, it shows a button to open Facebook in a normal tab. Once you sign in there, the side panel detects the session change and loads Messages automatically.

Facebook normally blocks embedding `www.facebook.com/messages/t/` in two ways: it returns HTTP 400 when `Sec-Fetch-Dest: iframe` and `Sec-Fetch-Site: cross-site` are sent, and it sends `X-Frame-Options` and `Content-Security-Policy` headers. To handle this without affecting regular Facebook tabs, `background.js` registers scoped `declarativeNetRequest` session rules that only apply to requests initiated by this extension or inside the side panel (`tabId: -1`).

The extension keeps a desktop User-Agent on `www.facebook.com/messages/t/` rather than spoofing a mobile User-Agent, because a mobile User-Agent redirects to `m.facebook.com` and pushes the native Messenger app screen. Instead, `content-sidepanel.js` and `content-sidepanel.css` hide the top Facebook navigation bar and expand Facebook's `calc(100vh - 56px)` shell to full height inside the side panel and popout window. Regular Facebook tabs keep their normal layout.

Hover the thin grabber handle at the top center of the pane to reveal quick actions (reload, pop out, open in tab, and compact toggle).

## Browser support

- Chrome and Helium support both native side panel mode and Persistent Popout mode.
- Custom Chromium browsers without `chrome.sidePanel` (such as Ardia) automatically use the 420px docked Persistent Popout window.

## Install

1. Open `chrome://extensions` in Chrome, Helium, or Ardia.
2. Turn on Developer mode.
3. Click "Load unpacked" and select this repository folder. On macOS, if the folder is inside a hidden directory, press `Cmd + Shift + .` in the picker to show hidden folders (or press `Cmd + Shift + G` and paste the folder path).
4. Pin the Side Panel for Facebook Messenger icon to your toolbar and click it, or press `Alt+Shift+M` (`Option+Shift+M` on macOS).
5. If prompted, sign in on `https://www.facebook.com/messages/t/` in a normal tab. The side panel will switch to your chats automatically.

## Verification

Run the syntax check and headless Chromium test suite against an isolated temporary profile:

```bash
npm run check
npm test
```

Set `TEST_BROWSER_BIN` if you want to point the test script at a different Chromium binary.

## Disclaimer

This is an unofficial, independent project and is not affiliated with, endorsed by, or sponsored by Meta Platforms, Inc. "Facebook" and "Messenger" are trademarks of Meta Platforms, Inc.

## License

MIT. See [LICENSE](LICENSE).
