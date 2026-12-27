(() => {
  const COMPACT_STORAGE_KEY = "compactMode";
  const AUTH_PATH_RE = /^\/(login|checkpoint|two_step_verification)/i;
  const MESSAGES_PATH_RE = /^\/messages(\/|$)/i;
  const BANNER_MIN_PX = 48;
  const BANNER_MAX_PX = 64;
  const UNREAD_DEBOUNCE_MS = 150;
  const UNREAD_MAX_WAIT_MS = 500;
  const TITLE_UNREAD_RE = /^\s*[(\uFF08]\s*(\d+)\s*\+?\s*[)\uFF09]/;
  const SECTION_TAB_PATH_RE = /^\/(?:messages\/)?(?:t|requests(?:\/t)?|marketplace(?:\/t)?)\/?$/;
  const THREAD_ROW_CONTAINER_SELECTOR =
    '[role="grid"], [role="row"], [data-testid="mwthreadlist-item"]';
  const THREAD_ROW_SELECTOR =
    '[role="navigation"] [data-testid="mwthreadlist-item"], [role="navigation"] [role="grid"] [role="row"]';
  const CONVERSATION_LINK_SELECTOR = 'a[href*="/messages/"], a[href*="/t/"]';
  const UNREAD_ARIA_SELECTOR = '[aria-label*="unread" i], [aria-label*="mark as read" i]';
  const MARK_AS_UNREAD_RE = /mark as unread/i;
  const MUTED_ARIA_SELECTOR = '[aria-label*="muted" i]';

  const extensionOrigin = `chrome-extension://${chrome.runtime.id}`;
  const isInsideOurSidePanel =
    window.self !== window.top &&
    window.location.ancestorOrigins?.[0] === extensionOrigin;

  let compactEnabled = true;
  let lastReportedHref = "";
  let layoutRaf = 0;

  function parseTitleUnreadCount(title) {
    if (typeof title !== "string") return null;
    const match = title.match(TITLE_UNREAD_RE);
    if (!match) return null;
    const parsed = Number.parseInt(match[1], 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }

  function hasValidUnreadLabel(el) {
    const label = el.getAttribute("aria-label") || "";
    if (!label || MARK_AS_UNREAD_RE.test(label)) return false;
    return /unread|mark as read/i.test(label);
  }

  function extractSectionNavUnreadCount() {
    let sum = 0;
    for (const link of document.querySelectorAll('[role="navigation"] a[aria-label]')) {
      if (link.closest('[role="banner"]')) continue;
      if (link.closest(THREAD_ROW_CONTAINER_SELECTOR)) continue;

      const rawHref = link.getAttribute("href");
      if (!rawHref) continue;

      let pathname = "";
      try {
        const url = new URL(rawHref, window.location.origin);
        if (url.origin !== window.location.origin) continue;
        pathname = url.pathname;
      } catch {
        continue;
      }

      if (!SECTION_TAB_PATH_RE.test(pathname)) continue;
      const label = link.getAttribute("aria-label") || "";
      const match = label.match(/(\d+)/);
      if (!match) continue;
      const parsed = Number.parseInt(match[1], 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        sum += parsed;
      }
    }
    return sum;
  }

  function extractThreadRowUnreadCount() {
    const rawRows = new Set();
    for (const row of document.querySelectorAll(THREAD_ROW_SELECTOR)) {
      if (row.closest('[role="banner"]')) continue;
      rawRows.add(row);
    }

    const rows = new Set();
    for (const row of rawRows) {
      if (row.querySelectorAll('[data-testid="mwthreadlist-item"]').length > 1) {
        continue;
      }
      rows.add(row);
    }

    let unreadRows = 0;
    for (const row of rows) {
      let hasParentRow = false;
      let parent = row.parentElement;
      while (parent) {
        if (rows.has(parent)) {
          hasParentRow = true;
          break;
        }
        parent = parent.parentElement;
      }
      if (hasParentRow) continue;

      const hasConversationLink =
        row.matches(CONVERSATION_LINK_SELECTOR) ||
        Boolean(row.querySelector(CONVERSATION_LINK_SELECTOR));
      if (!hasConversationLink) continue;

      const isMuted =
        row.matches(MUTED_ARIA_SELECTOR) || Boolean(row.querySelector(MUTED_ARIA_SELECTOR));
      if (isMuted) continue;

      let isUnread = row.matches(UNREAD_ARIA_SELECTOR) && hasValidUnreadLabel(row);
      if (!isUnread) {
        for (const node of row.querySelectorAll(UNREAD_ARIA_SELECTOR)) {
          if (hasValidUnreadLabel(node)) {
            isUnread = true;
            break;
          }
        }
      }
      if (isUnread) {
        unreadRows += 1;
      }
    }

    return unreadRows;
  }

  function hasMessagesNavigation() {
    for (const nav of document.querySelectorAll('[role="navigation"]')) {
      if (!nav.closest('[role="banner"]')) return true;
    }
    return false;
  }

  function extractUnreadCount() {
    const titleCount = parseTitleUnreadCount(document.title);
    if (titleCount !== null) return titleCount;

    const sectionCount = extractSectionNavUnreadCount();
    if (sectionCount > 0) return sectionCount;

    const rowCount = extractThreadRowUnreadCount();
    if (rowCount > 0) return rowCount;

    if (hasMessagesNavigation()) return 0;

    const hasTitle = typeof document.title === "string" && document.title.trim().length > 0;
    if (document.readyState !== "loading" && hasTitle) return 0;

    return null;
  }

  function startUnreadObserver() {
    let unreadTimer = null;
    let unreadDebounceStart = 0;
    let lastReportedUnread = null;
    let headObserved = false;
    let bodyObserved = false;
    let bootstrapObserver = null;

    function reportUnreadCount() {
      if (!chrome.runtime?.id) return;
      const pathname = window.location.pathname || "/";
      if (!MESSAGES_PATH_RE.test(pathname) || AUTH_PATH_RE.test(pathname)) return;

      const count = extractUnreadCount();
      if (count === null || count === lastReportedUnread) return;
      lastReportedUnread = count;

      try {
        chrome.runtime.sendMessage({ type: "unreadCount", count }).catch(() => {});
      } catch {
        // Ignore invalidated extension context.
      }
    }

    function scheduleUnreadCheck() {
      const now = Date.now();
      if (!unreadDebounceStart) {
        unreadDebounceStart = now;
      }
      const elapsed = now - unreadDebounceStart;
      if (unreadTimer) {
        if (elapsed >= UNREAD_MAX_WAIT_MS) return;
        clearTimeout(unreadTimer);
      }
      const delay = Math.max(0, Math.min(UNREAD_DEBOUNCE_MS, UNREAD_MAX_WAIT_MS - elapsed));
      unreadTimer = setTimeout(() => {
        unreadTimer = null;
        unreadDebounceStart = 0;
        reportUnreadCount();
      }, delay);
    }

    function attachDomObservers() {
      if (!headObserved && document.head) {
        headObserved = true;
        const headObserver = new MutationObserver(scheduleUnreadCheck);
        headObserver.observe(document.head, {
          childList: true,
          subtree: true,
          characterData: true
        });
      }

      if (!bodyObserved && document.body) {
        bodyObserved = true;
        const bodyObserver = new MutationObserver(scheduleUnreadCheck);
        bodyObserver.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["aria-label"]
        });
      }

      if (headObserved && bodyObserved && bootstrapObserver) {
        bootstrapObserver.disconnect();
        bootstrapObserver = null;
      }
    }

    attachDomObservers();
    if ((!headObserved || !bodyObserved) && document.documentElement) {
      bootstrapObserver = new MutationObserver(() => {
        attachDomObservers();
        scheduleUnreadCheck();
      });
      bootstrapObserver.observe(document.documentElement, {
        childList: true,
        subtree: true,
        characterData: true
      });
    }

    window.addEventListener("DOMContentLoaded", () => {
      attachDomObservers();
      scheduleUnreadCheck();
    });
    window.addEventListener("load", () => {
      attachDomObservers();
      scheduleUnreadCheck();
    });
    window.addEventListener("popstate", scheduleUnreadCheck);
    window.addEventListener("focus", scheduleUnreadCheck);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        scheduleUnreadCheck();
      }
    });

    scheduleUnreadCheck();
  }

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

  if (
    (isInsideOurSidePanel || window.self === window.top) &&
    MESSAGES_PATH_RE.test(window.location.pathname || "/")
  ) {
    startUnreadObserver();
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
