// All list, tab and session mutations share the worker's queue with save and
// restore. The session index keeps a pin's original URL across navigation and
// worker restarts. A tab absent from that index cannot propagate a close.
globalThis.PackPins ??= (() => {
  const local = chrome.storage.local;
  const session = chrome.storage.session;
  let enabled, tracked, registered = false, generation = 0;

  function eligible(url) {
    try { return ["http:", "https:", "file:"].includes(new URL(url).protocol); }
    catch { return false; }
  }

  function urlOf(tab) {
    return tab.url || tab.pendingUrl;
  }

  function normal(win) {
    return win?.type === "normal" && !win.incognito;
  }

  function collect(windows) {
    const urls = new Set();
    for (const win of [...windows].sort((a, b) => a.id - b.id)) {
      for (const tab of [...win.tabs].sort((a, b) => a.index - b.index)) {
        if (tab.pinned && !tab.incognito && eligible(urlOf(tab))) urls.add(urlOf(tab));
      }
    }
    return [...urls];
  }

  async function active() {
    if (enabled == null) {
      const state = await local.get("mirrorPinnedTabs");
      enabled ??= state.mirrorPinnedTabs === true;
    }
    return enabled;
  }

  async function index() {
    if (!tracked) tracked = (await session.get("pinTabs")).pinTabs || {};
    return tracked;
  }

  async function remember(next) {
    await session.set({ pinTabs: next });
    tracked = next;
  }

  async function edit(current, operation, retryIf) {
    for (let attempt = 0; current(); attempt++) {
      if (attempt && retryIf && (!await retryIf() || !current())) return;
      try { return await operation(); }
      catch (error) {
        if (attempt >= 40 || !/Tabs cannot be edited right now/i.test(error.message)) throw error;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
  }

  // While Chrome blocks an edit, the user can change the destination tab.
  // Only adopting a new pin requires the URL to match. Tracked pins may navigate.
  async function canRetry(id, windowId, pinUrl) {
    const live = await chrome.tabs.get(id).catch(() => null);
    if (live?.id !== id || live.windowId !== windowId || live.incognito || live.groupId >= 0) return false;
    if (pinUrl === undefined) return live.pinned;
    return !live.pinned && urlOf(live) === pinUrl && (!live.pendingUrl || live.pendingUrl === pinUrl);
  }

  // Plan once per window. Prefer the existing pin, then a matching open tab.
  // Ignore unrelated local pins until the user explicitly imports them.
  function plan(win, desired, removed, known, next, importing) {
    const pinned = new Map(), available = new Map(), release = [];
    for (const tab of win.tabs) {
      if (tab.incognito || tab.id == null) continue;
      const live = urlOf(tab);
      const key = known[tab.id]?.url;
      const url = tab.pinned && key && !(importing && desired.has(live)) ? key : live;
      if (!tab.pinned) {
        // Pinning a grouped tab detaches it from its group.
        if (!(tab.groupId >= 0) && !available.has(url)) available.set(url, tab);
      } else if (removed.has(url)) {
        release.push(tab.id);
        delete next[tab.id];
      } else if (desired.has(url)) {
        next[tab.id] = { windowId: win.id, url };
        if (!pinned.has(url)) pinned.set(url, tab);
      }
    }
    const ensure = [];
    for (const [url, position] of desired) {
      const tab = pinned.get(url) || available.get(url);
      if (tab) next[tab.id] = { windowId: win.id, url };
      ensure.push({ url, position, tab });
    }
    return { windowId: win.id, release, ensure };
  }

  async function apply(plans, next, close, current) {
    // Publish guards before Chrome emits the corresponding events. New tab IDs
    // are collected in one batch while following events wait in the queue.
    await remember(next);
    const final = { ...next };
    let changed = false;
    const failures = [];
    await Promise.all(plans.map(async ({windowId, release, ensure}) => {
      if (close && release.length) {
        try {
          // A busy retry can drop changed tabs, never add them back to the close.
          await edit(current, () => chrome.tabs.remove(release), async () => {
            const valid = await Promise.all(release.map(id => canRetry(id, windowId)));
            release = release.filter((_, i) => valid[i]);
            return release.length > 0;
          });
        } catch (error) { failures.push(error); }
      } else {
        for (const id of release) {
          try {
            await edit(current, () => chrome.tabs.update(id, { pinned: false }),
              () => canRetry(id, windowId));
          } catch (error) { failures.push(error); }
        }
      }
      for (const { url, position, tab } of ensure) {
        if (!current()) return;
        try {
          if (!tab) {
            const created = await edit(current, () => chrome.tabs.create({
              windowId, url, pinned: true, active: false, index: position
            }));
            if (created) {
              final[created.id] = { windowId, url };
              changed = true;
            }
          } else {
            if (!tab.pinned) {
              const pinned = await edit(current, () => chrome.tabs.update(tab.id, { pinned: true }),
                () => canRetry(tab.id, windowId, url));
              if (!pinned) {
                delete final[tab.id];
                changed = true;
                continue;
              }
            }
            if (!tab.pinned || tab.index !== position) {
              await edit(current, () => chrome.tabs.move(tab.id, { index: position }),
                () => canRetry(tab.id, windowId));
            }
          }
        } catch (error) {
          failures.push(error);
          if (tab && !tab.pinned && !(await chrome.tabs.get(tab.id).catch(() => null))?.pinned) {
            delete final[tab.id];
            changed = true;
          }
        }
      }
    }));
    if (changed && current()) await remember(final);
    if (failures.length) throw failures[0];
  }

  async function sync(event, version) {
    const current = () => enabled && version === generation;
    if (!await active() || !current()) {
      if (event.type === "import") throw Error("Turn on pinned tab sharing first.");
      return;
    }
    const known = await index();
    const { type, id, tab } = event;
    if (type === "windowClosed") {
      const remaining = Object.entries(known).filter(([, item]) => item.windowId !== id);
      if (remaining.length !== Object.keys(known).length) await remember(Object.fromEntries(remaining));
      return;
    }
    const adding = type === "pin", removing = type === "close" || type === "unpin";
    if (adding && known[id] || removing && !known[id]) return;
    const allNormal = () => chrome.windows.getAll({ populate: true, windowTypes: ["normal"] });
    const [stored, fetched] = await Promise.all([
      local.get(["pinnedUrls", "pinListInitialized"]),
      type === "window" ? chrome.windows.get(id, { populate: true }).then(win => [win]) : allNormal()
    ]);
    if (!current()) return;
    let windows = fetched.filter(normal);
    if (type === "window" && !windows.length) return;
    const sourceId = tab?.windowId ?? event.windowId;
    if ((adding || removing) && !windows.some(w => w.id === sourceId)) {
      // A tracked pin may have moved to a popup since our last snapshot.
      if (removing) {
        const next = { ...known };
        delete next[id];
        await remember(next);
      }
      return;
    }
    const previous = Array.isArray(stored.pinnedUrls) ? [...new Set(stored.pinnedUrls.filter(eligible))] : [];
    let urls = previous;
    const seed = !stored.pinListInitialized && !previous.length;
    if (type === "import") {
      const source = event.scope === "all" ? windows : windows.filter(w => w.id === event.windowId);
      if (!source.length) throw Error("Open Settings in a regular window to use its pins.");
      urls = collect(source);
      if (event.scope === "current" && !urls.length && event.confirmedClear !== true) {
        return { needsConfirmation: true };
      }
    } else if (seed) {
      if (type === "window") windows = (await allNormal()).filter(normal);
      const focused = windows.find(w => w.focused) ||
        await chrome.windows.getLastFocused({ populate: true, windowTypes: ["normal"] }).catch(() => null);
      if (normal(focused)) urls = collect([focused]);
    }
    const next = { ...known };
    if (adding) {
      const url = urlOf(tab);
      if (!urls.includes(url)) urls = [...urls, url];
      next[id] = { windowId: tab.windowId, url };
    } else if (removing) {
      delete next[id];
      if (!urls.includes(known[id].url)) return remember(next);
      urls = urls.filter(url => url !== known[id].url);
    }
    if (!current()) return;
    if (!stored.pinListInitialized || urls !== previous) {
      await local.set({ pinnedUrls: urls, pinListInitialized: true });
    }
    const wanted = new Map(urls.map((url, position) => [url, position]));
    const removed = new Set(previous.filter(url => !wanted.has(url)));
    // A close or unpin must not bring back other pins closed during a save.
    if (removing) wanted.clear();
    if (adding && !seed) {
      for (const url of wanted.keys()) if (url !== urlOf(tab)) wanted.delete(url);
    }
    const plans = windows.map(win => plan(win, wanted, removed, known, next, type === "import"));
    await apply(plans, next, type === "close", current);
    await session.remove("pinError");
    return { count: urls.length };
  }

  function enqueue(event) {
    if (enabled === false && event.type !== "import") return;
    const version = generation;
    return serialize(() => sync(event, version)).catch(async error => {
      const text = "Couldn’t update pinned tabs. " + messageFor(error);
      await session.set({ pinError: text }).catch(console.warn);
      if (event.type === "import") throw error;
      await notice(text).catch(console.warn);
    });
  }

  function register() {
    if (registered) return;
    registered = true;
    const startup = () => enqueue({type: "start"});
    chrome.runtime.onStartup?.addListener(startup);
    chrome.runtime.onInstalled.addListener(startup);
    chrome.storage.onChanged?.addListener((changes, area) => {
      if (area !== "local" || !changes.mirrorPinnedTabs) return;
      enabled = changes.mirrorPinnedTabs.newValue === true;
      generation++; // Stop outstanding retries before waiting for the queue.
      if (enabled) return startup();
      return serialize(async () => {
        tracked = {};
        await session.remove(["pinTabs", "pinError"]);
      }).catch(console.warn);
    });
    chrome.windows.onCreated?.addListener(win => {
      if (win.id != null && !win.incognito) return enqueue({ type: "window", id: win.id });
    });
    chrome.windows.onRemoved?.addListener(id => enqueue({ type: "windowClosed", id }));
    chrome.tabs.onUpdated?.addListener((id, change, tab) => {
      if (typeof change.pinned !== "boolean" || !tab || tab.incognito) return;
      if (change.pinned && !eligible(urlOf(tab))) return;
      return enqueue({type: change.pinned ? "pin" : "unpin", id, tab});
    });
    chrome.tabs.onCreated?.addListener(tab => {
      if (tab.pinned && !tab.incognito && eligible(urlOf(tab))) return enqueue({type: "pin", id: tab.id, tab});
    });
    chrome.tabs.onRemoved?.addListener((id, info) => {
      if (!info.isWindowClosing) return enqueue({type: "close", id, windowId: info.windowId});
    });
  }

  function importPins({ scope, windowId, confirmedClear }) {
    if (!["current", "all"].includes(scope)) throw Error("Choose which windows to use.");
    return enqueue({ type: "import", scope, windowId, confirmedClear });
  }

  // The caller already owns the worker queue. Forget IDs before a save closes
  // them, then restore only those Chrome could not close.
  async function closeForSave(tabs, remove, notes) {
    if (!tabs.length || !await active()) return remove(tabs);
    let next, before, guarded;
    try {
      before = await index();
      guarded = tabs.filter(t => before[t.id]);
      if (!guarded.length) return remove(tabs);
      next = { ...before };
      for (const t of guarded) delete next[t.id];
      await remember(next);
    } catch (error) {
      notes.push("Couldn’t protect the pinned tabs. " + messageFor(error));
      return [];
    }
    const closed = await remove(tabs);
    const ids = new Set(closed.map(t => t.id));
    const failed = guarded.filter(t => !ids.has(t.id));
    if (failed.length) {
      const restored = { ...next };
      for (const t of failed) restored[t.id] = before[t.id];
      try { await remember(restored); }
      catch (error) { notes.push("Couldn’t track the remaining pins. " + messageFor(error)); }
    }
    return closed;
  }

  async function forRestore(entries, existing, firstTab) {
    const { pinnedUrls } = await local.get("pinnedUrls");
    const global = new Set(Array.isArray(pinnedUrls) ? pinnedUrls : []);
    // Navigation doesn't change a pin's original key, but only an exact live
    // URL can satisfy a bookmark. Never skip the first tab of a new window.
    const pinned = new Set(existing.filter(t => t.pinned).map(urlOf));
    const known = await index();
    const shared = new Set(existing.filter(t => t.pinned).map(t => known[t.id]?.url));
    // This window's shared pin may have navigated. Open the page, but don't
    // give the window a second pin for it.
    return entries.map(entry => entry.pinned && shared.has(entry.url) && !pinned.has(entry.url)
      ? { ...entry, pinned: false } : entry).filter((entry, i) => {
      if (!entry.pinned && (entry.groupKey || !global.has(entry.url))) return true;
      if (pinned.has(entry.url) && !(firstTab && i === 0)) return false;
      if (entry.pinned) pinned.add(entry.url);
      return true;
    });
  }

  async function canMirror(windowId) {
    return await active() && normal(await chrome.windows.get(windowId));
  }

  async function restorePins(windowId, pins) {
    if (!pins.length) return true;
    const next = { ...await index() };
    for (const {id, url} of pins) next[id] = { windowId, url };
    await remember(next);
    const results = await Promise.allSettled(pins.map(({id}) => chrome.tabs.update(id, {pinned:true})));
    const failed = pins.filter((_, i) => results[i].status === "rejected");
    if (failed.length) {
      const restored = { ...next };
      for (const {id} of failed) delete restored[id];
      await remember(restored);
    }
    return !failed.length;
  }

  return { register, importPins, closeForSave, canMirror, forRestore, restorePins };
})();
