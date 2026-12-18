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
    if (!node) throw Error("Missing bookmark " + id);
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
      get: async id => [get(id)], getChildren: async id => { get(id); return children(id); },
      getSubTree: async id => { calls.push("tree"); return [tree(get(id))]; },
      create: async ({parentId, title, url}) => add(parentId, title, url),
      update: async (id, obj) => Object.assign(get(id), obj),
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

test("R10: simultaneous first reads share one root and never create a shelf", async () => {
  const f = fixture();
  await Promise.all([f.send("listSessions"), f.send("getPopupState"), f.send("exportBackup")]);
  assert.deepEqual(f.nodes.map(n => n.title), ["Tab Packs"]);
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

test("P3: upgrade clears only the disposable cache, and rerunning is harmless", async () => {
  const f=fixture({faviconCache:{abc:"data:x"}, packOrder:["1"], "packMeta:1":{groups:{}}, keep:"unrelated"});
  assert.equal(typeof f.scope.migrateFaviconCache,"function");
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
  assert.deepEqual(f.session.saveUndoHistory, []);
  assert.equal((await f.send("listSessions")).length,1);
  assert.equal(f.created.length,1);
  assert.equal(f.created[0].windowId,7);
  f.restart();
  assert.equal((await f.send("getUndoableSave")).count,1);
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
  assert.deepEqual(f.session.saveUndoHistory, []);
});

test("R4: local quota after bookmarking leaves a success, warning, working Undo and correct shortcut", async () => {
  const f=fixture(); await f.send("listSessions");
  f.tab("https://site.test/",{pinned:true});
  f.chrome.storage.local.set=async ()=>{throw Error("QUOTA_BYTES quota exceeded");};
  const result=await f.send("saveCurrentWindow",{includePinned:true});
  assert.equal(result.savedCount,1);
  assert.match(result.warning,/storage.*full/i);
  assert.equal((await f.send("getUndoableSave")).available,true);
  assert.equal(f.session.lastSavedFallback,result.folderId);
});

test("R5 and R12: parallel rich titles time out, discarded tabs skip injection, order and pending URLs survive",async ()=>{
  const f=fixture();
  f.tab("https://busy.test/"); f.tab("",{pendingUrl:"https://next.test/"}); f.tab("https://sleep.test/",{discarded:true});
  const injected=[];
  f.chrome.permissions.contains=async()=>true;
  f.chrome.scripting={executeScript:async ({target})=>{
    injected.push(target.tabId);
    if(injected.length===1) await new Promise(resolve=>setTimeout(resolve,750));
    return [{result:{title:"New title"}}];
  }};
  const start=Date.now();
  const result=await f.send("saveCurrentWindow");
  assert.ok(Date.now()-start<650);
  assert.equal(result.savedCount,3);
  assert.equal(injected.length,2);
  assert.deepEqual(f.nodes.filter(n=>n.url).map(n=>n.title),["Fallback","New title","Fallback"]);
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
  assert.equal((await f.send("getUndoableSave")).available,false);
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

test("R13: multiple save records survive restart, retry opens only the failed URL",async()=>{
  const f=fixture();
  f.tab("https://a.test/"); f.tab("https://b.test/");
  const a=await f.send("saveCurrentWindow",{label:"First"});
  f.tab("https://c.test/");
  const b=await f.send("saveCurrentWindow",{label:"Second"});
  f.restart();
  const create=f.chrome.tabs.create;
  f.chrome.tabs.create=props=>props.url.includes("b.test")?Promise.reject(Error("fail")):create(props);
  const attempt=await f.send("undoLastSave",{folderId:a.folderId});
  assert.equal(attempt.failed,1);
  f.chrome.tabs.create=create;
  assert.equal((await f.send("undoLastSave",{folderId:a.folderId})).reopened,1);
  assert.equal((await f.send("undoLastSave",{folderId:b.folderId})).reopened,1);
  assert.deepEqual(f.tabs.map(t=>t.url),["https://a.test/","https://b.test/","https://c.test/"]);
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

test("A legacy lastSaveUndo entry stays readable across an upgrade and a subsequent save",async()=>{
  const f=fixture();
  f.session.lastSaveUndo={at:Date.now(),label:"Before",windowId:3,tabs:[{url:"https://old/"}]};
  assert.equal((await f.send("getUndoableSave")).label,"Before");
  f.tab("https://new/");
  await f.send("saveCurrentWindow",{label:"After"});
  const result=await f.send("undoLastSave",{at:f.session.saveUndoHistory[0].at,label:"Before"});
  assert.equal(result.label,"Before");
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
  assert.equal(typeof f.scope.onBookmarkRemoved,"function");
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
  f.chrome.storage.session.get=async()=>{throw Error("Session unavailable");};
  const state=await f.send("getPopupState");
  assert.ok(state.packs?.length);
  assert.match(state.notice,/Undo/i);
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
