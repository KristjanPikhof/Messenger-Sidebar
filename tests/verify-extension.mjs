import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXT_DIR = path.resolve(__dirname, "..");

const BROWSER_CANDIDATES = [
  process.env.TEST_BROWSER_BIN,
  "/Applications/Helium.app/Contents/MacOS/Helium",
  "/Applications/Chromium.app/Contents/MacOS/Chromium"
].filter(Boolean);

function findBrowser() {
  for (const bin of BROWSER_CANDIDATES) {
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error(`No testable Chromium binary found. Checked: ${BROWSER_CANDIDATES.join(", ")}`);
}

async function waitFor(fn, { timeoutMs = 10000, intervalMs = 150, label = "condition" } = {}) {
  const start = Date.now();
  let lastErr = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ""}`);
}

class CDPClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = [];
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", reject, { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners) fn(msg);
      }
    });
  }

  async send(method, params = {}) {
    await this.ready;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  onEvent(fn) {
    this.listeners.push(fn);
  }

  async evaluate(expression, awaitPromise = false) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise,
      returnByValue: true
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result?.value;
  }

  close() {
    this.ws.close();
  }
}

function verifyStaticFiles() {
  const manifestPath = path.join(EXT_DIR, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.side_panel, undefined, "New tabs must not inherit a global panel");
  assert.ok(
    Array.isArray(manifest.permissions) && manifest.permissions.includes("contextMenus"),
    "manifest.json must declare contextMenus permission"
  );
  assert.deepEqual(manifest.commands?._execute_action?.suggested_key, {
    default: "Alt+Shift+M",
    mac: "Alt+Shift+M"
  });
  const allDeclaredPermissions = [
    ...(manifest.permissions || []),
    ...(manifest.optional_permissions || [])
  ];
  assert.ok(
    !allDeclaredPermissions.includes("alarms"),
    "manifest.json must NOT declare alarms permission (NO-GO per unread-background-spike)"
  );
  assert.ok(
    !allDeclaredPermissions.includes("offscreen"),
    "manifest.json must NOT declare offscreen permission (NO-GO per unread-background-spike)"
  );

  const requiredFiles = [
    manifest.background.service_worker,
    "sidepanel.html",
    ...Object.values(manifest.icons),
    ...Object.values(manifest.action.default_icon),
    ...manifest.content_scripts.flatMap((cs) => [...(cs.js || []), ...(cs.css || [])])
  ];

  for (const rel of requiredFiles) {
    const abs = path.join(EXT_DIR, rel);
    assert.ok(fs.existsSync(abs), `Missing file referenced in manifest: ${rel}`);
  }
  console.log(
    "PASS: manifest.json and all referenced assets exist (alarms/offscreen omitted per spike NO-GO)"
  );
}

async function runBrowserChecks() {
  const browserBin = findBrowser();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "fb-msg-ext-test-"));
  const port = 19330 + Math.floor(Math.random() * 500);

  const proc = spawn(
    browserBin,
    [
      `--user-data-dir=${profileDir}`,
      `--load-extension=${EXT_DIR}`,
      `--disable-extensions-except=${EXT_DIR}`,
      `--remote-debugging-port=${port}`,
      "--headless=new",
      "--no-first-run",
      "--no-default-browser-check",
      "about:blank"
    ],
    { stdio: ["ignore", "pipe", "pipe"] }
  );

  const listTargets = async () => {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`);
    if (!r.ok) return null;
    return r.json();
  };

  try {
    const swTarget = await waitFor(
      async () => {
        const targets = await listTargets();
        return targets?.find((t) => t.type === "service_worker" && t.url.endsWith("/background.js"));
      },
      { label: "extension service worker" }
    );

    const extId = new URL(swTarget.url).host;
    console.log(`PASS: Extension service worker loaded (${extId})`);

    const sw = new CDPClient(swTarget.webSocketDebuggerUrl);
    const swErrors = [];
    sw.onEvent((msg) => {
      if (msg.method === "Runtime.exceptionThrown") {
        swErrors.push(
          msg.params.exceptionDetails?.exception?.description ||
            msg.params.exceptionDetails?.text ||
            "Unknown service worker exception"
        );
      }
    });
    await sw.send("Runtime.enable");

    const manifestCmds = await sw.evaluate(
      `chrome.runtime.getManifest().commands?._execute_action?.suggested_key || null`
    );
    assert.deepEqual(manifestCmds, {
      default: "Alt+Shift+M",
      mac: "Alt+Shift+M"
    });
    const registeredCommands = await sw.evaluate("chrome.commands.getAll()", true);
    const executeActionCmd = registeredCommands.find((c) => c.name === "_execute_action");
    assert.ok(executeActionCmd, "Expected _execute_action command to be registered in Chromium");
    console.log(
      `PASS: _execute_action command registered (default/mac: Alt+Shift+M, shortcut: "${executeActionCmd.shortcut}")`
    );

    const rules = await waitFor(
      async () => {
        const current = await sw.evaluate("chrome.declarativeNetRequest.getSessionRules()", true);
        return Array.isArray(current) && current.length === 3 ? current : null;
      },
      { label: "DNR session rules" }
    );
    assert.deepEqual(
      rules.map((r) => r.id).sort(),
      [1, 2, 3]
    );
    console.log("PASS: 3 scoped DNR session rules registered");

    const targets = await listTargets();
    const pageTarget = targets.find((t) => t.type === "page");
    assert.ok(pageTarget, "Initial page target missing");

    const page = new CDPClient(pageTarget.webSocketDebuggerUrl);
    const frameDocResponses = [];
    const sentTestCookies = [];
    page.onEvent((msg) => {
      if (
        msg.method === "Network.responseReceived" &&
        msg.params.type === "Document" &&
        msg.params.response.url.includes("facebook.com")
      ) {
        frameDocResponses.push({
          url: msg.params.response.url,
          status: msg.params.response.status,
          xfo: msg.params.response.headers["x-frame-options"] || null,
          hasCsp: Boolean(msg.params.response.headers["content-security-policy"])
        });
      }
      if (msg.method === "Network.requestWillBeSentExtraInfo") {
        const matched = (msg.params.associatedCookies || []).filter(
          (c) => c.cookie.name === "c_user" || c.cookie.name === "xs"
        );
        if (matched.length > 0) {
          sentTestCookies.push(
            matched.map((c) => ({ name: c.cookie.name, blockedReasons: c.blockedReasons }))
          );
        }
      }
    });

    await page.send("Network.enable");
    await page.send("Page.enable");
    await page.send("Page.navigate", { url: `chrome-extension://${extId}/sidepanel.html` });

    // 1. Logged-out initial state (no duplicate header bar)
    const initialState = await waitFor(
      () =>
        page.evaluate(`(() => {
          const lo = document.getElementById("logged-out-view");
          const fv = document.getElementById("frame-view");
          const qc = document.getElementById("quick-controls");
          if (!lo || !fv || !qc || (lo.hidden && fv.hidden)) return null;
          return {
            loggedOutVisible: !lo.hidden,
            frameVisible: !fv.hidden,
            controlsVisible: !qc.hidden,
            hasDuplicateToolbar: Boolean(document.querySelector(".toolbar"))
          };
        })()`),
      { label: "initial logged-out state" }
    );
    assert.deepEqual(initialState, {
      loggedOutVisible: true,
      frameVisible: false,
      controlsVisible: false,
      hasDuplicateToolbar: false
    });
    console.log("PASS: Logged-out state renders cleanly with no duplicate header bar");

    // 2. Simulate signing in via cookies -> auto-switches to iframe, sends cookies unblocked,
    // and cleanly returns to sign-in view once Facebook expires the synthetic cookies.
    await sw.evaluate(
      `Promise.all([
        chrome.cookies.set({ url: "https://www.facebook.com", name: "c_user", value: "100000000000001", domain: ".facebook.com", path: "/", secure: true, sameSite: "no_restriction" }),
        chrome.cookies.set({ url: "https://www.facebook.com", name: "xs", value: "synthetic_test_token", domain: ".facebook.com", path: "/", secure: true, httpOnly: true, sameSite: "no_restriction" })
      ])`,
      true
    );

    await waitFor(() => sentTestCookies.length > 0, {
      label: "session cookies sent on iframe request"
    });
    assert.ok(
      sentTestCookies.some((batch) =>
        batch.every((c) => Array.isArray(c.blockedReasons) && c.blockedReasons.length === 0)
      ),
      `Session cookies were blocked in iframe: ${JSON.stringify(sentTestCookies)}`
    );
    console.log("PASS: Session cookies auto-switch to iframe and transmit unblocked");

    const returnedLoggedOut = await waitFor(
      () =>
        page.evaluate(
          `!document.getElementById("logged-out-view").hidden && document.getElementById("frame-view").hidden`
        ),
      { label: "auto-return to sign-in view when Facebook expires invalid cookies" }
    );
    assert.equal(returnedLoggedOut, true);
    console.log("PASS: Expired/cleared session cookies automatically return to sign-in view");

    // 3. Verify iframe framing rules against real https://www.facebook.com/messages/t/
    frameDocResponses.length = 0;
    await page.evaluate(`(() => {
      document.getElementById("logged-out-view").hidden = true;
      document.getElementById("frame-view").hidden = false;
      document.getElementById("messages-frame").src = "https://www.facebook.com/messages/t/";
    })()`);

    const fbIframeTarget = await waitFor(
      async () => {
        const currentTargets = await listTargets();
        return currentTargets?.find(
          (t) => t.type === "iframe" && t.url.includes("facebook.com")
        );
      },
      { timeoutMs: 12000, label: "Facebook iframe target" }
    );
    const fbFrame = new CDPClient(fbIframeTarget.webSocketDebuggerUrl);

    const frameAttrs = await waitFor(
      () =>
        fbFrame.evaluate(`(() => {
          const ds = document.documentElement.dataset;
          if (ds.fbSidepanel !== "1") return null;
          return {
            fbSidepanel: ds.fbSidepanel,
            fbCompact: ds.fbCompact,
            ancestor: location.ancestorOrigins?.[0],
            pathname: location.pathname
          };
        })()`),
      { label: "content-sidepanel.js activation inside iframe" }
    );
    assert.equal(frameAttrs.fbSidepanel, "1");
    assert.equal(frameAttrs.fbCompact, "1");
    assert.equal(frameAttrs.ancestor, `chrome-extension://${extId}`);
    assert.ok(
      frameDocResponses.some((r) => r.status === 200 && r.xfo === null && r.hasCsp === false),
      `Expected clean HTTP 200 with framing headers stripped, got: ${JSON.stringify(frameDocResponses)}`
    );
    assert.ok(
      !frameDocResponses.some((r) => r.status === 400),
      `Unexpected HTTP 400 from Facebook: ${JSON.stringify(frameDocResponses)}`
    );
    console.log(
      `PASS: Facebook iframe loaded HTTP 200 with Sec-Fetch rewrite & stripped headers (${frameAttrs.pathname})`
    );

    // 4. Verify login redirect inside iframe triggers the non-intrusive sign-in banner
    const bannerVisible = await waitFor(
      () => page.evaluate(`!document.getElementById("auth-banner").hidden`),
      { label: "auth notice banner on login redirect" }
    );
    assert.equal(bannerVisible, true);
    console.log("PASS: Login/checkpoint redirect inside iframe triggers sign-in banner");

    // 5. Verify live compact mode toggle propagates into iframe without reload
    await page.evaluate(`document.getElementById("btn-compact").click()`);
    const compactOff = await waitFor(
      () => fbFrame.evaluate(`document.documentElement.dataset.fbCompact === "0"`),
      { label: "compact mode toggle off" }
    );
    assert.equal(compactOff, true);
    await page.evaluate(`document.getElementById("btn-compact").click()`);
    const compactOn = await waitFor(
      () => fbFrame.evaluate(`document.documentElement.dataset.fbCompact === "1"`),
      { label: "compact mode toggle back on" }
    );
    assert.equal(compactOn, true);
    console.log("PASS: Compact mobile view toggles live inside iframe");

    // 5b. Verify 56px bottom-gap shell fix stretches outer nav to 100vh without touching inner chat scroll area
    await waitFor(() => fbFrame.evaluate(`Boolean(document.body)`), {
      label: "iframe document.body ready"
    });
    const layoutFix = await fbFrame.evaluate(`(() => {
      const shell = document.createElement("div");
      shell.setAttribute("role", "navigation");
      shell.style.cssText = "position:fixed;left:0;top:56px;width:360px;height:calc(100vh - 56px);";
      const innerChat = document.createElement("div");
      innerChat.style.cssText = "position:fixed;left:0;top:56px;width:360px;height:calc(100vh - 56px);";
      const holder = document.createElement("div");
      holder.appendChild(innerChat);
      shell.appendChild(holder);
      document.body.appendChild(shell);
      return new Promise((resolve) => {
        setTimeout(() => {
          const r = shell.getBoundingClientRect();
          const result = {
            vh: window.innerHeight,
            shellTop: Math.round(r.top),
            shellBottom: Math.round(r.bottom),
            shellMarkedFull: shell.dataset.fbSpFullheight === "1",
            shellMarkedTop0: shell.dataset.fbSpTop0 === "1",
            innerMarkedFull: innerChat.dataset.fbSpFullheight === "1",
            innerMarkedTop0: innerChat.dataset.fbSpTop0 === "1"
          };
          shell.remove();
          resolve(result);
        }, 160);
      });
    })()`, true);
    assert.equal(layoutFix.shellTop, 0, `Expected shellTop 0, got ${JSON.stringify(layoutFix)}`);
    assert.ok(
      Math.abs(layoutFix.shellBottom - layoutFix.vh) <= 2,
      `Expected shellBottom to fill viewport (${layoutFix.vh}), got ${JSON.stringify(layoutFix)}`
    );
    assert.equal(layoutFix.shellMarkedFull, true);
    assert.equal(layoutFix.shellMarkedTop0, true);
    assert.equal(layoutFix.innerMarkedFull, false);
    assert.equal(layoutFix.innerMarkedTop0, false);
    console.log("PASS: 56px top offset and bottom gap collapse cleanly to full viewport height");

    // 5b-2. Verify desktop-bar mode (compact OFF) keeps the bottom composer visible for:
    // - 0px [role="banner"] wrapper around a position:fixed 56px child
    // - top:0 shell clipped at calc(100vh - 56px) (leaving a 56px dark gap at the bottom)
    // - top:56px overflowing 100vh shell and top:56px calc(100vh - 112px) clipped shell
    await page.evaluate(`document.getElementById("btn-compact").click()`);
    await waitFor(
      () => fbFrame.evaluate(`document.documentElement.dataset.fbCompact === "0"`),
      { label: "compact OFF before desktop-bar layout check" }
    );
    const desktopBarFix = await fbFrame.evaluate(`(() => {
      const banner = document.createElement("div");
      banner.setAttribute("role", "banner");
      banner.style.cssText = "height:0px;";
      const fixedBar = document.createElement("div");
      fixedBar.style.cssText = "position:fixed;left:0;top:0;width:360px;height:56px;";
      banner.appendChild(fixedBar);

      const top0ShortShell = document.createElement("div");
      top0ShortShell.setAttribute("role", "main");
      top0ShortShell.style.cssText =
        "position:fixed;left:0;top:0;width:360px;height:calc(100vh - 56px);";

      const overflowShell = document.createElement("div");
      overflowShell.setAttribute("role", "main");
      overflowShell.style.cssText =
        "position:fixed;left:0;top:56px;width:360px;height:100vh;display:flex;flex-direction:column;";
      const messages = document.createElement("div");
      messages.style.cssText = "flex:1;";
      const composer = document.createElement("div");
      composer.style.cssText = "height:52px;";
      overflowShell.append(messages, composer);

      const clippedShell = document.createElement("div");
      clippedShell.setAttribute("role", "navigation");
      clippedShell.style.cssText =
        "position:fixed;left:0;top:56px;width:360px;height:calc(100vh - 112px);";

      document.body.append(banner, top0ShortShell, overflowShell, clippedShell);
      return new Promise((resolve) => {
        setTimeout(() => {
          const t0Rect = top0ShortShell.getBoundingClientRect();
          const ovRect = overflowShell.getBoundingClientRect();
          const compRect = composer.getBoundingClientRect();
          const clipRect = clippedShell.getBoundingClientRect();
          const result = {
            vh: window.innerHeight,
            t0Bottom: Math.round(t0Rect.bottom),
            t0MarkedFull: top0ShortShell.dataset.fbSpFullheight === "1",
            ovBottom: Math.round(ovRect.bottom),
            compBottom: Math.round(compRect.bottom),
            clipBottom: Math.round(clipRect.bottom),
            ovMarked: overflowShell.dataset.fbSpBelowBanner === "1",
            clipMarked: clippedShell.dataset.fbSpBelowBanner === "1"
          };
          banner.remove();
          top0ShortShell.remove();
          overflowShell.remove();
          clippedShell.remove();
          resolve(result);
        }, 160);
      });
    })()`, true);
    assert.ok(
      Math.abs(desktopBarFix.t0Bottom - desktopBarFix.vh) <= 2,
      `Expected top:0 short desktop-bar shell to reach viewport bottom (${desktopBarFix.vh}), got ${JSON.stringify(desktopBarFix)}`
    );
    assert.equal(desktopBarFix.t0MarkedFull, true);
    assert.ok(
      Math.abs(desktopBarFix.ovBottom - desktopBarFix.vh) <= 2,
      `Expected overflowing desktop-bar shell to fit viewport (${desktopBarFix.vh}), got ${JSON.stringify(desktopBarFix)}`
    );
    assert.ok(
      desktopBarFix.compBottom <= desktopBarFix.vh + 2,
      `Expected composer to stay inside viewport (${desktopBarFix.vh}), got ${JSON.stringify(desktopBarFix)}`
    );
    assert.ok(
      Math.abs(desktopBarFix.clipBottom - desktopBarFix.vh) <= 2,
      `Expected clipped desktop-bar shell to reach bottom (${desktopBarFix.vh}), got ${JSON.stringify(desktopBarFix)}`
    );
    assert.equal(desktopBarFix.ovMarked, true);
    assert.equal(desktopBarFix.clipMarked, true);

    await page.evaluate(`document.getElementById("btn-compact").click()`);
    await waitFor(
      () => fbFrame.evaluate(`document.documentElement.dataset.fbCompact === "1"`),
      { label: "compact restored back ON" }
    );
    console.log("PASS: Desktop-bar mode (compact OFF) keeps chat shell and typing box fitted below 56px banner");

    // 5c. Verify last active thread URL is saved and returned on reopen
    await page.evaluate(
      `chrome.runtime.sendMessage({ type: "frameMessagesReady", pathname: "/messages/t/123456789" })`,
      true
    );
    const savedReady = await waitFor(
      async () => {
        const res = await page.evaluate(`chrome.runtime.sendMessage({ type: "ensureReady" })`, true);
        return res?.lastMessagesUrl === "https://www.facebook.com/messages/t/123456789" ? res : null;
      },
      { label: "saved lastMessagesUrl" }
    );
    assert.equal(savedReady.lastMessagesUrl, "https://www.facebook.com/messages/t/123456789");
    console.log("PASS: Last open conversation URL persists for fast side panel reopen");

    // 6. Verify a regular Facebook tab is NOT modified by content-sidepanel.js
    await sw.evaluate(`chrome.tabs.create({ url: "https://www.facebook.com/login.php" })`, true);
    const regularTabTarget = await waitFor(
      async () => {
        const currentTargets = await listTargets();
        return currentTargets?.find(
          (t) => t.type === "page" && t.url.includes("facebook.com/login")
        );
      },
      { timeoutMs: 10000, label: "regular Facebook tab" }
    );
    const regularTab = new CDPClient(regularTabTarget.webSocketDebuggerUrl);
    await new Promise((r) => setTimeout(r, 800));
    const regularTabFlag = await regularTab.evaluate(
      `document.documentElement.dataset.fbSidepanel || null`
    );
    assert.equal(regularTabFlag, null, "Regular Facebook tab should NOT have data-fb-sidepanel");
    regularTab.close();
    console.log("PASS: Regular Facebook tabs stay completely untouched");

    // 7. Verify popout window fallback opens a ~420px compact popup with sidepanel CSS active
    const popoutWinId = await page.evaluate(
      `chrome.runtime.sendMessage({ type: "openPopout" }).then(r => r.windowId)`,
      true
    );
    assert.equal(typeof popoutWinId, "number");
    const popoutWin = await sw.evaluate(`chrome.windows.get(${popoutWinId})`, true);
    assert.equal(popoutWin.type, "popup");
    assert.ok(popoutWin.width <= 460, `Expected mobile-width popup, got ${popoutWin.width}`);

    const popoutTarget = await waitFor(
      async () => {
        const currentTargets = await listTargets();
        const pages = currentTargets?.filter(
          (t) => t.type === "page" && t.url.includes("facebook.com") && t.id !== regularTabTarget.id
        );
        return pages?.[0] || null;
      },
      { timeoutMs: 10000, label: "popout window page" }
    );
    const popoutClient = new CDPClient(popoutTarget.webSocketDebuggerUrl);
    const popoutFlag = await waitFor(
      () => popoutClient.evaluate(`document.documentElement.dataset.fbSidepanel === "1"`),
      { label: "popout window compact CSS activation" }
    );
    assert.equal(popoutFlag, true);
    popoutClient.close();
    console.log(
      `PASS: Compact popout window (${popoutWin.width}x${popoutWin.height}) opens with compact CSS`
    );

    // 8. Verify action context menus exist, openMode persists in chrome.storage.local,
    // and chrome.sidePanel.getPanelBehavior() toggles between true and false.
    const menuItemsExist = await waitFor(
      () =>
        sw.evaluate(
          `Promise.all([
            new Promise((resolve) => chrome.contextMenus.update("open-mode-sidepanel", {}, () => resolve(!chrome.runtime.lastError))),
            new Promise((resolve) => chrome.contextMenus.update("open-mode-popout", {}, () => resolve(!chrome.runtime.lastError)))
          ]).then(([a, b]) => a && b)`,
          true
        ),
      { label: "action context menu radio items" }
    );
    assert.equal(menuItemsExist, true);

    const initialBehavior = await waitFor(
      async () => {
        const b = await sw.evaluate("chrome.sidePanel.getPanelBehavior()", true);
        return b?.openPanelOnActionClick === true ? b : null;
      },
      { label: "default sidePanel openPanelOnActionClick === true" }
    );
    assert.equal(initialBehavior.openPanelOnActionClick, true);
    const initialMode = await page.evaluate(
      `chrome.runtime.sendMessage({ type: "getOpenMode" })`,
      true
    );
    assert.equal(initialMode.openMode, "sidepanel");

    // Simulate the toolbar gesture from the extension test tab.
    const { result } = await page.send("Runtime.evaluate", {
      expression: 'chrome.runtime.sendMessage({ type: "invokeAction" })',
      userGesture: true,
      awaitPromise: true,
      returnByValue: true
    });
    const opened = result.value;
    assert.equal(opened.action, "sidepanel");
    const optionsFor = (tabId) => sw.evaluate(`chrome.sidePanel.getOptions({ tabId: ${tabId} })`, true);
    assert.deepEqual(await optionsFor(opened.tabId), {
      tabId: opened.tabId, path: "sidepanel.html", enabled: true
    });
    const nextTab = await sw.evaluate('chrome.tabs.create({ url: "about:blank" })', true);
    assert.equal((await optionsFor(nextTab.id)).path, undefined);
    await sw.evaluate(`chrome.tabs.remove(${nextTab.id})`, true);
    await sw.evaluate(`chrome.sidePanel.close({ tabId: ${opened.tabId} })`, true);
    console.log("PASS: Messenger is enabled only on the tab that requested it");

    // Switch to Persistent Popout mode
    const switchedPopout = await page.evaluate(
      `chrome.runtime.sendMessage({ type: "setOpenMode", openMode: "popout" })`,
      true
    );
    assert.equal(switchedPopout.ok, true);
    assert.equal(switchedPopout.openMode, "popout");

    const storedPopout = await sw.evaluate(`chrome.storage.local.get("openMode")`, true);
    assert.equal(storedPopout.openMode, "popout");
    const popoutBehavior = await sw.evaluate("chrome.sidePanel.getPanelBehavior()", true);
    assert.equal(popoutBehavior.openPanelOnActionClick, false);

    // Switch back to Side Panel mode
    const switchedSidePanel = await page.evaluate(
      `chrome.runtime.sendMessage({ type: "setOpenMode", openMode: "sidepanel" })`,
      true
    );
    assert.equal(switchedSidePanel.ok, true);
    assert.equal(switchedSidePanel.openMode, "sidepanel");

    const storedSidePanel = await sw.evaluate(`chrome.storage.local.get("openMode")`, true);
    assert.equal(storedSidePanel.openMode, "sidepanel");
    const sidePanelBehavior = await sw.evaluate("chrome.sidePanel.getPanelBehavior()", true);
    assert.equal(sidePanelBehavior.openPanelOnActionClick, true);

    // Verify external storage change also syncs panel behavior cleanly
    await sw.evaluate(`chrome.storage.local.set({ openMode: "popout" })`, true);
    const syncedPopoutBehavior = await waitFor(
      async () => {
        const b = await sw.evaluate("chrome.sidePanel.getPanelBehavior()", true);
        return b?.openPanelOnActionClick === false ? b : null;
      },
      { label: "storage.onChanged syncing openPanelOnActionClick to false" }
    );
    assert.equal(syncedPopoutBehavior.openPanelOnActionClick, false);
    console.log(
      "PASS: Context menu radio items registered; openMode persists and toggles sidePanel.setPanelBehavior"
    );

    // 9. Verify Persistent Popout mode toggles create -> minimize -> restore/focus with zero reload
    await sw.evaluate(`chrome.windows.remove(${popoutWinId})`, true);
    await waitFor(
      async () => {
        const stored = await sw.evaluate(`chrome.storage.session.get("popoutWindowId")`, true);
        return stored.popoutWindowId === undefined;
      },
      { label: "popoutWindowId cleared after closing previous popout" }
    );

    // Action invocation #1: creates 420px docked popout window
    const invoke1 = await page.evaluate(
      `chrome.runtime.sendMessage({ type: "invokeAction" })`,
      true
    );
    assert.equal(invoke1.ok, true);
    assert.equal(invoke1.action, "created");
    const toggledWinId = invoke1.windowId;
    assert.equal(typeof toggledWinId, "number");

    const winAfterCreate = await waitFor(
      async () => {
        const w = await sw.evaluate(
          `chrome.windows.get(${toggledWinId}, { populate: true })`,
          true
        );
        return w?.focused === true && w?.state === "normal" && w?.tabs?.length === 1 ? w : null;
      },
      { label: "popout window created, normal, and focused" }
    );
    assert.equal(winAfterCreate.type, "popup");
    assert.ok(
      winAfterCreate.width <= 460,
      `Expected ~420px popout width, got ${winAfterCreate.width}`
    );
    const toggledTabId = winAfterCreate.tabs[0].id;
    assert.equal(typeof toggledTabId, "number");

    // Wait for the popout document to finish initial navigation and place an in-memory marker
    const toggledTarget = await waitFor(
      async () => {
        const currentTargets = await listTargets();
        const pages = currentTargets?.filter(
          (t) => t.type === "page" && t.url.includes("facebook.com") && t.id !== regularTabTarget.id
        );
        return pages?.[0] || null;
      },
      { timeoutMs: 10000, label: "toggled popout window page target" }
    );
    const toggledClient = new CDPClient(toggledTarget.webSocketDebuggerUrl);
    await waitFor(
      () =>
        toggledClient.evaluate(
          `document.readyState === "complete" && document.documentElement.dataset.fbSidepanel === "1"`
        ),
      { timeoutMs: 10000, label: "toggled popout page load and compact activation" }
    );
    await toggledClient.evaluate(`window.__fbMsgPersistMarker = "alive-no-reload"`);

    // Action invocation #2: while focused -> minimizes without closing/reloading
    const invoke2 = await page.evaluate(
      `chrome.runtime.sendMessage({ type: "invokeAction" })`,
      true
    );
    assert.equal(invoke2.ok, true);
    assert.equal(invoke2.action, "minimized");
    assert.equal(invoke2.windowId, toggledWinId);

    const winAfterMinimize = await waitFor(
      async () => {
        const w = await sw.evaluate(
          `chrome.windows.get(${toggledWinId}, { populate: true })`,
          true
        );
        return w?.state === "minimized" && w?.focused === false ? w : null;
      },
      { label: "popout window minimized state" }
    );
    assert.equal(winAfterMinimize.id, toggledWinId);
    assert.equal(winAfterMinimize.state, "minimized");
    assert.equal(winAfterMinimize.focused, false);
    assert.equal(winAfterMinimize.tabs[0].id, toggledTabId);

    // Action invocation #3: while minimized -> restores to normal & focused with zero reload
    const invoke3 = await page.evaluate(
      `chrome.runtime.sendMessage({ type: "invokeAction" })`,
      true
    );
    assert.equal(invoke3.ok, true);
    assert.equal(invoke3.action, "restored");
    assert.equal(invoke3.windowId, toggledWinId);

    const winAfterRestore = await waitFor(
      async () => {
        const w = await sw.evaluate(
          `chrome.windows.get(${toggledWinId}, { populate: true })`,
          true
        );
        return w?.state === "normal" && w?.focused === true ? w : null;
      },
      { label: "popout window restored normal & focused state" }
    );
    assert.equal(winAfterRestore.id, toggledWinId);
    assert.equal(winAfterRestore.state, "normal");
    assert.equal(winAfterRestore.focused, true);
    assert.equal(winAfterRestore.tabs[0].id, toggledTabId);

    const persistMarker = await toggledClient.evaluate(`window.__fbMsgPersistMarker || null`);
    assert.equal(
      persistMarker,
      "alive-no-reload",
      "Expected popout page in-memory state to survive minimize/restore without reloading"
    );

    toggledClient.close();
    await sw.evaluate(`chrome.windows.remove(${toggledWinId})`, true);
    await page.evaluate(
      `chrome.runtime.sendMessage({ type: "setOpenMode", openMode: "sidepanel" })`,
      true
    );
    console.log(
      "PASS: Persistent Popout toggles create -> minimize -> restore/focus with unchanged window/tab ID and zero reload"
    );

    // 10. Verify unread badge lifecycle (side panel, regular /messages/* tab, popout, logout, no alarms/offscreen)
    fbFrame.close();

    const noPollingApis = await sw.evaluate(
      `typeof chrome.alarms === "undefined" && typeof chrome.offscreen === "undefined"`
    );
    assert.equal(
      noPollingApis,
      true,
      "Expected chrome.alarms and chrome.offscreen APIs to remain unavailable (NO-GO per spike)"
    );

    const getBadgeState = () =>
      sw.evaluate(
        `(async () => {
          const [text, backgroundColor, textColor, session] = await Promise.all([
            chrome.action.getBadgeText({}),
            chrome.action.getBadgeBackgroundColor({}),
            typeof chrome.action.getBadgeTextColor === "function"
              ? chrome.action.getBadgeTextColor({})
              : Promise.resolve(null),
            chrome.storage.session.get("unreadCount")
          ]);
          return {
            text,
            backgroundColor,
            textColor,
            storedCount: session.unreadCount === undefined ? null : session.unreadCount
          };
        })()`,
        true
      );

    const expectedBadgeBg = [228, 30, 63, 255];
    const expectedBadgeTextColor = [255, 255, 255, 255];

    const versionInfo = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json());
    const browserCdp = new CDPClient(versionInfo.webSocketDebuggerUrl);
    const mockHtmlByPath = new Map([
      [
        "/messages/t/badge-sidepanel",
        '<!doctype html><html><head><link rel="icon" href="data:,"><title>(3) Messenger</title></head><body><div role="navigation"></div></body></html>'
      ],
      [
        "/messages/t/badge-regular",
        '<!doctype html><html><head><link rel="icon" href="data:,"><title>(3) Messenger</title></head><body><div role="navigation"></div></body></html>'
      ],
      [
        "/messages/t/badge-empty",
        '<!doctype html><html><head><link rel="icon" href="data:,"></head><body></body></html>'
      ],
      [
        "/messages/t/badge-popout",
        '<!doctype html><html><head><link rel="icon" href="data:,"><title>（5）Messenger</title></head><body><div role="navigation"></div></body></html>'
      ],
      [
        "/home-feed",
        '<!doctype html><html><head><link rel="icon" href="data:,"><title>(9) Facebook</title></head><body><div role="banner"><div role="button" aria-label="Notifications, 7 unread"><span>7</span></div><div role="button" aria-label="Messenger, 2 unread"><span>2</span></div></div></body></html>'
      ]
    ]);

    browserCdp.onEvent((msg) => {
      if (msg.method !== "Fetch.requestPaused") return;
      const { requestId, request } = msg.params;
      let html = null;
      try {
        const parsed = new URL(request.url);
        html = mockHtmlByPath.get(parsed.pathname) || null;
      } catch {
        html = null;
      }
      if (html !== null) {
        void browserCdp
          .send("Fetch.fulfillRequest", {
            requestId,
            responseCode: 200,
            responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
            body: Buffer.from(html, "utf8").toString("base64")
          })
          .catch(() => {});
      } else {
        void browserCdp
          .send("Fetch.fulfillRequest", {
            requestId,
            responseCode: 204,
            responseHeaders: [],
            body: ""
          })
          .catch(() => {});
      }
    });

    await browserCdp.send("Fetch.enable", {
      patterns: [{ urlPattern: "https://www.facebook.com/*" }]
    });

    // Tear down any leftover live facebook.com tabs/iframes from earlier checks so their background
    // network beacons cannot expire our synthetic session cookies during badge E2E checks.
    await page.evaluate(`(() => {
      const frame = document.getElementById("messages-frame");
      if (frame) frame.src = "about:blank";
    })()`);
    await sw.evaluate(
      `chrome.tabs.query({ url: ["https://*.facebook.com/*", "https://*.messenger.com/*"] })
        .then((tabs) => Promise.all(tabs.map((t) => chrome.tabs.remove(t.id).catch(() => {}))))`,
      true
    );
    await waitFor(
      async () => {
        const currentTargets = await listTargets();
        return !currentTargets?.some((t) => t.url.includes("facebook.com"));
      },
      { label: "leftover live facebook.com targets torn down" }
    );

    // Point lastMessagesUrl to our mocked side-panel route and reset the iframe before setting cookies
    // so sidepanel.js's sessionChanged handler loads the controlled route rather than hitting live Facebook.
    await page.evaluate(
      `(() => {
        const frame = document.getElementById("messages-frame");
        if (frame) frame.removeAttribute("src");
        return chrome.runtime.sendMessage({
          type: "frameMessagesReady",
          pathname: "/messages/t/badge-sidepanel"
        });
      })()`,
      true
    );

    await sw.evaluate(
      `Promise.all([
        chrome.cookies.set({ url: "https://www.facebook.com", name: "c_user", value: "100000000000001", domain: ".facebook.com", path: "/", secure: true, sameSite: "no_restriction" }),
        chrome.cookies.set({ url: "https://www.facebook.com", name: "xs", value: "synthetic_badge_token", domain: ".facebook.com", path: "/", secure: true, httpOnly: true, sameSite: "no_restriction" })
      ])`,
      true
    );

    await waitFor(
      async () => {
        const res = await page.evaluate(`chrome.runtime.sendMessage({ type: "getSession" })`, true);
        return res?.loggedIn === true;
      },
      { label: "synthetic Facebook session active for badge tests" }
    );

    // 10a. Live extraction inside the side panel iframe (3 -> 120 -> 0) + runtime message checks
    const spBadgeTarget = await waitFor(
      async () => {
        const currentTargets = await listTargets();
        return currentTargets?.find(
          (t) => t.type === "iframe" && t.url.includes("/messages/t/badge-sidepanel")
        );
      },
      { timeoutMs: 10000, label: "side panel badge iframe target" }
    );
    const spBadgeFrame = new CDPClient(spBadgeTarget.webSocketDebuggerUrl);
    await waitFor(
      () => spBadgeFrame.evaluate(`document.documentElement.dataset.fbSidepanel === "1"`),
      { label: "side panel badge iframe activation" }
    );

    const spBadge3 = await waitFor(
      async () => {
        const s = await getBadgeState();
        return s.text === "3" ? s : null;
      },
      { label: 'side panel iframe badge "3"' }
    );
    assert.deepEqual(spBadge3.backgroundColor, expectedBadgeBg);
    if (spBadge3.textColor !== null) {
      assert.deepEqual(spBadge3.textColor, expectedBadgeTextColor);
    }
    assert.equal(spBadge3.storedCount, 3);

    await spBadgeFrame.evaluate(`document.title = "(120) Messenger"`);
    const spBadge99Plus = await waitFor(
      async () => {
        const s = await getBadgeState();
        return s.text === "99+" ? s : null;
      },
      { label: 'side panel iframe badge "99+" from 120' }
    );
    assert.deepEqual(spBadge99Plus.backgroundColor, expectedBadgeBg);
    assert.equal(spBadge99Plus.storedCount, 120);

    await spBadgeFrame.evaluate(`document.title = "Messenger"`);
    const spBadge0 = await waitFor(
      async () => {
        const s = await getBadgeState();
        return s.text === "" && s.storedCount === 0 ? s : null;
      },
      { label: 'side panel iframe badge "" from 0' }
    );
    assert.deepEqual(spBadge0.backgroundColor, expectedBadgeBg);

    // Verify direct runtime messaging & input validation
    const msgRes3 = await page.evaluate(
      `chrome.runtime.sendMessage({ type: "unreadCount", count: 3 })`,
      true
    );
    assert.equal(msgRes3.ok, true);
    assert.equal(msgRes3.text, "3");
    assert.equal((await getBadgeState()).text, "3");

    const msgRes120 = await page.evaluate(
      `chrome.runtime.sendMessage({ type: "unreadCount", count: 120 })`,
      true
    );
    assert.equal(msgRes120.ok, true);
    assert.equal(msgRes120.text, "99+");
    assert.equal((await getBadgeState()).text, "99+");

    const msgInvalidNeg = await page.evaluate(
      `chrome.runtime.sendMessage({ type: "unreadCount", count: -5 })`,
      true
    );
    assert.equal(msgInvalidNeg.ok, false);
    const msgInvalidFloat = await page.evaluate(
      `chrome.runtime.sendMessage({ type: "unreadCount", count: 2.5 })`,
      true
    );
    assert.equal(msgInvalidFloat.ok, false);
    assert.equal((await getBadgeState()).text, "99+");

    const msgRes0 = await page.evaluate(
      `chrome.runtime.sendMessage({ type: "unreadCount", count: 0 })`,
      true
    );
    assert.equal(msgRes0.ok, true);
    assert.equal(msgRes0.text, "");
    assert.equal((await getBadgeState()).text, "");

    spBadgeFrame.close();
    console.log(
      'PASS: Side panel iframe and runtime messaging update badge ("3", "99+", "") with #e41e3f styling'
    );

    // 10b. Live extraction from a regular facebook.com/messages/* tab (with NO sidepanel/compact attributes),
    // including DOM fallbacks (section nav + thread rows), banner/muted/filter-pill exclusions, and hydration guard.
    const regularMsgCreated = await sw.evaluate(
      `chrome.tabs.create({ url: "https://www.facebook.com/messages/t/badge-regular" })`,
      true
    );
    const regularMsgTarget = await waitFor(
      async () => {
        const currentTargets = await listTargets();
        return currentTargets?.find(
          (t) => t.type === "page" && t.url.includes("/messages/t/badge-regular")
        );
      },
      { timeoutMs: 10000, label: "regular /messages/* tab target" }
    );
    const regularMsgClient = new CDPClient(regularMsgTarget.webSocketDebuggerUrl);

    const regBadge3 = await waitFor(
      async () => {
        const s = await getBadgeState();
        return s.text === "3" ? s : null;
      },
      { label: 'regular /messages/* tab badge "3"' }
    );
    assert.deepEqual(regBadge3.backgroundColor, expectedBadgeBg);
    assert.equal(regBadge3.storedCount, 3);

    const regTabAttrs = await regularMsgClient.evaluate(`({
      fbSidepanel: document.documentElement.dataset.fbSidepanel || null,
      fbCompact: document.documentElement.dataset.fbCompact || null
    })`);
    assert.equal(
      regTabAttrs.fbSidepanel,
      null,
      "Regular facebook.com/messages/* tab must NOT receive data-fb-sidepanel"
    );
    assert.equal(
      regTabAttrs.fbCompact,
      null,
      "Regular facebook.com/messages/* tab must NOT receive data-fb-compact"
    );

    // Title cap (>99 -> "99+") from regular /messages/* tab (Messenger-labeled title only)
    await regularMsgClient.evaluate(`document.title = "(120) Messenger"`);
    const regBadge99Plus = await waitFor(
      async () => {
        const s = await getBadgeState();
        return s.text === "99+" ? s : null;
      },
      { label: 'regular /messages/* tab badge "99+" from 120' }
    );
    assert.deepEqual(regBadge99Plus.backgroundColor, expectedBadgeBg);
    assert.equal(regBadge99Plus.storedCount, 120);

    // Regression: "(3) Facebook" title (bell notifications + Messenger) must NOT override
    // the Messenger-only banner button (1) or prevent clearing to 0 when the chat is read.
    await regularMsgClient.evaluate(`(() => {
      document.title = "(3) Facebook";
      document.body.innerHTML = \`
        <div role="banner">
          <div role="button" aria-label="Notifications, 2 unread"><span>2</span></div>
          <div role="button" aria-label="Messenger, 1 unread"><span>1</span></div>
        </div>
        <div role="navigation">
          <div role="grid">
            <div role="row">
              <a href="/messages/t/555">Wife of Mine</a>
              <span aria-label="Mark as read"></span>
            </div>
          </div>
        </div>
      \`;
    })()`);
    const regBellIsolated = await waitFor(
      async () => {
        const s = await getBadgeState();
        return s.text === "1" && s.storedCount === 1 ? s : null;
      },
      { label: 'Messenger-only badge "1" ignoring Facebook bell count in "(3) Facebook"' }
    );
    assert.equal(regBellIsolated.storedCount, 1);

    await regularMsgClient.evaluate(`(() => {
      document.title = "(2) Facebook";
      document.querySelector('[aria-label="Messenger, 1 unread"]').setAttribute("aria-label", "Messenger");
      document.querySelector('[aria-label="Messenger"] span').remove();
      document.querySelector('[aria-label="Mark as read"]').remove();
    })()`);
    await waitFor(
      async () => {
        const s = await getBadgeState();
        return s.text === "" && s.storedCount === 0 ? s : null;
      },
      { label: 'badge clears to "" while "(2) Facebook" bell notifications remain' }
    );

    // Regression: on /messages/t/, [role="banner"] omits the Messenger button and
    // document.title can be "(4) Messenger | Facebook" while Notifications [role="dialog"]
    // has unread rows. Count only real chat rows (even outside [role="navigation"], e.g. narrow layout).
    await regularMsgClient.evaluate(`(() => {
      document.title = "(4) Messenger | Facebook";
      document.body.innerHTML = \`
        <div role="banner">
          <div role="button" aria-label="Menu"></div>
          <div role="button" aria-label="Notifications, 4 unread"><span>4</span></div>
        </div>
        <div role="dialog" aria-label="Notifications">
          <div role="grid">
            <div role="row">
              <a href="/story/123">Ellen posted a story</a>
              <span aria-label="Unread"></span>
            </div>
            <div role="row">
              <a href="/messages/t/999">Dialog false positive guard</a>
              <span aria-label="Unread message"></span>
            </div>
          </div>
        </div>
        <div role="main">
          <div role="grid" aria-label="Chats">
            <div role="row">
              <a href="/messages/t/555">Wife of Mine</a>
              <span>Unread message:</span>
            </div>
            <div role="row">
              <a href="/messages/t/556">Indrek Poolak</a>
            </div>
          </div>
        </div>
      \`;
    })()`);
    const narrowRowCount = await waitFor(
      async () => {
        const s = await getBadgeState();
        return s.text === "1" && s.storedCount === 1 ? s : null;
      },
      { label: 'narrow /messages/t/ counts only 1 chat row and ignores "(4) Messenger | Facebook" and Notifications dialog' }
    );
    assert.equal(narrowRowCount.storedCount, 1);

    // Reading that chat clears badge to "" even though "(4) Messenger | Facebook" and Notifications dialog remain
    await regularMsgClient.evaluate(`(() => {
      document.querySelector('[role="main"] span').remove();
    })()`);
    await waitFor(
      async () => {
        const s = await getBadgeState();
        return s.text === "" && s.storedCount === 0 ? s : null;
      },
      { label: 'badge clears to "" despite "(4) Messenger | Facebook" title and Notifications dialog' }
    );

    // Fallback 1: section nav links inside [role="navigation"] while ignoring [role="banner"]
    await regularMsgClient.evaluate(`(() => {
      document.title = "Alice sent you a message";
      document.body.innerHTML = \`
        <div role="banner">
          <div role="navigation">
            <a href="/messages/t/" aria-label="Chats, 77 unread">Banner Chats</a>
          </div>
          <div aria-label="Notifications, 88 unread">Bell</div>
        </div>
        <div role="navigation">
          <a href="/messages/t/" aria-label="Chats, 4 unread">Chats</a>
          <a href="/messages/requests/" aria-label="Message requests, 2 unread">Requests</a>
          <a href="/messages/t/99999" aria-label="Agent 47">Contact With Number</a>
        </div>
      \`;
    })()`);
    const regSectionBadge = await waitFor(
      async () => {
        const s = await getBadgeState();
        return s.text === "6" ? s : null;
      },
      { label: 'regular tab section-nav fallback badge "6"' }
    );
    assert.equal(regSectionBadge.storedCount, 6);

    // Fallback 2: visible unread thread rows (dedup nested row/mwthreadlist-item, ignore muted, filter pill, Mark as unread)
    await regularMsgClient.evaluate(`(() => {
      document.body.innerHTML = \`
        <div role="navigation">
          <a href="/messages/t/" aria-label="Chats">Chats</a>
          <div role="grid">
            <div role="row">
              <div data-testid="mwthreadlist-item">
                <a href="/messages/t/101">Alice</a>
                <span aria-label="Mark as read"></span>
              </div>
            </div>
            <div role="row">
              <a href="/messages/e2ee/t/102">Bob</a>
              <span aria-label="1 unread message"></span>
            </div>
            <div role="row">
              <a href="/messages/t/103">Muted Group</a>
              <span aria-label="Unread message"></span>
              <span aria-label="Muted"></span>
            </div>
            <div role="row">
              <a href="/messages/t/104">Read Thread</a>
              <span aria-label="Mark as unread"></span>
            </div>
            <div role="row">
              <button aria-label="Unread">Unread</button>
            </div>
          </div>
        </div>
      \`;
    })()`);
    const regRowBadge = await waitFor(
      async () => {
        const s = await getBadgeState();
        return s.text === "2" ? s : null;
      },
      { label: 'regular tab thread-row fallback badge "2"' }
    );
    assert.equal(regRowBadge.storedCount, 2);

    // Clearing unread rows returns badge to ""
    await regularMsgClient.evaluate(`(() => {
      document.title = "Messenger";
      for (const el of document.querySelectorAll('[aria-label="Mark as read"], [aria-label="1 unread message"]')) {
        el.remove();
      }
    })()`);
    await waitFor(
      async () => {
        const s = await getBadgeState();
        return s.text === "" && s.storedCount === 0 ? s : null;
      },
      { label: 'regular tab cleared badge ""' }
    );

    regularMsgClient.close();
    await sw.evaluate(`chrome.tabs.remove(${regularMsgCreated.id})`, true);

    // Hydration guard: an empty unhydrated /messages/* document must not flash 0 over an active badge
    await page.evaluate(`chrome.runtime.sendMessage({ type: "unreadCount", count: 3 })`, true);
    assert.equal((await getBadgeState()).text, "3");

    const emptyMsgCreated = await sw.evaluate(
      `chrome.tabs.create({ url: "https://www.facebook.com/messages/t/badge-empty" })`,
      true
    );
    const emptyMsgTarget = await waitFor(
      async () => {
        const currentTargets = await listTargets();
        return currentTargets?.find(
          (t) => t.type === "page" && t.url.includes("/messages/t/badge-empty")
        );
      },
      { timeoutMs: 10000, label: "empty /messages/* tab target for hydration guard" }
    );
    const emptyMsgClient = new CDPClient(emptyMsgTarget.webSocketDebuggerUrl);
    await new Promise((r) => setTimeout(r, 400));
    const badgeWhileEmpty = await getBadgeState();
    assert.equal(
      badgeWhileEmpty.text,
      "3",
      "Unhydrated empty /messages/* document must NOT flash badge to 0"
    );
    assert.equal(
      await emptyMsgClient.evaluate(`document.documentElement.dataset.fbSidepanel || null`),
      null
    );

    await emptyMsgClient.evaluate(`document.title = "Messenger"`);
    await waitFor(
      async () => {
        const s = await getBadgeState();
        return s.text === "" && s.storedCount === 0 ? s : null;
      },
      { label: 'hydration guard emits 0 once title hydrates to "Messenger"' }
    );
    emptyMsgClient.close();
    await sw.evaluate(`chrome.tabs.remove(${emptyMsgCreated.id})`, true);
    console.log(
      "PASS: Regular /messages/* tab reports Messenger-only count (ignoring FB bell alerts) without data-fb-sidepanel"
    );

    // 10b-2. General facebook.com tab outside /messages/* updates Messenger badge live while sidebar is closed
    const fbFeedCreated = await sw.evaluate(
      `chrome.tabs.create({ url: "https://www.facebook.com/home-feed" })`,
      true
    );
    const fbFeedTarget = await waitFor(
      async () => {
        const currentTargets = await listTargets();
        return currentTargets?.find((t) => t.type === "page" && t.url.includes("/home-feed"));
      },
      { timeoutMs: 10000, label: "general facebook.com feed tab target" }
    );
    const fbFeedClient = new CDPClient(fbFeedTarget.webSocketDebuggerUrl);
    const feedBadge2 = await waitFor(
      async () => {
        const s = await getBadgeState();
        return s.text === "2" && s.storedCount === 2 ? s : null;
      },
      { label: 'general facebook.com tab Messenger badge "2" (ignoring 7 bell alerts)' }
    );
    assert.equal(feedBadge2.storedCount, 2);
    assert.equal(
      await fbFeedClient.evaluate(`document.documentElement.dataset.fbSidepanel || null`),
      null
    );

    await fbFeedClient.evaluate(`(() => {
      const btn = document.querySelector('[aria-label*="Messenger"]');
      btn.setAttribute("aria-label", "Messenger");
      btn.querySelector("span").textContent = "4";
    })()`);
    await waitFor(
      async () => {
        const s = await getBadgeState();
        return s.text === "4" && s.storedCount === 4 ? s : null;
      },
      { label: 'general facebook.com tab text-node badge update to "4"' }
    );

    await fbFeedClient.evaluate(`(() => {
      document.querySelector('[aria-label="Messenger"] span').remove();
    })()`);
    await waitFor(
      async () => {
        const s = await getBadgeState();
        return s.text === "" && s.storedCount === 0 ? s : null;
      },
      { label: 'general facebook.com tab clears Messenger badge to ""' }
    );

    fbFeedClient.close();
    await sw.evaluate(`chrome.tabs.remove(${fbFeedCreated.id})`, true);
    console.log(
      'PASS: Open facebook.com tab updates Messenger badge live ("2" -> "4" -> "") with sidebar closed'
    );

    // 10c. Persistent popout window live extraction (CJK full-width parens, updates while minimized, closed-panel retention)
    await page.evaluate(
      `chrome.runtime.sendMessage({ type: "frameMessagesReady", pathname: "/messages/t/badge-popout" })`,
      true
    );
    const badgePopoutId = await page.evaluate(
      `chrome.runtime.sendMessage({ type: "openPopout" }).then((r) => r.windowId)`,
      true
    );
    assert.equal(typeof badgePopoutId, "number");

    const badgePopoutTarget = await waitFor(
      async () => {
        const currentTargets = await listTargets();
        return currentTargets?.find(
          (t) => t.type === "page" && t.url.includes("/messages/t/badge-popout")
        );
      },
      { timeoutMs: 10000, label: "badge popout window page target" }
    );
    const badgePopoutClient = new CDPClient(badgePopoutTarget.webSocketDebuggerUrl);
    await waitFor(
      () => badgePopoutClient.evaluate(`document.documentElement.dataset.fbSidepanel === "1"`),
      { label: "badge popout sidepanel CSS activation" }
    );
    const popoutBadge5 = await waitFor(
      async () => {
        const s = await getBadgeState();
        return s.text === "5" ? s : null;
      },
      { label: 'popout window badge "5" (full-width CJK parentheses)' }
    );
    assert.deepEqual(popoutBadge5.backgroundColor, expectedBadgeBg);
    assert.equal(popoutBadge5.storedCount, 5);

    // Minimize popout and confirm badge still updates live while minimized
    await sw.evaluate(`chrome.windows.update(${badgePopoutId}, { state: "minimized" })`, true);
    await waitFor(
      async () => {
        const w = await sw.evaluate(`chrome.windows.get(${badgePopoutId})`, true);
        return w?.state === "minimized";
      },
      { label: "badge popout minimized" }
    );
    await badgePopoutClient.evaluate(`document.title = "(120) Messenger"`);
    const popoutBadge99Plus = await waitFor(
      async () => {
        const s = await getBadgeState();
        return s.text === "99+" ? s : null;
      },
      { label: 'minimized popout window badge "99+" from 120' }
    );
    assert.deepEqual(popoutBadge99Plus.backgroundColor, expectedBadgeBg);
    assert.equal(popoutBadge99Plus.storedCount, 120);

    await badgePopoutClient.evaluate(`document.title = "(12) Messenger"`);
    const popoutBadge12 = await waitFor(
      async () => {
        const s = await getBadgeState();
        return s.text === "12" ? s : null;
      },
      { label: 'minimized popout window badge "12"' }
    );
    assert.equal(popoutBadge12.storedCount, 12);

    // Close popout and confirm last known badge count is retained (does not falsely reset to 0)
    badgePopoutClient.close();
    await sw.evaluate(`chrome.windows.remove(${badgePopoutId})`, true);
    await new Promise((r) => setTimeout(r, 300));
    const retainedBadge = await getBadgeState();
    assert.equal(retainedBadge.text, "12");
    assert.equal(retainedBadge.storedCount, 12);
    console.log(
      'PASS: Persistent popout updates badge live ("5" -> "12" while minimized) and retains count on close'
    );

    // 10d. Logout (removing c_user/xs cookies) clears badge & session unreadCount immediately,
    // and logged-out unreadCount reports stay suppressed.
    await sw.evaluate(
      `Promise.all([
        chrome.cookies.remove({ url: "https://www.facebook.com", name: "c_user" }),
        chrome.cookies.remove({ url: "https://www.facebook.com", name: "xs" })
      ])`,
      true
    );
    const loggedOutBadge = await waitFor(
      async () => {
        const s = await getBadgeState();
        return s.text === "" && s.storedCount === null ? s : null;
      },
      { label: 'logout clearing badge to "" and removing session unreadCount' }
    );
    assert.equal(loggedOutBadge.text, "");
    assert.equal(loggedOutBadge.storedCount, null);

    const suppressedWhenLoggedOut = await page.evaluate(
      `chrome.runtime.sendMessage({ type: "unreadCount", count: 7 })`,
      true
    );
    assert.equal(suppressedWhenLoggedOut.ok, true);
    assert.equal(suppressedWhenLoggedOut.loggedIn, false);
    assert.equal(suppressedWhenLoggedOut.text, "");
    const afterSuppressed = await getBadgeState();
    assert.equal(afterSuppressed.text, "");
    assert.equal(afterSuppressed.storedCount, null);
    console.log(
      'PASS: Logout immediately clears badge to "" and session unreadCount; logged-out reports stay suppressed'
    );

    await browserCdp.send("Fetch.disable");
    browserCdp.close();

    assert.deepEqual(swErrors, [], `Unexpected service worker exceptions: ${swErrors.join("; ")}`);
    page.close();
    sw.close();
  } finally {
    proc.kill("SIGTERM");
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 1500);
      proc.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
    try {
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // Ignore transient Chromium cleanup locks on exit.
    }
  }
}

verifyStaticFiles();
await runBrowserChecks();
console.log("\nALL CHECKS PASSED");
