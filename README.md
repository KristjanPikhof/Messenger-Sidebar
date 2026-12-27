<img src="assets/icon.svg" width="64" height="64" alt="Side Panel for Facebook Messages icon">

# Side Panel for Facebook Messages

A Manifest V3 extension that opens Facebook Messages (`https://www.facebook.com/messages/t/`) in a compact side panel so you can reply without switching tabs.

## How it works

The extension reuses your existing browser session on `facebook.com`. It never asks for or stores your password. When you open the side panel, it checks whether the `c_user` and `xs` session cookies exist. If you are signed out, it shows a button to open Facebook in a normal tab. Once you sign in there, the side panel detects the session change and loads Messages automatically.

Facebook normally blocks embedding `www.facebook.com/messages/t/` in two ways: it returns HTTP 400 when `Sec-Fetch-Dest: iframe` and `Sec-Fetch-Site: cross-site` are sent, and it sends `X-Frame-Options` and `Content-Security-Policy` headers. To handle this without affecting regular Facebook tabs, `background.js` registers scoped `declarativeNetRequest` session rules that only apply to requests initiated by this extension or inside the side panel (`tabId: -1`).

The extension keeps a desktop User-Agent on `www.facebook.com/messages/t/` rather than spoofing a mobile User-Agent, because a mobile User-Agent redirects to `m.facebook.com` and pushes the native Messenger app screen. Instead, `content-sidepanel.js` and `content-sidepanel.css` trim the top Facebook navigation bar inside the side panel and popout window to give chats the full height. Regular Facebook tabs are left untouched.

## Browser support

- Chrome and Helium open the native browser side panel when you click the toolbar icon.
- If a browser (such as a custom Chromium shell like Ardia) does not support `chrome.sidePanel`, clicking the toolbar icon falls back to a narrow 420px popup window positioned along the right edge of the current browser window. You can also open that window manually from the toolbar's popout button.

## Install

1. Open `chrome://extensions` in Chrome, Helium, or Ardia.
2. Turn on Developer mode.
3. Click "Load unpacked" and select this repository folder.
4. Pin the Facebook Messages icon to your toolbar and click it.
5. If prompted, sign in on `https://www.facebook.com/messages/t/` in a normal tab. The side panel will switch to your chats automatically.

## Verification

Run the syntax check and headless Chromium test suite against an isolated temporary profile:

```bash
node --check background.js sidepanel.js content-sidepanel.js
node tests/verify-extension.mjs
```

Set `TEST_BROWSER_BIN` if you want to point the test script at a different Chromium binary.

## Disclaimer

This is an unofficial, independent project and is not affiliated with, endorsed by, or sponsored by Meta Platforms, Inc.

## License

MIT. See [LICENSE](LICENSE).
