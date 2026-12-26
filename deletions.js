// Worker mutations run in the same queue as saves, imports and pack reorders.
// Keep only the small Undo index on the popup startup path.
globalThis.PackDeletes = (() => {
  const INDEX = "deleteUndoIndex";
  const TTL = 15000;
  const LIMIT = 32;
  const key = id => "deleteUndo:" + id;
  const session = () => chrome.storage.session;
  const local = () => chrome.storage.local;
  const stale = () => new Error("These bookmarks changed. Refresh the list and try again.");

  async function index(prune = false, stored) {
    if (!session()) return [];
    const entries = (stored ?? await session().get(INDEX))[INDEX] || [];
    const now = Date.now();
    const live = entries.filter(item => item.until > now);
    if (prune && live.length !== entries.length) {
      await session().remove(entries.filter(item => item.until <= now).map(item => key(item.id)));
      await session().set({ [INDEX]: live });
    }
    return live;
  }

  function describe({ id, label, until }) {
    return { id, label, at: until - TTL, remainingMs: Math.max(0, until - Date.now()) };
  }

  async function pending(stored) {
    const entries = await index(false, stored);
    if (!entries.length) return [];
    // Old versions also staged deletions from the shelf. Leave those records alone.
    const { bookshelfFolderId } = await local().get("bookshelfFolderId");
    return entries.filter(entry => entry.parentId !== bookshelfFolderId).map(describe);
  }

  function equal(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(k => equal(a[k], b[k]));
  }

  async function stage(snapshot) {
    const items = await index(true);
    if (items.length >= LIMIT) throw Error("Undo is full. Wait a few seconds before deleting more pages.");
    let id = String(Date.now());
    while (items.some(item => item.id === id)) id += "x";
    const entry = { id, label: snapshot.label, until: Date.now() + TTL, parentId: snapshot.parentId };
    const data = { [INDEX]: [entry, ...items], [key(id)]: snapshot };
    try {
      await session().set(data);
      // A successful write alone is insufficient for an irreversible bookmark removal.
      if (!equal(data, await session().get(Object.keys(data)))) throw stale();
    } catch {
      throw Error("Couldn’t store the Undo copy. Nothing was deleted. Try a smaller selection.");
    }
    return { entry, items };
  }

  async function forget(id, oldPack, newPack) {
    const entries = (await index(true)).filter(item => item.id !== id);
    // An earlier deletion of links in this pack may still have its own Undo.
    if (oldPack) {
      for (const entry of entries) if (entry.parentId === oldPack) entry.parentId = newPack;
    }
    await session().set({ [INDEX]: entries });
    await session().remove(key(id));
  }

  function copy(node) {
    const { id, title, index, url, children } = node;
    return { id, title, index, ...(url ? { url } : { children: (children || []).map(copy) }) };
  }

  async function ensurePack(folderId) {
    const [folder] = folderId ? await chrome.bookmarks.get(folderId) : [];
    const root = await findPackRoot(folder);
    if (!root) throw stale();
    return { folder, shelfId: root.shelfId };
  }

  // A bookmark manager move can place the original shelf, or a folder of other
  // packs, inside a pack.
  // Check original and partially restored IDs before any recursive write.
  function protectShelf({ nodes, created }, shelfId) {
    if (!shelfId) return;
    const contains = node => node.id === shelfId || created[node.id] === shelfId || node.children?.some(contains);
    if (nodes.some(contains)) throw stale();
  }

  async function snapshotOf(message) {
    const pack = message.action === "deleteSession";
    const links = message.action === "deletePackItems";
    if (!pack && !links) throw stale();
    if (links && !Array.isArray(message.ids)) throw stale();
    const ids = links ? [...new Set(message.ids)] : [];
    if (links && (!ids.length || ids.some(id => !id))) throw stale();
    let folderId = message.folderId;
    if (links && !folderId) folderId = (await chrome.bookmarks.get(ids[0]))[0].parentId;
    const { folder } = await ensurePack(folderId);
    const parentId = pack ? folder.parentId : folderId;
    let nodes;
    if (pack) {
      const [tree] = await chrome.bookmarks.getSubTree(folderId);
      if (tree.parentId !== parentId) throw stale();
      nodes = [copy(tree)];
      // One-shot may only remove what the user actually opened.
      if (message.expectedItems) {
        const children = nodes[0].children;
        if (!children.length || children.length !== message.expectedItems.length ||
            children.some((n, i) => !n.url || n.id !== message.expectedItems[i].id || n.url !== message.expectedItems[i].url)) {
          throw Error("This pack changed during restore. It was kept.");
        }
      }
    } else {
      const selected = await chrome.bookmarks.get(ids);
      if (selected.length !== ids.length || selected.some(n => !n.url || n.parentId !== parentId)) throw stale();
      nodes = selected.map(copy).sort((a, b) => a.index - b.index);
    }

    const count = nodes.length;
    const label = pack ? `Deleted “${folder.title}”.`
      : `Removed ${count} page${count === 1 ? "" : "s"} from “${folder.title}”.`;
    const snapshot = { pack, links, parentId, label, nodes, created: {} };
    const metaKey = packMetaKey(folderId);
    const stored = await local().get(pack ? [metaKey, "packOrder", "packLastOpened", "lastSavedFolderId", "bookshelfFolderId"] : metaKey);
    const meta = stored[metaKey] || {};
    snapshot.tabs = meta.tabs || {};
    snapshot.groups = meta.groups || {};
    if (pack) {
      protectShelf(snapshot, stored.bookshelfFolderId);
      for (const root of await findRootFolders()) protectShelf(snapshot, root.id);
      snapshot.order = (stored.packOrder || []).indexOf(folderId);
      snapshot.opened = stored.packLastOpened?.[folderId] || 0;
      snapshot.last = stored.lastSavedFolderId === folderId;
    }
    return snapshot;
  }

  async function cleanMetadata(snapshot, removed) {
    if (snapshot.pack) {
      const id = removed[0].id;
      const { packOrder, packLastOpened, lastSavedFolderId } = await local().get(["packOrder", "packLastOpened", "lastSavedFolderId"]);
      const keys = [packMetaKey(id)];
      if (lastSavedFolderId === id) keys.push("lastSavedFolderId");
      await local().remove(keys);
      const changes = {};
      if (packOrder?.includes(id)) changes.packOrder = packOrder.filter(k => k !== id);
      if (packLastOpened && Object.hasOwn(packLastOpened, id)) {
        delete packLastOpened[id];
        changes.packLastOpened = packLastOpened;
      }
      if (Object.keys(changes).length) await local().set(changes);
    } else if (snapshot.links) {
      const tabs = { ...snapshot.tabs };
      if (!removed.some(n => tabs[n.id])) return;
      for (const n of removed) delete tabs[n.id];
      const metaKey = packMetaKey(snapshot.parentId);
      if (!Object.keys(tabs).length) return local().remove(metaKey);
      const used = new Set(Object.values(tabs).map(t => t.groupKey));
      const groups = Object.fromEntries(Object.entries(snapshot.groups).filter(([k]) => used.has(k)));
      await local().set({ [metaKey]: { tabs, groups } });
    }
  }

  async function remove(message) {
    const { undoDeletes } = await PackSettings.read();
    if (!undoDeletes && message.confirmed !== true) return { needsConfirmation: true };
    const data = await snapshotOf(message);
    const { entry, items } = undoDeletes ? await stage(data) : {};
    let removed;
    try {
      if (data.pack) {
        const [current] = await chrome.bookmarks.getSubTree(data.nodes[0].id);
        if (current.parentId !== data.parentId || !equal(copy(current), data.nodes[0])) throw stale();
        await chrome.bookmarks.removeTree(current.id);
        removed = data.nodes;
      } else {
        // Bookmark Manager and Sync can change the selection while storage writes.
        const current = await chrome.bookmarks.get(data.nodes.map(node => node.id));
        const byId = new Map(current.map(node => [node.id, node]));
        if (data.nodes.some(node => {
          const live = byId.get(node.id);
          return live?.parentId !== data.parentId || !equal(copy(live), node);
        })) throw stale();
        const jobs = await Promise.allSettled(data.nodes.map(n => chrome.bookmarks.remove(n.id)));
        removed = data.nodes.filter((_, i) => jobs[i].status === "fulfilled");
        if (!removed.length) throw Error("Chrome couldn’t delete the selected pages.");
      }
    } catch (error) {
      if (entry) await forget(entry.id);
      throw error;
    }

    const result = { deleted: data.pack || removed.length, deletedIds: removed.map(n => n.id) };
    const warnings = [];
    const requested = data.nodes.length;
    const partial = removed.length < requested;
    if (partial) warnings.push(`Chrome deleted ${removed.length} of ${requested} pages.`);
    if (entry) {
      if (partial) {
        data.nodes = removed;
        entry.label = `Removed ${removed.length} of ${requested} pages.`;
      }
      try {
        const renewed = { ...entry, until: Date.now() + TTL };
        const update = { [INDEX]: [renewed, ...items] };
        if (partial) update[key(entry.id)] = data;
        await session().set(update);
        entry.until = renewed.until;
      } catch {
        warnings.push("Couldn’t extend the Undo window.");
      }
      result.undo = describe(entry);
    }
    try { await cleanMetadata(data, removed); }
    catch { warnings.push("Bookmarks were deleted, but Chrome couldn’t update the pack details."); }
    if (warnings.length) result.warning = warnings.join(" ");
    return result;
  }

  async function restoreMetadata(data, parentId) {
    const oldId = data.nodes[0].id;
    const folderId = data.pack ? data.created[oldId] : parentId;
    const metaKey = packMetaKey(folderId);
    const stored = await local().get(data.pack ? [metaKey, "packOrder", "packLastOpened", "lastSavedFolderId"] : metaKey);
    const changes = {};
    const tabs = { ...stored[metaKey]?.tabs };
    for (const [id, meta] of Object.entries(data.tabs)) {
      if (data.created[id]) tabs[data.created[id]] = meta;
    }
    if (Object.keys(tabs).length) {
      changes[metaKey] = { tabs, groups: { ...data.groups, ...stored[metaKey]?.groups } };
    }
    if (data.pack) {
      if (data.order >= 0) {
        const order = (stored.packOrder || []).filter(id => id !== oldId && id !== folderId);
        order.splice(data.order, 0, folderId);
        changes.packOrder = order;
      }
      if (data.opened) changes.packLastOpened = { ...stored.packLastOpened, [folderId]: data.opened };
      if (data.last && (!stored.lastSavedFolderId || stored.lastSavedFolderId === oldId)) changes.lastSavedFolderId = folderId;
    }
    if (Object.keys(changes).length) await local().set(changes);
  }

  async function undo({ id }) {
    const record = (await index(true)).find(item => item.id === id);
    if (!record) throw Error("Undo is no longer available.");
    const data = (await session().get(key(id)))[key(id)];
    if (!data?.pack && !data?.links) throw Error("Undo is no longer available.");
    let shelfId;
    if (data.links) ({ shelfId } = await ensurePack(record.parentId));
    else {
      if (!(await findRootFolders()).some(r => r.id === record.parentId)) throw stale();
      shelfId = await findBookshelfFolderId({ id: record.parentId });
    }
    const { bookshelfFolderId } = await local().get("bookshelfFolderId");
    protectShelf(data, bookshelfFolderId);
    if (shelfId !== bookshelfFolderId) protectShelf(data, shelfId);

    // Retain successful IDs until a complete restore, including metadata, succeeds.
    // A worker interrupted during deletion may have left some original nodes intact.
    async function recreate(parentId, nodes) {
      const existing = new Set((await chrome.bookmarks.getChildren(parentId)).map(n => n.id));
      for (const node of nodes) {
        let target = data.created[node.id] || node.id;
        if (!existing.has(target)) {
          const title = data.pack && parentId === record.parentId ? packTitleForWrite(node.title, shelfId) : node.title;
          const details = { parentId, index: Math.min(existing.size, node.index), title };
          if (node.url) details.url = node.url;
          target = (await chrome.bookmarks.create(details)).id;
          existing.add(target);
        }
        data.created[node.id] = target;
        if (node.children?.length) await recreate(target, node.children);
      }
    }

    try {
      await recreate(record.parentId, data.nodes);
      await restoreMetadata(data, record.parentId);
    } catch {
      await session().set({ [key(id)]: data });
      throw Error("Chrome couldn’t restore everything. Try Undo again.");
    }
    const packId = data.pack && data.nodes[0].id;
    await forget(id, packId, data.created[packId]);
    return { restored: data.nodes.length };
  }

  return { remove, pending, undo, indexKey: INDEX };
})();
