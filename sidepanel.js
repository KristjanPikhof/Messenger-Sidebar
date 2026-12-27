const MESSAGES_URL = "https://www.facebook.com/messages/t/";
const FACEBOOK_ORIGIN = "https://www.facebook.com";
const COMPACT_STORAGE_KEY = "compactMode";
const LAST_URL_KEY = "lastMessagesUrl";

const loadingBar = document.getElementById("loading-bar");
const quickControls = document.getElementById("quick-controls");
const authBanner = document.getElementById("auth-banner");
const loggedOutView = document.getElementById("logged-out-view");
const frameView = document.getElementById("frame-view");
const messagesFrame = document.getElementById("messages-frame");

const btnCompact = document.getElementById("btn-compact");
const btnReload = document.getElementById("btn-reload");
const btnPopout = document.getElementById("btn-popout");
const btnTab = document.getElementById("btn-tab");
const btnSignin = document.getElementById("btn-signin");
const btnRetry = document.getElementById("btn-retry");
const btnBannerSignin = document.getElementById("btn-banner-signin");

let frameLoadedOnce = false;
let loadingFallbackTimer = null;

function setLoading(isLoading) {
  if (loadingFallbackTimer) {
    clearTimeout(loadingFallbackTimer);
    loadingFallbackTimer = null;
  }
  loadingBar.hidden = !isLoading;
  if (isLoading) {
    loadingFallbackTimer = setTimeout(() => {
      loadingBar.hidden = true;
    }, 6000);
  }
}

function resolveTargetUrl(savedUrl) {
  if (typeof savedUrl === "string" && savedUrl.startsWith(`${FACEBOOK_ORIGIN}/messages`)) {
    return savedUrl;
  }
  return MESSAGES_URL;
}

function loadMessagesFrame({ forceReload = false, targetUrl = MESSAGES_URL } = {}) {
  const url = resolveTargetUrl(targetUrl);
  if (!forceReload && frameLoadedOnce && messagesFrame.getAttribute("src")) {
    return;
  }
  authBanner.hidden = true;
  setLoading(true);
  frameLoadedOnce = true;

  if (forceReload) {
    messagesFrame.src = "about:blank";
    requestAnimationFrame(() => {
      messagesFrame.src = url;
    });
  } else {
    messagesFrame.src = url;
  }
}

function renderSessionState(loggedIn, { forceReload = false, targetUrl = MESSAGES_URL } = {}) {
  if (loggedIn) {
    loggedOutView.hidden = true;
    frameView.hidden = false;
    quickControls.hidden = false;
    loadMessagesFrame({ forceReload, targetUrl });
  } else {
    authBanner.hidden = true;
    frameView.hidden = true;
    quickControls.hidden = true;
    loggedOutView.hidden = false;
    setLoading(false);
    frameLoadedOnce = false;
    messagesFrame.removeAttribute("src");
  }
}

async function checkLocalReadiness() {
  const [cUser, xs, sessionData, existingRules] = await Promise.all([
    chrome.cookies.get({ url: FACEBOOK_ORIGIN, name: "c_user" }).catch(() => null),
    chrome.cookies.get({ url: FACEBOOK_ORIGIN, name: "xs" }).catch(() => null),
    chrome.storage.session.get(LAST_URL_KEY).catch(() => ({})),
    chrome.declarativeNetRequest.getSessionRules().catch(() => [])
  ]);

  const loggedIn = Boolean(cUser?.value && xs?.value);
  const rulesReady = Array.isArray(existingRules) && existingRules.length >= 3;
  const lastMessagesUrl = resolveTargetUrl(sessionData?.[LAST_URL_KEY]);
  return { loggedIn, rulesReady, lastMessagesUrl };
}

async function syncState({ forceReload = false } = {}) {
  try {
    const local = await checkLocalReadiness();
    if (local.rulesReady) {
      // Fast path: DNR session rules are already live, so load immediately
      // without waiting for the service worker to wake up.
      renderSessionState(local.loggedIn, {
        forceReload,
        targetUrl: local.lastMessagesUrl
      });
      return;
    }

    const response = await chrome.runtime.sendMessage({ type: "ensureReady" });
    renderSessionState(Boolean(response?.loggedIn), {
      forceReload,
      targetUrl: response?.lastMessagesUrl || local.lastMessagesUrl
    });
  } catch {
    renderSessionState(false);
  }
}

async function initCompactPreference() {
  try {
    const data = await chrome.storage.local.get({ [COMPACT_STORAGE_KEY]: true });
    const enabled = Boolean(data[COMPACT_STORAGE_KEY]);
    btnCompact.setAttribute("aria-pressed", String(enabled));
  } catch {
    btnCompact.setAttribute("aria-pressed", "true");
  }
}

async function toggleCompactPreference() {
  const current = btnCompact.getAttribute("aria-pressed") === "true";
  const next = !current;
  btnCompact.setAttribute("aria-pressed", String(next));
  try {
    await chrome.storage.local.set({ [COMPACT_STORAGE_KEY]: next });
  } catch {
    // Ignore storage write failures.
  }
}

messagesFrame.addEventListener("load", () => {
  setLoading(false);
});

btnCompact.addEventListener("click", toggleCompactPreference);

btnReload.addEventListener("click", async () => {
  await syncState({ forceReload: true });
});

btnPopout.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "openPopout" }).catch(() => {});
});

btnTab.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "openMessagesTab" }).catch(() => {});
});

btnSignin.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "openLoginTab" }).catch(() => {});
});

btnBannerSignin.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "openLoginTab" }).catch(() => {});
});

btnRetry.addEventListener("click", async () => {
  await syncState({ forceReload: true });
});

chrome.runtime.onMessage.addListener((message) => {
  if (!message || typeof message.type !== "string") return;

  if (message.type === "sessionChanged") {
    const wasLoggedOut = !loggedOutView.hidden;
    chrome.storage.session
      .get(LAST_URL_KEY)
      .then((data) => {
        renderSessionState(Boolean(message.loggedIn), {
          forceReload: wasLoggedOut,
          targetUrl: resolveTargetUrl(data?.[LAST_URL_KEY])
        });
      })
      .catch(() => {
        renderSessionState(Boolean(message.loggedIn), { forceReload: wasLoggedOut });
      });
    return;
  }

  if (message.type === "frameAuthRequired") {
    authBanner.hidden = false;
    setLoading(false);
    return;
  }

  if (message.type === "frameMessagesReady") {
    authBanner.hidden = true;
    setLoading(false);
  }
});

initCompactPreference();
syncState();
