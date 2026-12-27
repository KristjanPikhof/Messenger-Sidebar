const MESSAGES_URL = "https://www.facebook.com/messages/t/";
const FACEBOOK_ORIGIN = "https://www.facebook.com";
const FACEBOOK_DOMAINS = ["facebook.com", "messenger.com"];
const POPOUT_KEY = "popoutWindowId";
const LAST_URL_KEY = "lastMessagesUrl";
const UNREAD_COUNT_KEY = "unreadCount";
const BADGE_BG_COLOR = "#e41e3f";
const BADGE_TEXT_COLOR = "#ffffff";
const OPEN_MODE_KEY = "openMode";
const OPEN_MODE_SIDEPANEL = "sidepanel";
const OPEN_MODE_POPOUT = "popout";
const MENU_MODE_SIDEPANEL = "open-mode-sidepanel";
const MENU_MODE_POPOUT = "open-mode-popout";
const POPOUT_WIDTH = 420;
const POPOUT_MAX_HEIGHT = 860;
const POPOUT_MIN_HEIGHT = 600;
const SAFE_MESSAGES_PATH_RE = /^\/messages(?:\/[A-Za-z0-9._/-]*)?$/;

let contextMenuQueue = Promise.resolve();
let popoutQueue = Promise.resolve();
let badgeQueue = Promise.resolve();
let lastAppliedOpenMode = null;
let openModeVersion = 0;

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

function hasSidePanelApi() {
  return Boolean(chrome.sidePanel && typeof chrome.sidePanel.setPanelBehavior === "function");
}

function normalizeOpenMode(mode) {
  return mode === OPEN_MODE_POPOUT ? OPEN_MODE_POPOUT : OPEN_MODE_SIDEPANEL;
}

async function getOpenMode() {
  try {
    const data = await chrome.storage.local.get({ [OPEN_MODE_KEY]: OPEN_MODE_SIDEPANEL });
    return normalizeOpenMode(data[OPEN_MODE_KEY]);
  } catch {
    return OPEN_MODE_SIDEPANEL;
  }
}

async function configureSidePanel(mode) {
  if (!hasSidePanelApi()) {
    return;
  }
  const resolvedMode = mode !== undefined ? normalizeOpenMode(mode) : await getOpenMode();
  try {
    await chrome.sidePanel.setPanelBehavior({
      openPanelOnActionClick: resolvedMode === OPEN_MODE_SIDEPANEL
    });
  } catch (err) {
    console.warn("sidePanel.setPanelBehavior unavailable; will use action fallback:", err);
  }
}

function runContextMenuOp(fn) {
  const next = contextMenuQueue.then(fn, fn);
  contextMenuQueue = next.catch(() => {});
  return next;
}

function contextMenusRemoveAll() {
  return new Promise((resolve) => {
    chrome.contextMenus.removeAll(() => {
      void chrome.runtime.lastError;
      resolve();
    });
  });
}

function contextMenusCreate(properties) {
  return new Promise((resolve, reject) => {
    chrome.contextMenus.create(properties, () => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve();
      }
    });
  });
}

function contextMenusUpdate(id, properties) {
  return new Promise((resolve, reject) => {
    chrome.contextMenus.update(id, properties, () => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve();
      }
    });
  });
}

function getContextMenuStates(mode) {
  const sidePanelSupported = hasSidePanelApi();
  const resolved = normalizeOpenMode(mode);
  return {
    sidePanelSupported,
    sidePanelChecked: sidePanelSupported && resolved === OPEN_MODE_SIDEPANEL,
    popoutChecked: !sidePanelSupported || resolved === OPEN_MODE_POPOUT
  };
}

async function rebuildModeContextMenus(mode) {
  const { sidePanelSupported, sidePanelChecked, popoutChecked } = getContextMenuStates(mode);
  await contextMenusRemoveAll();
  await contextMenusCreate({
    id: MENU_MODE_SIDEPANEL,
    type: "radio",
    title: "Open in Side Panel",
    contexts: ["action"],
    enabled: sidePanelSupported,
    checked: sidePanelChecked
  });
  await contextMenusCreate({
    id: MENU_MODE_POPOUT,
    type: "radio",
    title: "Open in Persistent Popout",
    contexts: ["action"],
    checked: popoutChecked
  });
}

function syncModeContextMenus(mode, { recreate = false } = {}) {
  if (!chrome.contextMenus || typeof chrome.contextMenus.create !== "function") {
    return Promise.resolve();
  }
  return runContextMenuOp(async () => {
    if (recreate) {
      await rebuildModeContextMenus(mode);
      return;
    }
    const { sidePanelSupported, sidePanelChecked, popoutChecked } = getContextMenuStates(mode);
    try {
      await contextMenusUpdate(MENU_MODE_SIDEPANEL, {
        enabled: sidePanelSupported,
        checked: sidePanelChecked
      });
      await contextMenusUpdate(MENU_MODE_POPOUT, {
        checked: popoutChecked
      });
    } catch {
      await rebuildModeContextMenus(mode);
    }
  });
}

async function applyOpenMode(mode, { recreateMenus = false } = {}) {
  const resolved = normalizeOpenMode(mode);
  lastAppliedOpenMode = resolved;
  await Promise.allSettled([
    configureSidePanel(resolved),
    syncModeContextMenus(resolved, { recreate: recreateMenus })
  ]);
  return resolved;
}

async function setOpenMode(mode) {
  const next = normalizeOpenMode(mode);
  openModeVersion += 1;
  lastAppliedOpenMode = next;
  try {
    await chrome.storage.local.set({ [OPEN_MODE_KEY]: next });
  } catch (err) {
    console.warn("Failed to persist openMode:", err);
  }
  await applyOpenMode(next);
  return next;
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

function runBadgeOp(fn) {
  const next = badgeQueue.then(fn, fn);
  badgeQueue = next.catch(() => {});
  return next;
}

function parseUnreadCount(value) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return null;
  }
  return value;
}

function formatBadgeText(count) {
  if (!Number.isInteger(count) || count <= 0) return "";
  return count > 99 ? "99+" : String(count);
}

async function clearStoredUnreadCount() {
  try {
    await chrome.storage.session.remove(UNREAD_COUNT_KEY);
  } catch {
    // Ignore storage errors on restricted environments.
  }
}

async function applyUnreadBadge(count) {
  const text = formatBadgeText(count);
  const tasks = [
    chrome.action.setBadgeBackgroundColor({ color: BADGE_BG_COLOR }),
    chrome.action.setBadgeText({ text })
  ];
  if (typeof chrome.action.setBadgeTextColor === "function") {
    tasks.push(chrome.action.setBadgeTextColor({ color: BADGE_TEXT_COLOR }));
  }
  await Promise.allSettled(tasks);
  return text;
}

function setUnreadCount(rawCount) {
  const count = parseUnreadCount(rawCount);
  if (count === null) {
    return Promise.resolve({ ok: false, error: "Invalid unread count" });
  }
  return runBadgeOp(async () => {
    const loggedIn = await hasFacebookSession();
    if (!loggedIn) {
      await clearStoredUnreadCount();
      await applyUnreadBadge(0);
      return { ok: true, count: 0, text: "", loggedIn: false };
    }
    try {
      await chrome.storage.session.set({ [UNREAD_COUNT_KEY]: count });
    } catch {
      // Ignore storage errors on restricted environments.
    }
    const text = await applyUnreadBadge(count);
    return { ok: true, count, text, loggedIn: true };
  });
}

function clearUnreadBadge() {
  return runBadgeOp(async () => {
    await clearStoredUnreadCount();
    await applyUnreadBadge(0);
    return { ok: true, count: 0, text: "" };
  });
}

function restoreUnreadBadge() {
  return runBadgeOp(async () => {
    const loggedIn = await hasFacebookSession();
    if (!loggedIn) {
      await clearStoredUnreadCount();
      await applyUnreadBadge(0);
      return 0;
    }
    let stored = 0;
    try {
      const data = await chrome.storage.session.get(UNREAD_COUNT_KEY);
      const parsed = parseUnreadCount(data?.[UNREAD_COUNT_KEY]);
      if (parsed !== null) stored = parsed;
    } catch {
      stored = 0;
    }
    await applyUnreadBadge(stored);
    return stored;
  });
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

function runPopoutOp(fn) {
  const next = popoutQueue.then(fn, fn);
  popoutQueue = next.catch(() => {});
  return next;
}

async function getExistingPopoutWindow() {
  const existingId = await getStoredPopoutId();
  if (existingId === null) return null;
  try {
    return await chrome.windows.get(existingId);
  } catch {
    await setStoredPopoutId(null);
    return null;
  }
}

async function createPopoutWindow(anchorWindowId) {
  let left;
  let top;
  let height = 780;

  try {
    let anchor = null;
    if (typeof anchorWindowId === "number") {
      anchor = await chrome.windows.get(anchorWindowId).catch(() => null);
    }
    if (!anchor || anchor.type !== "normal" || anchor.state === "minimized") {
      anchor = await chrome.windows
        .getLastFocused({ windowTypes: ["normal"] })
        .catch(() => chrome.windows.getLastFocused());
    }
    if (
      anchor &&
      anchor.state !== "minimized" &&
      typeof anchor.left === "number" &&
      typeof anchor.width === "number" &&
      typeof anchor.top === "number" &&
      typeof anchor.height === "number"
    ) {
      left = Math.max(0, anchor.left + anchor.width - POPOUT_WIDTH - 16);
      top = Math.max(0, anchor.top + 24);
      height = Math.min(POPOUT_MAX_HEIGHT, Math.max(POPOUT_MIN_HEIGHT, anchor.height - 48));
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

function openPopoutWindow(anchorWindowId) {
  return runPopoutOp(async () => {
    const existingWin = await getExistingPopoutWindow();
    if (existingWin?.id !== undefined) {
      try {
        const updateInfo =
          existingWin.state === "minimized"
            ? { state: "normal", focused: true }
            : { focused: true };
        await chrome.windows.update(existingWin.id, updateInfo);
        return existingWin.id;
      } catch {
        await setStoredPopoutId(null);
      }
    }
    return createPopoutWindow(anchorWindowId);
  });
}

function togglePopoutWindow(anchorWindowId) {
  return runPopoutOp(async () => {
    const existingWin = await getExistingPopoutWindow();
    if (existingWin?.id !== undefined) {
      try {
        if (existingWin.focused && existingWin.state !== "minimized") {
          await chrome.windows.update(existingWin.id, { state: "minimized" });
          return { action: "minimized", windowId: existingWin.id };
        }
        await chrome.windows.update(existingWin.id, { state: "normal", focused: true });
        return { action: "restored", windowId: existingWin.id };
      } catch {
        await setStoredPopoutId(null);
      }
    }
    const windowId = await createPopoutWindow(anchorWindowId);
    return { action: "created", windowId };
  });
}

function handleActionClick(tab) {
  // Ardia loses the click's user gesture if we await storage before sidePanel.open().
  return new Promise((resolve) => {
    chrome.storage.local.get(OPEN_MODE_KEY, (data) => {
      resolve(openForTab(tab, data?.[OPEN_MODE_KEY]));
    });
  });
}

async function openForTab(tab, openMode) {
  if (openMode === OPEN_MODE_POPOUT || !hasSidePanelApi()) {
    return togglePopoutWindow(tab?.windowId);
  }

  if (typeof chrome.sidePanel?.open === "function" && tab?.id >= 0) {
    try {
      // Queue the tab's path first, then open before the user gesture expires.
      const tabId = tab.id;
      await Promise.all([
        chrome.sidePanel.setOptions({ tabId, path: "sidepanel.html", enabled: true }),
        chrome.sidePanel.open({ tabId })
      ]);
      return { action: "sidepanel", tabId };
    } catch (err) {
      console.warn("sidePanel.open failed; falling back to compact popup window:", err);
    }
  }
  return togglePopoutWindow(tab?.windowId);
}

async function handleContextMenuClick(info) {
  if (info?.menuItemId === MENU_MODE_SIDEPANEL) {
    return setOpenMode(OPEN_MODE_SIDEPANEL);
  }
  if (info?.menuItemId === MENU_MODE_POPOUT) {
    return setOpenMode(OPEN_MODE_POPOUT);
  }
  return null;
}

async function initExtension({ recreateMenus = false } = {}) {
  const startVersion = openModeVersion;
  const openMode = await getOpenMode();
  const resolved = startVersion === openModeVersion ? openMode : await getOpenMode();
  await Promise.allSettled([
    ensureDnrRules(),
    applyOpenMode(resolved, { recreateMenus }),
    restoreUnreadBadge()
  ]);
}

// Initialize on install, browser startup, and service worker boot.
void initExtension();
chrome.runtime.onInstalled.addListener(() => {
  void initExtension({ recreateMenus: true });
});
chrome.runtime.onStartup.addListener(() => {
  void initExtension();
});

if (chrome.contextMenus?.onClicked) {
  chrome.contextMenus.onClicked.addListener((info) => {
    void handleContextMenuClick(info);
  });
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local" || !changes[OPEN_MODE_KEY]) return;
  openModeVersion += 1;
  const next = normalizeOpenMode(changes[OPEN_MODE_KEY].newValue);
  if (next === lastAppliedOpenMode) return;
  void applyOpenMode(next);
});

// The first click enables the panel for this tab. The browser handles later toggles.
chrome.action.onClicked.addListener((tab) => {
  void handleActionClick(tab);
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

  if (changeInfo.removed && changeInfo.cause !== "overwrite") {
    void hasFacebookSession().then((loggedIn) => {
      if (!loggedIn) {
        return clearUnreadBadge();
      }
      return null;
    });
  }

  if (sessionBroadcastTimer) clearTimeout(sessionBroadcastTimer);
  sessionBroadcastTimer = setTimeout(async () => {
    const loggedIn = await hasFacebookSession();
    if (!loggedIn) {
      await Promise.allSettled([
        chrome.storage.session.remove(LAST_URL_KEY),
        clearUnreadBadge()
      ]);
    }
    chrome.runtime.sendMessage({ type: "sessionChanged", loggedIn }).catch(() => {
      // No open side panel listener.
    });
  }, 150);
});

function isExtensionOriginSender(sender) {
  return (
    typeof sender?.url === "string" &&
    sender.url.startsWith(`chrome-extension://${chrome.runtime.id}/`)
  );
}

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
      openPopoutWindow(sender.tab?.windowId)
        .then((windowId) => sendResponse({ ok: true, windowId }))
        .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
      return true;

    case "getOpenMode":
      if (!isExtensionOriginSender(sender)) return false;
      getOpenMode()
        .then((openMode) => sendResponse({ ok: true, openMode }))
        .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
      return true;

    case "setOpenMode":
      if (!isExtensionOriginSender(sender)) return false;
      setOpenMode(message.openMode)
        .then((openMode) => sendResponse({ ok: true, openMode }))
        .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
      return true;

    case "invokeAction":
      if (!isExtensionOriginSender(sender)) return false;
      handleActionClick(sender.tab)
        .then((result) => sendResponse({ ok: true, ...result }))
        .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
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

    case "unreadCount":
      setUnreadCount(message.count)
        .then((result) => sendResponse(result))
        .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
      return true;

    default:
      return false;
  }
});
