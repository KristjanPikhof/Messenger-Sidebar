(() => {
  const COMPACT_STORAGE_KEY = "compactMode";
  const AUTH_PATH_RE = /^\/(login|checkpoint|two_step_verification)/i;
  const MESSAGES_PATH_RE = /^\/messages(\/|$)/i;

  const extensionOrigin = `chrome-extension://${chrome.runtime.id}`;
  const isInsideOurSidePanel =
    window.self !== window.top &&
    window.location.ancestorOrigins?.[0] === extensionOrigin;

  function applyCompactFlag(enabled) {
    document.documentElement.dataset.fbCompact = enabled ? "1" : "0";
  }

  function reportRoute() {
    if (!isInsideOurSidePanel) return;
    const path = window.location.pathname || "/";
    if (AUTH_PATH_RE.test(path)) {
      chrome.runtime.sendMessage({ type: "frameAuthRequired", pathname: path }).catch(() => {});
    } else if (MESSAGES_PATH_RE.test(path)) {
      chrome.runtime.sendMessage({ type: "frameMessagesReady", pathname: path }).catch(() => {});
    }
  }

  function activateSidePanelMode() {
    document.documentElement.dataset.fbSidepanel = "1";
    // Default to compact mode immediately at document_start to avoid a banner flash.
    applyCompactFlag(true);

    chrome.storage.local
      .get({ [COMPACT_STORAGE_KEY]: true })
      .then((data) => applyCompactFlag(Boolean(data[COMPACT_STORAGE_KEY])))
      .catch(() => {});

    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName === "local" && changes[COMPACT_STORAGE_KEY]) {
        applyCompactFlag(Boolean(changes[COMPACT_STORAGE_KEY].newValue));
      }
    });

    if (isInsideOurSidePanel) {
      reportRoute();
      window.addEventListener("popstate", reportRoute);
      window.addEventListener("load", reportRoute);
    }
  }

  if (isInsideOurSidePanel) {
    activateSidePanelMode();
    return;
  }

  // Also apply compact view when opened via the extension's mobile popout window,
  // while leaving regular Facebook tabs untouched.
  if (window.self === window.top) {
    chrome.runtime
      .sendMessage({ type: "isPopoutWindow" })
      .then((res) => {
        if (res?.isPopout) {
          activateSidePanelMode();
        }
      })
      .catch(() => {});
  }
})();
