const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const A = "https://a.test/", B = "file:///notes.md", C = "http://c.test/";
const pin = (url, extra = {}) => ({ url, pinned: true, ...extra });

function event() {
  const listeners = [];
  return {
    addListener(fn) { listeners.push(fn); },
    fire(...args) { return Promise.all(listeners.map(fn => fn(...args))); }
  };
}

function store(data) {
  return {
    data, writes: [],
    async get(keys) {
      return structuredClone(Object.fromEntries([].concat(keys).filter(k => k in data).map(k => [k, data[k]])));
    },
    async set(values) {
      this.writes.push(Object.keys(values));
      Object.assign(data, structuredClone(values));
    },
    async remove(keys) { for (const key of [].concat(keys)) delete data[key]; }
  };
}

// Dispatch tab events before the API promise settles, like Chrome can do.
// Restarts preserve browser tabs and storage but discard all worker state.
function browser(settings = {}) {
  let next = 100, ctx, receive, scans = 0;
  const local = store({faviconCacheCleared: true, ...settings}), session = store({});
  const wins = [], marks = [], edits = [], nodes = [];
  const find = id => wins.find(w => w.id === id);
  const tabs = () => wins.flatMap(w => w.tabs);
  const tab = id => tabs().find(t => t.id === id);
  function addWin(id, items, options = {}) {
    const w = {id, type: "normal", focused: id === 1, ...options};
    w.tabs = items.map((item, index) => ({id: ++next, index, windowId: id, incognito: !!w.incognito, ...item}));
    wins.push(w);
    return w;
  }
  function add(parentId, title, url) {
    const node = {id: String(++next), parentId, title, url, dateAdded: next};
    nodes.push(node);
    return node;
  }
  const kids = id => nodes.filter(n => n.parentId === id);
  const tree = node => node.url ? node : {...node, children: kids(node.id).map(tree)};
  const chrome = {
    storage: {local, session}, runtime: {}, commands: {},
    action: {async setBadgeText({text}) { marks.push(text); }, async setBadgeBackgroundColor() {}},
    bookmarks: {
      search: async ({query}) => nodes.filter(n => n.title === query),
      get: async id => nodes.filter(n => n.id === id),
      getChildren: async id => kids(id),
      getSubTree: async id => [tree(nodes.find(n => n.id === id))],
      create: async props => add(props.parentId, props.title, props.url)
    },
    windows: {
      getAll: async () => { scans++; return structuredClone(wins); },
      getLastFocused: async () => structuredClone(wins.find(w => w.focused)),
      get: async id => { if (!find(id)) throw Error("Gone"); return structuredClone(find(id)); },
      getCurrent: async () => structuredClone(wins[0]),
      create: async ({url}) => {
        const win = addWin(++next, [{url}]);
        chrome.windows.onCreated.fire({id: win.id});
        return structuredClone(win);
      }
    },
    tabs: {
      query: async ({windowId, currentWindow}) => structuredClone(tabs().filter(t =>
        t.windowId === (currentWindow ? 1 : windowId ?? t.windowId))),
      get: async id => structuredClone(tab(id)),
      async update(id, props) {
        const t = tab(id);
        if (!t) throw Error("Gone");
        edits.push(["update", id, props.pinned]);
        Object.assign(t, props);
        chrome.tabs.onUpdated.fire(id, props, structuredClone(t));
        return structuredClone(t);
      },
      async create(props) {
        edits.push(["create", props.windowId, props.url]);
        const win = find(props.windowId);
        const t = {id: ++next, index: win.tabs.length, ...props};
        win.tabs.splice(props.index ?? win.tabs.length, 0, t);
        chrome.tabs.onCreated.fire(structuredClone(t));
        if (props.pinned) chrome.tabs.onUpdated.fire(t.id, {pinned:true}, structuredClone(t));
        return structuredClone(t);
      },
      async remove(ids) {
        for (const id of [].concat(ids)) {
          const t = tab(id);
          if (!t) throw Error("Gone");
          edits.push(["remove", id]);
          const win = find(t.windowId);
          win.tabs.splice(win.tabs.indexOf(t), 1);
          chrome.tabs.onRemoved.fire(id, {windowId: t.windowId, isWindowClosing:false});
        }
      },
      async move(id, {index}) {
        const t = tab(id), list = find(t.windowId).tabs;
        list.splice(list.indexOf(t), 1);
        list.splice(index, 0, t);
      },
      async group({tabIds}) { for (const id of tabIds) tab(id).groupId = 7; return 7; }
    },
    tabGroups: {get: async () => ({title:"Docs",color:"blue"}), update: async () => {}},
    permissions: {contains: async () => false}
  };

  function restart() {
    chrome.runtime.onInstalled = event();
    chrome.runtime.onStartup = event();
    chrome.runtime.onMessage = {addListener(fn) { receive = fn; }};
    chrome.commands.onCommand = event();
    chrome.windows.onCreated = event();
    chrome.windows.onRemoved = event();
    chrome.storage.onChanged = event();
    for (const e of ["onUpdated", "onRemoved", "onCreated"]) chrome.tabs[e] = event();
    ctx = vm.createContext({ chrome, URL, console, structuredClone, clearTimeout,
      setTimeout(fn, ms) { const timer = setTimeout(fn, ms); if (ms >= 2000) timer.unref(); return timer; }
    });
    ctx.importScripts = (...files) => files.forEach(file => vm.runInContext(
      fs.readFileSync(path.join(__dirname, "..", file), "utf8"), ctx, {filename: file}));
    ctx.importScripts("background.js");
  }
  restart();
  async function idle() {
    await new Promise(resolve => setImmediate(resolve));
    await ctx.serialize(() => {});
  }
  async function enable(value = true) {
    local.data.mirrorPinnedTabs = value;
    await chrome.storage.onChanged.fire({mirrorPinnedTabs: {newValue:value}}, "local");
    await idle();
  }
  const send = (action, args = {}) => new Promise(resolve => {
    assert.equal(receive({action, ...args}, {}, resolve), true);
  });
  const command = name => chrome.commands.onCommand.fire(name, wins[0].tabs[0]);
  return {chrome, wins, find, addWin, local, session, marks, edits, idle, enable, restart, send, command,
    scans: () => scans, pins: w => w.tabs.filter(t => t.pinned).map(t => t.url || t.pendingUrl),
    get ctx() {return ctx;}, get receive() {return receive;}};
}

test("Mirroring defaults off and ignores ordinary tab updates without scanning windows", async () => {
  const f = browser();
  const w = f.addWin(1, [pin(A)]);
  f.addWin(2, []);
  await f.chrome.runtime.onStartup.fire();
  await f.chrome.tabs.onUpdated.fire(w.tabs[0].id, {pinned:true}, w.tabs[0]);
  await f.chrome.windows.onCreated.fire({id:2});
  assert.equal(f.scans(), 0);
  assert.equal(f.local.data.pinnedUrls, undefined);
  assert.deepEqual(f.edits, []);
  await f.enable();
  const before = f.scans();
  await f.chrome.tabs.onUpdated.fire(w.tabs[0].id, {title:"New"}, w.tabs[0]);
  assert.equal(f.scans(), before);
});

test("First enable seeds only focused regular pins, filters schemes and reuses an existing tab", async () => {
  const f = browser({pinnedUrls: []});
  const other = f.addWin(2, [{url:A}, pin(C)]);
  const source = f.addWin(1, [pin(A), pin(A), pin("", {pendingUrl:B}), pin("chrome://settings/"), pin("https://"), pin("about:blank")]);
  f.addWin(3, [], {incognito:true});
  f.addWin(4, [], {type:"popup"});
  await f.enable();
  assert.deepEqual(f.local.data.pinnedUrls, [A, B]);
  assert.equal(other.tabs.filter(t => t.url === A).length, 1);
  assert.deepEqual(f.pins(other), [A, B, C]);
  assert.equal(f.pins(source).length, 6);
  assert.deepEqual(f.wins.slice(2).map(f.pins), [[], []]);
  assert.equal(f.scans(), 1);
});

test("Pin, unpin and close propagate once, including after navigation and worker restarts", async () => {
  const f = browser();
  const main = f.addWin(1, [{url:A}, {url:C}]);
  const other = f.addWin(2, [{url:A}]);
  await f.enable();
  const [a, c] = main.tabs;
  await f.chrome.tabs.update(a.id, {pinned:true});
  await f.idle();
  assert.deepEqual(f.pins(other), [A]);
  assert.equal(f.edits.length, 2);
  f.restart();
  a.url = "https://navigated.test/";
  await f.chrome.tabs.update(a.id, {pinned:false});
  await f.idle();
  assert.deepEqual(f.local.data.pinnedUrls, []);
  assert.deepEqual(f.pins(other), []);
  assert.equal(other.tabs.length, 1);
  await f.chrome.tabs.update(c.id, {pinned:true});
  await f.idle();
  f.restart();
  await f.chrome.tabs.remove(other.tabs.find(t => t.url === C).id);
  await f.idle();
  assert.deepEqual(f.local.data.pinnedUrls, []);
  assert.deepEqual(main.tabs.map(t => t.id), [a.id]);
  assert.equal(f.edits.filter(e => e[0] === "remove").length, 2);
});

test("New windows get pins once. Window closes, internal tabs, incognito and popups never change the list", async () => {
  const f = browser();
  const main = f.addWin(1, [pin(A), pin(B)]);
  await f.enable();
  const next = f.addWin(2, []);
  await Promise.all([f.chrome.windows.onCreated.fire({id:2}), f.chrome.runtime.onStartup.fire()]);
  await f.idle();
  assert.deepEqual(f.pins(next), [A, B]);
  const privateWin = f.addWin(3, [{url:C}], {incognito:true});
  const popup = f.addWin(4, [{url:C}], {type:"popup"});
  for (const w of [privateWin, popup]) {
    await f.chrome.windows.onCreated.fire({id:w.id});
    await f.chrome.tabs.update(w.tabs[0].id, {pinned:true});
    await f.idle();
    assert.deepEqual(f.pins(w), [C]);
  }
  f.wins.splice(f.wins.indexOf(next), 1);
  for (const t of next.tabs) await f.chrome.tabs.onRemoved.fire(t.id, {windowId:next.id, isWindowClosing:true});
  await f.chrome.windows.onRemoved.fire(next.id);
  assert.deepEqual(f.local.data.pinnedUrls, [A, B]);
  assert.deepEqual(f.pins(main), [A, B]);
});

test("Both imports replace the list, skip private tabs, and disable retains the list and tabs", async () => {
  const f = browser();
  const first = f.addWin(1, [pin(A)]), second = f.addWin(2, [pin(B), pin("chrome://newtab/")]);
  f.addWin(3, [pin(C)], {incognito:true});
  await f.enable();
  assert.equal((await f.send("importPins", {scope:"all"})).count, 2);
  assert.deepEqual(f.local.data.pinnedUrls, [A, B]);
  first.tabs = first.tabs.filter(t => t.url !== B);
  assert.equal((await f.send("importPins", {scope:"current", windowId:1})).count, 1);
  await f.idle();
  assert.deepEqual(f.local.data.pinnedUrls, [A]);
  assert.ok(second.tabs.some(t => t.url === B && !t.pinned));
  assert.ok((await f.send("importPins", {scope:"current",windowId:3})).error);
  await f.enable(false);
  const before = structuredClone(f.wins);
  await f.chrome.windows.onCreated.fire({id:2});
  assert.ok((await f.send("importPins", {scope:"all"})).error);
  assert.deepEqual(f.wins, before);
  await f.chrome.tabs.update(first.tabs[0].id, {pinned:false});
  assert.deepEqual(f.local.data.pinnedUrls, [A]);
  await f.enable();
  assert.deepEqual(f.pins(first), [A]);
});

test("Mirroring fans out with one list write, bounded session writes, and no feedback scans", async () => {
  const f = browser();
  const w = f.addWin(1, [{url:A}]);
  for (let i=2; i<=40; i++) f.addWin(i, i%2 ? [{url:A}] : []);
  await f.enable();
  const before = f.scans();
  f.local.writes.length = f.session.writes.length = 0;
  await f.chrome.tabs.update(w.tabs[0].id, {pinned:true});
  await f.idle();
  assert.ok(f.wins.every(win => f.pins(win).join() === A));
  assert.equal(f.scans() - before, 1);
  assert.equal(f.local.writes.length, 1);
  assert.ok(f.session.writes.length <= 3);
});

test("A popup or Alt+S save forgets only the closing pin IDs before removal, even across worker restarts", async () => {
  for (const shortcut of [false, true]) {
    const f = browser({shortcutIncludePinned:true});
    const main = f.addWin(1, [pin(A), {url:C}]), other = f.addWin(2, []);
    await f.enable();
    const id = main.tabs[0].id;
    const writes = f.local.writes.filter(w => w.includes("pinnedUrls")).length;
    if (shortcut) await f.command("save_tabs");
    else assert.equal((await f.send("saveCurrentWindow", {includePinned:true})).savedCount, 2);
    await f.idle();
    assert.deepEqual(f.pins(main), []);
    assert.deepEqual(f.pins(other), [A]);
    f.restart();
    await f.chrome.tabs.onRemoved.fire(id, {windowId:1, isWindowClosing:false});
    assert.deepEqual(f.local.data.pinnedUrls, [A]);
    assert.equal(f.local.writes.filter(w => w.includes("pinnedUrls")).length, writes);
    await f.chrome.runtime.onStartup.fire();
    assert.deepEqual(f.pins(main), [A]);
    const result = await f.send("undoLastSave");
    assert.equal(result.failed, 0);
    await f.idle();
    assert.deepEqual(f.pins(main), [A]);
    assert.deepEqual(main.tabs.map(t => t.url), [A, C]);
  }
});

test("Alt+R reuses mirrored URLs and restores a new window without duplicate pins or lost groups", async () => {
  for (const restoreNewWindow of [false, true]) {
    const f = browser({restoreNewWindow});
    const main = f.addWin(1, [pin(A), pin(A), {url:C, groupId:7}]);
    f.addWin(2, []);
    await f.enable();
    await f.send("saveCurrentWindow", {includePinned:true});
    await f.chrome.runtime.onStartup.fire();
    await f.command("restore_last");
    await f.idle();
    const target = restoreNewWindow ? f.wins.at(-1) : main;
    assert.deepEqual(f.pins(target), [A]);
    assert.equal(target.tabs.filter(t => t.url === A).length, 1);
    assert.equal(target.tabs.filter(t => t.url === C).length, 1);
    if (restoreNewWindow) assert.equal(target.tabs.find(t => t.url === C).groupId, 7);
    assert.deepEqual(f.local.data.pinnedUrls, [A]);
  }
});

test("A restored non-global pin does not re-trigger mirroring or join the shared list", async () => {
  const f = browser({restoreNewWindow:true});
  const main = f.addWin(1, [pin(C)]);
  await f.send("saveCurrentWindow", {includePinned:true});
  main.tabs.push({id:42, windowId:1, ...pin(A)});
  await f.enable();
  await f.command("restore_last");
  await f.idle();
  assert.deepEqual(f.local.data.pinnedUrls, [A]);
  assert.deepEqual(f.pins(main), [A]);
  assert.deepEqual(f.pins(f.wins.at(-1)).sort(), [C, A].sort());
});

test("Copy messages use offscreen, ignore its own channel, and share one expiring badge with shortcuts", async () => {
  const f = browser();
  f.chrome.runtime.getURL = name => name;
  f.chrome.runtime.getContexts = async () => [{}];
  f.chrome.runtime.sendMessage = async m => ({ok:m.text === "https://ok/", error:"Copy failed"});
  assert.equal(f.receive({target:"offscreen"}, {}, () => assert.fail("wrong listener")), false);
  assert.equal((await f.send("copyTabLinks", {text:"https://ok/"})).ok, true);
  assert.match((await f.send("copyTabLinks", {text:"bad"})).error, /Copy failed/);
  const timers = new Map();
  f.ctx.setTimeout = (fn, ms) => { timers.set(fn, ms); return fn; };
  f.ctx.clearTimeout = fn => timers.delete(fn);
  await f.ctx.badge("2");
  await f.ctx.badge("3", 3000, "#18873c");
  assert.deepEqual(Array.from(timers.values()), [3000]);
  await [...timers.keys()][0]();
  assert.equal(f.marks.at(-1), "");
});

function busyOnce(f, method, change) {
  const original = f.chrome.tabs[method];
  let attempts = 0;
  f.chrome.tabs[method] = async (...args) => {
    if (++attempts === 1) {
      change();
      throw Error("Tabs cannot be edited right now");
    }
    return original(...args);
  };
  return () => attempts;
}

for (const [reason, change] of Object.entries({
  navigated: {url:C}, navigating: {pendingUrl:C}, grouped: {groupId:0},
  moved: {windowId:3}, pinned: {pinned:true}
})) {
  test("A delayed pin leaves a " + reason + " tab alone and forgets its provisional ID", async () => {
    const f = browser();
    const source = f.addWin(1, [pin(A)]);
    const dest = f.addWin(2, [{url:B}, {url:A}]);
    const candidate = dest.tabs[1];
    const attempts = busyOnce(f, "update", () => Object.assign(candidate, change));
    await f.enable();
    assert.equal(attempts(), 1);
    assert.equal(dest.tabs[1], candidate);
    assert.equal(f.session.data.pinTabs[candidate.id], undefined);
    f.restart();
    await f.chrome.tabs.onRemoved.fire(candidate.id, {windowId:2, isWindowClosing:false});
    assert.deepEqual(f.pins(source), [A]);
  });
}

test("A delayed move leaves a newly unpinned tab where it is", async () => {
  const f = browser();
  f.addWin(1, [pin(A)]);
  const dest = f.addWin(2, [pin(B), pin(A)]);
  const attempts = busyOnce(f, "move", () => { dest.tabs[1].pinned = false; });
  await f.enable();
  assert.equal(attempts(), 1);
  assert.deepEqual(dest.tabs.map(t => t.url), [B, A]);
});

test("A matching tab can still retry a pin and a navigated pin can retry a move", async () => {
  const f = browser();
  f.addWin(1, [pin(A)]);
  const dest = f.addWin(2, [{url:B}, {url:A}]);
  const candidate = dest.tabs[1];
  const pinAttempts = busyOnce(f, "update", () => {});
  const moveAttempts = busyOnce(f, "move", () => { candidate.url = C; });
  await f.enable();
  assert.deepEqual([pinAttempts(), moveAttempts()], [2, 2]);
  assert.equal(dest.tabs[0], candidate);
  assert.equal(candidate.pinned, true);
  assert.equal(f.session.data.pinTabs[candidate.id].url, A);
});

test("Disabling mirroring while a retry checks the tab cancels the edit", async () => {
  const f = browser();
  f.addWin(1, [pin(A)]);
  f.addWin(2, [{url:A}]);
  const attempts = busyOnce(f, "update", () => {});
  const get = f.chrome.tabs.get;
  let disabling;
  f.chrome.tabs.get = id => {
    disabling = f.enable(false);
    return get(id);
  };
  await f.enable();
  await disabling;
  assert.equal(attempts(), 1);
  assert.deepEqual(f.edits, []);
});

test("A delayed mirror close keeps a tab the user unpinned during the wait", async () => {
  const f = browser();
  const source = f.addWin(1, [pin(A)]);
  const dest = f.addWin(2, [pin(A)]);
  await f.enable();
  const [mirror] = dest.tabs;
  const remove = f.chrome.tabs.remove;
  const attempts = busyOnce(f, "remove", () => { mirror.pinned = false; });
  await remove(source.tabs[0].id);
  await f.idle();
  assert.deepEqual(dest.tabs, [mirror]);
  assert.equal(attempts(), 1);
  assert.deepEqual(f.session.data.pinTabs, {});
});

test("A delayed mirror close skips changed tabs but still closes a navigated pin in the batch", async () => {
  const f = browser();
  const source = f.addWin(1, [pin(A)]);
  const dest = f.addWin(2, [pin(A), pin(A), pin(A), pin(B)]);
  const popup = f.addWin(3, [], {type:"popup"});
  await f.enable();
  const [moved, grouped, navigated, unrelated] = dest.tabs;
  const remove = f.chrome.tabs.remove;
  const attempts = busyOnce(f, "remove", () => {
    popup.tabs.push(dest.tabs.shift());
    moved.windowId = popup.id;
    grouped.groupId = 0;
    navigated.url = C;
  });
  await remove(source.tabs[0].id);
  await f.idle();
  assert.equal(attempts(), 2);
  assert.deepEqual(f.edits.filter(e => e[0] === "remove").slice(1), [["remove", navigated.id]]);
  assert.deepEqual(dest.tabs, [grouped, unrelated]);
  assert.deepEqual(popup.tabs, [moved]);
  assert.deepEqual(f.session.data.pinTabs, {});
  assert.equal(f.session.data.pinError, undefined);
});

test("A delayed mirror unpin skips a tab that moved to another window", async () => {
  const f = browser();
  const source = f.addWin(1, [pin(A)]);
  const dest = f.addWin(2, [pin(A)]);
  const popup = f.addWin(3, [], {type:"popup"});
  await f.enable();
  const update = f.chrome.tabs.update;
  const attempts = busyOnce(f, "update", () => {
    popup.tabs.push(dest.tabs.pop());
    popup.tabs[0].windowId = popup.id;
  });
  await update(source.tabs[0].id, {pinned:false});
  await f.idle();
  assert.equal(attempts(), 1);
  assert.deepEqual(f.pins(popup), [A]);
  assert.deepEqual(f.session.data.pinTabs, {});
});

test("Disabling sharing during a mirror close retry cancels the close", async () => {
  const f = browser();
  const source = f.addWin(1, [pin(A)]);
  const dest = f.addWin(2, [pin(A)]);
  await f.enable();
  const {get, remove} = f.chrome.tabs;
  const attempts = busyOnce(f, "remove", () => {});
  let disabling;
  f.chrome.tabs.get = id => {
    disabling = f.enable(false);
    return get(id);
  };
  await remove(source.tabs[0].id);
  await f.idle();
  await disabling;
  assert.equal(attempts(), 1);
  assert.deepEqual(f.pins(dest), [A]);
  assert.equal(f.session.data.pinTabs, undefined);
});

test("Uncontended mirror close and unpin use the original snapshot", async () => {
  const f = browser();
  const source = f.addWin(1, [pin(A), pin(B)]);
  const dest = f.addWin(2, [pin(A), pin(B)]);
  await f.enable();
  let reads = 0;
  const get = f.chrome.tabs.get;
  f.chrome.tabs.get = id => { reads++; return get(id); };
  await f.chrome.tabs.update(source.tabs[1].id, {pinned:false});
  await f.idle();
  await f.chrome.tabs.remove(source.tabs[0].id);
  await f.idle();
  assert.equal(reads, 0);
  assert.deepEqual(dest.tabs.map(t => [t.url, t.pinned]), [[B, false]]);
  assert.deepEqual(f.session.data.pinTabs, {});
});

test("Switching off cancels a pending tab edit retry and keeps an intentionally empty list on resume", async () => {
  const f = browser();
  const first = f.addWin(1, [pin(A)]);
  f.addWin(2, []);
  const started = Promise.withResolvers();
  let attempts = 0;
  const create = f.chrome.tabs.create;
  f.chrome.tabs.create = async () => {
    attempts++;
    started.resolve();
    throw Error("Tabs cannot be edited right now");
  };
  const turningOn = f.enable();
  await started.promise;
  await Promise.all([turningOn, f.enable(false)]);
  assert.equal(attempts, 1);
  assert.deepEqual(f.local.data.pinnedUrls, [A]);
  f.chrome.tabs.create = create;
  await f.enable();
  await f.chrome.tabs.update(first.tabs[0].id, {pinned:false});
  await f.idle();
  await f.enable(false);
  await f.chrome.tabs.update(first.tabs[0].id, {pinned:true});
  await f.enable();
  assert.deepEqual(f.local.data.pinnedUrls, []);
  assert.deepEqual(f.pins(f.wins[1]), []);
});

test("A failed save close keeps the surviving pin tracked for a later user close", async () => {
  const f = browser();
  const main = f.addWin(1, [pin(A), pin(B)]);
  const other = f.addWin(2, []);
  await f.enable();
  const id = main.tabs[1].id;
  const remove = f.chrome.tabs.remove;
  f.chrome.tabs.remove = async tabId => {
    if (id === tabId) throw Error("Tab busy");
    return remove(tabId);
  };
  const result = await f.send("saveCurrentWindow", {includePinned:true});
  assert.equal(result.closeFailed, 1);
  assert.deepEqual(f.pins(other), [A, B]);
  f.restart();
  await remove(id);
  await f.idle();
  assert.deepEqual(f.pins(other), [A]);
});

test("If save guard storage fails, the pins stay open and the user gets a warning", async () => {
  const f = browser();
  const main = f.addWin(1, [pin(A)]);
  const other = f.addWin(2, []);
  await f.enable();
  const set = f.session.set.bind(f.session);
  f.session.set = async changes => {
    if ("pinTabs" in changes) throw Error("Storage unavailable");
    await set(changes);
  };
  const result = await f.send("saveCurrentWindow", {includePinned:true});
  assert.equal(result.closeFailed, 1);
  assert.match(result.warning, /pinned tabs/);
  assert.deepEqual(f.pins(main), [A]);
  assert.deepEqual(f.pins(other), [A]);
});

test("Undo reports a failed pin layout and keeps the reopened page", async () => {
  const f = browser();
  const w = f.addWin(1, [pin(A)]);
  await f.enable();
  await f.send("saveCurrentWindow", {includePinned:true});
  f.chrome.tabs.update = async () => { throw Error("Cannot pin"); };
  const result = await f.send("undoLastSave");
  assert.equal(result.reopened, 1);
  assert.match(result.warning, /pins/);
  assert.equal(w.tabs[0].url, A);
  assert.deepEqual(f.local.data.pinnedUrls, [A]);
});

test("A pin closed after moving to a popup cannot close regular-window pins", async () => {
  const f = browser();
  const w = f.addWin(1, [pin(A)]);
  const other = f.addWin(2, []);
  await f.enable();
  const popup = f.addWin(3, [], {type:"popup"});
  const moved = w.tabs.pop();
  moved.windowId = 3;
  popup.tabs.push(moved);
  await f.chrome.tabs.remove(moved.id);
  await f.idle();
  assert.deepEqual(f.local.data.pinnedUrls, [A]);
  assert.deepEqual(f.pins(other), [A]);
});

test("A navigated pin cannot stand in for a missing page when the pack is restored", async () => {
  const f = browser();
  const main = f.addWin(1, [pin(A)]);
  await f.enable();
  await f.send("saveCurrentWindow", {includePinned:true});
  await f.chrome.runtime.onStartup.fire();
  main.tabs.find(t => t.pinned).url = C;
  await f.command("restore_last");
  await f.idle();
  assert.equal(main.tabs.filter(t => t.url === A).length, 1);
  assert.deepEqual(f.pins(main), [C]);
});

test("Open with shared pins keeps one pin per page, in any window", async () => {
  const f = browser();
  const main = f.addWin(1, [pin(A), {url: C}]);
  const other = f.addWin(2, []);
  await f.enable();
  await f.send("saveCurrentWindow", {includePinned:true});
  assert.deepEqual(f.pins(main), []);
  await f.command("restore_last");
  await f.idle();
  assert.deepEqual(f.pins(main), [A]);
  assert.deepEqual(f.pins(other), [A]);
  assert.equal(main.tabs.filter(t => t.url === A).length, 1);
});

test("When two pins change at once, both updates persist and echo events do not undo them", async () => {
  const f = browser();
  const main = f.addWin(1, [{url:A},{url:B}]);
  const other = f.addWin(2, []);
  await f.enable();
  await Promise.all(main.tabs.map(t => f.chrome.tabs.update(t.id, {pinned:true})));
  await f.idle();
  assert.deepEqual(f.local.data.pinnedUrls, [A, B]);
  assert.deepEqual(f.pins(other), [A, B]);
  await Promise.all(main.tabs.map(t => f.chrome.tabs.update(t.id, {pinned:false})));
  await f.idle();
  assert.deepEqual(f.local.data.pinnedUrls, []);
  assert.deepEqual(f.pins(other), []);
});

test("One failed window does not block others and the next successful import clears the error", async () => {
  const f = browser();
  f.addWin(1, [pin(A)]);
  f.addWin(2, []);
  const third = f.addWin(3, []);
  const create = f.chrome.tabs.create;
  f.chrome.tabs.create = async opts => {
    if (opts.windowId === 2) throw Error("Tab creation denied");
    return create(opts);
  };
  await f.enable();
  assert.match(f.session.data.pinError, /Tab creation denied/);
  assert.deepEqual(f.pins(third), [A]);
  f.chrome.tabs.create = create;
  assert.equal((await f.send("importPins", {scope:"all"})).count, 1);
  assert.equal(f.session.data.pinError, undefined);
  assert.deepEqual(f.pins(f.wins[1]), [A]);
});

test("A grouped page with the same URL as a pin keeps its group on new-window restore", async () => {
  for (const savePin of [true, false]) {
    const f = browser({restoreNewWindow:true});
    f.addWin(1, [pin(A), {url:A, groupId:7}]);
    await f.enable();
    await f.send("saveCurrentWindow", {includePinned:savePin});
    await f.command("restore_last");
    await f.idle();
    const restored = f.wins.at(-1);
    assert.deepEqual(f.pins(restored), [A]);
    assert.equal(restored.tabs.filter(t => t.url === A && !t.pinned && t.groupId === 7).length, 1);
  }
});

test("An ordinary new window needs only its own tabs to receive the existing pins", async () => {
  const f = browser();
  f.addWin(1, [pin(A)]);
  await f.enable();
  const before = f.scans();
  const next = f.addWin(2, []);
  await f.chrome.windows.onCreated.fire({id:next.id});
  await f.idle();
  assert.deepEqual(f.pins(next), [A]);
  assert.equal(f.scans(), before);
});

test("A worker restart between a pin update and its Chrome event does not replay mirroring", async () => {
  const f = browser();
  f.addWin(1, [pin(A)]);
  const second = f.addWin(2, [{url:A}]);
  const update = f.chrome.tabs.update;
  f.chrome.tabs.update = async (...args) => {
    f.restart();
    return update(...args);
  };
  await f.enable();
  await f.idle();
  assert.equal(f.scans(), 1);
  assert.deepEqual(f.pins(second), [A]);
  assert.equal(f.local.writes.filter(w => w.includes("pinnedUrls")).length, 1);
});

test("Importing after a pin navigates adopts the current URL without leaving a second tab", async () => {
  const f = browser();
  const w = f.addWin(1, [pin(A)]);
  const second = f.addWin(2, []);
  await f.enable();
  w.tabs[0].url = C;
  await f.send("importPins", {scope:"current", windowId:1});
  await f.idle();
  assert.deepEqual(f.local.data.pinnedUrls, [C]);
  assert.deepEqual(f.pins(w), [C]);
  assert.equal(w.tabs.length, 1);
  assert.deepEqual(f.pins(second), [C]);
  assert.ok(second.tabs.some(t => t.url === A && !t.pinned));
});

test("An empty or internal-only current window cannot clear the list without confirmation", async () => {
  for (const leftovers of [[], [pin("chrome://settings/"), {url:B}]]) {
    const f = browser();
    const source = f.addWin(1, [pin(A)]);
    const other = f.addWin(2, []);
    await f.enable();
    source.tabs = leftovers;
    const before = structuredClone([f.wins, f.local.data, f.session.data, f.edits]);
    const request = {scope:"current", windowId:1};
    assert.equal((await f.send("importPins", request)).needsConfirmation, true);
    assert.deepEqual([f.wins, f.local.data, f.session.data, f.edits], before);
    f.restart();
    assert.equal((await f.send("importPins", {...request, confirmedClear:true})).count, 0);
    await f.idle();
    assert.deepEqual(f.local.data.pinnedUrls, []);
    assert.deepEqual(f.pins(other), []);
    assert.ok(other.tabs.some(t => t.url === A));
  }
});
