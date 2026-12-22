// Classic MV3 worker. Register all event handlers synchronously on every start.
if (typeof importScripts === "function") importScripts("settings.js", "deletions.js", "backup.js",
  "copy-format.js", "context-menu-core.js", "copy-worker.js", "pins.js");
const ROOT_FOLDER_NAME = "Tab Packs";
const BOOKSHELF_FOLDER_NAME = "Bookshelf";

// Utilities
function isSavableUrl(url) {
  if (!url) return false;
  return /^(?:https?|file):\/\//i.test(url);
}

function nowLabel() {
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

function prettyUrl(u) {
  try {
    const { hostname, pathname } = new URL(u);
    const path = pathname && pathname !== "/" ? pathname : "";
    return hostname + path;
  } catch {
    return u;
  }
}


// Queues are only for overlapping calls. Bookmarks and chrome.storage hold the state.
let mutations = Promise.resolve();
function serialize(task) {
  const result = mutations.then(task);
  mutations = result.catch(() => {});
  return result;
}

function readSettings() {
  return globalThis.PackSettings?.read() ?? Promise.resolve({});
}

function messageFor(error) {
  const detail = error?.message || String(error);
  return /quota|bytes.*exceed/i.test(detail)
    ? "Tab Packs storage is full. Free some space in Chrome before trying again."
    : detail;
}

// This derived cache held no bookmarks or preferences. Evict only that key.
// Verify eviction before recording completion, so a failed update can retry.
async function migrateFaviconCache() {
  const local = chrome.storage.local;
  if ((await local.get("faviconCacheCleared")).faviconCacheCleared) return;
  await local.remove("faviconCache");
  if (await local.getBytesInUse("faviconCache")) throw Error("Chrome could not clear old icons.");
  await local.set({ faviconCacheCleared: true });
}

// Packs can live in more than one folder, for example after Sync adds a second
// "Tab Packs". New packs go in the first. Reading never creates a folder.
let rootLookup;
function findRootFolders() {
  return rootLookup ??= readRootFolders().finally(() => { rootLookup = null; });
}

async function readRootFolders() {
  const { rootFolderId, otherRootIds = [], rootDates = {} } =
    await chrome.storage.local.get(["rootFolderId", "otherRootIds", "rootDates"]);
  const known = [rootFolderId, ...otherRootIds].filter(Boolean);
  const [found, ...remembered] = await Promise.all([
    chrome.bookmarks.search({ query: ROOT_FOLDER_NAME }), ...known.map(readFolder)
  ]);
  // A remembered folder keeps its role wherever the user moves or renames it.
  // Chrome can renumber bookmarks, so a renamed one must also keep its date.
  const roots = remembered.filter(n => n &&
    (n.title === ROOT_FOLDER_NAME || (rootDates[n.id] ?? n.dateAdded) === n.dateAdded));
  const named = found.filter(n => !n.url && n.title === ROOT_FOLDER_NAME && !roots.some(r => r.id === n.id));
  // Inside another root, a folder with this name is a pack.
  const parents = new Set([...roots, ...named].map(n => n.id));
  roots.push(...named.filter(n => !parents.has(n.parentId)));
  const ids = roots.map(n => n.id);
  if (ids.length && (ids.join() !== known.join() || roots.some(n => rootDates[n.id] !== n.dateAdded))) await rememberRoots(roots);
  return roots;
}

async function readFolder(id) {
  const [node] = await chrome.bookmarks.get(id).catch(error => {
    // Only a missing folder allows a fallback. Any other failure must stop here.
    if (/can't find bookmark/i.test(error.message)) return [];
    throw error;
  });
  return node && !node.url ? node : null;
}

// A failed hint write cannot invalidate an existing bookmark folder.
function rememberRoots(roots) {
  const [rootFolderId, ...otherRootIds] = roots.map(n => n.id);
  const rootDates = Object.fromEntries(roots.map(n => [n.id, n.dateAdded]));
  return chrome.storage.local.set({ rootFolderId, otherRootIds, rootDates }).catch(e => console.warn(messageFor(e)));
}

// Only saves and imports call this. The mutation queue keeps them from creating two.
async function getOrCreateRootFolderId() {
  const [root] = await findRootFolders();
  if (root) return root.id;
  const created = await chrome.bookmarks.create({ title: ROOT_FOLDER_NAME });
  await rememberRoots([created]);
  return created.id;
}

// History Timeline owns the legacy folder. Never create it or update the hint.
async function findBookshelfFolderId(root) {
  const [children, { bookshelfFolderId, lastSavedFolderId }] = await Promise.all([
    root.children || chrome.bookmarks.getChildren(root.id),
    chrome.storage.local.get(["bookshelfFolderId", "lastSavedFolderId"])
  ]);
  if (bookshelfFolderId && children.some(n => n.id === bookshelfFolderId && !n.url)) return bookshelfFolderId;
  return children.find(n => !n.url && n.title === BOOKSHELF_FOLDER_NAME && n.id !== lastSavedFolderId)?.id ?? null;
}

// A genuine pack can share an existing shelf's name. Without that folder,
// a new namesake would be indistinguishable from a legacy shelf on next load.
function packTitleForWrite(title, shelfId) {
  return !shelfId && title === BOOKSHELF_FOLDER_NAME ? "Bookshelf (pack)" : title;
}

async function checkPackTitle(title, rootId) {
  if (title === BOOKSHELF_FOLDER_NAME && !await findBookshelfFolderId({ id: rootId })) {
    throw Error("Choose another pack name. Bookshelf is reserved for History Timeline.");
  }
}

async function packFolders() {
  const roots = await findRootFolders();
  const packs = await Promise.all(roots.map(async ({ id }) => {
    const [root] = await chrome.bookmarks.getSubTree(id);
    if (!Array.isArray(root?.children)) throw Error("Couldn’t read the Tab Packs folder.");
    const shelfId = await findBookshelfFolderId(root);
    return root.children.filter(n => !n.url && n.id !== shelfId && !roots.some(r => r.id === n.id));
  }));
  return packs.flat();
}

async function listSessions(settings) {
  const [folders, stored, prefs] = await Promise.all([
    packFolders(), chrome.storage.local.get(["packOrder", "packLastOpened"]), settings || readSettings()
  ]);
  const order = new Map((Array.isArray(stored.packOrder) ? stored.packOrder : []).map((id, i) => [String(id), i]));
  const packs = folders.map(p => ({
    id: p.id, title: p.title, dateAdded: p.dateAdded || 0,
    lastOpened: stored.packLastOpened?.[p.id] || 0,
    count: (p.children || []).filter(k => !!k.url).length
  }));
  return packs.sort((a, b) => {
    if (prefs.sortPacks === "name") {
      const byName = a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: "base" });
      if (byName) return byName;
    }
    if (prefs.sortPacks === "recent" && a.lastOpened !== b.lastOpened) return b.lastOpened - a.lastOpened;
    return (order.get(a.id) ?? -1) - (order.get(b.id) ?? -1) || b.dateAdded - a.dateAdded;
  });
}

async function filterPacks({ query }) {
  const needle = query.trim().toLowerCase();
  const matches = text => text?.toLowerCase().includes(needle);
  return (await packFolders()).filter(p => matches(p.title) ||
    p.children?.some(k => k.url && (matches(k.title) || matches(k.url)))).map(p => p.id);
}

// Return the root that holds this pack, or null if the folder isn't a pack.
async function findPackRoot(folder) {
  const roots = await findRootFolders();
  const root = roots.find(r => r.id === folder?.parentId);
  if (!root || folder.url || roots.some(r => r.id === folder.id)) return null;
  const shelfId = await findBookshelfFolderId({ id: root.id });
  return folder.id === shelfId ? null : { id: root.id, shelfId };
}

async function requirePack(folderId) {
  const [folder] = await chrome.bookmarks.get(folderId);
  if (!await findPackRoot(folder)) throw Error("Pack not found.");
  return folder;
}

async function renameSession({ folderId, title }) {
  const { parentId } = await requirePack(folderId);
  if (!title?.trim()) throw Error("Enter a pack name.");
  if (!(await readSettings()).renamePacks) throw Error("Turn on renaming in Settings.");
  await checkPackTitle(title.trim(), parentId);
  const pack = await chrome.bookmarks.update(folderId, { title: title.trim() });
  return { title: pack.title };
}

async function reorderSessions({ orderedIds }) {
  const seen = new Set();
  const packOrder = (Array.isArray(orderedIds) ? orderedIds : [])
    .map(id => String(id))
    .filter(id => id && !seen.has(id) && seen.add(id));
  await chrome.storage.local.set({ packOrder });
  return { reordered: packOrder.length };
}


function linkItem(k) {
  const title = (k.title || "").trim();
  return {
    id: k.id, title, url: k.url, dateAdded: k.dateAdded || 0,
    displayTitle: title && title !== k.url ? title : prettyUrl(k.url)
  };
}

async function getSessionItems(folderId) {
  const kids = await chrome.bookmarks.getChildren(folderId);
  return kids.filter(k => k.url).map(linkItem);
}

// --- Rich title collection (optional permission) ---
async function hasAllUrlsPermission() {
  try {
    return await chrome.permissions.contains({ origins: ["<all_urls>"] });
  } catch (e) {
    return false;
  }
}

async function collectTabTitle(tabId) {
  try {
    const [inj] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const txt = (sel, attr) => {
          const el = document.querySelector(sel);
          if (!el) return "";
          return (attr ? el.getAttribute(attr) : (el.textContent || "")).trim() || "";
        };
        const bestTitle =
          document.title?.trim() ||
          txt('meta[property="og:title"]', 'content') ||
          txt('meta[name="twitter:title"]', 'content') ||
          txt('meta[property="og:site_name"]', 'content') ||
          "";
        return { title: bestTitle };
      }
    });
    if (inj && inj.result && inj.result.title) {
      return inj.result.title;
    }
  } catch (e) {}
  return "";
}


function savable(tabs, includePinned = true) {
  return tabs.map(t => ({ ...t, url: t.url || t.pendingUrl }))
    .filter(t => isSavableUrl(t.url) && (includePinned || !t.pinned));
}

async function titleFor(tab, rich) {
  let title = tab.title?.trim();
  if (rich && tab.id != null && !tab.discarded) {
    let timer;
    try {
      const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(""), 300); });
      title = await Promise.race([collectTabTitle(tab.id), timeout]) || title;
    } finally { clearTimeout(timer); }
  }
  return title && title !== tab.url ? title : prettyUrl(tab.url);
}

// Wait for the titles together, then issue writes in source order. Never sort
// by completion time, even if a page is busy or a bookmark fails.
async function bookmarkTabs(parentId, tabs) {
  const rich = await hasAllUrlsPermission();
  const titles = await Promise.all(tabs.map(tab => titleFor(tab, rich)));
  const created = await Promise.allSettled(tabs.map((tab, i) =>
    chrome.bookmarks.create({ parentId, title: titles[i], url: tab.url })));
  const saved = [], failed = [];
  created.forEach((result, i) => {
    if (result.status === "fulfilled") saved.push({ tab: tabs[i], bookmark: result.value });
    else failed.push({ url: tabs[i].url, title: titles[i] });
  });
  return { saved, failed };
}

async function appendTabs(folderId, tabs) {
  const seen = new Set((await chrome.bookmarks.getChildren(folderId)).map(k => k.url));
  const unique = tabs.filter(t => !seen.has(t.url) && seen.add(t.url));
  const { saved, failed } = await bookmarkTabs(folderId, unique);
  if (failed.length && !saved.length) throw Error("Chrome couldn’t bookmark these pages. Nothing was added.");
  return {
    added: saved.length, skipped: tabs.length - unique.length,
    warning: failed.length ? `Chrome couldn’t save ${failed.length} page${failed.length === 1 ? "" : "s"}.` : ""
  };
}

async function addTabsToExistingPack({ folderId, tabIds, includePinned }) {
  const folder = await requirePack(folderId);
  const tabs = tabIds?.length
    ? (await Promise.all(tabIds.map(id => chrome.tabs.get(id).catch(() => null)))).filter(Boolean)
    : await chrome.tabs.query({ currentWindow: true });
  const selected = savable(tabs, includePinned);
  if (!selected.length) throw Error("No tabs to add.");
  return { ...await appendTabs(folderId, selected), packTitle: folder.title };
}

const UNDO_SAVE_MS = 15000;
const UNDO_SAVE_KEY = "lastSaveUndo";

function packMetaKey(folderId) {
  return `packMeta:${folderId}`;
}

// Session storage clears on browser restart, which suits a short undo window.
function undoStorage() {
  return chrome.storage.session || chrome.storage.local;
}

// Tab group title and color for each group id, so a pack can rebuild its groups.
async function describeTabGroups(tabs) {
  const groups = {};
  if (!chrome.tabGroups) return groups;
  const ids = new Set(tabs.map(t => t.groupId).filter(id => typeof id === "number" && id >= 0));
  for (const id of ids) {
    try {
      const group = await chrome.tabGroups.get(id);
      groups[String(id)] = { title: group.title || "", color: group.color || "" };
    } catch (e) {}
  }
  return groups;
}

function groupKeyFor(tab, groups) {
  const key = typeof tab.groupId === "number" && tab.groupId >= 0 ? String(tab.groupId) : "";
  return key && groups[key] ? key : "";
}


// Claim the window before any queued mutation. Never repeat a save against
// the same captured tabs while an earlier request is closing them.
const savingWindows = new Set();
async function saveCurrentWindow({ label, includePinned, windowId, shortcut = false }) {
  // A popup query can return a pre-close snapshot after the previous save finishes.
  const busyAtStart = new Set(savingWindows);
  const snapshot = await chrome.tabs.query(windowId == null ? { currentWindow: true } : { windowId });
  const target = snapshot[0]?.windowId ?? windowId;
  if (busyAtStart.has(target) || savingWindows.has(target)) return { error: "Already saving this window" };
  const job = serialize(async () => {
    const settings = await readSettings();
    const include = shortcut ? settings.shortcutIncludePinned : includePinned;
    const tabs = savable(snapshot, !!include);
    if (!tabs.length) {
      const setting = shortcut ? "“Alt+S includes pinned tabs” in Settings" : "Include pinned tabs";
      return {
        savedCount: 0, failed: [],
        error: !include && savable(snapshot).some(t => t.pinned)
          ? `Only pinned tabs can be saved here. Turn on ${setting} to save them.`
          : "No tabs to save. Browser and extension pages can't be saved."
      };
    }
    const title = label?.trim() || `Pack ${nowLabel()}`;
    const root = await getOrCreateRootFolderId();
    if (title === BOOKSHELF_FOLDER_NAME) await checkPackTitle(title, root);
    const folder = await chrome.bookmarks.create({ parentId: root, title });
    const [{ saved, failed }, groups] = await Promise.all([bookmarkTabs(folder.id, tabs), describeTabGroups(tabs)]);
    if (!saved.length) {
      await chrome.bookmarks.removeTree(folder.id);
      return { savedCount: 0, failed, error: "Could not save any tabs. Nothing was closed." };
    }

    const notes = [];
    const candidates = saved.map(s => s.tab).filter(tab =>
      !(settings.neverClose && PackSettings.matchesSite(tab.url, settings.neverCloseSites)));
    const keep = candidates.length ? chrome.tabs.create({ windowId: target, url: "chrome://newtab/" })
      .catch(() => null) : null;
    const tabMeta = {};
    for (const { tab, bookmark } of saved) {
      const groupKey = groupKeyFor(tab, groups);
      if (tab.pinned || groupKey) tabMeta[bookmark.id] = { pinned: !!tab.pinned, groupKey };
    }
    const values = { lastSavedFolderId: folder.id };
    if (Object.keys(tabMeta).length) values[packMetaKey(folder.id)] = { tabs: tabMeta, groups };
    try {
      await chrome.storage.local.set(values);
      if (chrome.storage.session) await chrome.storage.session.remove("lastSavedFallback");
    } catch (error) {
      notes.push(messageFor(error) + " The bookmarks are safe." +
        (Object.keys(tabMeta).length ? " Pins and groups may be missing." : ""));
      if (chrome.storage.session) {
        try { await chrome.storage.session.set({ lastSavedFallback: folder.id }); }
        catch { notes.push("Open this pack from the list instead of using Alt+R."); }
      }
    }
    const local = chrome.storage.local;
    if (!notes.length && local.QUOTA_BYTES && local.getBytesInUse &&
      await local.getBytesInUse(null).catch(() => 0) > local.QUOTA_BYTES * 0.9) {
      notes.push("Tab Packs storage is almost full. Back up your packs in Porter.");
    }
    const keepTab = await keep;
    // A page may navigate or move to another window while its title is read.
    // Leave it alone unless the bookmark still describes the tab about to close.
    const current = keepTab ? await chrome.tabs.query({ windowId: target }).catch(() => []) : [];
    const live = new Map(current.map(t => [t.id, t.pendingUrl || t.url]));
    const closing = candidates.filter(t => t.id !== keepTab?.id && live.get(t.id) === t.url);
    const closed = settings.mirrorPinnedTabs
      ? await PackPins.closeForSave(closing, removeTabs, notes) : await removeTabs(closing);
    const result = {
      folderId: folder.id, label: title, dateAdded: folder.dateAdded, savedCount: saved.length,
      attemptedCount: tabs.length, failed, closeFailed: candidates.length - closed.length,
      protectedCount: saved.length - candidates.length, undoMs: 0
    };
    if (closed.length) {
      const record = {
        ...result, at: Date.now(), windowId: target ?? keepTab.windowId, keepTabId: keepTab.id,
        groups, warning: notes.join(" "),
        tabs: closed.map(t => ({ url: t.url, pinned: !!t.pinned, groupKey: groupKeyFor(t, groups) }))
      };
      try {
        const history = await recentSaves();
        await undoStorage().set({ [UNDO_SAVE_KEY]: record, saveUndoHistory: history.slice(0, 9) });
        result.undoMs = UNDO_SAVE_MS;
      } catch {
        const warning = "Undo is unavailable. Reopen the saved pack from the list.";
        notes.push(warning);
        await notice(`Saved “${title}”. ${warning}`).catch(console.warn);
      }
    } else if (keepTab) {
      await removeBlank(keepTab.id);
    }
    result.warning = notes.join(" ");
    return result;
  });
  savingWindows.add(target);
  try { return await job; }
  finally { savingWindows.delete(target); }
}

async function recentSaves() {
  const stored = await undoStorage().get([UNDO_SAVE_KEY, "saveUndoHistory"]);
  return [stored[UNDO_SAVE_KEY], ...(stored.saveUndoHistory || [])].filter(record =>
    record?.tabs?.length && Date.now() - record.at < UNDO_SAVE_MS);
}

function saveSummary(record) {
  if (!record) return { available: false };
  const { tabs, groups, keepTabId, windowId, ...summary } = record;
  return { ...summary, available: true, remainingMs: UNDO_SAVE_MS - (Date.now() - record.at),
    count: tabs.length, savedCount: record.savedCount ?? tabs.length };
}

async function getUndoableSave() {
  return saveSummary((await recentSaves())[0]);
}

async function removeBlank(id) {
  if (id == null) return;
  const tab = await chrome.tabs.get(id).catch(() => null);
  if ((tab?.pendingUrl || tab?.url) === "chrome://newtab/") await chrome.tabs.remove(id).catch(() => {});
}

async function undoLastSave({ folderId, at, confirmedCount } = {}) {
  const records = await recentSaves();
  const undo = folderId ? records.find(record => record.folderId === folderId)
    : at ? records.find(record => !record.folderId && record.at === at) : records[0];
  if (!undo) throw Error("Undo is no longer available.");
  const settings = await readSettings();
  if (needsConfirmation(settings, undo.tabs.length, confirmedCount)) {
    return { needsConfirmation: true, count: undo.tabs.length };
  }
  let windowId = undo.windowId, first;
  try { await chrome.windows.get(windowId); }
  catch {
    const win = await chrome.windows.create({ url: undo.tabs[0].url, focused: true });
    windowId = win.id;
    first = win.tabs?.[0] || (await chrome.tabs.query({ windowId }))[0];
  }
  const { opened, failed, reused, layoutFailed } = await openEntriesInWindow(
    windowId, undo.tabs, undo.groups || {}, first, settings.mirrorPinnedTabs);
  if ((opened || reused) && !first) await removeBlank(undo.keepTabId);
  if (failed.length) {
    undo.tabs = failed;
    undo.windowId = windowId;
  } else records.splice(records.indexOf(undo), 1);
  await undoStorage().set({ [UNDO_SAVE_KEY]: records[0] || null, saveUndoHistory: records.slice(1) });
  return { reopened: opened, label: undo.label, failed: failed.length, reused,
    warning: layoutFailed ? "Chrome couldn’t restore all pins and groups." : "" };
}

// Append at explicit indices in request order. Limit outstanding work for a
// large pack or Porter import. Chrome keeps pinned tabs ahead of others.
async function openEntriesInWindow(windowId, entries, groups = {}, firstTab, mirror = false) {
  if (mirror) mirror = await PackPins.canMirror(windowId);
  const existing = firstTab && !mirror ? [] : await chrome.tabs.query({ windowId });
  const total = entries.length;
  if (mirror) entries = await PackPins.forRestore(entries, existing, firstTab);
  const pins = [];
  const groupTabs = new Map();
  const reused = total - entries.length;
  let opened = 0, grouped = 0, layoutFailed = false;
  const failed = [];
  let index = firstTab ? 0 : existing.length;
  if (!mirror && firstTab && entries[0].pinned) {
    try { await chrome.tabs.update(firstTab.id, { pinned: true }); }
    catch { layoutFailed = true; }
  }
  for (let start = 0; start < entries.length; start += 40) {
    const batch = entries.slice(start, start + 40);
    const results = await Promise.allSettled(batch.map(async (entry, i) => {
      if (start + i === 0 && firstTab) return firstTab;
      return chrome.tabs.create({ windowId, url: entry.url, index: index + i, active: false, pinned: !mirror && !!entry.pinned });
    }));
    results.forEach((res, i) => {
      const entry = batch[i];
      if (res.status === "rejected") { failed.push(entry); return; }
      opened++;
      index++;
      if (mirror && entry.pinned) pins.push({id: res.value.id, url: entry.url});
      if (!entry.pinned && entry.groupKey && groups[entry.groupKey]) {
        if (!groupTabs.has(entry.groupKey)) groupTabs.set(entry.groupKey, []);
        groupTabs.get(entry.groupKey).push(res.value.id);
      }
    });
  }
  if (pins.length) {
    try { layoutFailed = !await PackPins.restorePins(windowId, pins); }
    catch { layoutFailed = true; }
  }
  for (const [key, tabIds] of groupTabs) {
    try {
      const groupId = await chrome.tabs.group({ tabIds, createProperties: { windowId } });
      const { title, color } = groups[key];
      await chrome.tabGroups.update(groupId, { title: title || "", ...(color ? { color } : {}) });
      grouped++;
    } catch { layoutFailed = true; }
  }
  return { opened, reused, grouped, failed, layoutFailed, total };
}

async function openSessionInNewWindow({ folderId, items }, mirror) {
  const bookmarks = items || (await chrome.bookmarks.getChildren(folderId)).filter(k => isSavableUrl(k.url));
  if (!bookmarks.length) throw Error("This pack has no pages to open.");
  const key = packMetaKey(folderId);
  const meta = (await chrome.storage.local.get(key))[key] || {};
  const entries = bookmarks.map(b => ({
    url: b.url, pinned: !!meta.tabs?.[b.id]?.pinned, groupKey: meta.tabs?.[b.id]?.groupKey || ""
  }));
  const win = await chrome.windows.create({ url: entries[0].url, focused: true });
  const first = win.tabs?.[0] || (await chrome.tabs.query({ windowId: win.id }))[0];
  return openEntriesInWindow(win.id, entries, meta.groups, first, mirror);
}

async function openSession({ folderId, windowId, items }, mirror) {
  const bookmarks = items || (await chrome.bookmarks.getChildren(folderId)).filter(k => isSavableUrl(k.url));
  return openEntriesInWindow(windowId ?? (await chrome.windows.getCurrent()).id, bookmarks.map(b => ({ url: b.url })), {}, null, mirror);
}

async function openUrl({ url }) {
  if (!isSavableUrl(url)) return { opened: 0 };
  await chrome.tabs.create({ url, active: false });
  return { opened: 1 };
}


async function removeTabs(tabs) {
  const results = await Promise.allSettled(tabs.map(tab => chrome.tabs.remove(tab.id)));
  return tabs.filter((_tab, index) => results[index].status === "fulfilled");
}

async function closeTabsByUrls({ urls, currentWindowOnly = true }) {
  const list = (urls || []).filter(u => isSavableUrl(u));
  if (!list.length) return { closed: 0 };

  const q = currentWindowOnly ? { currentWindow: true } : {};
  const tabs = await chrome.tabs.query(q);
  const set = new Set(list);

  const matching = (tabs || []).filter(tab => tab.id && !tab.pinned && set.has(tab.url));
  const closed = await removeTabs(matching);
  return { closed: closed.length, failed: matching.length - closed.length };
}

async function closeUrl({ url }) {
  return closeTabsByUrls({ urls: [url], currentWindowOnly: true });
}

async function closeSession({ folderId }) {
  const kids = await chrome.bookmarks.getChildren(folderId);
  const urls = kids.filter(k => !!k.url && isSavableUrl(k.url)).map(k => k.url);
  return closeTabsByUrls({ urls, currentWindowOnly: true });
}

async function latestFolder() {
  const [packs, local, session] = await Promise.all([
    listSessions(), chrome.storage.local.get("lastSavedFolderId"), undoStorage().get("lastSavedFallback")
  ]);
  const target = session.lastSavedFallback || local.lastSavedFolderId;
  const last = packs.find(p => p.id === target && p.count)
    || packs.filter(p => p.count).sort((a, b) => b.dateAdded - a.dateAdded)[0];
  if (!last) throw Error("There are no saved tabs to restore.");
  return last.id;
}

function needsConfirmation(settings, count, confirmedCount) {
  return settings.confirmMany && count > settings.confirmThreshold && count !== confirmedCount;
}

async function prepareRestore(message, settings) {
  const { folderId, newWindow, confirmedCount } = message;
  const [children, current] = await Promise.all([
    chrome.bookmarks.getChildren(folderId),
    newWindow || message.windowId != null ? null : chrome.windows.getCurrent()
  ]);
  const items = children.filter(k => isSavableUrl(k.url));
  if (!items.length) throw Error("This pack has no pages to open.");
  const count = items.length;
  const target = { folderId, windowId: message.windowId ?? current?.id, newWindow, count };
  if (needsConfirmation(settings, count, confirmedCount)) return { ...target, needsConfirmation: true };
  return { ...target, items, oneShot: settings.oneShot };
}

let badgeTimer, badgeColor;
async function badge(text, duration = 2000, color) {
  if (!chrome.action?.setBadgeText) return;
  clearTimeout(badgeTimer);
  if (color && !badgeColor) badgeColor = await chrome.action.getBadgeBackgroundColor?.({});
  if (color || badgeColor) await chrome.action.setBadgeBackgroundColor({ color: color || badgeColor });
  await chrome.action.setBadgeText({ text: String(text) });
  badgeTimer = setTimeout(async () => {
    await chrome.action.setBadgeText({ text: "" }).catch(console.warn);
    if (badgeColor) await chrome.action.setBadgeBackgroundColor({ color: badgeColor }).catch(console.warn);
    badgeColor = null;
  }, duration);
}

async function notice(text) {
  await undoStorage().set({ popupNotice: { at: Date.now(), text } });
}

// Persist accepted work before closing the popup. After a worker interruption,
// never replay tab creation blindly or remove a pack whose outcome is unknown.
async function recoverRestores() {
  const storage = undoStorage();
  const { restoreJobs = {} } = await storage.get("restoreJobs");
  if (Object.keys(restoreJobs).length) {
    await notice("A restore was interrupted. Check which tabs opened before trying again.");
    await storage.remove("restoreJobs");
  }
}

async function trackRestore(job, start) {
  const storage = undoStorage();
  const { restoreJobs = {} } = await storage.get("restoreJobs");
  if (start) {
    if (restoreJobs[job.folderId]) throw Error("This pack is already opening.");
    restoreJobs[job.folderId] = { count: job.count, at: Date.now() };
  } else delete restoreJobs[job.folderId];
  await storage.set({ restoreJobs });
}

async function runRestore(job, settings, shortcut) {
  let warning = "";
  try {
    // During a layout restore, queue new-window events behind pin creation.
    const open = () => job.newWindow ? openSessionInNewWindow(job, settings.mirrorPinnedTabs)
      : openSession(job, settings.mirrorPinnedTabs);
    const result = await (settings.mirrorPinnedTabs ? serialize(open) : open());
    const { folderId, items } = job;
    const restored = result.opened + result.reused;
    if (restored < job.count) warning = `Opened ${restored} of ${job.count} tabs. The pack was kept.`;
    else if (result.layoutFailed) warning = "The tabs opened, but Chrome couldn’t restore all pins and groups. The pack was kept.";
    await serialize(async () => {
      if (!restored) return;
      if (job.oneShot && !warning && (await readSettings()).oneShot) {
        const removed = await PackDeletes.remove({ action: "deleteSession", folderId, expectedItems: items, confirmed: true });
        warning = removed.warning || "";
      } else {
        const { packLastOpened = {} } = await chrome.storage.local.get("packLastOpened");
        packLastOpened[folderId] = Date.now();
        await chrome.storage.local.set({ packLastOpened });
      }
    }).catch(e => { warning += " Tabs opened. " + messageFor(e); });
    if (warning) await notice(warning.trim());
    if (shortcut && settings.shortcutBadge) await badge(warning ? "!" : result.opened);
    return result;
  } catch (e) {
    await notice("Couldn’t finish the restore. " + messageFor(e));
    if (shortcut && settings.shortcutBadge) await badge("!");
  } finally {
    await serialize(() => trackRestore(job, false));
  }
}

async function restoreRequest(message, reply, shortcut = false) {
  const prefs = await readSettings();
  const folderId = message.folderId || await latestFolder();
  const newWindow = shortcut ? message.newWindow ?? prefs.restoreNewWindow : message.action === "openSessionInNewWindow";
  const job = await prepareRestore({ ...message, folderId, newWindow }, prefs);
  if (job.needsConfirmation) {
    if (shortcut) {
      await serialize(() => undoStorage().set({ pendingRestore: { ...job, at: Date.now() } }));
      if (message.action === "confirmRestore") throw Error("The pack changed. Check the new tab count before opening.");
      try { await chrome.action.openPopup(); }
      catch {
        await notice("Open Tab Packs to confirm the restore.");
        if (prefs.shortcutBadge) await badge("!");
      }
    }
    return job;
  }
  await serialize(() => trackRestore(job, true));
  reply?.({ accepted: true, count: job.count });
  return runRestore(job, prefs, shortcut);
}

async function takePendingRestore({ at }) {
  const storage = undoStorage();
  const { pendingRestore } = await storage.get("pendingRestore");
  if (!pendingRestore || pendingRestore.at !== at || Date.now() - at >= 60000) {
    throw Error("This confirmation expired. Use Alt+R again.");
  }
  await storage.remove("pendingRestore");
  return pendingRestore;
}

async function openMany(message) {
  const tabs = message.tabs;
  const entries = tabs.filter(t => isSavableUrl(t?.url)).map(t => ({ url: t.url }));
  if (needsConfirmation(await readSettings(), entries.length, message.confirmedCount)) {
    return { needsConfirmation: true, count: entries.length };
  }
  if (!entries.length) return { opened: 0, total: tabs.length };
  const { opened } = await openEntriesInWindow((await chrome.windows.getCurrent()).id, entries);
  return { opened, total: tabs.length };
}

async function getPopupState() {
  const settings = readSettings();
  const state = recovery.then(() => Promise.all([
    recentSaves(), PackDeletes.pending(), undoStorage().get(["popupNotice", "pendingRestore", "restoreJobs"])
  ])).catch(() => [[], [], { popupNotice: { at: Date.now(), text: "Couldn’t load Undo. Reopen Tab Packs to try again." } }]);
  const [packs, prefs, [saves, deletes, session]] = await Promise.all([listSessions(settings), settings, state]);
  const { popupNotice, pendingRestore, restoreJobs } = session;
  const active = Object.keys(restoreJobs || {}).length > 0;
  return {
    packs, settings: prefs, saves: saves.map(saveSummary), deletes,
    notice: active ? "Opening tabs…" : Date.now() - popupNotice?.at < 300000 ? popupNotice.text : "",
    pendingRestore: Date.now() - pendingRestore?.at < 60000 ? pendingRestore : null
  };
}

async function handleCommand(command, tab) {
  try {
    if (command === "restore_last") return await restoreRequest({ windowId: tab?.windowId }, null, true);
    if (command !== "save_tabs") return;
    const result = await saveCurrentWindow({ windowId: tab?.windowId, shortcut: true });
    const warning = result.error || result.warning || (result.failed.length || result.closeFailed
      ? `Saved ${result.savedCount} tabs. Some tabs stayed open.` : "");
    if (warning) await notice(warning);
    if ((await readSettings()).shortcutBadge) await badge(warning ? "!" : result.savedCount);
  } catch (e) {
    await notice(messageFor(e)).catch(console.warn);
    if ((await readSettings().catch(() => ({}))).shortcutBadge) await badge("!");
  }
}

async function handleMessage(m, reply) {
  switch (m?.action) {
    case "copyTabLinks": return PackCopy.write(m.text);
    case "importPins": return PackPins.importPins(m);
    case "getPopupState": return getPopupState();
    case "listSessions": return listSessions();
    case "getSessionItems": return getSessionItems(m.folderId);
    case "filterPacks": return filterPacks(m);
    case "saveCurrentWindow": return saveCurrentWindow(m);
    case "getUndoableSave": return getUndoableSave();
    case "undoLastSave": return serialize(() => undoLastSave(m));
    case "renameSession": return serialize(() => renameSession(m));
    case "reorderSessions": return serialize(() => reorderSessions(m));
    case "openSession":
    case "openSessionInNewWindow": return restoreRequest(m, reply);
    case "confirmRestore": {
      const job = await serialize(() => takePendingRestore(m));
      return restoreRequest({ ...job, action: m.action, confirmedCount: job.count }, reply, true);
    }
    case "dismissRestore":
      await serialize(() => takePendingRestore(m));
      return { dismissed: true };
    case "openUrl": return openUrl(m);
    case "closeUrl": return closeUrl(m);
    case "closeSession": return closeSession(m);
    case "closeTabsByUrlsList": return closeTabsByUrls({ urls: m.urls });
    case "addTabsToExistingPack":
    case "addCurrentWindowToExistingPack": return serialize(() => addTabsToExistingPack(m));
    case "getCurrentWindowTabs":
    case "getTabsForExport": {
      const tabs = savable(await chrome.tabs.query({ currentWindow: true }));
      return m.action === "getTabsForExport"
        ? { tabs: tabs.map(t => ({ url: t.url, title: t.title || "" })) }
        : tabs.map(t => ({ id: t.id, title: t.title || prettyUrl(t.url), url: t.url, pinned: t.pinned, favIconUrl: t.favIconUrl }));
    }
    case "deletePackItems":
    case "deleteSession": return serialize(() => PackDeletes.remove(m));
    case "undoDelete": return serialize(() => PackDeletes.undo(m));
    case "openTabs": return openMany(m);
    case "hasAllUrlsPermission": return { has: await hasAllUrlsPermission() };
    case "requestAllUrlsPermission": return { granted: await chrome.permissions.request({ origins: ["<all_urls>"] }) };
    case "removeAllUrlsPermission": return { removed: await chrome.permissions.remove({ origins: ["<all_urls>"] }) };
    case "exportBackup":
    case "importBackup": return serialize(async () => {
      if (!(await readSettings()).fullBackup) throw Error("Turn on full backups in Settings.");
      return m.action === "exportBackup" ? { data: await PackBackup.exportAll() } : PackBackup.importAll(m.data);
    });
    default: throw Error("Unknown action.");
  }
}

// Bookmark Manager removals bypass PackDeletes. Batch adjacent notifications,
// and avoid reading unrelated pack data.
const removedFolders = new Set();
const removedLinks = new Map();
let cleanup;
function onBookmarkRemoved(id, { node, parentId }) {
  if (node.url) {
    if (!removedLinks.has(parentId)) removedLinks.set(parentId, new Set());
    removedLinks.get(parentId).add(id);
  } else {
    const visit = folder => {
      removedFolders.add(folder.id);
      for (const child of folder.children || []) if (!child.url) visit(child);
    };
    visit(node);
  }
  return cleanup ??= serialize(async () => {
    const folders = new Set(removedFolders);
    const links = new Map(removedLinks);
    removedLinks.clear();
    removedFolders.clear();
    cleanup = null;
    const local = chrome.storage.local;
    const keys = [...links.keys()].map(packMetaKey);
    if (folders.size) keys.push("packOrder", "packLastOpened", "lastSavedFolderId");
    const state = await local.get(keys);
    const edits = {}, discard = [...folders].map(packMetaKey);
    if (folders.has(state.lastSavedFolderId)) discard.push("lastSavedFolderId");
    if (state.packOrder?.some(id => folders.has(id))) edits.packOrder = state.packOrder.filter(id => !folders.has(id));
    for (const id of folders) {
      if (state.packLastOpened?.[id] != null) {
        delete state.packLastOpened[id];
        edits.packLastOpened = state.packLastOpened;
      }
    }
    for (const [parent, ids] of links) {
      const key = packMetaKey(parent);
      const meta = state[key];
      if (folders.has(parent) || !meta?.tabs) continue;
      for (const linkId of ids) delete meta.tabs[linkId];
      if (Object.keys(meta.tabs).length) edits[key] = meta;
      else discard.push(key);
    }
    if (discard.length) await local.remove(discard);
    if (Object.keys(edits).length) await local.set(edits);
  }).catch(e => notice(messageFor(e)).catch(console.warn));
}

const recovery = typeof importScripts === "function" ? serialize(recoverRestores).catch(console.warn) : Promise.resolve();
if (typeof importScripts === "function") {
  chrome.action.setBadgeText({ text: "" }).catch(console.warn);
  PackCopy.register();
  PackPins.register();
  const migrate = () => serialize(migrateFaviconCache).catch(e => notice(messageFor(e)));
  chrome.runtime.onInstalled.addListener(migrate);
  chrome.runtime.onStartup?.addListener(migrate);
  migrate();
  chrome.bookmarks.onRemoved?.addListener(onBookmarkRemoved);
}
chrome.commands.onCommand.addListener(handleCommand);
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target === "offscreen") return false;
  let answered = false;
  const reply = value => {
    if (answered) return;
    answered = true;
    sendResponse(value ?? { error: "Chrome didn’t return a result." });
  };
  handleMessage(message, reply).then(reply, e => {
    if (!answered) reply({ error: messageFor(e) });
    else notice(messageFor(e)).catch(console.warn);
  });
  return true;
});
