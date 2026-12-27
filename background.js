const MESSAGES_URL = "https://www.facebook.com/messages/t/";
const FACEBOOK_ORIGIN = "https://www.facebook.com";
const FACEBOOK_DOMAINS = ["facebook.com", "messenger.com"];
const POPOUT_KEY = "popoutWindowId";
const LAST_URL_KEY = "lastMessagesUrl";
const POPOUT_WIDTH = 420;
const POPOUT_MAX_HEIGHT = 860;
const POPOUT_MIN_HEIGHT = 600;
const SAFE_MESSAGES_PATH_RE = /^\/messages(?:\/[A-Za-z0-9._/-]*)?$/;

const STRIP_FRAME_HEADERS = [
  { header: "x-frame-options", operation: "remove" },
  { header: "content-security-policy", operation: "remove" },
  { header: "content-security-policy-report-only", operation: "remove" },
  { header: "cross-origin-resource-policy", operation: "remove" },
  { header: "cross-origin-opener-policy", operation: "remove" },
  { header: "document-policy", operation: "remove" }
];

const FRAME_REQUEST_HEADERS = [
  { header: "sec-fetch-dest", operation: "set", value: "document" },
  { header: "sec-fetch-site", operation: "set", value: "same-origin" }
];

async function ensureDnrRules() {
  const rules = [
    {
      // Initial iframe requests directly embedded by this extension.
      id: 1,
      priority: 1,
      action: {
        type: "modifyHeaders",
        requestHeaders: FRAME_REQUEST_HEADERS,
        responseHeaders: STRIP_FRAME_HEADERS
      },
      condition: {
        requestDomains: FACEBOOK_DOMAINS,
        initiatorDomains: [chrome.runtime.id],
        resourceTypes: ["sub_frame"]
      }
    },
    {
      // Redirects and internal navigations inside the side panel (tabId === -1).
      id: 2,
      priority: 1,
      action: {
        type: "modifyHeaders",
        requestHeaders: FRAME_REQUEST_HEADERS,
        responseHeaders: STRIP_FRAME_HEADERS
      },
      condition: {
        requestDomains: FACEBOOK_DOMAINS,
        tabIds: [-1],
        resourceTypes: ["sub_frame"]
      }
    },
    {
      // GraphQL, AJAX, and WebSocket traffic inside the side panel (keep sec-fetch-dest intact).
      id: 3,
      priority: 1,
      action: {
        type: "modifyHeaders",
        requestHeaders: [
          { header: "sec-fetch-site", operation: "set", value: "same-origin" }
        ],
        responseHeaders: [
          { header: "cross-origin-resource-policy", operation: "remove" }
        ]
      },
      condition: {
        requestDomains: FACEBOOK_DOMAINS,
        tabIds: [-1],
        resourceTypes: ["xmlhttprequest", "websocket", "other"]
      }
    }
  ];

  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [1, 2, 3],
    addRules: rules
  });
}

async function configureSidePanel() {
  if (!chrome.sidePanel || typeof chrome.sidePanel.setPanelBehavior !== "function") {
    return;
  }
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch (err) {
    console.warn("sidePanel.setPanelBehavior unavailable; will use action fallback:", err);
  }
}

async function hasFacebookSession() {
  try {
    const [cUser, xs] = await Promise.all([
      chrome.cookies.get({ url: FACEBOOK_ORIGIN, name: "c_user" }),
      chrome.cookies.get({ url: FACEBOOK_ORIGIN, name: "xs" })
    ]);
    return Boolean(cUser?.value && xs?.value);
  } catch {
    return false;
  }
}

async function getLastMessagesUrl() {
  try {
    const data = await chrome.storage.session.get(LAST_URL_KEY);
    if (typeof data[LAST_URL_KEY] === "string" && data[LAST_URL_KEY].startsWith(FACEBOOK_ORIGIN)) {
      return data[LAST_URL_KEY];
    }
  } catch {
    // Fall back to default URL.
  }
  return MESSAGES_URL;
}

async function saveLastMessagesPath(pathname) {
  if (typeof pathname !== "string" || !SAFE_MESSAGES_PATH_RE.test(pathname)) return;
  try {
    await chrome.storage.session.set({ [LAST_URL_KEY]: `${FACEBOOK_ORIGIN}${pathname}` });
  } catch {
    // Ignore storage errors.
  }
}

async function openOrFocusMessagesTab(targetUrl) {
  const url = targetUrl || (await getLastMessagesUrl());
  try {
    const existing = await chrome.tabs.query({
      url: ["https://www.facebook.com/messages/*", "https://www.facebook.com/login*"]
    });
    if (existing.length > 0 && existing[0].id !== undefined) {
      await chrome.tabs.update(existing[0].id, { active: true });
      if (existing[0].windowId !== undefined) {
        await chrome.windows.update(existing[0].windowId, { focused: true });
      }
      return;
    }
  } catch {
    // Fall through to creating a new tab.
  }
  await chrome.tabs.create({ url });
}

async function getStoredPopoutId() {
  try {
    const data = await chrome.storage.session.get(POPOUT_KEY);
    return typeof data[POPOUT_KEY] === "number" ? data[POPOUT_KEY] : null;
  } catch {
    return null;
  }
}

async function setStoredPopoutId(windowId) {
  try {
    if (windowId === null) {
      await chrome.storage.session.remove(POPOUT_KEY);
    } else {
      await chrome.storage.session.set({ [POPOUT_KEY]: windowId });
    }
  } catch {
    // Ignore storage errors on restricted environments.
  }
}

async function openPopoutWindow() {
  const existingId = await getStoredPopoutId();
  if (existingId !== null) {
    try {
      await chrome.windows.update(existingId, { focused: true });
      return existingId;
    } catch {
      await setStoredPopoutId(null);
    }
  }

  let left;
  let top;
  let height = 780;

  try {
    const current = await chrome.windows.getLastFocused();
    if (
      typeof current.left === "number" &&
      typeof current.width === "number" &&
      typeof current.top === "number" &&
      typeof current.height === "number"
    ) {
      left = Math.max(0, current.left + current.width - POPOUT_WIDTH - 16);
      top = Math.max(0, current.top + 24);
      height = Math.min(POPOUT_MAX_HEIGHT, Math.max(POPOUT_MIN_HEIGHT, current.height - 48));
    }
  } catch {
    // Use browser default window placement.
  }

  const url = await getLastMessagesUrl();
  const createOptions = {
    url,
    type: "popup",
    width: POPOUT_WIDTH,
    height,
    focused: true
  };
  if (typeof left === "number") createOptions.left = Math.round(left);
  if (typeof top === "number") createOptions.top = Math.round(top);

  const win = await chrome.windows.create(createOptions);
  if (win?.id !== undefined) {
    await setStoredPopoutId(win.id);
    return win.id;
  }
  return null;
}

async function initExtension() {
  await Promise.allSettled([ensureDnrRules(), configureSidePanel()]);
}

// Initialize on install, browser startup, and service worker boot.
initExtension();
chrome.runtime.onInstalled.addListener(initExtension);
chrome.runtime.onStartup.addListener(initExtension);

// Fallback when a browser (such as a custom Chromium shell) does not open
// the native side panel automatically on action click.
chrome.action.onClicked.addListener(async (tab) => {
  if (chrome.sidePanel && typeof chrome.sidePanel.open === "function" && tab?.windowId !== undefined) {
    try {
      await chrome.sidePanel.open({ windowId: tab.windowId });
      return;
    } catch (err) {
      console.warn("sidePanel.open failed; falling back to compact popup window:", err);
    }
  }
  await openPopoutWindow();
});

chrome.windows.onRemoved.addListener(async (windowId) => {
  const storedId = await getStoredPopoutId();
  if (storedId === windowId) {
    await setStoredPopoutId(null);
  }
});

let sessionBroadcastTimer = null;
chrome.cookies.onChanged.addListener((changeInfo) => {
  const { cookie } = changeInfo;
  if (!cookie) return;
  const domain = cookie.domain || "";
  const isFacebookDomain = domain === "facebook.com" || domain.endsWith(".facebook.com");
  if (!isFacebookDomain) return;
  if (cookie.name !== "c_user" && cookie.name !== "xs") return;

  if (sessionBroadcastTimer) clearTimeout(sessionBroadcastTimer);
  sessionBroadcastTimer = setTimeout(async () => {
    const loggedIn = await hasFacebookSession();
    if (!loggedIn) {
      chrome.storage.session.remove(LAST_URL_KEY).catch(() => {});
    }
    chrome.runtime.sendMessage({ type: "sessionChanged", loggedIn }).catch(() => {
      // No open side panel listener.
    });
  }, 150);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") return false;

  switch (message.type) {
    case "ensureReady":
      (async () => {
        await ensureDnrRules();
        const [loggedIn, lastMessagesUrl] = await Promise.all([
          hasFacebookSession(),
          getLastMessagesUrl()
        ]);
        sendResponse({ ok: true, loggedIn, lastMessagesUrl });
      })();
      return true;

    case "getSession":
      hasFacebookSession().then((loggedIn) => sendResponse({ loggedIn }));
      return true;

    case "openLoginTab":
      openOrFocusMessagesTab(MESSAGES_URL).then(() => sendResponse({ ok: true }));
      return true;

    case "openMessagesTab":
      openOrFocusMessagesTab().then(() => sendResponse({ ok: true }));
      return true;

    case "openPopout":
      openPopoutWindow().then((windowId) => sendResponse({ ok: true, windowId }));
      return true;

    case "isPopoutWindow":
      getStoredPopoutId().then((storedId) => {
        const senderWinId = sender.tab?.windowId;
        sendResponse({ isPopout: Boolean(storedId !== null && senderWinId === storedId) });
      });
      return true;

    case "frameMessagesReady":
      saveLastMessagesPath(message.pathname);
      return false;

    default:
      return false;
  }
});
