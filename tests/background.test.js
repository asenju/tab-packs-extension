const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadBackground(chrome) {
  const source = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");
  const context = vm.createContext({ chrome, console, URL, setTimeout, clearTimeout });
  vm.runInContext(source, context);
  return {
    getOrCreateRootFolderId: () => vm.runInContext("getOrCreateRootFolderId()", context),
    listSessions: () => vm.runInContext("listSessions()", context),
    reorderSessions: (orderedIds) => {
      context.testOrderedIds = orderedIds;
      return vm.runInContext(
        "typeof reorderSessions === 'function' ? reorderSessions({ orderedIds: testOrderedIds }) : null",
        context
      );
    },
    isSavableUrl: (url) => {
      context.testUrl = url;
      return vm.runInContext("isSavableUrl(testUrl)", context);
    }
  };
}

function loadPorter() {
  const source = fs.readFileSync(path.join(__dirname, "..", "porter.js"), "utf8");
  const context = vm.createContext({
    console,
    URL,
    navigator: { userAgent: "Chrome" },
    document: { addEventListener() {} }
  });
  vm.runInContext(source, context);
  return {
    validateImportData: (data) => {
      context.testData = data;
      return vm.runInContext("validateImportData(testData)", context);
    }
  };
}

test("keeps a renamed folder first and remembers another Tab Packs folder found anywhere", async () => {
  const savedValues = [];
  const chrome = {
    storage: {
      local: {
        get: async () => ({ rootFolderId: "old-folder" }),
        set: async (value) => savedValues.push(value)
      }
    },
    bookmarks: {
      get: async () => [{ id: "old-folder", title: "Old Tab Packs" }],
      search: async ({ query }) => {
        assert.equal(query, "Tab Packs");
        return [{ id: "nested-folder", parentId: "another-folder", title: "Tab Packs" }];
      },
      create: async () => {
        throw new Error("should not create a replacement folder");
      }
    },
    runtime: {
      onMessage: { addListener() {} }
    },
    commands: {
      onCommand: { addListener() {} }
    }
  };

  const background = loadBackground(chrome);

  assert.equal(await background.getOrCreateRootFolderId(), "old-folder");
  assert.equal(savedValues.length, 1);
  assert.equal(savedValues[0].rootFolderId, "old-folder");
  assert.equal(savedValues[0].otherRootIds.join(), "nested-folder");
});

test("allows local HTML and Markdown file URLs in packs and the bookshelf", () => {
  const chrome = {
    commands: { onCommand: { addListener() {} } },
    runtime: { onMessage: { addListener() {} } }
  };
  const background = loadBackground(chrome);

  assert.equal(background.isSavableUrl("file:///examples/project-notes.html"), true);
  assert.equal(background.isSavableUrl("file:///examples/project-notes.md"), true);
});

test("allows local file URLs in imported tab packs", () => {
  const porter = loadPorter();
  const imported = porter.validateImportData({
    tabs: [{ url: "file:///examples/project-notes.md", title: "Project notes" }]
  });

  assert.ok(imported);
  assert.equal(imported.tabs.length, 1);
  assert.equal(imported.tabs[0].url, "file:///examples/project-notes.md");
});

test("lists saved packs in the user's persisted order", async () => {
  const chrome = {
    storage: {
      local: {
        get: async () => ({ rootFolderId: "root", packOrder: ["second", "first"] }),
        set: async () => {}
      }
    },
    bookmarks: {
      get: async () => [{ id: "root", title: "Tab Packs" }],
      search: async () => [{ id: "root", title: "Tab Packs" }],
      getSubTree: async () => [{
        id: "root",
        children: [
          { id: "first", title: "First", dateAdded: 200, children: [] },
          { id: "bookshelf", title: "Bookshelf", dateAdded: 300, children: [] },
          { id: "second", title: "Second", dateAdded: 100, children: [] }
        ]
      }]
    },
    commands: { onCommand: { addListener() {} } },
    runtime: { onMessage: { addListener() {} } }
  };

  const background = loadBackground(chrome);
  const packs = await background.listSessions();

  assert.equal(packs.map((pack) => pack.id).join(","), "second,first");
});

test("persists a reordered saved-pack list", async () => {
  const savedValues = [];
  const chrome = {
    storage: {
      local: {
        set: async (value) => savedValues.push(value)
      }
    },
    commands: { onCommand: { addListener() {} } },
    runtime: { onMessage: { addListener() {} } }
  };

  const background = loadBackground(chrome);
  const result = await background.reorderSessions(["third", "first", "second"]);

  assert.ok(result);
  assert.equal(result.reordered, 3);
  assert.equal(savedValues[0].packOrder.join(","), "third,first,second");
});

function loadBackgroundContext(chrome) {
  const source = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");
  const context = vm.createContext({ chrome, console: { ...console, warn() {} }, URL, setTimeout, clearTimeout });
  vm.runInContext(source, context);
  return (expression, args = {}) => {
    context.testArgs = args;
    return vm.runInContext(expression, context);
  };
}

function fakeChrome({ tabs, failUrls = [] }) {
  const store = { rootFolderId: "root" };
  const created = [];
  const removedTabIds = [];
  const removedTrees = [];
  let nextId = 100;
  const chrome = {
    storage: {
      local: {
        get: async (key) => (typeof key === "string" ? { [key]: store[key] } : { ...store }),
        set: async (value) => Object.assign(store, value),
        remove: async (key) => { delete store[key]; }
      }
    },
    bookmarks: {
      get: async () => [{ id: "root", title: "Tab Packs" }],
      search: async () => [{ id: "root", title: "Tab Packs" }],
      create: async (node) => {
        if (node.url && failUrls.includes(node.url)) throw new Error("quota");
        const bookmark = { id: String(nextId++), ...node };
        created.push(bookmark);
        return bookmark;
      },
      removeTree: async (id) => { removedTrees.push(id); }
    },
    tabs: {
      query: async () => tabs,
      create: async () => ({ id: 999, windowId: 1 }),
      remove: async (ids) => { removedTabIds.push(...[].concat(ids)); }
    },
    tabGroups: {
      get: async (id) => ({ id, title: "Research", color: "blue" })
    },
    permissions: { contains: async () => false },
    commands: { onCommand: { addListener() {} } },
    runtime: { onMessage: { addListener() {} } }
  };
  return { chrome, store, created, removedTabIds, removedTrees };
}

test("save closes only tabs whose bookmark was created and reports the rest", async () => {
  const tabs = [
    { id: 1, url: "https://a.test/", title: "A", pinned: false, groupId: -1 },
    { id: 2, url: "https://b.test/", title: "B", pinned: false, groupId: -1 },
    { id: 3, url: "https://c.test/", title: "C", pinned: false, groupId: -1 }
  ];
  const fake = fakeChrome({ tabs, failUrls: ["https://b.test/"] });
  const run = loadBackgroundContext(fake.chrome);

  const res = await run("saveCurrentWindow({ label: 'Work', includePinned: true })");

  assert.equal(res.savedCount, 2);
  assert.equal(res.attemptedCount, 3);
  assert.equal(res.failed.length, 1);
  assert.equal(res.failed[0].url, "https://b.test/");
  assert.deepEqual([...fake.removedTabIds].sort(), [1, 3]);
  assert.equal(fake.store.lastSaveUndo.tabs.length, 2);
});

test("save with no savable tabs creates no pack and closes nothing", async () => {
  const tabs = [
    { id: 1, url: "chrome://extensions/", pinned: false },
    { id: 2, url: "chrome-extension://abc/page.html", pinned: false }
  ];
  const fake = fakeChrome({ tabs });
  const run = loadBackgroundContext(fake.chrome);

  const res = await run("saveCurrentWindow({ label: '', includePinned: true })");

  assert.equal(res.savedCount, 0);
  assert.match(res.error, /No tabs to save/);
  assert.equal(fake.created.length, 0);
  assert.equal(fake.removedTabIds.length, 0);
});

test("save where every bookmark fails removes the empty pack and keeps tabs open", async () => {
  const tabs = [{ id: 1, url: "https://a.test/", pinned: false, groupId: -1 }];
  const fake = fakeChrome({ tabs, failUrls: ["https://a.test/"] });
  const run = loadBackgroundContext(fake.chrome);

  const res = await run("saveCurrentWindow({ label: 'X', includePinned: true })");

  assert.equal(res.savedCount, 0);
  assert.match(res.error, /Nothing was closed/);
  assert.equal(fake.removedTabIds.length, 0);
  assert.equal(fake.removedTrees.length, 1);
});

test("save records pinned state and tab groups for restoring in a new window", async () => {
  const tabs = [
    { id: 1, url: "https://pinned.test/", pinned: true, groupId: -1 },
    { id: 2, url: "https://grouped.test/", pinned: false, groupId: 7 },
    { id: 3, url: "https://plain.test/", pinned: false, groupId: -1 }
  ];
  const fake = fakeChrome({ tabs });
  const run = loadBackgroundContext(fake.chrome);

  const res = await run("saveCurrentWindow({ label: 'Meta', includePinned: true })");
  const meta = fake.store[`packMeta:${res.folderId}`];
  const byUrl = Object.fromEntries(fake.created.filter(b => b.url).map(b => [b.url, b.id]));

  assert.deepEqual({ ...meta.tabs[byUrl["https://pinned.test/"]] }, { pinned: true, groupKey: "" });
  assert.deepEqual({ ...meta.tabs[byUrl["https://grouped.test/"]] }, { pinned: false, groupKey: "7" });
  assert.equal(meta.tabs[byUrl["https://plain.test/"]], undefined);
  assert.deepEqual({ ...meta.groups["7"] }, { title: "Research", color: "blue" });
});

test("open in new window restores pinned tabs and groups, and old packs open plainly", async () => {
  const calls = { created: [], grouped: [], updatedGroups: [], pinned: [] };
  const store = {
    "packMeta:pack": {
      tabs: { b1: { pinned: true, groupKey: "" }, b2: { pinned: false, groupKey: "g" }, b3: { pinned: false, groupKey: "g" } },
      groups: { g: { title: "Docs", color: "green" } }
    }
  };
  let nextTab = 10;
  const chrome = {
    storage: { local: { get: async (key) => ({ [key]: store[key] }) } },
    bookmarks: {
      getChildren: async (id) => id === "pack"
        ? [{ id: "b1", url: "https://1.test/" }, { id: "b2", url: "https://2.test/" }, { id: "b3", url: "https://3.test/" }]
        : [{ id: "o1", url: "https://old.test/" }, { id: "o2", url: "https://old2.test/" }]
    },
    windows: { create: async ({ url }) => ({ id: 5, tabs: [{ id: nextTab++, url }] }) },
    tabs: {
      create: async (props) => { calls.created.push(props); return { id: nextTab++ }; },
      update: async (id, props) => { calls.pinned.push([id, props.pinned]); },
      group: async ({ tabIds, createProperties }) => { calls.grouped.push([tabIds, createProperties.windowId]); return 42; }
    },
    tabGroups: { update: async (id, props) => { calls.updatedGroups.push([id, props]); } },
    commands: { onCommand: { addListener() {} } },
    runtime: { onMessage: { addListener() {} } }
  };
  const run = loadBackgroundContext(chrome);

  const res = await run("openSessionInNewWindow({ folderId: 'pack' })");
  assert.equal(res.opened, 3);
  assert.equal(res.grouped, 1);
  assert.deepEqual(calls.pinned, [[10, true]]);
  assert.equal(JSON.stringify(calls.grouped), JSON.stringify([[[11, 12], 5]]));
  assert.deepEqual({ ...calls.updatedGroups[0][1] }, { title: "Docs", color: "green" });

  calls.created.length = 0;
  calls.grouped.length = 0;
  const old = await run("openSessionInNewWindow({ folderId: 'old' })");
  assert.equal(old.opened, 2);
  assert.equal(old.grouped, 0);
  assert.equal(calls.created[0].pinned, false);
  assert.equal(calls.grouped.length, 0);
});

test("closing pages counts only successful removals and preserves pinned tabs", async () => {
  const url = "https://example.test/fixture";
  const removed = [];
  const chrome = {
    tabs: {
      query: async () => [{id: 1, url}, {id: 2, url}, {id: 3, url, pinned: true}],
      remove: async ids => {
        for (const id of [].concat(ids)) {
          if (id === 2) throw Error("This tab already closed.");
          removed.push(id);
        }
      }
    },
    runtime: {onMessage: {addListener() {}}},
    commands: {onCommand: {addListener() {}}}
  };
  const cx = vm.createContext({chrome, URL, console});
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../background.js"), "utf8"), cx);
  const result = await vm.runInContext('closeUrl({url: "https://example.test/fixture"})', cx);
  assert.equal(result.closed, 1);
  assert.equal(result.failed, 1);
  assert.deepEqual(removed, [1]);
});

test("undo can only reopen tabs Chrome confirmed it closed during save", async () => {
  const tabs = [1, 2].map(id => ({id, url: "https://example.test/" + id, title: "Page " + id}));
  const state = {};
  const store = {
    get: async () => ({...state}),
    set: async values => Object.assign(state, values),
    remove: async key => {delete state[key];}
  };
  const chrome = {
    storage: {local: store, session: store},
    bookmarks: {search: async () => [{id: "root", title: "Tab Packs"}], create: async () => ({id: "saved"})},
    tabs: {
      query: async () => tabs, create: async () => ({id: 10, windowId: 12}),
      remove: async ids => {if ([].concat(ids).includes(2)) throw Error("Tab 2 could not close.");}
    },
    commands: {onCommand: {addListener() {}}}, runtime: {onMessage: {addListener() {}}}
  };
  const cx = vm.createContext({chrome, URL, console});
  vm.runInContext(fs.readFileSync(path.join(__dirname, "../background.js"), "utf8"), cx);
  const result = await vm.runInContext('saveCurrentWindow({label: "Test", includePinned: false})', cx);
  assert.equal(result.savedCount, 2);
  const undo = await vm.runInContext('getUndoableSave()', cx);
  assert.equal(undo.count, 1);
  assert.equal(result.closeFailed, 1);
});
