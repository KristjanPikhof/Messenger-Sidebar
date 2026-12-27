<p align="center">
  <img src="assets/icon.svg" width="80" alt="">
</p>

<h1 align="center">Messenger Sidebar</h1>

<p align="center">
  Facebook Messenger in a browser side panel or persistent popout window.<br>
  Fast replies from any tab in Chrome, Helium, and Ardia.
</p>

<p align="center">
  <a href="manifest.json"><img alt="Manifest V3" src="https://img.shields.io/badge/Manifest-V3-2563eb"></a>
  <a href="#browser-support"><img alt="Chrome, Helium, Ardia" src="https://img.shields.io/badge/Browsers-Chrome%20%C2%B7%20Helium%20%C2%B7%20Ardia-4f46e5"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/License-MIT-257044"></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> &middot;
  <a href="#modes-and-badge">Modes &amp; badge</a> &middot;
  <a href="#shortcuts-and-controls">Shortcuts</a> &middot;
  <a href="#under-the-hood">Under the hood</a> &middot;
  <a href="#what-to-read-next">Code map</a>
</p>

## Quick start

Zero build step and zero runtime dependencies. Load the repository folder straight into your browser:

1. Open `chrome://extensions` in Chrome, Helium, or Ardia and turn on **Developer mode**.
2. Click **Load unpacked** and select this folder.
3. Pin **Messenger Sidebar** to the toolbar and click it, or press <kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>M</kbd> (<kbd>Option</kbd> + <kbd>Shift</kbd> + <kbd>M</kbd> on macOS).
4. If you are signed out, click **Open Facebook to Sign In** to log in on `facebook.com/messages/t/` in a normal tab. The sidebar switches to your chats as soon as you sign in.

<details>
<summary><strong>macOS tip &middot; selecting a hidden folder</strong></summary>

If you cloned the repo inside a hidden directory on macOS, press <kbd>Cmd</kbd> + <kbd>Shift</kbd> + <kbd>.</kbd> in the file picker to show hidden folders, or press <kbd>Cmd</kbd> + <kbd>Shift</kbd> + <kbd>G</kbd> and paste the full folder path.

</details>

## Modes and badge

Right-click the toolbar icon to switch between the two opening modes. Your choice is saved in `chrome.storage.local`.

| Mode | Behavior | Best for |
| --- | --- | --- |
| **Open in Side Panel** (default) | Opens the browser's native side panel and restores your last open chat thread on reopen. | Keeping chats docked beside tabs. |
| **Open in Persistent Popout** | Opens a 420px window docked to the right edge. Toggling minimizes and restores it with zero page reload. | Instant show/hide and live unread counts in the background. |

- **Unread badge.** The icon shows a red count (`1` to `99`, `99+` above 99, hidden at `0`) while the side panel, persistent popout (including minimized), or any `facebook.com/messages/*` tab is open. Signing out clears it right away.
- **Regular tabs stay untouched.** On normal `facebook.com/messages/*` tabs, the extension only observes the unread count and leaves page layout and headers alone. General Facebook feed tabs are ignored completely.

## Shortcuts and controls

| Control | Action |
| --- | --- |
| <kbd>Alt</kbd> + <kbd>Shift</kbd> + <kbd>M</kbd> | Toggle Messenger Sidebar from any tab. Rebind at `chrome://extensions/shortcuts`. |
| Right-click toolbar icon | Switch between **Open in Side Panel** and **Open in Persistent Popout**. |
| Top-center hover handle | Reveal **Reload**, **Pop out**, **Open in tab**, and **Compact view** toggle inside the side panel. |

## Browser support

- **Chrome and Helium** support both native Side Panel mode and Persistent Popout mode.
- **Ardia** and other Chromium shells without `chrome.sidePanel` automatically disable the Side Panel option and fall back to the 420px Persistent Popout window.

## Under the hood

<details>
<summary><strong>Session handling &middot; no passwords read or stored</strong></summary>

The extension never asks for your credentials or reads cookie values. It checks only whether `c_user` and `xs` exist on `facebook.com`, reuses your existing browser session inside the side panel, and listens to `chrome.cookies.onChanged` to switch views automatically when you sign in or out.

</details>

<details>
<summary><strong>Framing and mobile layout &middot; scoped DNR + compact CSS</strong></summary>

Facebook blocks embedding `www.facebook.com/messages/t/` with `X-Frame-Options`, `Content-Security-Policy`, and HTTP 400 responses on `Sec-Fetch-Dest: iframe` / `Sec-Fetch-Site: cross-site`. `background.js` registers scoped `declarativeNetRequest` session rules limited to this extension's initiator and `tabId: -1` so regular browser tabs are never affected.

Instead of spoofing a mobile User-Agent (which redirects to `m.facebook.com` and pushes the native app screen), the extension keeps the desktop web app with full E2EE support and uses `content-sidepanel.js` and `content-sidepanel.css` to hide the top Facebook bar and reclaim its 56px height.

</details>

<details>
<summary><strong>Unread badge &middot; why there is no background polling when closed</strong></summary>

End-to-end encrypted (E2EE) unread state lives inside `facebook.com`'s browser IndexedDB, which an extension service worker cannot read from a background fetch. Timer-driven cookie polling also risks Meta account checkpoints. When all Messages views are closed, the badge holds the last known count until you reopen a view or sign out. Use **Persistent Popout** mode if you want live unread updates while Messenger is tucked away.

</details>

## What to read next

| I want to... | Start here |
| --- | --- |
| Check permissions, host access, and shortcut config | [manifest.json](manifest.json) |
| Follow DNR framing rules, mode toggle, and badge state | [background.js](background.js) |
| Inspect the side panel shell and hover controls | [sidepanel.html](sidepanel.html) &middot; [sidepanel.js](sidepanel.js) &middot; [sidepanel.css](sidepanel.css) |
| See compact layout adjustments and live unread detection | [content-sidepanel.js](content-sidepanel.js) &middot; [content-sidepanel.css](content-sidepanel.css) |
| Run syntax checks and the isolated Chromium test suite | [tests/verify-extension.mjs](tests/verify-extension.mjs) &middot; Run `npm run check && npm test` (set `TEST_BROWSER_BIN` to pick a Chromium binary). |

## License

[MIT](LICENSE) &copy; Messenger Sidebar contributors. This is an unofficial project, not affiliated with Meta Platforms, Inc.
