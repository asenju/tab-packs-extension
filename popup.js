// "today", "yesterday", "Dec 12", or "Dec 12, 2025" for older years.
function formatDate(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  const now = new Date();
  const startOf = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((startOf(now) - startOf(d)) / 86400000);
  if (days === 0) return "today";
  if (days === 1) return "yesterday";
  const opts = { month: "short", day: "numeric", ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) };
  return d.toLocaleDateString(undefined, opts);
}

function packSubtitle(p) {
  const date = p.lastOpened ? "opened " + formatDate(p.lastOpened) : "saved " + formatDate(p.dateAdded);
  return plural(p.count, "tab") + " · " + date;
}

const expandedIds = new Set();
const byId = id => document.getElementById(id);
let settings = globalThis.PackSettings?.defaults || {};
let packs = [];
let pendingRestore = null;

function showError(e, id = "notice") {
  byId(id).textContent = e.message || "Chrome couldn’t finish the request. Try again.";
}

async function withButton(button, task, status = "notice") {
  if (button.disabled) return;
  button.disabled = true;
  try { return await task(); }
  catch (e) { showError(e, status); }
  finally { button.disabled = false; }
}

async function requestOpen(message, count, confirmed = false) {
  if (!confirmed && settings.confirmMany && count > settings.confirmThreshold) {
    if (!confirm(`Open ${count} tabs?`)) return null;
    confirmed = true;
  }
  const request = confirmed ? { ...message, confirmedCount: count } : message;
  const timeout = ["openTabs", "undoLastSave"].includes(message.action) ? 120000 : 12000;
  const result = await sendRequest(request, timeout);
  if (!result.needsConfirmation) return result;
  if (!confirm(`Open ${result.count} tabs?`)) return null;
  const checked = await sendRequest({ ...message, confirmedCount: result.count }, timeout);
  if (checked.needsConfirmation) throw Error("The list changed. Check it and try again.");
  return checked;
}

async function restorePack(message, count, confirmed = false) {
  if (message.action === "openSession") {
    const { id } = await chrome.windows.getCurrent();
    if (!Number.isInteger(id) || id < 0) throw Error("Couldn’t identify this window. Reopen Tab Packs and try again.");
    message = { ...message, windowId: id };
  }
  const result = await requestOpen(message, count, confirmed);
  if (!result) return;
  if (!result.accepted && !result.opened) throw Error("Chrome couldn’t start this restore.");
  window.close();
}

async function removeBookmarks(message, question) {
  let confirmed = false;
  if (!settings.undoDeletes) {
    if (!confirm(question + " This cannot be undone.")) return null;
    confirmed = true;
  }
  let result = await sendRequest({ ...message, confirmed });
  if (result.needsConfirmation) {
    if (!confirm(question + " This cannot be undone.")) return null;
    result = await sendRequest({ ...message, confirmed: true });
  }
  if (result.undo) showUndo(result.undo, "delete");
  if (result.warning) byId("notice").textContent = result.warning;
  return result;
}

function orderHint() {
  if (byId("filterPacks").value.trim()) return "Filtering";
  return { manual: "Drag to reorder", name: "By name", recent: "Recently opened" }[settings.sortPacks];
}


function caretIcon() {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8.12 9.29a1 1 0 0 1 1.41 0l3.18 3.18a1 1 0 0 1 0 1.41l-3.18 3.18a1 1 0 1 1-1.41-1.41L10.59 13 8.12 10.53a1 1 0 0 1 0-1.24z"/></svg>`;
}

function gripIcon() {
  return `<svg viewBox="0 0 16 20" aria-hidden="true"><circle cx="5" cy="5" r="1.4"/><circle cx="11" cy="5" r="1.4"/><circle cx="5" cy="10" r="1.4"/><circle cx="11" cy="10" r="1.4"/><circle cx="5" cy="15" r="1.4"/><circle cx="11" cy="15" r="1.4"/></svg>`;
}

function newWindowIcon() {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v6h-2V8H6v11h6v2H6a2 2 0 0 1-2-2V5Zm2 1h12V5H6v1Zm11 7h2v3h3v2h-3v3h-2v-3h-3v-2h3v-3Z"/></svg>`;
}

function trashIcon() {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 4h8l1 2h4v2H3V6h4l1-2Zm1 6h2v7H9v-7Zm4 0h2v7h-2v-7Zm4 0h2v9a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-9h2v9h10v-9Z"/></svg>`;
}

let draggedPackElement = null;
let reorderStatusTimer = null;
let reorderSaveQueue = Promise.resolve();

function currentPackOrder() {
  return Array.from(document.querySelectorAll("#packsList > .pack"))
    .map(li => li.dataset.packId)
    .filter(Boolean);
}

function showReorderStatus(message) {
  const hint = document.querySelector(".reorder-hint");
  if (!hint) return;
  hint.textContent = message;
  clearTimeout(reorderStatusTimer);
  reorderStatusTimer = setTimeout(() => { hint.textContent = orderHint(); }, 1400);
}

function persistPackOrder() {
  if (settings.sortPacks !== "manual" || byId("filterPacks").value.trim()) return;
  const orderedIds = currentPackOrder();
  const byPackId = new Map(packs.map(p => [p.id, p]));
  packs = orderedIds.map(id => byPackId.get(id)).filter(Boolean);
  populatePackSelect();
  reorderSaveQueue = reorderSaveQueue
    .catch(() => {})
    .then(async () => {
      const result = await sendRequest({
        action: "reorderSessions",
        orderedIds
      });
      showReorderStatus(result.reordered === orderedIds.length ? "Order saved" : "Couldn’t save order");
    }).catch(e => { showError(e); return listPacks(); });
  return reorderSaveQueue;
}

function movePackWithKeyboard(li, direction) {
  const sibling = direction < 0 ? li.previousElementSibling : li.nextElementSibling;
  if (!sibling || !sibling.classList.contains("pack")) return;
  const list = li.parentElement;
  if (direction < 0) list.insertBefore(li, sibling);
  else list.insertBefore(sibling, li);
  persistPackOrder();
}


function setFavicon(img, url, provided) {
  const defaultIcon = chrome.runtime.getURL("icons/icon16.png"); // subtle default
  const sources = [];

  // Chrome's own favicon cache first: no network request, works offline.
  if (/^file:/i.test(url || "") && /^data:/i.test(provided || "")) sources.push(provided);
  if (/^(?:https?|file):/i.test(url || "")) sources.push(chrome.runtime.getURL(`/_favicon/?pageUrl=${encodeURIComponent(url)}&size=32`));
  sources.push(defaultIcon);
  img.decoding = "async";

  let idx = 0;
  function tryNext() { if (idx >= sources.length) return; img.src = sources[idx++]; }
  img.onerror = tryNext;
  tryNext();
}

// -------------- Packs --------------
async function fetchPackItems(folderId) {
  const items = await sendRequest({ action: "getSessionItems", folderId });
  if (!Array.isArray(items)) throw Error("Couldn’t load this pack. Try again.");
  return items;
}

function renderPackItem(liListEl, item) {
  const li = document.createElement("li");

  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.className = "pack-link-cb";
  cb.dataset.url = item.url;
  cb.dataset.id = item.id;

  const img = document.createElement("img");
  img.className = "fav";
  setFavicon(img, item.url, item.favicon);

  const link = document.createElement("a");
  link.href = item.url;
  link.textContent = item.displayTitle || item.title || item.url;
  link.title = item.url;
  link.addEventListener("click", async (e) => {
    e.preventDefault();
    sendRequest({ action: "openUrl", url: item.url }).catch(e => showError(e));
  });

  li.appendChild(cb);
  li.appendChild(img);
  li.appendChild(link);
  liListEl.appendChild(li);
}

function createPackElement(p) {
  const li = document.createElement("li");
  li.className = "pack";
  li.dataset.packId = p.id;

  const row = document.createElement("div");
  row.className = "row";

  const left = document.createElement("div");
  left.className = "left";

  const reorderHandle = document.createElement("button");
  reorderHandle.className = "reorder-handle";
  reorderHandle.type = "button";
  reorderHandle.draggable = true;
  reorderHandle.innerHTML = gripIcon();
  reorderHandle.title = "Drag to reorder. Use arrow keys for precise movement.";
  reorderHandle.setAttribute("aria-label", `Reorder ${p.title}. Use up and down arrow keys.`);

  const chev = document.createElement("button");
  chev.className = "chev";
  chev.innerHTML = caretIcon();
  chev.setAttribute("aria-expanded", "false");
  chev.title = "Show pages in this pack";

  const meta = document.createElement("div");
  meta.className = "meta";
  const title = document.createElement("div");
  title.className = "title";
  title.textContent = p.title;
  title.title = p.title;
  const subtitle = document.createElement("div");
  subtitle.className = "subtitle";
  subtitle.textContent = packSubtitle(p);
  subtitle.title = "Saved " + formatDate(p.dateAdded) + (p.lastOpened ? " · Last opened " + formatDate(p.lastOpened) : "");
  meta.appendChild(title);
  meta.appendChild(subtitle);

  left.appendChild(reorderHandle);
  left.appendChild(chev);
  left.appendChild(meta);

  const actions = document.createElement("div");
  actions.className = "actions";
  const openBtn = document.createElement("button");
  openBtn.className = "btn ghost open";
  openBtn.textContent = "Open";
  openBtn.addEventListener("click", () => withButton(openBtn, () =>
    restorePack({ action: "openSession", folderId: p.id }, p.count)));

  const newWindowBtn = document.createElement("button");
  newWindowBtn.className = "icon-btn open-window";
  newWindowBtn.innerHTML = newWindowIcon();
  newWindowBtn.title = "Open in new window";
  newWindowBtn.setAttribute("aria-label", `Open ${p.title} in a new window`);
  newWindowBtn.addEventListener("click", () => withButton(newWindowBtn, () =>
    restorePack({ action: "openSessionInNewWindow", folderId: p.id }, p.count)));

  const rename = document.createElement("button");
  rename.className = "icon-btn rename";
  rename.title = "Rename pack";
  rename.setAttribute("aria-label", "Rename " + p.title);
  rename.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 16 16 4l4 4L8 20H4v-4Zm2 .8V18h1.2L17 8.2 15.8 7 6 16.8Z"/></svg>';
  rename.addEventListener("click", () => {
    if (!settings.renamePacks || title.hidden) return;
    const input = document.createElement("input");
    input.type = "text";
    input.className = "rename-input";
    input.value = p.title;
    input.setAttribute("aria-label", "Pack name");
    title.hidden = true;
    title.after(input);
    input.focus();
    input.select();
    input.addEventListener("click", e => e.stopPropagation());
    let finished = false;
    async function end(commit) {
      if (finished) return;
      finished = true;
      const value = input.value.trim();
      input.remove();
      title.hidden = false;
      if (!commit || !value || value === p.title) return;
      try {
        await sendRequest({ action: "renameSession", folderId: p.id, title: value });
        await listPacks();
      } catch (e) { showError(e); }
    }
    input.addEventListener("blur", () => end(true));
    input.addEventListener("keydown", e => {
      if (e.key !== "Enter" && e.key !== "Escape") return;
      e.preventDefault();
      end(e.key === "Enter");
      rename.focus();
    });
  });
  actions.appendChild(rename);

  const delBtn = document.createElement("button");
  delBtn.className = "icon-btn delete";
  delBtn.innerHTML = trashIcon();
  delBtn.title = `Delete ${p.title}`;
  delBtn.setAttribute("aria-label", `Delete ${p.title}`);
  delBtn.addEventListener("click", () => withButton(delBtn, async () => {
    const result = await removeBookmarks({ action: "deleteSession", folderId: p.id }, `Delete “${p.title}”?`);
    if (!result?.deleted) return;
    li.remove();
    expandedIds.delete(p.id);
    packs = packs.filter(pack => pack.id !== p.id);
    updateListControls();
  }));
  actions.appendChild(openBtn);
  actions.appendChild(newWindowBtn);
  actions.appendChild(delBtn);

  row.appendChild(left);
  row.appendChild(actions);
  li.appendChild(row);

  reorderHandle.addEventListener("click", (e) => e.stopPropagation());
  reorderHandle.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    e.stopPropagation();
    movePackWithKeyboard(li, e.key === "ArrowUp" ? -1 : 1);
    reorderHandle.focus();
  });
  reorderHandle.addEventListener("dragstart", (e) => {
    draggedPackElement = li;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", p.id);
    requestAnimationFrame(() => li.classList.add("dragging"));
  });
  reorderHandle.addEventListener("dragend", () => {
    if (draggedPackElement) persistPackOrder();
    li.classList.remove("dragging");
    draggedPackElement = null;
  });
  li.addEventListener("dragover", (e) => {
    if (!draggedPackElement || draggedPackElement === li) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const rect = li.getBoundingClientRect();
    const insertAfter = e.clientY > rect.top + rect.height / 2;
    const reference = insertAfter ? li.nextElementSibling : li;
    if (reference !== draggedPackElement) li.parentElement.insertBefore(draggedPackElement, reference);
  });
  li.addEventListener("drop", (e) => e.preventDefault());

  const linksWrap = document.createElement("div");
  linksWrap.className = "links-wrap";
  linksWrap.hidden = true;

  // Select all row
  const selectAllRow = document.createElement("div");
  selectAllRow.className = "pack-links-select-all";
  const selectAllCb = document.createElement("input");
  selectAllCb.type = "checkbox";
  const selectAllLabel = document.createElement("span");
  selectAllLabel.className = "small";
  selectAllLabel.textContent = "Select all";
  selectAllRow.appendChild(selectAllCb);
  selectAllRow.appendChild(selectAllLabel);
  linksWrap.appendChild(selectAllRow);

  const links = document.createElement("ul");
  links.className = "links";
  linksWrap.appendChild(links);

  // Bulk action buttons
  const bulkActions = document.createElement("div");
  bulkActions.className = "pack-link-actions";
  const openSelBtn = document.createElement("button");
  openSelBtn.className = "btn ghost small";
  openSelBtn.textContent = "Open selected";
  const closeSelBtn = document.createElement("button");
  closeSelBtn.className = "btn ghost small";
  closeSelBtn.textContent = "Delete selected";
  bulkActions.appendChild(openSelBtn);
  bulkActions.appendChild(closeSelBtn);
  linksWrap.appendChild(bulkActions);

  li.appendChild(linksWrap);

  // Select-all logic
  selectAllCb.addEventListener("change", () => {
    const cbs = links.querySelectorAll(".pack-link-cb");
    for (const c of cbs) c.checked = selectAllCb.checked;
  });
  links.addEventListener("change", () => {
    const cbs = links.querySelectorAll(".pack-link-cb");
    selectAllCb.checked = cbs.length > 0 && Array.from(cbs).every(c => c.checked);
  });

  // Bulk open
  openSelBtn.addEventListener("click", async (e) => {
    e.stopPropagation();
    const checked = links.querySelectorAll(".pack-link-cb:checked");
    const tabs = Array.from(checked).map(c => ({ url: c.dataset.url }));
    if (!tabs.length) return;
    await withButton(openSelBtn, async () => {
      const res = await requestOpen({ action: "openTabs", tabs }, tabs.length);
      if (res) byId("saveStatus").textContent = `Opened ${res.opened} of ${plural(res.total, "tab")}.`;
    });
  });

  // Bulk delete from pack
  closeSelBtn.addEventListener("click", async (e) => {
    e.stopPropagation();
    const checked = links.querySelectorAll(".pack-link-cb:checked");
    const ids = Array.from(checked).map(c => c.dataset.id).filter(Boolean);
    if (!ids.length) return;
    await withButton(closeSelBtn, async () => {
      const res = await removeBookmarks({ action: "deletePackItems", folderId: p.id, ids },
        `Delete ${plural(ids.length, "page")} from “${p.title}”?`);
      if (!res) return;
      links.dataset.loaded = "";
      await ensureLoaded();
      p.count = links.childElementCount;
      subtitle.textContent = packSubtitle(p);
      selectAllCb.checked = false;
      updateListControls();
    });
  });

  async function ensureLoaded() {
    if (links.dataset.loaded) return;
    const items = await fetchPackItems(p.id);
    links.innerHTML = "";
    for (let i = 0; i < items.length; i += 75) {
      if (i) await new Promise(resolve => setTimeout(resolve, 0));
      const fragment = document.createDocumentFragment();
      for (const it of items.slice(i, i + 75)) renderPackItem(fragment, it);
      links.appendChild(fragment);
    }
    links.dataset.loaded = "1";
  }

  async function expand() {
    if (chev.disabled) return;
    chev.disabled = true;
    try { await ensureLoaded(); }
    catch (e) { showError(e); return; }
    finally { chev.disabled = false; }
    linksWrap.hidden = false;
    li.classList.add("expanded");
    chev.setAttribute("aria-expanded", "true");
    expandedIds.add(p.id);
  }
  function collapse() {
    linksWrap.hidden = true;
    li.classList.remove("expanded");
    chev.setAttribute("aria-expanded", "false");
    expandedIds.delete(p.id);
  }
  async function toggle() { if (linksWrap.hidden) await expand(); else collapse(); }

  chev.addEventListener("click", (e) => { e.stopPropagation(); toggle(); });
  row.addEventListener("click", (e) => {
    if (e.target.closest(".actions, .reorder-handle")) return;
    toggle();
  });

  if (expandedIds.has(p.id)) expand();
  return li;
}

let listVersion = 0;
let filterVersion = 0;
let filterTimer;

function updateListControls() {
  byId("emptyState").style.display = packs.length ? "none" : "flex";
  populatePackSelect();
  applyFilter();
}

function applyFilter() {
  const version = ++filterVersion;
  clearTimeout(filterTimer);
  const query = settings.filterPacks ? byId("filterPacks").value.trim() : "";
  const list = byId("packsList");
  list.classList.toggle("filtered", !!query);
  document.querySelector(".reorder-hint").textContent = orderHint();
  byId("noMatches").hidden = true;
  if (!query) {
    for (const row of list.querySelectorAll(".pack[hidden]")) row.hidden = false;
    return;
  }
  filterTimer = setTimeout(async () => {
    try {
      const ids = new Set(await sendRequest({ action: "filterPacks", query }));
      if (version !== filterVersion) return;
      let matches = 0;
      for (const row of list.children) {
        row.hidden = !ids.has(row.dataset.packId);
        if (!row.hidden) matches++;
      }
      byId("noMatches").hidden = matches > 0 || !packs.length;
    } catch (e) { if (version === filterVersion) showError(e); }
  }, 120);
}

function applySettings(prefs) {
  settings = PackSettings.normalize(prefs);
  byId("includePinned").checked = settings.rememberPinned ? settings.includePinned : true;
  byId("addIncludePinned").checked = settings.addIncludePinned;
  byId("filterPacks").hidden = !settings.filterPacks;
  if (!settings.filterPacks) byId("filterPacks").value = "";
  byId("packsList").classList.toggle("manual", settings.sortPacks === "manual");
  byId("packsList").classList.toggle("can-rename", settings.renamePacks);
}

function showPendingRestore(job) {
  pendingRestore = job;
  byId("pendingRestore").hidden = !job;
  if (job) byId("restorePrompt").textContent = `Open ${job.count} tabs${job.newWindow ? " in a new window" : ""}?`;
}

async function listPacks(startup = false) {
  const version = ++listVersion;
  try {
    const response = await sendRequest({ action: startup ? "getPopupState" : "listSessions" });
    if (version !== listVersion) return;
    const rows = startup ? response.packs : response;
    if (!Array.isArray(rows)) throw Error("Chrome couldn’t read the saved packs.");
    if (startup) {
      applySettings(response.settings);
      if (response.notice) byId("notice").textContent = response.notice;
      showPendingRestore(response.pendingRestore);
      // Deletions are newest first. Keep the older records for retries.
      const save = response.saves?.[0], deletion = response.deletes?.[0];
      if (save) showUndo(save, "save");
      if (deletion && (!save || deletion.at > save.at)) showUndo(deletion, "delete");
    }
    byId("loadFailure").hidden = true;
    byId("loadError").textContent = "";
    packs = rows;
    const list = byId("packsList");
    list.replaceChildren();
    for (let i = 0; i < packs.length; i += 250) {
      if (i) await new Promise(resolve => setTimeout(resolve, 0));
      if (version !== listVersion) return;
      const fragment = document.createDocumentFragment();
      for (const p of packs.slice(i, i + 250)) fragment.appendChild(createPackElement(p));
      list.appendChild(fragment);
    }
    updateListControls();
  } catch (e) {
    if (version !== listVersion) return;
    byId("emptyState").style.display = "none";
    byId("loadFailure").hidden = false;
    showError(e, "loadError");
  }
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

// Text for a save result, including tabs that could not be saved.
function describeSaveResult(res) {
  const failed = Array.isArray(res.failed) ? res.failed.length : 0;
  const attempted = res.attemptedCount || (res.savedCount + failed);
  const closeNote = res.closeFailed ? ` Chrome could not close ${plural(res.closeFailed, "tab")}.` : "";
  const note = closeNote + (res.protectedCount ? ` Kept ${plural(res.protectedCount, "tab")} open.` : "") +
    (res.warning ? " " + res.warning : "");
  if (!failed) return `Saved ${plural(res.savedCount, "tab")} to “${res.label}”.` + note;
  const leftOpen = failed === 1
    ? "1 tab was left open because it could not be saved."
    : `${failed} tabs were left open because they could not be saved.`;
  return `Saved ${res.savedCount} of ${plural(attempted, "tab")} to “${res.label}”. ${leftOpen}` + note;
}


const undos = {};

function clearUndo(kind) {
  const undo = undos[kind];
  if (!undo) return;
  clearTimeout(undo.timer);
  undo.row.remove();
  delete undos[kind];
}

function showUndo(record, kind) {
  const save = kind === "save";
  const key = kind + "-" + (save ? record.folderId || record.at : record.id);
  if (undos[kind]?.row.id === "undo-" + key) return;
  // One timed offer at a time. The last save stays behind as a quiet button.
  if (save) clearUndo("delete");
  else undos.save?.settle();
  clearUndo(kind);
  byId("saveStatus").textContent = "";
  const row = document.createElement("div");
  row.id = "undo-" + key;
  const label = document.createElement("span");
  label.textContent = save ? describeSaveResult(record) : record.label;
  const button = document.createElement("button");
  button.className = "btn quiet small " + (save ? "undo-save" : "undo-delete");
  button.textContent = "Undo";
  row.append(label, button);
  if (save) row.className = "status-line";
  byId(save ? "saveUndos" : "undoList").prepend(row);
  const settle = () => {
    if (button.textContent !== "Undo") return;
    clearTimeout(undo.timer);
    if (!byId("saveStatus").textContent) byId("saveStatus").textContent = label.textContent;
    label.textContent = "";
    row.className = "undo-last";
    button.textContent = "Undo last save";
    button.title = `Reopen the tabs closed when you saved “${record.label}”`;
  };
  const undo = undos[kind] = { row, settle };
  if (save && !record.remainingMs) {
    label.textContent = "";
    settle();
  } else undo.timer = setTimeout(save ? settle : () => clearUndo(kind), record.remainingMs);
  button.addEventListener("click", () => withButton(button, async () => {
    if (save) {
      // The worker counts what is still closed and asks if that is many.
      const res = await requestOpen({ action: "undoLastSave", folderId: record.folderId, at: record.at }, 0);
      if (!res || undos.save?.row !== row) return;
      const reused = res.reused ? " " + plural(res.reused, "tab") +
        (res.reused === 1 ? " was" : " were") + " already open." : "";
      const summary = "Reopened " + plural(res.reopened, "tab") + "." + reused + (res.warning ? " " + res.warning : "");
      if (res.failed) {
        label.textContent = summary + ` Retry the remaining ${res.failed}.`;
        return;
      }
      byId("saveStatus").textContent = summary + (res.packTitle ? ` The pack “${res.packTitle}” is still saved.` : "");
    } else {
      await sendRequest({ action: "undoDelete", id: record.id }, 60000);
      await listPacks();
    }
    if (undos[kind]?.row === row) clearUndo(kind);
  }));
}

async function onSavePack() {
  const button = byId("saveBtn");
  const result = byId("saveStatus");
  await withButton(button, async () => {
    result.textContent = "Saving…";
    const res = await sendRequest({ action: "saveCurrentWindow", label: byId("labelInput").value,
      includePinned: byId("includePinned").checked }, 60000);
    byId("labelInput").value = "";
    result.textContent = res.undoMs ? "" : describeSaveResult(res);
    if (res.undoMs) showUndo({ ...res, remainingMs: res.undoMs }, "save");
    else {
      clearUndo("save");
      clearUndo("delete");
    }
    if (settings.sortPacks !== "manual" || !byId("loadFailure").hidden || packs.some(p => p.id === res.folderId)) {
      await listPacks();
    } else {
      const p = { id: res.folderId, title: res.label, count: res.savedCount, dateAdded: res.dateAdded };
      packs.unshift(p);
      byId("packsList").prepend(createPackElement(p));
      updateListControls();
    }
  }, "saveStatus");
}

function populatePackSelect() {
  if (!byId("addToPackSection").open) return;
  const select = byId("targetPackSelect");
  const previous = select.value;
  select.replaceChildren(select.options[0]);
  const fragment = document.createDocumentFragment();
  for (const p of packs) {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = `${p.title} (${plural(p.count, "tab")})`;
    fragment.appendChild(opt);
  }
  select.appendChild(fragment);
  select.value = packs.some(p => p.id === previous) ? previous : "";
  onPackSelectChange();
}

function onPackSelectChange() {
  const select = document.getElementById("targetPackSelect");
  const addBtn = document.getElementById("addToPackBtn");
  addBtn.disabled = !select.value;
}

async function addCurrentWindowToPack() {
  const select = document.getElementById("targetPackSelect");
  const folderId = select.value;
  if (!folderId) return;

  const includePinned = document.getElementById("addIncludePinned").checked;
  const resultEl = document.getElementById("addToPackResult");
  const addBtn = document.getElementById("addToPackBtn");

  addBtn.disabled = true;
  resultEl.textContent = "Adding…";

  try {
    const res = await sendRequest({
      action: "addCurrentWindowToExistingPack",
      folderId,
      includePinned
    });
    if (res.error) {
      resultEl.textContent = res.error;
    } else {
      resultEl.textContent = `Added ${res.added} tab${res.added === 1 ? "" : "s"} to "${res.packTitle}".`;
      if (res.warning) resultEl.textContent += " " + res.warning;
      await listPacks();
    }
  } catch (e) {
    showError(e, "addToPackResult");
  } finally {
    addBtn.disabled = !select.value;
  }
}

async function openTabSelectModal() {
  const select = document.getElementById("targetPackSelect");
  if (!select.value) {
    document.getElementById("addToPackResult").textContent = "Please select a pack first.";
    return;
  }

  const modal = document.getElementById("tabSelectModal");
  const list = document.getElementById("tabSelectList");
  const selectAll = document.getElementById("selectAllTabs");

  // Get current window tabs (scoped locally so overlapping opens can't clobber each other)
  const response = await sendRequest({ action: "getCurrentWindowTabs" });
  const currentWindowTabs = Array.isArray(response) ? response : [];

  list.innerHTML = "";
  selectAll.checked = true;

  if (!currentWindowTabs.length) {
    const li = document.createElement("li");
    li.textContent = "No savable tabs in current window.";
    li.className = "muted";
    list.appendChild(li);
    showTabSelectModal(modal, selectAll);
    return;
  }

  const includePinned = document.getElementById("addIncludePinned").checked;

  for (const tab of currentWindowTabs) {
    if (!includePinned && tab.pinned) continue;

    const li = document.createElement("li");
    li.className = "tab-select-item";

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = true;
    checkbox.dataset.tabId = tab.id;
    checkbox.addEventListener("change", updateSelectAllState);

    const img = document.createElement("img");
    img.className = "fav";
    setFavicon(img, tab.url, tab.favIconUrl);

    const label = document.createElement("span");
    label.className = "tab-title";
    label.textContent = tab.title || tab.url;
    label.title = tab.url;

    if (tab.pinned) {
      const pinBadge = document.createElement("span");
      pinBadge.className = "pin-badge";
      pinBadge.textContent = "pinned";
      li.appendChild(checkbox);
      li.appendChild(img);
      li.appendChild(label);
      li.appendChild(pinBadge);
    } else {
      li.appendChild(checkbox);
      li.appendChild(img);
      li.appendChild(label);
    }

    list.appendChild(li);
  }

  showTabSelectModal(modal, selectAll);
}

let tabSelectEscHandler = null;
let tabSelectReturnFocus = null;

function modalFocusables(modal) {
  return Array.from(modal.querySelectorAll(
    'button:not([disabled]), input:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
  )).filter(el => el.offsetParent !== null || el === document.activeElement);
}

function showTabSelectModal(modal, firstControl) {
  // Remember where focus was so closing the dialog can put it back.
  if (!tabSelectReturnFocus) tabSelectReturnFocus = document.activeElement;
  if (tabSelectEscHandler) document.removeEventListener("keydown", tabSelectEscHandler);
  modal.hidden = false;
  if (firstControl) firstControl.focus();
  tabSelectEscHandler = (e) => {
    if (e.key === "Escape") { e.preventDefault(); closeTabSelectModal(); return; }
    if (e.key !== "Tab") return;
    // Keep Tab and Shift+Tab inside the dialog.
    const focusables = modalFocusables(modal);
    if (!focusables.length) { e.preventDefault(); return; }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    if (!modal.contains(active)) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    } else if (e.shiftKey && active === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };
  document.addEventListener("keydown", tabSelectEscHandler);
}

function updateSelectAllState() {
  const checkboxes = document.querySelectorAll("#tabSelectList input[type='checkbox']");
  const selectAll = document.getElementById("selectAllTabs");
  const allChecked = Array.from(checkboxes).every(cb => cb.checked);
  selectAll.checked = allChecked;
}

function toggleSelectAllTabs() {
  const selectAll = document.getElementById("selectAllTabs");
  const checkboxes = document.querySelectorAll("#tabSelectList input[type='checkbox']");
  for (const cb of checkboxes) {
    cb.checked = selectAll.checked;
  }
}

function closeTabSelectModal() {
  document.getElementById("tabSelectModal").hidden = true;
  if (tabSelectEscHandler) {
    document.removeEventListener("keydown", tabSelectEscHandler);
    tabSelectEscHandler = null;
  }
  const returnTo = tabSelectReturnFocus;
  tabSelectReturnFocus = null;
  if (returnTo && returnTo.isConnected && typeof returnTo.focus === "function") returnTo.focus();
}

async function confirmAddSelectedTabs() {
  const select = document.getElementById("targetPackSelect");
  const folderId = select.value;
  if (!folderId) return;

  const checkboxes = document.querySelectorAll("#tabSelectList input[type='checkbox']:checked");
  const tabIds = Array.from(checkboxes).map(cb => parseInt(cb.dataset.tabId, 10));

  if (!tabIds.length) {
    document.getElementById("addToPackResult").textContent = "No tabs selected.";
    closeTabSelectModal();
    return;
  }

  const includePinned = document.getElementById("addIncludePinned").checked;
  const resultEl = document.getElementById("addToPackResult");

  closeTabSelectModal();
  resultEl.textContent = "Adding…";

  try {
    const res = await sendRequest({
      action: "addTabsToExistingPack",
      folderId,
      tabIds,
      includePinned
    });
    if (res.error) {
      resultEl.textContent = res.error;
    } else {
      resultEl.textContent = `Added ${res.added} tab${res.added === 1 ? "" : "s"} to "${res.packTitle}".`;
      if (res.warning) resultEl.textContent += " " + res.warning;
      await listPacks();
    }
  } catch (e) {
    showError(e, "addToPackResult");
  }
}

function showTab(name) {
  for (const el of document.querySelectorAll(".tabpanel")) el.classList.remove("active");
  for (const el of document.querySelectorAll(".tab")) {
    el.classList.remove("active");
    el.setAttribute("aria-selected", "false");
  }
  document.getElementById(`tab-${name}`).classList.add("active");
  const activeTab = document.querySelector(`.tab[data-tab="${name}"]`);
  activeTab.classList.add("active");
  activeTab.setAttribute("aria-selected", "true");
  if (name === "copy") return PackCopyPopup.open();
}

// Chrome grows the popup shell to fit content but fails to shrink it back
// down (macOS), so a stale oversized shell can stick across opens. Passing
// the root width through 419px and back forces a fresh preferred-size
// report; the final 1px step is a grow, which Chrome always applies.
function renudgePopupShell() {
  requestAnimationFrame(() => {
    document.documentElement.style.width = "419px";
    document.body.style.width = "419px";
    requestAnimationFrame(() => {
      document.documentElement.style.width = "";
      document.body.style.width = "";
    });
  });
}


function bindPreferences() {
  for (const key of ["includePinned", "addIncludePinned"]) {
    byId(key).addEventListener("change", async () => {
      if (key === "includePinned" && !settings.rememberPinned) return;
      try { await chrome.storage.local.set({ [key]: byId(key).checked }); }
      catch { showError(Error("Couldn’t remember the pinned tabs setting.")); }
    });
  }
  const section = byId("addToPackSection");
  section.open = localStorage.getItem("addToPackOpen") === "1";
  section.addEventListener("toggle", () => {
    localStorage.setItem("addToPackOpen", section.open ? "1" : "0");
    populatePackSelect();
  });
  window.addEventListener("storage", e => {
    if (e.key === "addToPackOpen") section.open = e.newValue === "1";
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "session" && changes.pendingRestore) showPendingRestore(changes.pendingRestore.newValue);
    if (area === "session" && changes.popupNotice?.newValue) byId("notice").textContent = changes.popupNotice.newValue.text;
    if (area === "session" && changes.restoreJobs && !Object.keys(changes.restoreJobs.newValue || {}).length) {
      if (byId("notice").textContent === "Opening tabs…") byId("notice").textContent = "";
      listPacks(true);
    }
    if (area !== "local") return;
    const updated = { ...settings };
    let changed = false;
    for (const [key, value] of Object.entries(changes)) {
      if (key === "copyFormat") { PackCopyPopup.setFormat(value.newValue); continue; }
      if (key === "copyTabMenu" || !Object.hasOwn(PackSettings.defaults, key)) continue;
      updated[key] = value.newValue;
      changed = true;
    }
    if (!changed) return;
    applySettings(updated);
    if (changes.sortPacks) listPacks();
    else if (changes.filterPacks) applyFilter();
  });
}

document.addEventListener("DOMContentLoaded", () => {
  renudgePopupShell();
  setTimeout(renudgePopupShell, 250);
  for (const btn of document.querySelectorAll(".tab")) {
    btn.addEventListener("click", () => showTab(btn.dataset.tab));
  }
  byId("saveBtn").addEventListener("click", onSavePack);
  byId("retryPacks").addEventListener("click", () => listPacks(true));
  byId("settingsBtn").addEventListener("click", () => chrome.runtime.openOptionsPage().catch(e => showError(e)));
  byId("porterOpenBtn").addEventListener("click", () => withButton(byId("porterOpenBtn"), async () => {
    await chrome.tabs.create({ url: chrome.runtime.getURL("porter.html") });
    window.close();
  }));
  byId("targetPackSelect").addEventListener("change", onPackSelectChange);
  byId("addToPackBtn").addEventListener("click", addCurrentWindowToPack);
  byId("selectTabsBtn").addEventListener("click", () => openTabSelectModal().catch(e => showError(e, "addToPackResult")));
  byId("closeTabSelectModal").addEventListener("click", closeTabSelectModal);
  byId("selectAllTabs").addEventListener("change", toggleSelectAllTabs);
  byId("confirmAddTabs").addEventListener("click", confirmAddSelectedTabs);
  byId("filterPacks").addEventListener("input", applyFilter);
  document.addEventListener("keydown", e => {
    if (e.key !== "/" || !settings.filterPacks || e.ctrlKey || e.metaKey || e.altKey ||
      e.target.closest("input, textarea, select") || !byId("tabSelectModal").hidden ||
      !byId("tab-packs").classList.contains("active")) return;
    e.preventDefault();
    byId("filterPacks").focus();
  });
  for (const id of ["confirmRestore", "cancelRestore"]) {
    byId(id).addEventListener("click", () => withButton(byId(id), async () => {
      const job = pendingRestore;
      if (!job) return;
      showPendingRestore(null);
      if (id === "confirmRestore") await restorePack({ action: id, at: job.at }, job.count, true);
      else await sendRequest({ action: "dismissRestore", at: job.at });
    }));
  }
  bindPreferences();
  listPacks(true);
});
