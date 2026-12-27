const MESSAGES_URL = "https://www.facebook.com/messages/t/";
const COMPACT_STORAGE_KEY = "compactMode";

const statusDot = document.getElementById("status-dot");
const authBanner = document.getElementById("auth-banner");
const loggedOutView = document.getElementById("logged-out-view");
const frameView = document.getElementById("frame-view");
const loadingOverlay = document.getElementById("loading-overlay");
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
  loadingOverlay.hidden = !isLoading;
  if (isLoading) {
    loadingFallbackTimer = setTimeout(() => {
      loadingOverlay.hidden = true;
    }, 6000);
  }
}

function loadMessagesFrame(forceReload = false) {
  if (!forceReload && frameLoadedOnce && messagesFrame.src) {
    return;
  }
  authBanner.hidden = true;
  setLoading(true);
  frameLoadedOnce = true;

  if (forceReload) {
    messagesFrame.src = "about:blank";
    requestAnimationFrame(() => {
      messagesFrame.src = MESSAGES_URL;
    });
  } else {
    messagesFrame.src = MESSAGES_URL;
  }
}

function renderSessionState(loggedIn, { forceReload = false } = {}) {
  statusDot.classList.toggle("online", Boolean(loggedIn));

  if (loggedIn) {
    loggedOutView.hidden = true;
    frameView.hidden = false;
    loadMessagesFrame(forceReload);
  } else {
    authBanner.hidden = true;
    frameView.hidden = true;
    loggedOutView.hidden = false;
    setLoading(false);
    frameLoadedOnce = false;
    messagesFrame.removeAttribute("src");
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

async function syncState({ forceReload = false } = {}) {
  try {
    const response = await chrome.runtime.sendMessage({ type: "ensureReady" });
    renderSessionState(Boolean(response?.loggedIn), { forceReload });
  } catch {
    renderSessionState(false);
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
    renderSessionState(Boolean(message.loggedIn), { forceReload: wasLoggedOut });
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
