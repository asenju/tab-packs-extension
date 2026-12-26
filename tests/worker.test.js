const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function storage(data) {
  return {
    reads: [], writes: [], data, QUOTA_BYTES: 10485760,
    async get(keys) {
      this.reads.push(keys);
      const names = keys == null ? Object.keys(data) : typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      return structuredClone(Object.fromEntries(names.filter(k => k in data).map(k => [k, data[k]])));
    },
    async set(values) { this.writes.push(values); Object.assign(data, structuredClone(values)); },
    async remove(keys) { for (const k of [].concat(keys)) delete data[k]; },
    async getBytesInUse(key) { return key == null ? JSON.stringify(data).length : JSON.stringify(data[key])?.length || 0; }
  };
}

function fixture(settings = {}) {
  let seq = 0, listener, command, installed;
  const nodes = [], tabs = [], created = [], badges = [], calls = [];
  const local = storage(settings), session = storage({});
  const children = id => nodes.filter(n => n.parentId === id);
  const get = id => {
    const node = nodes.find(n => n.id === id);
    if (!node) throw Error("Can't find bookmark for id.");
    return node;
  };
  const tree = n => n.url ? n : { ...n, children: children(n.id).map(tree) };
  const add = (parentId, title, url) => {
    const node = { id: String(++seq), parentId, index: children(parentId).length, dateAdded: 1000 + seq, title, url };
    nodes.push(node);
    return node;
  };
  const create = async opts => {
    created.push(opts);
    const t = { id: ++seq, windowId: opts.windowId ?? 3, ...opts };
    tabs.push(t);
    return t;
  };
  const chrome = {
    storage: { local, session },
    runtime: { onMessage: { addListener(fn) { listener = fn; } }, onInstalled: { addListener(fn) { installed = fn; } } },
    action: { async setBadgeText({text}) { badges.push(text); }, async openPopup() { calls.push("openPopup"); } },
    commands: { onCommand: { addListener(fn) { command = fn; } } },
    bookmarks: {
      get: async ids => [].concat(ids).map(get), getChildren: async id => { get(id); return children(id); },
      getSubTree: async id => { calls.push("tree"); return [tree(get(id))]; },
      create: async ({parentId, title, url}) => add(parentId, title, url),
      update: async (id, obj) => Object.assign(get(id), obj),
      move: async (id, {parentId}) => Object.assign(get(id), {parentId}),
      remove: async id => { nodes.splice(nodes.indexOf(get(id)), 1); },
      removeTree: async id => { const ids = new Set([id]); for (const n of nodes) if (ids.has(n.parentId)) ids.add(n.id); nodes.splice(0,nodes.length,...nodes.filter(n=>!ids.has(n.id))); },
      search: async ({query}) => nodes.filter(n => n.title === query)
    },
    tabs: {
      get: async id => tabs.find(t => t.id === id),
      query: async q => tabs.filter(t => (!q.active || t.active) && (!q.windowId || q.windowId === t.windowId)),
      create, remove: async id => { const idx = tabs.findIndex(t => t.id === id); if (idx < 0) throw Error("Gone"); tabs.splice(idx, 1); },
      update: async (id, props) => Object.assign(tabs.find(t => t.id === id), props)
    },
    windows: {
      get: async id => ({id}), getCurrent: async () => ({id: 3}),
      create: async ({url}) => ({id: 8, tabs: [await create({url,windowId:8})]})
    },
    permissions: { contains: async () => false }
  };
  function restart() {
    const scope = vm.createContext({ chrome, console, URL, setTimeout: (fn,ms) => {
      const timer = setTimeout(fn,ms);
      if (ms >= 2000) timer.unref();
      return timer;
    }, clearTimeout, crypto, structuredClone, TextEncoder });
    const load = file => vm.runInContext(fs.readFileSync(path.join(__dirname, "..",file),"utf8"),scope,{filename:file});
    scope.importScripts = (...files) => files.forEach(load);
    load("background.js");
    return scope;
  }
  const scope = restart();
  const send = (action,args = {}) => new Promise((resolve,reject) => {
    if (listener({action,...args},{},resolve) !== true) reject(Error("Async channel closed"));
  });
  const pack = async (title, count = 1) => {
    const root = await scope.getOrCreateRootFolderId();
    const p = add(root,title);
    for (let i=0; i<count; i++) add(p.id,"Title " + i,"https://page.test/" + i);
    return p.id;
  };
  const tab = (url, options = {}) => tabs.push({id: ++seq, url, title:"Fallback", active:true, windowId:3, ...options});
  return {chrome, scope, restart, send, pack, add, tab, nodes, tabs, settings, session:session.data, created, badges, calls,
    command: name => command(name, tabs[0]), install: () => installed({reason:"update"}) };
}

test("R10: simultaneous first saves share one root and never create a shelf", async () => {
  const f = fixture();
  f.tab("https://a.test/", {windowId: 4}); f.tab("https://b.test/", {windowId: 5});
  await Promise.all([f.send("saveCurrentWindow", {label: "A", windowId: 4}), f.send("getPopupState"),
    f.send("saveCurrentWindow", {label: "B", windowId: 5})]);
  assert.deepEqual(f.nodes.filter(n => !n.url).map(n => n.title), ["Tab Packs", "A", "B"]);
  assert.equal(f.settings.bookshelfFolderId, undefined);
});

test("R9: a legacy shelf stays hidden by name without writing a hint, even beside a namesake pack", async () => {
  const f = fixture();
  const root = f.add(undefined, "Tab Packs");
  const shelf = f.add(root.id, "Bookshelf");
  f.add(shelf.id, "Reading", "https://page.test/");
  const before = structuredClone(f.nodes);
  f.tab("https://test/");
  const save = await f.send("saveCurrentWindow", {label: "Bookshelf"});
  f.restart();
  assert.deepEqual(Array.from(await f.send("listSessions"), p => p.id), [save.folderId]);
  assert.equal(f.settings.bookshelfFolderId, undefined);
  assert.deepEqual(f.nodes.slice(0, before.length), before);
});

test("A stored shelf ID protects a renamed folder and refuses stale pack actions", async () => {
  const f = fixture({ skipDuplicates: false });
  const folderId = await f.pack("Reading");
  f.settings.bookshelfFolderId = folderId;
  const before = structuredClone(f.nodes);
  f.tab("https://test/");
  for (const action of ["renameSession", "addCurrentWindowToExistingPack", "deleteSession", "deletePackItems",
    "listBookshelf", "deleteBookshelfItem", "clearBookshelf", "openAllBookshelf", "addUrlToBookshelf"]) {
    assert.ok((await f.send(action, {folderId, title: "New", ids: [f.nodes.at(-1).id], url: "https://url/"})).error, action);
  }
  assert.equal((await f.send("listSessions")).length, 0);
  assert.equal((await f.send("exportBackup")).data.packs.length, 0);
  assert.deepEqual(f.nodes, before);
  assert.equal(f.settings.bookshelfFolderId, folderId);
  assert.equal(f.settings.skipDuplicates, false);
});

test("P2: one popup snapshot, one tree, and no hidden links or favicon reads", async () => {
  const f=fixture({faviconCache:{stale:"url"}});
  await f.pack("Pack");
  const result=await f.send("getPopupState");
  assert.equal(result.packs?.length,1);
  assert.equal(result.packs[0].count,1);
  assert.equal(result.settings.filterPacks,true);
  assert.equal(f.calls.filter(c=>c==="tree").length,1);
  assert.equal(f.settings.bookshelfFolderId, undefined);
  assert.ok(!JSON.stringify(result).includes("https://page"));
  assert.ok(!f.chrome.storage.local.reads.flat().includes("faviconCache"));
});

test("An empty popup batches preferences with ordering and keeps Undo reads separate", async () => {
  const f = fixture({ confirmThreshold: -1, sortPacks: "recent", packOrder: ["old"] });
  await settle();
  const { local, session } = f.chrome.storage;
  local.reads.length = session.reads.length = 0;
  const state = await f.send("getPopupState");
  assert.equal(state.settings.confirmThreshold, 20);
  assert.equal(state.settings.sortPacks, "recent");
  assert.ok(!("packOrder" in state.settings));
  assert.equal(local.reads.length, 2);
  assert.deepEqual(structuredClone(session.reads), [
    "lastSaveUndo", "deleteUndoIndex", ["popupNotice", "pendingRestore", "restoreJobs"]
  ]);
});

test("Popup sorting follows current preferences without changing standalone pack lists", async () => {
  const f = fixture();
  const z = await f.pack("Z"), a = await f.pack("A"), b = await f.pack("B");
  f.settings.packOrder = [z, b, a];
  f.settings.packLastOpened = { [b]: 10, [a]: 5 };
  await settle();
  const { local, session } = f.chrome.storage;
  for (const [sort, expected] of [["manual", [z, b, a]], ["name", [a, b, z]], ["recent", [b, a, z]]]) {
    f.settings.sortPacks = sort;
    local.reads.length = session.reads.length = 0;
    const state = await f.send("getPopupState");
    assert.equal(state.settings.sortPacks, sort);
    assert.deepEqual(Array.from(state.packs, p => p.id), expected);
    assert.deepEqual([local.reads.length, session.reads.length], [3, 3]);
    local.reads.length = session.reads.length = 0;
    assert.deepEqual(Array.from(await f.send("listSessions"), p => p.id), expected);
    assert.deepEqual([local.reads.length, session.reads.length], [4, 0]);
  }
});

test("A failed popup settings read can retry with fresh preferences and pack order", async () => {
  const f = fixture();
  const first = await f.pack("First"), second = await f.pack("Second");
  const { local } = f.chrome.storage;
  const get = local.get;
  local.get = async function(keys) {
    if (keys.includes("packOrder")) throw Error("Storage busy");
    return get.call(this, keys);
  };
  assert.match((await f.send("getPopupState")).error, /Storage busy/);
  local.get = get;
  Object.assign(f.settings, { packOrder: [first, second], confirmThreshold: 8 });
  const state = await f.send("getPopupState");
  assert.equal(state.settings.confirmThreshold, 8);
  assert.deepEqual(Array.from(state.packs, p => p.id), [first, second]);
});

test("Popup Undo skips empty saves, expired deletes and shelf entries without pruning", async () => {
  const f = fixture({ bookshelfFolderId: "shelf" });
  const until = Date.now() + 15000;
  f.session.lastSaveUndo = { tabs: [] };
  f.session.deleteUndoIndex = [
    { id: "old", parentId: "root", until: 0 },
    { id: "legacy", parentId: "shelf", until },
    { id: "current", parentId: "root", until }
  ];
  await settle();
  const { local, session } = f.chrome.storage;
  local.reads.length = session.reads.length = 0;
  const state = await f.send("getPopupState");
  assert.equal(state.saves.length, 0);
  assert.deepEqual(Array.from(state.deletes, d => d.id), ["current"]);
  assert.equal(f.session.deleteUndoIndex.length, 3);
  assert.deepEqual([local.reads.length, session.reads.length], [3, 3]);
  f.session.deleteUndoIndex = [{ id: "old", parentId: "root", until: 0 }];
  local.reads.length = session.reads.length = 0;
  assert.equal((await f.send("getPopupState")).deletes.length, 0);
  assert.deepEqual([local.reads.length, session.reads.length], [2, 3]);
});

test("Without session storage, popup Undo reads local saves but never a local delete index", async () => {
  const f = fixture({
    lastSaveUndo: { at: Date.now(), label: "Work", tabs: [{ url: "https://page.test/" }] },
    deleteUndoIndex: [{ id: "old", parentId: "root", until: Date.now() + 15000 }]
  });
  await settle();
  const { local, session } = f.chrome.storage;
  local.reads.length = session.reads.length = 0;
  delete f.chrome.storage.session;
  const state = await f.send("getPopupState");
  assert.equal(state.saves[0].label, "Work");
  assert.equal(state.deletes.length, 0);
  assert.deepEqual([local.reads.length, session.reads.length], [4, 0]);
  assert.ok(!local.reads.flat().includes("deleteUndoIndex"));
});

test("P3: upgrade clears only the disposable cache, and rerunning is harmless", async () => {
  const f=fixture({faviconCache:{abc:"data:x"}, packOrder:["1"], "packMeta:1":{groups:{}}, keep:"unrelated"});
  await f.scope.migrateFaviconCache();
  assert.equal(f.settings.faviconCache,undefined);
  const stored=structuredClone(f.settings);
  await f.scope.migrateFaviconCache();
  assert.deepEqual(f.settings,stored);
  assert.equal(f.settings.keep,"unrelated");
  assert.deepEqual(f.settings.packOrder,["1"]);
  assert.deepEqual(f.settings["packMeta:1"],{groups:{}});
});

test("A worker start clears the old favicon cache without an install or browser startup event", async () => {
  const f = fixture({ faviconCache: { old: "icon" }, includePinned: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.settings.faviconCache, undefined);
  assert.equal(f.settings.faviconCacheCleared, true);
  f.restart();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.chrome.storage.local.writes.filter(w => w.faviconCacheCleared).length, 1);
  assert.equal(f.settings.includePinned, true);
});

test("P3: expand, save and append paths neither fetch nor write the legacy key", async () => {
  const f=fixture({faviconCache:{abc:"x"}});
  const folderId=await f.pack("Work");
  f.tab("https://site.test/",{favIconUrl:"data:xxx"});
  for (const action of ["getSessionItems","addCurrentWindowToExistingPack","saveCurrentWindow"]) {
    assert.equal((await f.send(action,{folderId})).error,undefined,action);
  }
  const local=f.chrome.storage.local;
  assert.equal(local.reads.flat().some(k=>k==="faviconCache"||k==null),false);
  assert.equal(local.writes.some(obj=>"faviconCache" in obj),false);
});

test("R2 and R3: concurrent saves claim one window once, preserving undo in that window", async () => {
  const f=fixture(); f.tab("https://site.test/",{windowId:7});
  const [first, second] = await Promise.all([f.send("saveCurrentWindow",{label:"A"}),f.send("saveCurrentWindow",{label:"B"})]);
  assert.equal(first.label, "A");
  assert.equal(second.error, "Already saving this window");
  assert.equal(second.folderId, undefined);
  assert.equal(second.undoMs, undefined);
  assert.equal(f.session.lastSaveUndo.folderId, first.folderId);
  assert.equal((await f.send("listSessions")).length,1);
  assert.equal(f.created.length,1);
  assert.equal(f.created[0].windowId,7);
  f.restart();
  assert.equal((await offeredUndo(f)).count,1);
  assert.equal((await f.send("undoLastSave")).reopened,1);
  assert.equal(f.created.at(-1).windowId,7);
});

test("A delayed tab query cannot turn an overlapping request into a second pack", async () => {
  const f = fixture();
  f.tab("https://work.test/");
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const create = f.chrome.bookmarks.create;
  f.chrome.bookmarks.create = async node => {
    if (node.url) { started.resolve(); await finish.promise; }
    return create(node);
  };
  const first = f.send("saveCurrentWindow", { label: "First" });
  await started.promise;
  const query = f.chrome.tabs.query;
  f.chrome.tabs.query = async options => {
    const tabs = await query(options);
    if (options.currentWindow) await first;
    return tabs;
  };
  const second = f.send("saveCurrentWindow", { label: "Second" });
  finish.resolve();
  assert.equal((await second).error, "Already saving this window");
  assert.equal((await f.send("listSessions")).length, 1);
  assert.equal(f.session.lastSaveUndo.folderId, (await first).folderId);
});

test("R4: local quota after bookmarking leaves a success, warning, working Undo and correct shortcut", async () => {
  const f=fixture(); await f.send("listSessions");
  f.tab("https://site.test/",{pinned:true});
  f.chrome.storage.local.set=async ()=>{throw Error("QUOTA_BYTES quota exceeded");};
  const result=await f.send("saveCurrentWindow",{includePinned:true});
  assert.equal(result.savedCount,1);
  assert.match(result.warning,/storage.*full/i);
  assert.ok(await offeredUndo(f));
  assert.equal(f.session.lastSavedFallback,result.folderId);
});

test("Alt+S excludes pins by default even after an upgrade with the popup checkbox saved", async () => {
  for (const stored of [{}, { includePinned: true }, { rememberPinned: true, includePinned: false }]) {
    const f = fixture(stored);
    f.tab("https://pin.test/", { pinned: true });
    f.tab("https://plain.test/");
    await f.command("save_tabs");
    assert.deepEqual(f.nodes.filter(n => n.url).map(n => n.url), ["https://plain.test/"]);
    assert.equal(f.tabs[0].url, "https://pin.test/");
    assert.deepEqual(f.session.lastSaveUndo.tabs.map(t => t.url), ["https://plain.test/"]);
  }
});

test("Alt+S can include pins independently, honors protected hosts and shows count", async ()=>{
  const f=fixture({shortcutIncludePinned:true,rememberPinned:false,includePinned:false,neverClose:true,neverCloseSites:["mail.test"]});
  f.tab("https://mail.test/"); f.tab("https://other.test/",{pinned:true});
  await f.command("save_tabs");
  assert.equal(f.nodes.filter(n=>n.url).length,2);
  assert.deepEqual(f.tabs.filter(t=>t.url.startsWith("https")).map(t=>t.url),["https://mail.test/"]);
  assert.ok(f.badges.includes("2"));
  assert.equal(f.session.lastSaveUndo.tabs.length,1);
});

test("With remembering and badges off, Alt+S still excludes pins by default",async()=>{
  const f=fixture({rememberPinned:false,shortcutBadge:false});
  f.tab("https://pinned.test/",{pinned:true}); f.tab("https://plain.test/");
  await f.command("save_tabs");
  assert.deepEqual(f.nodes.filter(n=>n.url).map(n=>n.url),["https://plain.test/"]);
  assert.ok(!f.badges.some(Boolean));
});

test("Popup saves honor the checkbox even when Alt+S has the opposite setting", async () => {
  for (const includePinned of [true, false]) {
    const f = fixture({ shortcutIncludePinned: !includePinned });
    f.tab("https://pin.test/", { pinned: true });
    f.tab("https://plain.test/");
    const saved = await f.send("saveCurrentWindow", { includePinned });
    assert.equal(saved.savedCount, includePinned ? 2 : 1);
    assert.equal(f.tabs.some(t => t.pinned), !includePinned);
  }
});

test("R8: stale last id falls back to newest pack even in name sort, restores in new window",async()=>{
  const f=fixture({lastSavedFolderId:"gone",sortPacks:"name",restoreNewWindow:true});
  await f.pack("A"); const latest=await f.pack("Z");
  await f.command("restore_last");
  assert.equal(f.created[0]?.windowId,8);
  assert.ok(f.settings.packLastOpened?.[latest]);
  assert.ok(f.badges.includes("1"));
});

test("R8: no packs produces shortcut feedback and no new tabs", async ()=>{
  const f=fixture(); await f.command("restore_last");
  assert.equal(f.created.length,0);
  assert.ok(f.badges.includes("!"));
});

test("P1 and R14: popup acknowledgment precedes parallel, explicitly indexed creation",async()=>{
  const f=fixture();
  const folderId=await f.pack("Many",4);
  f.tab("https://current.test/");
  const gate=Promise.withResolvers(), create=f.chrome.tabs.create;
  f.chrome.tabs.create=async props=>{const tab=await create(props); await gate.promise; return tab;};
  const response=await Promise.race([f.send("openSession",{folderId}),new Promise(resolve=>setTimeout(()=>resolve({}),100))]);
  assert.equal(response.accepted,true);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(f.created.map(t=>t.index),[1,2,3,4]);
  assert.deepEqual(f.created.map(t=>t.url),[0,1,2,3].map(i=>"https://page.test/"+i));
  gate.resolve();
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok(f.settings.packLastOpened[folderId]);
});

test("Open uses the popup window for every tab even when another window has focus", async () => {
  const f = fixture();
  const folderId = await f.pack("Work", 2);
  f.tab("https://source.test/", { windowId: 7 });
  const unexpectedLookup = () => { throw Error("Worker must use the supplied window"); };
  f.chrome.windows.getCurrent = f.chrome.windows.getLastFocused = unexpectedLookup;
  const response = await f.send("openSession", { folderId, windowId: 7 });
  assert.equal(response.accepted, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.created.map(t => [t.windowId, t.index]), [[7, 1], [7, 2]]);
});

test("R17: exact threshold, refreshed count and Alt+R confirmation before creation", async ()=>{
  const f=fixture({confirmThreshold:2});
  const folderId=await f.pack("Many",3);
  assert.equal((await f.send("openSession",{folderId,confirmedCount:2})).needsConfirmation,true);
  await f.command("restore_last");
  assert.equal(f.created.length,0);
  assert.ok(f.calls.includes("openPopup"));
  const pending=(await f.send("getPopupState")).pendingRestore;
  assert.equal(pending.count,3);
  assert.equal((await f.send("openTabs",{tabs:[{url:"https://a/"},{url:"https://b/"}]})).opened,2);
  const result=await f.send("openSession",{folderId,confirmedCount:3});
  assert.equal(result.accepted,true);
});

test("One-shot never removes a partially opened pack and reports the count",async()=>{
  const f=fixture({oneShot:true});
  const folderId=await f.pack("Many",3);
  const create=f.chrome.tabs.create;
  f.chrome.tabs.create=opts=>opts.url.endsWith("/1")?Promise.reject(Error("Failed")):create(opts);
  await f.command("restore_last");
  assert.ok(f.nodes.some(n=>n.id===folderId));
  assert.equal(f.created.length,2);
  assert.match((await f.send("getPopupState")).notice,/2 of 3/);
});

test("One-shot removes only a completely restored pack",async()=>{
  const f=fixture({oneShot:true});
  const folderId=await f.pack("Many",2);
  await f.command("restore_last");
  assert.equal(f.nodes.some(n=>n.id===folderId),false);
  assert.equal(f.created.length,2);
});

test("Adding pages still skips duplicates within the window and across concurrent requests", async () => {
  const f = fixture({skipDuplicates: false});
  const folderId = await f.pack("Work", 0);
  f.tab("https://same.test/"); f.tab("https://same.test/");
  await Promise.all([1, 2].map(() => f.send("addCurrentWindowToExistingPack", {folderId})));
  assert.equal((await f.send("getSessionItems", {folderId})).length, 1);
});

test("Rename, manual order and recently opened sort use bookmark identity", async()=>{
  const f=fixture();
  await f.pack("Bookshelf", 0);
  const z=await f.pack("Z"), a=await f.pack("A");
  await f.send("reorderSessions",{orderedIds:[z,a]});
  f.settings.sortPacks="name";
  assert.equal((await f.send("listSessions"))[0].id,a);
  assert.equal((await f.send("renameSession",{folderId:z,title:"Bookshelf"})).error,undefined);
  f.settings.sortPacks="recent"; f.settings.packLastOpened={[z]:5};
  assert.equal((await f.send("listSessions"))[0].id,z);
  f.settings.sortPacks="manual";
  assert.equal((await f.send("listSessions"))[0].id,z);
  assert.equal((await f.send("listSessions"))[0].title,"Bookshelf");
});

test("Filtering searches pack titles, link titles and URLs with no startup search payload", async()=>{
  const f=fixture();
  const id=await f.pack("Zebra"); await f.pack("Empty",0);
  for(const query of ["zeb","TITLE 0","page.test"]) {
    const matches=await f.send("filterPacks",{query});
    assert.deepEqual(Array.from(matches),[id]);
  }
});

test("Keep a tab that navigates away while its original page is being saved", async () => {
  const f = fixture();
  f.tab("https://start.test/");
  const create = f.chrome.bookmarks.create;
  f.chrome.bookmarks.create = async node => {
    if (node.url) f.tabs[0].pendingUrl = "https://unsaved.test/";
    return create(node);
  };
  const result = await f.send("saveCurrentWindow");
  assert.equal(result.savedCount,1);
  assert.equal(result.closeFailed,1);
  assert.equal(f.tabs[0].pendingUrl,"https://unsaved.test/");
  assert.equal(await offeredUndo(f),undefined);
});

test("Alt+R confirmation survives worker restart, targets the original window and reports completion once", async () => {
  const f = fixture({confirmThreshold:1});
  f.tab("https://here.test/", {windowId:6});
  await f.pack("Group",2);
  await f.command("restore_last");
  const pending = f.session.pendingRestore;
  f.restart();
  const message = { at:pending.at, confirmedCount:2 };
  const reply = await f.send("confirmRestore",message);
  assert.equal(reply.accepted,true);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.created.length,2);
  assert.ok(f.created.every(t=>t.windowId===6));
  assert.ok(f.badges.includes("2"));
  assert.ok((await f.send("confirmRestore", message)).error);
  assert.equal(f.created.length,2);
});

test("A restarted worker reports interrupted restores without replaying tabs or removing the pack",async()=>{
  const f=fixture({oneShot:true});
  const id=await f.pack("Interrupted");
  f.session.restoreJobs={[id]:{count:1,at:Date.now()}};
  f.restart();
  assert.match((await f.send("getPopupState")).notice,/interrupted/);
  assert.equal(f.created.length,0);
  assert.ok(f.nodes.some(n=>n.id===id));
});

test("R13: the save record survives restart, retry opens only the failed URL",async()=>{
  const f=fixture();
  f.tab("https://a.test/"); f.tab("https://b.test/");
  const saved=await f.send("saveCurrentWindow",{label:"First"});
  f.restart();
  const create=f.chrome.tabs.create;
  f.chrome.tabs.create=props=>props.url.includes("b.test")?Promise.reject(Error("fail")):create(props);
  const attempt=await f.send("undoLastSave",{folderId:saved.folderId});
  assert.equal(attempt.failed,1);
  f.chrome.tabs.create=create;
  assert.equal((await f.send("undoLastSave",{folderId:saved.folderId})).reopened,1);
  assert.deepEqual(f.tabs.map(t=>t.url),["https://a.test/","https://b.test/"]);
});

test("Popup state includes the original deletion time for comparison with saves after restart", async () => {
  const f = fixture();
  const folderId = await f.pack("Work");
  const result = await f.send("deleteSession", { folderId });
  const at = f.session.deleteUndoIndex[0].until - 15000;
  assert.equal(result.undo.at, at);
  f.restart();
  const state = await f.send("getPopupState");
  assert.equal(state.deletes[0].at, at);
});

test("A legacy lastSaveUndo entry stays usable until a new save replaces it",async()=>{
  const f=fixture();
  const at=Date.now();
  f.session.lastSaveUndo={at,label:"Before",windowId:3,tabs:[{url:"https://old/"}]};
  assert.equal((await offeredUndo(f)).label,"Before");
  assert.equal((await f.send("undoLastSave",{at})).label,"Before");
  assert.equal(f.tabs.at(-1).url,"https://old/");
});

test("An interrupted cache eviction is retried until Chrome confirms the key is gone",async()=>{
  const f=fixture({faviconCache:{a:1}, includePinned:false});
  const local=f.chrome.storage.local;
  const remove=local.remove;
  local.remove=async()=>{};
  await assert.rejects(f.scope.migrateFaviconCache(),/clear/);
  assert.equal(f.settings.faviconCacheCleared,undefined);
  local.remove=remove;
  await f.install();
  assert.equal(f.settings.faviconCacheCleared,true);
  assert.equal(f.settings.includePinned,false);
});

test("R16: bookmark manager removals prune only affected order, dates and metadata",async()=>{
  const f=fixture();
  const removed=await f.pack("Removed"), other=await f.pack("Keep");
  const own="packMeta:"+removed, keep="packMeta:"+other;
  Object.assign(f.settings,{packOrder:[other,removed], packLastOpened:{[other]:3,[removed]:4},
    lastSavedFolderId:removed,[own]:{tabs:{}},[keep]:{tabs:{}}});
  const node=(await f.chrome.bookmarks.getSubTree(removed))[0];
  await f.chrome.bookmarks.removeTree(removed);
  await f.scope.onBookmarkRemoved(removed,{node,parentId:node.parentId});
  assert.deepEqual(f.settings.packOrder,[other]);
  assert.deepEqual(f.settings.packLastOpened,{[other]:3});
  assert.equal(f.settings.lastSavedFolderId,undefined);
  assert.equal(f.settings[own],undefined);
  assert.deepEqual(f.settings[keep],{tabs:{}});
});

test("Session storage failure still returns packs, with a visible warning about Undo",async()=>{
  const f=fixture();
  await f.pack("Work");
  const get = f.chrome.storage.session.get;
  f.chrome.storage.session.get=async()=>{throw Error("Session unavailable");};
  const state=await f.send("getPopupState");
  assert.ok(state.packs?.length);
  assert.match(state.notice,/Undo/i);
  assert.equal(state.saves.length, 0);
  assert.equal(state.deletes.length, 0);
  f.chrome.storage.session.get = get;
  f.session.lastSaveUndo = { at: Date.now(), label: "Retry", tabs: [{ url: "https://page.test/" }] };
  assert.equal((await f.send("getPopupState")).saves[0].label, "Retry");
});

test("R17: opening selected pages still honors the threshold and opt-out", async () => {
  const f = fixture({confirmThreshold: 1});
  const tabs = [{url: "https://one.test/"}, {url: "https://two.test/"}];
  assert.equal((await f.send("openTabs", {tabs})).needsConfirmation, true);
  assert.equal(f.created.length, 0);
  f.settings.confirmMany = false;
  assert.equal((await f.send("openTabs", {tabs})).opened, 2);
});

test("A stale shelf hint falls back to the name without changing the hint", async () => {
  const f = fixture({bookshelfFolderId: "gone"});
  await f.pack("Bookshelf");
  assert.equal((await f.send("listSessions")).length, 0);
  assert.equal(f.settings.bookshelfFolderId, "gone");
  assert.equal(f.nodes.filter(n => n.title === "Bookshelf").length, 1);
});

test("Saving or renaming a pack cannot create a missing shelf or hide the new pack", async () => {
  const f = fixture();
  const id = await f.pack("Work");
  f.tab("https://site.test/");
  assert.ok((await f.send("saveCurrentWindow", {label: "Bookshelf"})).error);
  assert.ok((await f.send("renameSession", {folderId: id, title: "Bookshelf"})).error);
  assert.deepEqual(f.nodes.filter(n => !n.url).map(n => n.title), ["Tab Packs", "Work"]);
  assert.equal(f.tabs.length, 1);
});

test("R17: Undo of a large save requires confirmation and keeps its record until accepted", async () => {
  const f=fixture({confirmThreshold:1});
  f.tab("https://a/"); f.tab("https://b/");
  const {folderId}=await f.send("saveCurrentWindow");
  const prompt=await f.send("undoLastSave",{folderId});
  assert.equal(prompt.needsConfirmation,true);
  assert.equal(prompt.count,2);
  assert.equal(f.created.length,1);
  assert.equal((await f.send("undoLastSave",{folderId,confirmedCount:2})).reopened,2);
});

test("A failed keep-open request leaves all bookmarked pages open, with an explicit count",async()=>{
  const f=fixture();
  f.tab("https://example.test/");
  f.chrome.tabs.create=async()=>{throw Error("Window no longer available");};
  const result=await f.send("saveCurrentWindow");
  assert.equal(result.savedCount,1);
  assert.equal(result.closeFailed,1);
  assert.equal(f.tabs.length,1);
  assert.equal(result.undoMs,0);
});

test("R8: fallback skips an empty folder if another saved pack can be opened", async () => {
  const f=fixture({lastSavedFolderId:"gone"});
  const id=await f.pack("Usable");
  await f.pack("Empty",0);
  await f.command("restore_last");
  assert.ok(f.settings.packLastOpened?.[id]);
});

test("R4: undo quota leaves a readable warning after the save popup closes",async()=>{
  const f=fixture();
  f.tab("https://site.test/");
  const storage=f.chrome.storage.session;
  const set=storage.set.bind(storage);
  storage.set=async values=>{
    if ("lastSaveUndo" in values) throw Error("QUOTA_BYTES");
    return set(values);
  };
  const result=await f.send("saveCurrentWindow",{label:"Keep"});
  assert.equal(result.savedCount,1);
  assert.match(result.warning,/Undo/);
  assert.match((await f.send("getPopupState")).notice,/Undo/);
});

test("Disabled backup actions cannot read or write the bookmark tree",async()=>{
  const f=fixture({fullBackup:false});
  for(const action of ["importBackup","exportBackup"]) {
    const result=await f.send(action);
    assert.match(result.error,/Settings/);
  }
  assert.equal(f.nodes.length,0);
});

test("Worker responds once even if the delayed restore fails after acceptance",async()=>{
  const f=fixture();
  const id=await f.pack("Failure");
  f.chrome.windows.create=async()=>{throw Error("Cannot create window");};
  const replies=[];
  assert.equal(await f.scope.restoreRequest({action:"openSessionInNewWindow",folderId:id},reply=>replies.push(reply)),undefined);
  assert.equal(replies.length,1);
  assert.equal(replies[0].accepted,true);
  assert.match((await f.send("getPopupState")).notice,/Cannot create window/);
});

// The folder's name and location belong to the user. Each of these runs against
// a renamed or moved folder, then checks that no other folder has appeared.
// The Chrome fakes resolve through promises. Drain their work before checking the result.
const settle = () => new Promise(resolve => setImmediate(resolve));
const titlesOf = list => Array.from(list, p => p.title);
const folders = f => f.nodes.filter(n => !n.url).map(n => n.title);

for (const [change, apply] of Object.entries({
  "rename": (f, id) => f.chrome.bookmarks.update(id, {title: "Reading trips"}),
  "move": (f, id) => f.chrome.bookmarks.move(id, {parentId: f.add(undefined, "Projects").id}),
  "move and rename": async (f, id) => {
    await f.chrome.bookmarks.move(id, {parentId: f.add(undefined, "Projects").id});
    await f.chrome.bookmarks.update(id, {title: "Reading trips"});
  },
  "rename and restart": async (f, id) => {
    await f.chrome.bookmarks.update(id, {title: "Reading trips"});
    f.restart();
  }
})) {
  test(`After a folder ${change}, every action still uses that folder`, async () => {
    const f = fixture();
    const work = await f.pack("Work", 2), home = await f.pack("Home");
    const root = f.settings.rootFolderId;
    await apply(f, root);
    const kept = structuredClone(f.nodes.find(n => n.id === root));
    const before = folders(f);

    assert.deepEqual(titlesOf(await f.send("listSessions")), ["Home", "Work"]);
    assert.deepEqual(titlesOf((await f.send("getPopupState")).packs), ["Home", "Work"]);
    assert.deepEqual(Array.from(await f.send("filterPacks", {query: "work"})), [work]);
    await f.send("reorderSessions", {orderedIds: [work, home]});
    assert.deepEqual(titlesOf(await f.send("listSessions")), ["Work", "Home"]);
    assert.equal((await f.send("renameSession", {folderId: home, title: "House"})).title, "House");

    const data = (await f.send("exportBackup")).data;
    assert.deepEqual(titlesOf(data.packs), ["Work", "House"]);

    const removed = await f.send("deleteSession", {folderId: work});
    assert.equal(removed.deleted, true);
    assert.equal((await f.send("undoDelete", {id: removed.undo.id})).restored, 1);
    const again = (await f.send("listSessions")).find(p => p.title === "Work");
    assert.equal(again.count, 2);
    const page = (await f.send("getSessionItems", {folderId: again.id}))[0];
    const link = await f.send("deletePackItems", {folderId: again.id, ids: [page.id]});
    assert.equal((await f.send("undoDelete", {id: link.undo.id})).restored, 1);

    f.tab("https://new.test/");
    assert.equal((await f.send("addCurrentWindowToExistingPack", {folderId: home})).added, 1);
    const saved = await f.send("saveCurrentWindow", {label: "Saved"});
    assert.equal(f.nodes.find(n => n.id === saved.folderId).parentId, root);
    assert.equal((await f.send("undoLastSave", {folderId: saved.folderId})).reopened, 1);
    await f.command("restore_last");
    assert.equal(f.tabs.filter(t => t.url === "https://new.test/").length, 2);

    assert.equal((await f.send("importBackup", {data})).packs, 2);
    assert.deepEqual(f.nodes.find(n => n.id === root), kept);
    assert.deepEqual(folders(f).filter(t => t === "Tab Packs"), before.filter(t => t === "Tab Packs"));
    assert.equal(f.nodes.filter(n => !n.url && n.parentId === root).length, 5);
  });
}

test("Reading packs never creates a folder, and the first save creates one", async () => {
  const f = fixture();
  const state = await f.send("getPopupState");
  assert.equal(state.packs.length, 0);
  assert.equal((await f.send("listSessions")).length, 0);
  assert.equal((await f.send("filterPacks", {query: "a"})).length, 0);
  assert.equal((await f.send("exportBackup")).data.packs.length, 0);
  await f.command("restore_last");
  assert.match((await f.send("getPopupState")).notice, /no saved tabs/);
  assert.equal(f.nodes.length, 0);

  f.tab("https://first.test/");
  const saved = await f.send("saveCurrentWindow", {label: "First"});
  assert.deepEqual(folders(f), ["Tab Packs", "First"]);
  // The new folder is remembered at once, so an immediate rename is safe.
  await f.chrome.bookmarks.update(f.settings.rootFolderId, {title: "Mine"});
  assert.equal((await f.send("listSessions"))[0].id, saved.folderId);
});

test("A deleted folder falls back to one named Tab Packs, then to a new one on save", async () => {
  const f = fixture({rootFolderId: "gone"});
  const other = f.add(undefined, "Tab Packs");
  f.add(f.add(other.id, "Synced").id, "Page", "https://synced.test/");
  assert.deepEqual(titlesOf(await f.send("listSessions")), ["Synced"]);
  assert.equal(f.settings.rootFolderId, other.id);

  await f.chrome.bookmarks.removeTree(other.id);
  assert.equal((await f.send("getPopupState")).packs.length, 0);
  assert.equal(f.nodes.length, 0);
  f.tab("https://later.test/");
  await f.send("saveCurrentWindow", {label: "Later"});
  assert.deepEqual(folders(f), ["Tab Packs", "Later"]);
});

test("A remembered ID that now belongs to a bookmark is ignored", async () => {
  const f = fixture();
  const link = f.add(undefined, "Tab Packs", "https://link.test/");
  f.settings.rootFolderId = link.id;
  assert.equal((await f.send("listSessions")).length, 0);
  assert.equal(f.nodes.length, 1);
  const root = f.add(undefined, "Tab Packs");
  f.add(root.id, "Work");
  f.tab("https://site.test/");
  const saved = await f.send("saveCurrentWindow", {label: "New"});
  assert.equal(f.nodes.find(n => n.id === saved.folderId).parentId, root.id);
  assert.deepEqual(folders(f), ["Tab Packs", "Work", "New"]);
});

test("A remembered ID that Chrome gave to another folder is ignored", async () => {
  const f = fixture();
  const recipes = f.add(undefined, "Recipes"), root = f.add(undefined, "Tab Packs");
  Object.assign(recipes, {dateAdded: 1000}); Object.assign(root, {dateAdded: 2000});
  f.add(recipes.id, "Dinner"); f.add(root.id, "Work");
  Object.assign(f.settings, {rootFolderId: recipes.id, rootDates: {[recipes.id]: 2000}});
  assert.deepEqual(titlesOf(await f.send("listSessions")), ["Work"]);
  assert.equal(f.settings.rootFolderId, root.id);
  // The right folder is recognized by its date after a rename.
  await f.chrome.bookmarks.update(root.id, {title: "Mine"});
  assert.deepEqual(titlesOf(await f.send("listSessions")), ["Work"]);
});

test("A failed or slow folder lookup never creates or picks another folder", async () => {
  const f = fixture();
  await f.pack("Work");
  const root = f.settings.rootFolderId;
  await f.chrome.bookmarks.update(root, {title: "Mine"});
  const decoy = f.add(undefined, "Tab Packs");
  f.tab("https://site.test/");
  const before = structuredClone(f.nodes), hint = structuredClone(f.settings);
  const get = f.chrome.bookmarks.get;
  f.chrome.bookmarks.get = async () => { throw Error("Bookmarks are busy."); };
  assert.match((await f.send("getPopupState")).error, /busy/);
  assert.match((await f.send("saveCurrentWindow", {label: "Lost?"})).error, /busy/);
  assert.deepEqual(f.nodes, before);
  assert.deepEqual(f.settings, hint);
  assert.equal(f.tabs.length, 1);

  f.chrome.bookmarks.get = async id => { await settle(); return get(id); };
  const [state, saved] = await Promise.all([f.send("getPopupState"), f.send("saveCurrentWindow", {label: "Next"})]);
  assert.ok(titlesOf(state.packs).includes("Work"));
  assert.equal(f.nodes.find(n => n.id === saved.folderId).parentId, root);
  assert.equal(f.nodes.filter(n => n.parentId === decoy.id).length, 0);
  assert.deepEqual(folders(f), ["Mine", "Work", "Tab Packs", "Next"]);
});

function twoFolders() {
  const f = fixture();
  const a = f.add(undefined, "Tab Packs"), b = f.add(f.add(undefined, "Synced").id, "Tab Packs");
  const near = f.add(a.id, "Near"), far = f.add(b.id, "Far");
  f.add(near.id, "One", "https://near.test/");
  f.add(far.id, "Two", "https://far.test/2");
  f.add(far.id, "Three", "https://far.test/3");
  f.settings.rootFolderId = a.id;
  return {f, a, b, near, far};
}

test("Packs in a second Tab Packs folder are listed, and each action stays in its own folder", async () => {
  const {f, a, b, near, far} = twoFolders();
  assert.deepEqual(titlesOf(await f.send("listSessions")).sort(), ["Far", "Near"]);
  await f.send("reorderSessions", {orderedIds: [far.id, near.id]});
  assert.deepEqual(titlesOf((await f.send("exportBackup")).data.packs), ["Far", "Near"]);
  assert.equal((await f.send("renameSession", {folderId: far.id, title: "Farther"})).title, "Farther");

  assert.equal((await f.send("openSession", {folderId: far.id, windowId: 3})).accepted, true);
  await settle();
  assert.deepEqual(f.created.map(t => t.url), ["https://far.test/2", "https://far.test/3"]);

  const removed = await f.send("deleteSession", {folderId: far.id});
  assert.equal(removed.deleted, true);
  assert.deepEqual(titlesOf(await f.send("listSessions")), ["Near"]);
  await f.send("undoDelete", {id: removed.undo.id});
  const back = f.nodes.find(n => n.title === "Farther");
  assert.equal(back.parentId, b.id);
  assert.equal(f.nodes.filter(n => n.parentId === back.id).length, 2);

  f.tabs.length = 0;
  f.tab("https://site.test/");
  const saved = await f.send("saveCurrentWindow", {label: "New"});
  assert.equal(f.nodes.find(n => n.id === saved.folderId).parentId, a.id);
  await f.send("importBackup", {data: (await f.send("exportBackup")).data});
  assert.deepEqual(f.settings.packOrder.slice(0, 3).sort(), [near.id, back.id, saved.folderId].sort());
  assert.deepEqual([a, b].map(n => [n.title, f.nodes.includes(n)]), [["Tab Packs", true], ["Tab Packs", true]]);
  assert.equal(f.nodes.filter(n => n.parentId === b.id).length, 1);
});

test("Renaming or moving either of two Tab Packs folders keeps both in the list", async () => {
  const {f, a, b} = twoFolders();
  await f.send("getPopupState");
  await f.chrome.bookmarks.update(b.id, {title: "Laptop packs"});
  f.restart();
  assert.deepEqual(titlesOf(await f.send("listSessions")).sort(), ["Far", "Near"]);
  await f.chrome.bookmarks.update(a.id, {title: "Desktop packs"});
  await f.chrome.bookmarks.move(b.id, {parentId: a.id});
  assert.deepEqual(titlesOf(await f.send("listSessions")).sort(), ["Far", "Near"]);
  assert.ok((await f.send("deleteSession", {folderId: b.id})).error);
  await f.chrome.bookmarks.removeTree(a.id);
  assert.equal((await f.send("listSessions")).length, 0);
});

test("A pack that holds another packs folder is listed and backed up, but not deleted", async () => {
  const {f, a, far} = twoFolders();
  await f.send("getPopupState");
  await f.chrome.bookmarks.move(a.id, {parentId: far.id});
  assert.deepEqual(titlesOf(await f.send("listSessions")).sort(), ["Far", "Near"]);
  const data = (await f.send("exportBackup")).data;
  assert.deepEqual(titlesOf(data.packs).sort(), ["Far", "Near"]);
  assert.equal(data.packs.find(p => p.title === "Far").children.length, 2);
  const before = structuredClone(f.nodes);
  assert.match((await f.send("deleteSession", {folderId: far.id})).error, /bookmarks changed/);
  assert.deepEqual(f.nodes, before);
});

test("A pack named Tab Packs stays a pack", async () => {
  const f = fixture();
  const id = await f.pack("Tab Packs", 2);
  const root = f.settings.rootFolderId;
  delete f.settings.rootFolderId;
  f.chrome.bookmarks.search = async () => f.nodes.filter(n => n.title === "Tab Packs").reverse();
  const packs = await f.send("listSessions");
  assert.deepEqual(Array.from(packs, p => [p.id, p.count]), [[id, 2]]);
  assert.equal(f.settings.rootFolderId, root);
  assert.equal((await f.send("deleteSession", {folderId: id})).deleted, true);
});

test("Packs hidden by an earlier rename come back when the folder gets its old name", async () => {
  const f = fixture();
  await f.pack("Work");
  const old = f.settings.rootFolderId;
  // Earlier versions made an empty replacement and remembered that one.
  f.nodes.find(n => n.id === old).title = "Mine";
  const empty = f.add(undefined, "Tab Packs");
  f.settings.rootFolderId = empty.id;
  assert.equal((await f.send("listSessions")).length, 0);
  await f.chrome.bookmarks.update(old, {title: "Tab Packs"});
  assert.deepEqual(titlesOf(await f.send("listSessions")), ["Work"]);
  await f.chrome.bookmarks.removeTree(empty.id);
  await f.chrome.bookmarks.update(old, {title: "Mine"});
  assert.deepEqual(titlesOf(await f.send("listSessions")), ["Work"]);
  assert.deepEqual(folders(f), ["Mine", "Work"]);
});


function groupApi(f) {
  const groups = [];
  f.chrome.tabs.group = async ({ tabIds, createProperties }) => {
    const id = 100 + groups.length;
    groups.push({ id, tabIds: [...tabIds], windowId: createProperties.windowId });
    return id;
  };
  f.chrome.tabGroups = {
    get: async () => ({ title: "Docs", color: "green" }),
    update: async (id, props) => Object.assign(groups.find(g => g.id === id), props)
  };
  return groups;
}

test("Open restores saved pins and groups in this window without touching existing tabs", async () => {
  const f = fixture();
  const groups = groupApi(f);
  const folderId = await f.pack("Work", 4);
  const [a, b, c] = f.nodes.filter(n => n.url);
  f.settings["packMeta:" + folderId] = {
    tabs: { [a.id]: { pinned: true, groupKey: "" }, [b.id]: { pinned: false, groupKey: "5" }, [c.id]: { pinned: false, groupKey: "5" } },
    groups: { 5: { title: "Docs", color: "green" } }
  };
  f.tab("https://mine.test/", { pinned: true });
  f.tab("https://grouped.test/", { groupId: 7 });
  const mine = structuredClone(f.tabs);
  await f.send("openSession", { folderId, windowId: 3 });
  await settle();
  assert.deepEqual(f.created.map(t => !!t.pinned), [true, false, false, false]);
  assert.equal(groups.length, 1);
  const added = f.tabs.slice(2);
  assert.deepEqual(groups[0].tabIds, [added[1].id, added[2].id]);
  assert.equal(groups[0].title, "Docs");
  assert.deepEqual(f.tabs.slice(0, 2), mine);
});

test("Open keeps pins and groups for a subset of a pack", async () => {
  const f = fixture();
  const groups = groupApi(f);
  const folderId = await f.pack("Work", 3);
  const [a, b] = f.nodes.filter(n => n.url);
  const meta = { tabs: { [a.id]: { pinned: true, groupKey: "" }, [b.id]: { pinned: false, groupKey: "g" } }, groups: { g: { title: "G", color: "red" } } };
  f.settings["packMeta:" + folderId] = meta;
  await f.scope.openSession({ folderId, windowId: 3, items: [b] });
  assert.deepEqual(f.created.map(t => [t.url, !!t.pinned]), [[b.url, false]]);
  assert.equal(groups.length, 1);
});

test("Open with shared pins does not duplicate a pin already in the window", async () => {
  const f = fixture({ mirrorPinnedTabs: true, pinnedUrls: [], pinListInitialized: true });
  groupApi(f);
  f.chrome.windows.get = async id => ({ id, type: "normal" });
  const folderId = await f.pack("Work", 2);
  const [a] = f.nodes.filter(n => n.url);
  f.settings["packMeta:" + folderId] = { tabs: { [a.id]: { pinned: true, groupKey: "" } }, groups: {} };
  f.tab(a.url, { pinned: true });
  await f.send("openSession", { folderId, windowId: 3 });
  await settle();
  assert.equal(f.tabs.filter(t => t.url === a.url).length, 1);
  assert.equal(f.tabs.length, 2);
});

const offeredUndo = async f => (await f.send("getPopupState")).saves[0];

function ageUndo(f, ms = 3600000) {
  f.session.lastSaveUndo.at -= ms;
}

async function savePack(f, urls, label = "Work") {
  for (const url of urls) f.tab(url);
  return f.send("saveCurrentWindow", { label, windowId: 3 });
}

test("Undo stays available after the toast time and survives a worker restart", async () => {
  const f = fixture();
  const { folderId } = await savePack(f, ["https://a.test/"]);
  ageUndo(f);
  f.restart();
  const undo = await offeredUndo(f);
  assert.equal(undo?.folderId, folderId);
  assert.equal(undo.remainingMs, 0);
  assert.equal((await f.send("undoLastSave", { folderId })).reopened, 1);
  assert.equal(await offeredUndo(f), undefined);
});

test("The next save replaces the Undo, including a save that closes nothing", async () => {
  const f = fixture({ neverClose: true, neverCloseSites: ["kept.test"] });
  const first = await savePack(f, ["https://a.test/"], "First");
  const second = await savePack(f, ["https://b.test/"], "Second");
  assert.equal((await offeredUndo(f)).folderId, second.folderId);
  assert.match((await f.send("undoLastSave", { folderId: first.folderId })).error, /no longer/);
  f.tabs.splice(0);
  await savePack(f, ["https://kept.test/"], "Third");
  assert.equal(await offeredUndo(f), undefined);
});

test("Undo skips tabs that are already open again, but not ones that stayed open", async () => {
  const f = fixture();
  f.tab("https://same.test/", { windowId: 9 });
  const { folderId } = await savePack(f, ["https://same.test/", "https://same.test/", "https://b.test/"]);
  ageUndo(f);
  f.tab("https://same.test/", { windowId: 4 }); // the user opened one copy again
  const before = f.created.length;
  const result = await f.send("undoLastSave", { folderId });
  assert.equal(result.reopened, 2);
  assert.equal(result.reused, 1);
  assert.deepEqual(f.created.slice(before).map(t => t.url).sort(), ["https://b.test/", "https://same.test/"]);
});

test("Undo after the whole pack was opened again creates nothing", async () => {
  const f = fixture();
  const { folderId } = await savePack(f, ["https://a.test/", "https://b.test/"]);
  await f.send("openSession", { folderId, windowId: 3 });
  await settle();
  const count = f.tabs.length, created = f.created.length;
  const result = await f.send("undoLastSave", { folderId });
  assert.deepEqual([result.reopened, result.reused], [0, 2]);
  assert.equal(f.tabs.length, count);
  assert.equal(f.created.length, created);
});

test("Undo never changes an edited, renamed or deleted pack", async () => {
  for (const change of ["edited", "renamed", "deleted"]) {
    const f = fixture();
    const { folderId } = await savePack(f, ["https://a.test/", "https://b.test/"]);
    if (change === "edited") f.add(folderId, "New", "https://new.test/");
    if (change === "renamed") await f.send("renameSession", { folderId, title: "Later" });
    if (change === "deleted") await f.chrome.bookmarks.removeTree(folderId);
    const before = structuredClone(f.nodes);
    const result = await f.send("undoLastSave", { folderId });
    assert.equal(result.reopened, 2, change);
    assert.deepEqual(f.nodes, before, change);
    assert.equal(result.packTitle, change === "deleted" ? null : change === "renamed" ? "Later" : "Work", change);
  }
});

test("A retried Undo reopens the failed copy of a duplicate tab", async () => {
  const f = fixture();
  const { folderId } = await savePack(f, ["https://d.test/", "https://d.test/"]);
  const create = f.chrome.tabs.create;
  let calls = 0;
  f.chrome.tabs.create = props => ++calls === 2 ? Promise.reject(Error("fail")) : create(props);
  assert.equal((await f.send("undoLastSave", { folderId })).failed, 1);
  assert.equal((await f.send("undoLastSave", { folderId })).reopened, 1);
  assert.equal(f.tabs.filter(t => t.url === "https://d.test/").length, 2);
});

test("A backup skips a bookmark that is not a web or file link and names it", async () => {
  const f = fixture();
  const folderId = await f.pack("Reading", 2);
  const bad = f.add(folderId, "Bookmarklet", "javascript:void(0)");
  f.add(folderId, "", "chrome://version/");
  f.settings["packMeta:" + folderId] = { tabs: { [bad.id]: { pinned: true, groupKey: "" } }, groups: {} };
  const result = await f.send("exportBackup");
  assert.equal(result.error, undefined);
  assert.equal(result.data.packs[0].children.length, 2);
  assert.deepEqual(Array.from(result.skipped, s => ({ ...s })), [
    { pack: "Reading", title: "Bookmarklet" }, { pack: "Reading", title: "chrome://version/" }
  ]);
  assert.equal((await f.send("importBackup", { data: result.data })).packs, 1);
});

test("Saving uses Chrome's tab title without injecting into pages", async () => {
  const f = fixture();
  f.chrome.permissions.contains = async () => true;
  f.chrome.scripting = { executeScript: async () => { throw Error("Must not inject"); } };
  f.tab("https://busy.test/", { title: " Busy " });
  f.tab("", { pendingUrl: "https://next.test/" });
  f.tab("https://sleep.test/", { discarded: true, title: "" });
  const result = await f.send("saveCurrentWindow");
  assert.equal(result.savedCount, 3);
  assert.deepEqual(f.nodes.filter(n => n.url).map(n => n.title), ["Busy", "Fallback", "sleep.test"]);
});

test("Messages that no page sends are rejected", async () => {
  const f = fixture();
  for (const action of ["closeUrl", "closeSession", "closeTabsByUrlsList", "getUndoableSave",
    "hasAllUrlsPermission", "requestAllUrlsPermission", "removeAllUrlsPermission"]) {
    assert.match((await f.send(action, { folderId: "1", urls: [] })).error, /Unknown action/, action);
  }
});
