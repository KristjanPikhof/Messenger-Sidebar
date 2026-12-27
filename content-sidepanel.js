(() => {
  const COMPACT_STORAGE_KEY = "compactMode";
  const AUTH_PATH_RE = /^\/(login|checkpoint|two_step_verification)/i;
  const MESSAGES_PATH_RE = /^\/messages(\/|$)/i;
  const BANNER_MIN_PX = 48;
  const BANNER_MAX_PX = 64;

  const extensionOrigin = `chrome-extension://${chrome.runtime.id}`;
  const isInsideOurSidePanel =
    window.self !== window.top &&
    window.location.ancestorOrigins?.[0] === extensionOrigin;

  let compactEnabled = true;
  let lastReportedHref = "";
  let layoutRaf = 0;

  function isBannerGap(px) {
    return px >= BANNER_MIN_PX && px <= BANNER_MAX_PX;
  }

  function clearLayoutMarkers() {
    for (const el of document.querySelectorAll(
      "[data-fb-sp-fullheight], [data-fb-sp-top0], [data-fb-sp-no-top-gap]"
    )) {
      delete el.dataset.fbSpFullheight;
      delete el.dataset.fbSpTop0;
      delete el.dataset.fbSpNoTopGap;
    }
  }

  function collectCandidates() {
    const outerShell = new Set();
    const innerLayout = new Set();
    const landmarks = document.querySelectorAll('[role="main"], [role="navigation"]');

    for (const landmark of landmarks) {
      let cur = landmark;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        outerShell.add(cur);
        cur = cur.parentElement;
      }
      // Include immediate layout wrappers inside main/navigation only for
      // bottom-gap expansion (never top-offset removal).
      for (const child of landmark.children) {
        innerLayout.add(child);
        for (const grandChild of child.children) {
          innerLayout.add(grandChild);
        }
      }
    }

    // Also include top-level mount shell containers above landmarks.
    const queue = document.body ? [[document.body, 0]] : [];
    while (queue.length > 0) {
      const [node, depth] = queue.shift();
      if (depth > 0) outerShell.add(node);
      if (depth >= 6) continue;
      for (const child of node.children) {
        const role = child.getAttribute("role");
        if (role === "banner") continue;
        if (role === "main" || role === "navigation") {
          outerShell.add(child);
          continue;
        }
        queue.push([child, depth + 1]);
      }
    }

    return { outerShell, innerLayout };
  }

  function fixViewportHeight() {
    layoutRaf = 0;
    if (!compactEnabled || !document.body) return;

    const vh = window.innerHeight;
    if (vh < 200) return;

    const { outerShell, innerLayout } = collectCandidates();
    let shiftedTop = false;

    for (const el of outerShell) {
      if (el.getAttribute("role") === "banner") continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 180 || rect.height < vh - 80) continue;

      const cs = getComputedStyle(el);

      if (
        el.dataset.fbSpTop0 !== "1" &&
        (cs.position === "fixed" || cs.position === "absolute" || cs.position === "sticky") &&
        isBannerGap(parseFloat(cs.top) || 0)
      ) {
        el.dataset.fbSpTop0 = "1";
        shiftedTop = true;
      }

      if (
        el.dataset.fbSpNoTopGap !== "1" &&
        rect.top <= 4 &&
        (isBannerGap(parseFloat(cs.paddingTop) || 0) || isBannerGap(parseFloat(cs.marginTop) || 0))
      ) {
        el.dataset.fbSpNoTopGap = "1";
        shiftedTop = true;
      }

      const bottomGap = vh - rect.bottom;
      if (el.dataset.fbSpFullheight !== "1" && rect.top <= 4 && isBannerGap(bottomGap)) {
        el.dataset.fbSpFullheight = "1";
      }
    }

    // Inner flex wrappers are only expanded when they start flush at the top
    // of the viewport and stop ~56px short of the bottom.
    for (const el of innerLayout) {
      if (outerShell.has(el) || el.getAttribute("role") === "banner") continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 180 || rect.height < vh - 80) continue;
      const bottomGap = vh - rect.bottom;
      if (el.dataset.fbSpFullheight !== "1" && rect.top <= 4 && isBannerGap(bottomGap)) {
        el.dataset.fbSpFullheight = "1";
      }
    }

    if (shiftedTop) {
      scheduleLayoutFix();
    }
  }

  function scheduleLayoutFix() {
    if (!compactEnabled || layoutRaf) return;
    layoutRaf = requestAnimationFrame(fixViewportHeight);
  }

  function applyCompactFlag(enabled) {
    compactEnabled = Boolean(enabled);
    document.documentElement.dataset.fbCompact = compactEnabled ? "1" : "0";
    if (compactEnabled) {
      scheduleLayoutFix();
    } else {
      clearLayoutMarkers();
    }
  }

  function persistAndReportRoute() {
    if (!isInsideOurSidePanel) return;
    const href = window.location.href;
    if (href === lastReportedHref) return;
    lastReportedHref = href;

    const path = window.location.pathname || "/";
    if (AUTH_PATH_RE.test(path)) {
      chrome.runtime.sendMessage({ type: "frameAuthRequired", pathname: path }).catch(() => {});
      return;
    }

    if (MESSAGES_PATH_RE.test(path)) {
      chrome.runtime.sendMessage({ type: "frameMessagesReady", pathname: path }).catch(() => {});
    }
  }

  function activateSidePanelMode() {
    document.documentElement.dataset.fbSidepanel = "1";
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

    window.addEventListener("resize", scheduleLayoutFix);
    window.addEventListener("DOMContentLoaded", scheduleLayoutFix);
    window.addEventListener("load", scheduleLayoutFix);

    const startObserver = () => {
      if (!document.body) return;
      const observer = new MutationObserver(() => {
        scheduleLayoutFix();
        if (isInsideOurSidePanel && window.location.href !== lastReportedHref) {
          persistAndReportRoute();
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
      scheduleLayoutFix();
    };

    if (document.body) {
      startObserver();
    } else {
      window.addEventListener("DOMContentLoaded", startObserver, { once: true });
    }

    if (isInsideOurSidePanel) {
      persistAndReportRoute();
      window.addEventListener("popstate", persistAndReportRoute);
      window.addEventListener("load", persistAndReportRoute);
      window.addEventListener("click", () => setTimeout(persistAndReportRoute, 120), true);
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
