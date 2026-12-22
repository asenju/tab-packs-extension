const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function storage(values = {}) {
  return {
    values,
    async get(keys) {
      return structuredClone(Object.fromEntries([].concat(keys).filter(k => Object.hasOwn(values, k)).map(k => [k, values[k]])));
    },
    async set(data) { Object.assign(values, structuredClone(data)); },
    async remove(keys) { for (const k of [].concat(keys)) delete values[k]; }
  };
}

function fixture() {
  let now = 100000;
  const root = { id: "root", children: [] };
  const items = new Map([[root.id, root]]);
  function insert(id, parentId, title, url, index = items.get(parentId).children.length) {
    const node = { id, parentId, title, ...(url ? { url } : { children: [] }) };
    items.set(id, node);
    const parent = items.get(parentId);
    if (index > parent.children.length) throw Error("Bad bookmark index");
    parent.children.splice(index, 0, node);
    parent.children.forEach((n, i) => { n.index = i; });
    return node;
  }
  const shelf = insert("shelf", "root", "Bookshelf");
  const pack = insert("pack", "root", "Work");
  insert("other", "root", "Other");
  insert("a", "pack", "First", "https://a.test/");
  insert("b", "pack", "Second", "file:///b.txt");
  insert("c", "pack", "Third", "https://c.test/");
  insert("s1", "shelf", "Alpha", "https://alpha.test/");
  insert("s2", "shelf", "Beta", "https://beta.test/");
  let nextId = 1;
  const local = storage({
    bookshelfFolderId: "shelf",
    packOrder: ["other", "pack"],
    lastSavedFolderId: "pack",
    packLastOpened: { pack: 123, other: 456 },
    "packMeta:pack": {
      tabs: { a: { pinned: true, groupKey: "" }, b: { groupKey: "7", pinned: false } },
      groups: { 7: { title: "Docs", color: "blue" } }
    }
  });
  const session = storage();
  const blocked = new Set();
  const remove = async id => {
    if (blocked.has(id)) throw Error("Locked");
    const node = items.get(id);
    const parent = items.get(node.parentId);
    parent.children = parent.children.filter(c => c.id !== id);
    parent.children.forEach((n, i) => { n.index = i; });
    function drop(n) {
      items.delete(n.id);
      for (const c of n.children || []) drop(c);
    }
    drop(node);
  };
  function shallow(node) {
    const { children, ...fields } = node;
    return { ...fields };
  }
  const chrome = {
    storage: { local, session },
    bookmarks: {
      async get(ids) { return [].concat(ids).map(id => shallow(items.get(id))); },
      async getChildren(id) { return items.get(id).children.map(shallow); },
      async getSubTree(id) { return [structuredClone(items.get(id))]; },
      async create({ parentId, title, url, index }) {
        if (blocked.has(url)) throw Error("Cannot create bookmark");
        return shallow(insert("new" + nextId++, parentId, title, url, index));
      },
      remove, removeTree: remove
    }
  };
  const settings = { undoDeletes: true };
  function load() {
    const shelfId = () => root.children.find(n => n.id === "shelf")?.id ?? null;
    const context = vm.createContext({
      Date: { now: () => now }, chrome,
      PackSettings: { read: async () => settings },
      findRootFolders: async () => [{ id: "root" }],
      findPackRoot: async folder => folder?.parentId === "root" && !folder.url && folder.id !== shelfId()
        ? { id: "root", shelfId: shelfId() } : null,
      findBookshelfFolderId: async () => shelfId(),
      packTitleForWrite: (title, shelfId) => !shelfId && title === "Bookshelf" ? "Bookshelf (pack)" : title,
      packMetaKey: id => "packMeta:" + id
    });
    const file = path.resolve(__dirname, "../deletions.js");
    if (fs.existsSync(file)) vm.runInContext(fs.readFileSync(file, "utf8"), context);
    assert.ok(context.PackDeletes, "worker must load delete/Undo actions");
    return context.PackDeletes;
  }
  return { root, insert, pack, shelf, blocked, session, local, settings, load, advance: ms => now += ms };
}

const delPack = { action: "deleteSession", folderId: "pack" };
const delLink = { action: "deletePackItems", folderId: "pack", ids: ["b"] };
const delShelf = { action: "deleteBookshelfItem", id: "s1" };
const clear = { action: "clearBookshelf" };
const titles = node => node.children.map(n => n.title);

test("R1/R8: pack deletion survives restart and Undo rekeys metadata, order, nested folders and shortcut", async () => {
  const f = fixture();
  f.insert("nested", "pack", "Notes");
  f.insert("article", "nested", "Article", "https://notes.test/");
  const { undo, deleted } = await f.load().remove(delPack);
  assert.equal(deleted, true);
  assert.equal(undo.remainingMs, 15000);
  assert.deepEqual(titles(f.root), ["Bookshelf", "Other"]);
  assert.deepEqual(f.local.values.packOrder, ["other"]);
  assert.deepEqual(f.local.values.packLastOpened, { other: 456 });
  assert.equal(f.local.values.lastSavedFolderId, undefined);
  assert.equal(f.local.values["packMeta:pack"], undefined);
  const restarted = f.load();
  assert.equal((await restarted.pending())[0].id, undo.id);
  await restarted.undo(undo);
  const restored = f.root.children[1];
  assert.equal(restored.title, "Work");
  assert.deepEqual(titles(restored), ["First", "Second", "Third", "Notes"]);
  assert.deepEqual(titles(restored.children[3]), ["Article"]);
  const meta = f.local.values["packMeta:" + restored.id];
  assert.equal(meta.tabs[restored.children[0].id].pinned, true);
  assert.equal(meta.tabs[restored.children[1].id].groupKey, "7");
  assert.equal(meta.groups[7].title, "Docs");
  assert.deepEqual(f.local.values.packOrder, ["other", restored.id]);
  assert.equal(f.local.values.packLastOpened[restored.id], 123);
  assert.equal(f.local.values.lastSavedFolderId, restored.id);
  assert.equal((await restarted.pending()).length, 0);
  await assert.rejects(restarted.undo(undo), /available|expired/i);
});

test("R1: selected pages restore at their original positions with their pin and group", async () => {
  const f = fixture();
  const api = f.load();
  const { undo, deleted } = await api.remove({ action: "deletePackItems", ids: ["c", "a"] });
  assert.equal(deleted, 2);
  assert.deepEqual(titles(f.pack), ["Second"]);
  assert.equal(f.local.values["packMeta:pack"].tabs.a, undefined);
  assert.equal(f.local.values["packMeta:pack"].tabs.b.groupKey, "7");
  await api.undo(undo);
  assert.deepEqual(titles(f.pack), ["First", "Second", "Third"]);
  assert.equal(f.local.values["packMeta:pack"].tabs[f.pack.children[0].id].pinned, true);
});

test("Legacy delete, clear and Undo requests cannot change the shelf", async () => {
  const f = fixture();
  const api = f.load();
  f.insert("folder", "shelf", "Do not clear");
  for (const action of [delShelf, clear, { ...delLink, folderId: "shelf", ids: ["s1"] }]) {
    await assert.rejects(api.remove(action));
  }
  await f.session.set({
    deleteUndoIndex: [{ id: "legacy", parentId: "shelf", label: "Removed 1 page from Bookshelf.", until: 115000 }],
    "deleteUndo:legacy": { parentId: "shelf", pack: false, links: false, created: {},
      nodes: [{ id: "s3", title: "Third", url: "https://old.test/", index: 0 }] }
  });
  assert.equal((await api.pending()).length, 0);
  await assert.rejects(api.undo({ id: "legacy" }));
  assert.deepEqual(titles(f.shelf), ["Alpha", "Beta", "Do not clear"]);
});

test("Removing a pack cannot recursively delete a shelf moved into it", async () => {
  const f = fixture();
  f.root.children.shift();
  f.pack.children.push(f.shelf);
  f.shelf.parentId = "pack";
  await assert.rejects(f.load().remove(delPack));
  assert.deepEqual(titles(f.shelf), ["Alpha", "Beta"]);
  assert.equal(f.root.children[0].id, "pack");
});

test("An interrupted legacy pack Undo cannot recreate links in a nested shelf", async () => {
  const f = fixture();
  f.root.children.shift();
  f.pack.children.push(f.shelf);
  f.shelf.parentId = "pack";
  await f.session.set({
    deleteUndoIndex: [{ id: "legacy", parentId: "root", label: "Deleted “Work”.", until: 115000 }],
    "deleteUndo:legacy": { parentId: "root", pack: true, links: false, created: {}, tabs: {}, groups: {},
      nodes: [{ id: "pack", title: "Work", children: [{ id: "shelf", title: "Bookshelf", children: [
        { id: "s3", title: "Third", url: "https://old.test/", index: 0 }
      ] }] }] }
  });
  await assert.rejects(f.load().undo({ id: "legacy" }));
  assert.deepEqual(titles(f.shelf), ["Alpha", "Beta"]);
});

test("Undo disambiguates a namesake pack when the original shelf no longer exists", async () => {
  const f = fixture();
  f.pack.title = "Bookshelf";
  const api = f.load();
  const { undo } = await api.remove(delPack);
  f.root.children.shift();
  await api.undo(undo);
  assert.deepEqual(titles(f.root), ["Other", "Bookshelf (pack)"]);
});

test("R1: missing or unverifiable session snapshot blocks deletion", async () => {
  for (const set of [async () => { throw Error("QUOTA_BYTES"); }, async () => {}]) {
    const f = fixture();
    f.session.set = set;
    await assert.rejects(f.load().remove(delLink), /undo/i);
    assert.deepEqual(titles(f.pack), ["First", "Second", "Third"]);
  }
});

test("R1: with Undo off each delete action requires explicit confirmation", async () => {
  for (const action of [delPack, delLink]) {
    const f = fixture();
    f.settings.undoDeletes = false;
    const api = f.load();
    assert.ok((await api.remove(action)).needsConfirmation);
    assert.deepEqual(titles(f.root), ["Bookshelf", "Work", "Other"]);
    assert.equal(f.shelf.children.length, 2);
    assert.equal(f.pack.children.length, 3);
    assert.equal((await api.remove({ ...action, confirmed: true })).undo, undefined);
    assert.equal((await api.pending()).length, 0);
  }
});

test("R1: stale or cross-folder selections and one-shot restores of changed packs are rejected", async () => {
  const f = fixture();
  const api = f.load();
  for (const message of [
    { ...delPack, folderId: "shelf" },
    { ...delLink, ids: ["a", "s1"] },
    { ...delShelf, id: "a" },
    { ...delPack, confirmed: true, expectedItems: [{ id: "a", url: "https://a.test/" }] }
  ]) await assert.rejects(api.remove(message));
  assert.equal(f.root.children.length, 3);
  assert.equal(f.shelf.children.length, 2);
  assert.equal(f.pack.children.length, 3);
});

test("R1: partial removal and retrying a failed Undo never duplicate links", async () => {
  const f = fixture();
  const api = f.load();
  f.blocked.add("b");
  const result = await api.remove({ ...delLink, ids: ["a", "b", "c"] });
  assert.equal(result.deleted, 2);
  assert.ok(result.warning);
  assert.deepEqual(titles(f.pack), ["Second"]);
  f.blocked.add("https://c.test/");
  await assert.rejects(api.undo(result.undo));
  f.blocked.clear();
  await f.load().undo(result.undo);
  assert.deepEqual(titles(f.pack), ["First", "Second", "Third"]);
});

test("R1: expired snapshots are discarded on the next write and can no longer be used", async () => {
  const f = fixture();
  const api = f.load();
  const result = await api.remove({ ...delLink, ids: ["a"] });
  f.advance(15000);
  assert.equal((await api.pending()).length, 0);
  await assert.rejects(api.undo(result.undo), /available|expired/i);
  await api.remove(delLink);
  assert.ok(!JSON.stringify(f.session.values).includes("https://a.test/"));
});

test("R1: Undo of a pack retargets earlier page Undo without overwriting a newer save", async () => {
  const f = fixture();
  const api = f.load();
  const a = await api.remove(delLink);
  const b = await api.remove(delPack);
  f.local.values.lastSavedFolderId = "other";
  await api.undo(b.undo);
  await api.undo(a.undo);
  const restored = f.root.children[1];
  assert.deepEqual(titles(restored), ["First", "Second", "Third"]);
  assert.equal(f.local.values.lastSavedFolderId, "other");
  assert.equal(f.local.values["packMeta:" + restored.id].tabs[restored.children[1].id].groupKey, "7");
});

test("R1: a page edited while the Undo copy is being written must not be removed", async () => {
  const f = fixture();
  const api = f.load();
  const save = f.session.set;
  f.session.set = async values => {
    await save(values);
    f.pack.children[1].url = "https://updated.test/";
  };
  await assert.rejects(api.remove(delLink), /changed/);
  assert.equal(f.pack.children[1].url, "https://updated.test/");
  assert.equal((await api.pending()).length, 0);
});

test("R1: a non-array list of page IDs cannot delete several bookmarks by mistake", async () => {
  const f = fixture();
  await assert.rejects(f.load().remove({ ...delLink, ids: "ab" }));
  assert.equal(f.pack.children.length, 3);
});

test("R1: the bounded journal refuses new deletes instead of evicting still-live Undo copies", async () => {
  const f = fixture();
  const api = f.load();
  const first = await api.remove(delLink);
  for (let i = 1; i < 32; i++) {
    const id = "extra" + i;
    f.insert(id, "pack", "Extra", "https://extra.test/" + i);
    await api.remove({ ...delLink, ids: [id] });
  }
  await assert.rejects(api.remove({ ...delLink, ids: ["c"] }), /full/i);
  assert.equal((await api.pending()).length, 32);
  await api.undo(first.undo);
  assert.deepEqual(titles(f.pack), ["First", "Second", "Third"]);
});

test("R1: one-shot removal requires an unchanged complete set of bookmarks and supports Undo", async () => {
  const f = fixture();
  const api = f.load();
  const expectedItems = f.pack.children.map(({ id, url }) => ({ id, url }));
  const result = await api.remove({ ...delPack, confirmed: true, expectedItems });
  assert.equal(result.deleted, true);
  await api.undo(result.undo);
  assert.deepEqual(titles(f.root.children[1]), ["First", "Second", "Third"]);
});

test("R1: a quota error restoring pack metadata can be retried without a duplicate pack", async () => {
  const f = fixture();
  const api = f.load();
  const { undo } = await api.remove(delPack);
  const write = f.local.set;
  f.local.set = async () => { throw Error("Quota"); };
  await assert.rejects(api.undo(undo), /again/i);
  f.local.set = write;
  await f.load().undo(undo);
  assert.deepEqual(titles(f.root), ["Bookshelf", "Work", "Other"]);
  assert.equal(f.local.values["packMeta:" + f.root.children[1].id].groups["7"].color, "blue");
});
