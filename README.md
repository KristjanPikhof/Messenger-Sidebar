<img src="assets/icon.svg" width="64" height="64" alt="Side Panel for Facebook Messages icon">

# Side Panel for Facebook Messages

A Manifest V3 extension that opens Facebook Messages (`https://www.facebook.com/messages/t/`) in a compact side panel so you can reply without switching tabs.

## How it works

The extension reuses your existing browser session on `facebook.com`. It never asks for or stores your password. When you open the side panel, it checks whether the `c_user` and `xs` session cookies exist. If you are signed out, it shows a button to open Facebook in a normal tab. Once you sign in there, the side panel detects the session change and loads Messages automatically.

Facebook normally blocks embedding `www.facebook.com/messages/t/` in two ways: it returns HTTP 400 when `Sec-Fetch-Dest: iframe` and `Sec-Fetch-Site: cross-site` are sent, and it sends `X-Frame-Options` and `Content-Security-Policy` headers. To handle this without affecting regular Facebook tabs, `background.js` registers scoped `declarativeNetRequest` session rules that only apply to requests initiated by this extension or inside the side panel (`tabId: -1`).

The extension keeps a desktop User-Agent on `www.facebook.com/messages/t/` rather than spoofing a mobile User-Agent, because a mobile User-Agent redirects to `m.facebook.com` and pushes the native Messenger app screen. Instead, `content-sidepanel.js` and `content-sidepanel.css` hide the top Facebook navigation bar and expand Facebook's `calc(100vh - 56px)` shell to full height inside the side panel and popout window. Regular Facebook tabs are left untouched.

Hover the thin grabber handle at the top center of the pane to reveal quick actions (reload, pop out, open in tab, and compact toggle).

## Browser support

- Chrome and Helium open the native browser side panel when you click the toolbar icon. Closing a native Chromium side panel destroys its view, so reopening reloads the page. The extension restores your last open chat thread automatically and skips service-worker startup waits when rules are already active. If you want zero reload when hiding and showing Messages, use the popout window button to keep a narrow 420px window alive in the background.
- If a browser (such as a custom Chromium shell like Ardia) does not support `chrome.sidePanel`, clicking the toolbar icon falls back to that same 420px popup window along the right edge of the current browser window.

## Install

1. Open `chrome://extensions` in Chrome, Helium, or Ardia.
2. Turn on Developer mode.
3. Click "Load unpacked" and select this repository folder. On macOS, if the folder is inside a hidden directory, press `Cmd + Shift + .` in the picker to show hidden folders (or press `Cmd + Shift + G` and paste the folder path).
4. Pin the Facebook Messages icon to your toolbar and click it.
5. If prompted, sign in on `https://www.facebook.com/messages/t/` in a normal tab. The side panel will switch to your chats automatically.

## Verification

Run the syntax check and headless Chromium test suite against an isolated temporary profile:

```bash
npm run check
npm test
```

Set `TEST_BROWSER_BIN` if you want to point the test script at a different Chromium binary.

## Disclaimer

This is an unofficial, independent project and is not affiliated with, endorsed by, or sponsored by Meta Platforms, Inc.

## License

MIT. See [LICENSE](LICENSE).
