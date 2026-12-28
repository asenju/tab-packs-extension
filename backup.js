// Shared by Porter (preview) and the service worker (authoritative validation and writes).
globalThis.PackBackup = (() => {
  const colors = new Set(["", "grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"]);
  const record = value => !!value && typeof value === "object" && !Array.isArray(value);
  const validId = id => typeof id === "string" && !!id && !Object.hasOwn(Object.prototype, id);

  function check(ok) {
    if (!ok) throw new Error("Invalid Tab Packs backup. Check the file and its version.");
  }

  function validate(data) {
    check(data?.format === "tab-packs" && data.version === 1);
    check(Array.isArray(data.packs) && (!("bookshelf" in data) || Array.isArray(data.bookshelf)));
    const seen = new Set();
    function visit(node) {
      check(record(node) && validId(node.id) && !seen.has(node.id) && typeof node.title === "string");
      seen.add(node.id);
      if ("url" in node) {
        check(!("children" in node) && typeof node.url === "string" && /^(https?|file):\/\//i.test(node.url));
        check(URL.canParse(node.url));
      } else {
        check(Array.isArray(node.children));
        node.children.forEach(visit);
      }
    }
    for (const pack of data.packs) {
      visit(pack);
      check(Array.isArray(pack.children) && Number.isSafeInteger(pack.lastOpened) && pack.lastOpened >= 0);
      if (!("packMeta" in pack)) continue;
      const meta = pack.packMeta;
      check(record(meta) && record(meta.tabs) && record(meta.groups));
      const links = new Set(pack.children.filter(k => k.url).map(k => k.id));
      for (const [id, group] of Object.entries(meta.groups)) {
        check(validId(id) && record(group) && typeof group.title === "string" && colors.has(group.color));
      }
      for (const [id, tab] of Object.entries(meta.tabs)) {
        check(links.has(id) && record(tab) && typeof tab.pinned === "boolean" && typeof tab.groupKey === "string");
        check(!tab.groupKey || Object.hasOwn(meta.groups, tab.groupKey));
      }
    }
    data.bookshelf?.forEach(visit);
    check(data.lastSavedFolderId === null || data.packs.some(p => p.id === data.lastSavedFolderId));
    return data;
  }

  function copyNode(node, excludedIds, skip) {
    const { id, title } = node;
    if (node.url) {
      // Restore only accepts web and file links, so leave anything else out.
      if (isSavableUrl(node.url) && URL.canParse(node.url)) return { id, title, url: node.url };
      skip(title || node.url.slice(0, 60));
      return null;
    }
    // A bookmark manager move can put the original shelf, or a folder of other
    // packs, inside a pack. Those packs already have their own entries.
    const children = node.children.filter(child => !excludedIds.includes(child.id))
      .map(child => copyNode(child, excludedIds, skip)).filter(Boolean);
    return { id, title, children };
  }

  function manualOrder(nodes, order) {
    const rank = new Map((order || []).map((id, i) => [id, i]));
    return nodes.sort((a, b) => (rank.get(a.id) ?? -1) - (rank.get(b.id) ?? -1) ||
      (b.dateAdded || 0) - (a.dateAdded || 0));
  }

  const stateKeys = ["packOrder", "packLastOpened", "lastSavedFolderId"];
  async function exportAll(skipped = []) {
    const [folders, roots] = await Promise.all([packFolders(), findRootFolders()]);
    const state = await chrome.storage.local.get([...stateKeys, "bookshelfFolderId", ...folders.map(p => packMetaKey(p.id))]);
    // Store manual order in the array so it survives a change of Chrome profile.
    const packs = manualOrder(folders, state.packOrder).map(folder => {
      const pack = copyNode(folder, [state.bookshelfFolderId, ...roots.map(r => r.id)],
        title => skipped.push({ pack: folder.title, title }));
      pack.lastOpened = state.packLastOpened?.[folder.id] || 0;
      const meta = state[packMetaKey(folder.id)];
      if (meta) {
        const tabs = Object.fromEntries(pack.children.filter(k => k.url && meta.tabs?.[k.id])
          .map(k => [k.id, meta.tabs[k.id]]));
        const used = new Set(Object.values(tabs).map(t => t.groupKey));
        const groups = Object.fromEntries(Object.entries(meta.groups || {}).filter(([key]) => used.has(key)));
        pack.packMeta = { tabs, groups };
      }
      return pack;
    });
    return validate({
      format: "tab-packs", version: 1, exported: new Date().toISOString(),
      packs,
      lastSavedFolderId: packs.some(p => p.id === state.lastSavedFolderId) ? state.lastSavedFolderId : null
    });
  }

  function countPages(nodes) {
    return nodes.reduce((total, node) => total + (node.url ? 1 : countPages(node.children)), 0);
  }

  // Finish each batch before checking for failure. This keeps rollback from
  // racing a still-running sibling write and bounds outstanding Chrome calls.
  async function importAll(data) {
    validate(data);
    const result = { packs: data.packs.length, skippedBookshelf: countPages(data.bookshelf || []) };
    if (!data.packs.length) return result;
    const rootId = await getOrCreateRootFolderId();
    const [existing, state, shelfId] = await Promise.all([
      packFolders(), chrome.storage.local.get(stateKeys), findBookshelfFolderId({ id: rootId })
    ]);
    const remap = new Map();
    const created = [];
    async function add(parentId, nodes, depth = 0) {
      for (let i = 0; i < nodes.length; i += 64) {
        const batch = nodes.slice(i, i + 64);
        const results = await Promise.allSettled(batch.map(async node => {
          const title = depth === 0 ? packTitleForWrite(node.title, shelfId) : node.title;
          if (title !== node.title) result.renamedPack = title;
          const copy = await chrome.bookmarks.create({ parentId, title, ...(node.url ? { url: node.url } : {}) });
          remap.set(node.id, copy.id);
          (created[depth] ??= []).push(copy.id);
        }));
        const failed = results.find(r => r.status === "rejected");
        if (failed) throw failed.reason;
        for (const node of batch) if (node.children) await add(remap.get(node.id), node.children, depth + 1);
      }
    }
    try {
      await add(rootId, data.packs);
      const update = {
        packOrder: [...manualOrder(existing, state.packOrder).map(p => p.id), ...data.packs.map(p => remap.get(p.id))],
        packLastOpened: { ...state.packLastOpened }
      };
      if (data.lastSavedFolderId && !existing.some(p => p.id === state.lastSavedFolderId)) {
        update.lastSavedFolderId = remap.get(data.lastSavedFolderId);
      }
      for (const pack of data.packs) {
        const id = remap.get(pack.id);
        if (pack.lastOpened) update.packLastOpened[id] = pack.lastOpened;
        if (!pack.packMeta) continue;
        const { tabs, groups } = pack.packMeta;
        update[packMetaKey(id)] = {
          tabs: Object.fromEntries(Object.entries(tabs).map(([key, tab]) => [remap.get(key), tab])),
          groups
        };
      }
      await chrome.storage.local.set(update);
    } catch (error) {
      const reason = /quota/i.test(error.message) ? "Local storage is full." : error.message;
      // Only remove ids this import created. Nonrecursive removal also protects
      // any unrelated bookmarks added to a new folder while the import ran.
      let incomplete = false;
      for (const ids of created.reverse()) {
        for (let i = 0; i < ids.length; i += 64) {
          const cleanup = await Promise.allSettled(ids.slice(i, i + 64).map(id => chrome.bookmarks.remove(id)));
          if (cleanup.some(r => r.status === "rejected")) incomplete = true;
        }
      }
      const result = incomplete
        ? "Some copies remain. Check bookmarks before retrying." : "No copies were kept.";
      throw new Error(`Import failed. ${reason} ${result}`);
    }
    return result;
  }
  return { validate, countPages, exportAll, importAll };
})();
