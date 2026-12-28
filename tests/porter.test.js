const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function load(file, context) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", file), "utf8"), context, { filename: file });
}

function library() {
  const pack = { id: "work", title: "Bookshelf", children: [
    { id: "link", title: "A", url: "file:///work.md" },
    { id: "link2", title: "B", url: "https://example.test/b" },
    { id: "nested", title: "More", children: [{ id: "link3", title: "C", url: "https://example.test/c" }] }
  ] };
  const shelf = { id: "shelf", title: "Bookshelf", children: [{ id: "s1", title: "D", url: "https://example.test/d" }] };
  const root = { id: "root", children: [pack, { id: "other", title: "Empty", children: [] }, shelf] };
  const store = {
    bookshelfFolderId: "shelf",
    packOrder: ["other", "work"], lastSavedFolderId: "work", packLastOpened: { work: 100 },
    "packMeta:work": {
      tabs: { link: { pinned: true, groupKey: "" }, link2: { pinned: false, groupKey: "7" } },
      groups: { 7: { title: "Research", color: "blue" } }
    }
  };
  let next = 0;
  function find(id, node = root) {
    if (node.id === id) return node;
    for (const child of node.children || []) {
      const found = find(id, child);
      if (found) return found;
    }
  }
  function remove(id, parent = root) {
    if (!parent.children) return;
    parent.children = parent.children.filter(k => k.id !== id);
    for (const kid of parent.children) remove(id, kid);
  }
  const chrome = {
    bookmarks: {
      getSubTree: async id => [structuredClone(find(id))],
      getChildren: async id => structuredClone(find(id).children),
      create: async ({ parentId, url, title }) => {
        const item = { id: String(++next), title, ...(url ? { url } : { children: [] }) };
        find(parentId).children.push(item);
        return item;
      },
      remove: async id => remove(id),
      removeTree: async id => remove(id)
    },
    storage: { local: {
      get: async keys => {
        assert.ok(Array.isArray(keys) && !keys.includes("faviconCache"));
        return structuredClone(Object.fromEntries(keys.filter(k => k in store).map(k => [k, store[k]])));
      },
      set: async values => Object.assign(store, structuredClone(values))
    } }
  };
  const context = vm.createContext({
    URL, chrome, setTimeout, clearTimeout, console,
    getOrCreateRootFolderId: async () => root.id,
    findRootFolders: async () => [{ id: root.id }],
    packFolders: async () => structuredClone(root.children.filter(n => !n.url && n.id !== shelf.id)),
    findBookshelfFolderId: async () => root.children.find(n => n.id === shelf.id)?.id ?? null,
    packTitleForWrite: (title, shelfId) => !shelfId && title === "Bookshelf" ? "Bookshelf (pack)" : title,
    packMetaKey: id => "packMeta:" + id, isSavableUrl: url => /^(https?|file):\/\//i.test(url)
  });
  load("backup.js", context);
  assert.ok(context.PackBackup, "Porter backup support is available");
  return { api: context.PackBackup, root, shelf, store, chrome, created: () => next };
}

test("Porter backup round trip keeps a namesake pack, nested links, pins, group, manual order and dates", async () => {
  const { api, root, shelf, store } = library();
  const data = JSON.parse(JSON.stringify(await api.exportAll()));
  assert.equal(data.packs.length, 2);
  assert.equal(Object.hasOwn(data, "bookshelf"), false);
  assert.ok(!JSON.stringify(data).includes("https://example.test/d"));
  assert.equal(data.packs.find(p => p.id === "work").packMeta.groups[7].title, "Research");
  const result = await api.importAll(data);
  assert.deepEqual({ ...result }, { packs: 2, skippedBookshelf: 0 });
  assert.equal(shelf.children.length, 1);
  const added = root.children.slice(3);
  const copy = added.find(p => p.title === "Bookshelf");
  const empty = added.find(p => p.title === "Empty");
  assert.deepEqual(store.packOrder, ["other", "work", empty.id, copy.id]);
  assert.equal(copy.children[2].children[0].url, "https://example.test/c");
  assert.equal(copy.children[0].url, "file:///work.md");
  assert.deepEqual(store["packMeta:" + copy.id].tabs[copy.children[0].id], { pinned: true, groupKey: "" });
  assert.equal(store["packMeta:" + copy.id].tabs[copy.children[1].id].groupKey, "7");
  assert.deepEqual(store["packMeta:" + copy.id].groups, store["packMeta:work"].groups);
  assert.equal(store.packLastOpened[copy.id], 100);
  assert.equal(store.lastSavedFolderId, "work");
});

test("A backup omits a group after its last bookmark is removed", async () => {
  const { api, chrome } = library();
  await chrome.bookmarks.remove("link2");
  const data = await api.exportAll();
  const meta = data.packs.find(p => p.id === "work").packMeta;
  assert.equal(meta.tabs.link.pinned, true);
  assert.deepEqual(Object.keys(meta.groups), []);
});

test("import into an empty library retargets the last-saved pack to its new id", async () => {
  const { api, root, shelf, store } = library();
  const data = await api.exportAll();
  root.children = [shelf];
  shelf.children = [];
  for (const key of Object.keys(store)) delete store[key];
  await api.importAll(data);
  assert.equal(store.lastSavedFolderId, root.children.find(p => p.id !== "shelf" && p.title === "Bookshelf").id);
});

test("malformed backups fail before any bookmark creation", async () => {
  const { api, created } = library();
  for (const alter of [
    data => { data.version++; },
    data => { data.bookshelf[0].url = "javascript:alert(1)"; },
    data => { data.bookshelf[0].url = "https://"; },
    data => { data.bookshelf[0].id = data.packs[0].id; },
    data => { data.packs.find(p => p.packMeta).packMeta.tabs.link.pinned = "yes"; },
    data => { data.packs.find(p => p.packMeta).packMeta.tabs.link2.groupKey = "unknown"; }
  ]) {
    const data = await api.exportAll();
    // Legacy files still go through the same validation before any writes.
    data.bookshelf = [{ id: "legacy", title: "Legacy", url: "https://old.example/" }];
    alter(data);
    await assert.rejects(api.importAll(data), /backup/i);
  }
  assert.equal(created(), 0);
});

test("Porter imports the packs from older backups, counts skipped pages recursively and directs readers to History Timeline", async () => {
  const { api, root, shelf, store } = library();
  const data = await api.exportAll();
  const before = structuredClone(shelf);
  data.bookshelf = [...shelf.children, { id: "old", title: "Folder", children: [
    { id: "old1", title: "Article", url: "https://legacy.test/" },
    { id: "old2", title: "File", url: "file:///old.txt" }
  ] }];
  const { elements, ready } = porterPage(async msg => msg.action === "importBackup"
    ? api.importAll(msg.data) : { tabs: [] });
  await ready();
  elements.porterFileInput.files = [{ name: "old.json", text: async () => JSON.stringify(data) }];
  await elements.porterFileInput.change();
  await elements.porterImportBtn.click();
  assert.equal(elements.porterImportResult.textContent,
    "Imported 2 packs. Skipped 3 Bookshelf pages. The Bookshelf is now in History Timeline; import this file there.");
  assert.deepEqual(shelf, before);
  assert.equal(store.bookshelfFolderId, "shelf");
  assert.equal(root.children.length, 5);
  assert.equal(root.children.at(-1).children[0].url, "file:///work.md");
  assert.ok(!JSON.stringify(root).includes("legacy.test"));
});

test("Porter exports and imports without a shelf or a replacement folder", async () => {
  const { api, root, store } = library();
  const data = await api.exportAll();
  root.children = [];
  delete store.bookshelfFolderId;
  assert.equal((await api.exportAll()).packs.length, 0);
  assert.equal(root.children.length, 0);
  const { elements, ready } = porterPage(async msg => msg.action === "importBackup"
    ? api.importAll(msg.data) : { tabs: [] });
  await ready();
  elements.porterFileInput.files = [{ name: "packs.json", text: async () => JSON.stringify(data) }];
  await elements.porterFileInput.change();
  await elements.porterImportBtn.click();
  assert.match(elements.porterImportResult.textContent, /Bookshelf \(pack\)/);
  assert.deepEqual(root.children.map(n => n.title), ["Empty", "Bookshelf (pack)"]);
  assert.equal(root.children[1].children.length, 3);
  assert.equal(store.bookshelfFolderId, undefined);
});

test("A legacy backup with only shelf pages does not access the bookmark tree", async () => {
  const { api, chrome, created } = library();
  const data = { format: "tab-packs", version: 1, packs: [], lastSavedFolderId: null,
    bookshelf: [{ id: "s", title: "Old", url: "https://old.test/" }] };
  chrome.bookmarks.getChildren = async () => { throw Error("Unexpected tree lookup"); };
  assert.deepEqual({ ...await api.importAll(data) }, { packs: 0, skippedBookshelf: 1 });
  assert.equal(created(), 0);
});

test("Export omits a known shelf even if it was moved inside a saved pack", async () => {
  const { api, root, shelf } = library();
  root.children.pop();
  root.children[0].children.push(shelf);
  const data = await api.exportAll();
  assert.ok(!JSON.stringify(data).includes("https://example.test/d"));
  assert.equal(data.packs.find(p => p.id === "work").children.length, 3);
});

test("bookmark and quota failures undo only this import's additions", async () => {
  for (const failure of ["bookmark", "quota"]) {
    const { api, root, store, chrome } = library();
    const before = structuredClone({ root, store });
    const data = await api.exportAll();
    const create = chrome.bookmarks.create;
    chrome.bookmarks.create = async details => {
      if (failure === "bookmark" && details.title === "B") throw Error("Bookmark creation failed");
      return create(details);
    };
    if (failure === "quota") chrome.storage.local.set = async () => { throw Error("QUOTA_BYTES quota exceeded"); };
    await assert.rejects(api.importAll(data), failure === "quota" ? /storage/i : /[Bb]ookmark/);
    assert.deepEqual({ root, store }, before);
  }
});

function porterPage(sendRequest) {
  const elements = {};
  function element() {
    return {
      children: [], addEventListener(type, listener) { this[type] = listener; },
      replaceChildren(...items) { this.children = items; },
      appendChild(item) { this.children.push(item); },
      append(...items) { this.children.push(...items); }
    };
  }
  const document = {
    ...element(), createElement: element, createDocumentFragment: element,
    getElementById(id) { return elements[id] ||= element(); }
  };
  const context = vm.createContext({
    URL, document, navigator: { userAgent: "Chrome" }, sendRequest, confirm: () => false,
    PackSettings: { read: async () => ({ fullBackup: true, confirmMany: true, confirmThreshold: 20 }) },
    chrome: { storage: { onChanged: { addListener(fn) { this.fire = fn; } } } }, console, setTimeout, clearTimeout
  });
  load("backup.js", context);
  load("porter.js", context);
  return { context, elements, ready: () => document.DOMContentLoaded() };
}

test("Porter confirmation can cancel a large import and reports partial opens", async () => {
  const calls = [];
  const { context } = porterPage(async msg => {
    calls.push(msg);
    return msg.confirmedCount === 21 ? { opened: 19, total: 21 } : { needsConfirmation: true, count: 21 };
  });
  const tabs = Array.from({ length: 21 }, (_, i) => ({ url: "https://example.test/" + i }));
  assert.equal(await context.openPorterTabs(tabs), null);
  assert.equal(calls.length, 0);
  context.confirm = () => true;
  const result = await context.openPorterTabs(tabs);
  assert.equal(result.opened, 19);
  assert.equal(calls.at(-1).confirmedCount, 21);
});

test("Porter startup failure leaves imports usable and a replacement file invalidates the previous preview", async () => {
  const { elements, ready } = porterPage(async () => { throw Error("Worker unavailable"); });
  await ready();
  assert.match(elements.porterTabCount.textContent, /Worker unavailable/);
  const file = elements.porterFileInput;
  file.files = [{ name: "good.json", text: async () => '{"tabs":[{"url":"file:///a.md"}]}' }];
  await file.change();
  assert.equal(elements.porterImportBtn.disabled, false);
  file.files = [{ name: "bad.json", text: async () => "{" }];
  await file.change();
  assert.equal(elements.porterImportBtn.disabled, true);
  assert.equal(elements.porterPreview.hidden, true);
  assert.match(elements.porterImportResult.textContent, /JSON/);
});

test("rollback never deletes a bookmark placed in a copied folder by another writer", async () => {
  const { api, root, chrome } = library();
  const data = await api.exportAll();
  chrome.storage.local.set = async () => {
    root.children.at(-1).children.push({ id: "external", url: "https://new.test/", title: "New" });
    throw Error("quota");
  };
  // Chrome's nonrecursive removal rejects nonempty folders.
  const remove = chrome.bookmarks.remove;
  chrome.bookmarks.remove = async id => {
    const [node] = await chrome.bookmarks.getSubTree(id);
    if (node.children?.length) throw Error("Folder not empty");
    return remove(id);
  };
  await assert.rejects(api.importAll(data), /copies remain/);
  assert.deepEqual(root.children.at(-1).children.map(k => k.id), ["external"]);
});

test("turning full backup off invalidates its preview without disabling window imports", async () => {
  const data = await library().api.exportAll();
  const { context, elements, ready } = porterPage(async () => ({ tabs: [] }));
  await ready();
  const file = elements.porterFileInput;
  file.files = [{ name: "backup.json", text: async () => JSON.stringify(data) }];
  await file.change();
  assert.equal(elements.porterImportBtn.textContent, "Import backup");
  context.chrome.storage.onChanged.fire({ fullBackup: { newValue: false } }, "local");
  assert.equal(elements.porterBackup.hidden, true);
  assert.equal(elements.porterImportBtn.disabled, true);
  file.files = [{ name: "tabs.json", text: async () => '{"tabs":[{"url":"https://example.test/"}]}' }];
  await file.change();
  assert.equal(elements.porterImportBtn.textContent, "Open all tabs");
  assert.equal(elements.porterImportBtn.disabled, false);
});

test("Before importing, Porter warns about nested legacy pages using the result’s History Timeline guidance", async () => {
  const data = await library().api.exportAll();
  const {elements, ready} = porterPage(async msg => {
    assert.equal(msg.action, "getTabsForExport");
    return {tabs:[]};
  });
  await ready();
  const file = elements.porterFileInput;
  const preview = async () => {
    file.files = [{name:"backup.json", text:async () => JSON.stringify(data)}];
    await file.change();
    assert.equal(elements.porterImportBtn.disabled, false);
    return elements.porterPreviewMeta.textContent;
  };
  assert.doesNotMatch(await preview(), /Bookshelf/);
  data.bookshelf = [{id:"nested-old", title:"Older", children:[{id:"p1",title:"One",url:"https://one.test/"}]}];
  assert.match(await preview(), /1 Bookshelf page will be skipped\. The Bookshelf is now in History Timeline; import this file there\./);
  data.bookshelf.push({id:"p2", title:"Two", url:"https://two.test/"});
  assert.match(await preview(), /2 Bookshelf pages will be skipped\. The Bookshelf is now in History Timeline; import this file there\./);
  data.bookshelf = [];
  assert.doesNotMatch(await preview(), /Bookshelf/);
});
