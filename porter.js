// porter.js — standalone page for tab export/import

function getBrowserName() {
  const brands = navigator.userAgentData?.brands || [];
  for (const b of brands) {
    const name = b.brand.toLowerCase();
    if (name.includes("atlas")) return "ChatGPT Atlas";
    if (name.includes("brave")) return "Brave";
    if (name.includes("edge")) return "Microsoft Edge";
    if (name.includes("chrome")) return "Google Chrome";
  }
  const ua = navigator.userAgent;
  if (ua.includes("Edg/")) return "Microsoft Edge";
  if (ua.includes("Brave")) return "Brave";
  if (ua.includes("Chrome")) return "Chromium Browser";
  return "Unknown Browser";
}

function porterIsSavable(url) {
  return url && /^(?:https?|file):\/\//i.test(url) && URL.canParse(url);
}

function validateImportData(data) {
  if (!data || typeof data !== "object") return null;
  if (!Array.isArray(data.tabs)) return null;
  const validTabs = data.tabs.filter(t =>
    t && typeof t === "object" && typeof t.url === "string" && porterIsSavable(t.url)
  );
  if (validTabs.length === 0) return null;
  return { exported: data.exported || null, source: data.source || "Unknown", tabs: validTabs };
}

function formatExportTimestamp(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return d.toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function downloadJSON(data, prefix) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const link = document.createElement("a");
  const now = new Date();
  const pad = n => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  link.href = URL.createObjectURL(blob);
  link.download = `${prefix}-${stamp}.json`;
  document.body.appendChild(link);
  try { link.click(); }
  finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
}

function quantity(n, name) {
  return `${n} ${name}${n === 1 ? "" : "s"}`;
}

function bookshelfNotice(count, preview = false) {
  if (!count) return "";
  const pages = quantity(count, "Bookshelf page");
  const action = preview ? `${pages} will be skipped.` : `Skipped ${pages}.`;
  return ` ${action} The Bookshelf is now in History Timeline; import this file there.`;
}

function skippedNotice(skipped = []) {
  if (!skipped.length) return "";
  const names = skipped.slice(0, 3).map(s => `“${s.title}” in “${s.pack}”`).join(", ");
  const more = skipped.length > 3 ? ` and ${skipped.length - 3} more` : "";
  return ` Skipped ${quantity(skipped.length, "bookmark")} that can’t be backed up (not a web or file link): ${names}${more}.`;
}

function statusLine(element, text, error = false) {
  element.className = error ? "muted porter-error" : "muted";
  element.textContent = text;
}

async function openPorterTabs(tabs) {
  const { confirmMany, confirmThreshold } = await PackSettings.read();
  const request = { action: "openTabs", tabs };
  if (confirmMany && tabs.length > confirmThreshold) {
    if (!confirm(`Open ${tabs.length} tabs in this window?`)) return null;
    request.confirmedCount = tabs.length;
  }
  let result = await sendRequest(request, 120000);
  // The worker rechecks the live setting before opening any tabs.
  if (result.needsConfirmation) {
    if (!confirm(`Open ${result.count} tabs in this window?`)) return null;
    result = await sendRequest({ ...request, confirmedCount: result.count }, 120000);
  }
  if (!Number.isInteger(result.opened)) throw new Error("Chrome did not report how many tabs opened. Check the window before retrying.");
  return result;
}

document.addEventListener("DOMContentLoaded", async () => {
  const byId = id => document.getElementById(id);
  const tabCount = byId("porterTabCount");
  const exportBtn = byId("porterExportBtn");
  const exportResult = byId("porterExportResult");
  const backup = byId("porterBackup");
  const backupBtn = byId("porterBackupBtn");
  const backupResult = byId("porterBackupResult");
  const fileInput = byId("porterFileInput");
  const fileName = byId("porterFileName");
  const preview = byId("porterPreview");
  const previewMeta = byId("porterPreviewMeta");
  const previewList = byId("porterPreviewList");
  const importBtn = byId("porterImportBtn");
  const importResult = byId("porterImportResult");
  let selected = null;

  async function windowTabs() {
    const { tabs } = await sendRequest({ action: "getTabsForExport" });
    if (!Array.isArray(tabs)) throw new Error("Could not read the tabs in this window. Try again.");
    return tabs;
  }

  exportBtn.addEventListener("click", async () => {
    exportBtn.disabled = true;
    statusLine(exportResult, "Preparing file…");
    try {
      const tabs = await windowTabs();
      if (!tabs.length) throw new Error("No tabs to export.");
      downloadJSON({ exported: new Date().toISOString(), source: getBrowserName(), tabs }, "tabs");
      statusLine(exportResult, `Started download for ${quantity(tabs.length, "tab")}.`);
    } catch (error) { statusLine(exportResult, error.message, true); }
    finally { exportBtn.disabled = false; }
  });

  backupBtn.addEventListener("click", async () => {
    backupBtn.disabled = true;
    statusLine(backupResult, "Preparing backup…");
    try {
      const { data, skipped } = await sendRequest({ action: "exportBackup" }, 60000);
      downloadJSON(PackBackup.validate(data), "tab-packs");
      statusLine(backupResult, `Started download for ${quantity(data.packs.length, "pack")}.` + skippedNotice(skipped));
    } catch (error) { statusLine(backupResult, error.message, true); }
    finally { backupBtn.disabled = false; }
  });

  function resetPreview() {
    selected = null;
    preview.hidden = true;
    previewList.replaceChildren();
    importBtn.disabled = true;
    importBtn.textContent = "Open all tabs";
    statusLine(importResult, "");
  }

  function renderPreview(data) {
    const rows = data.packs || data.tabs;
    let index = 0;
    function nextBatch() {
      if (selected !== data) return;
      const fragment = document.createDocumentFragment();
      const end = Math.min(index + 75, rows.length);
      for (; index < end; index++) {
        const row = rows[index];
        const li = document.createElement("li");
        const title = document.createElement("div");
        title.className = "porter-title";
        title.textContent = row.title || row.url || "Untitled pack";
        const detail = document.createElement("div");
        detail.className = "porter-url";
        detail.textContent = row.url || quantity(row.children.length, "item");
        if (row.url) detail.title = row.url;
        li.append(title, detail);
        fragment.appendChild(li);
      }
      previewList.appendChild(fragment);
      if (index < rows.length) setTimeout(nextBatch, 0);
    }
    nextBatch();
  }

  fileInput.addEventListener("change", async () => {
    resetPreview();
    const file = fileInput.files[0];
    fileName.textContent = file?.name || "";
    if (!file) return;
    try {
      const text = await file.text();
      if (file !== fileInput.files[0]) return;
      const data = JSON.parse(text);
      if (data?.format === "tab-packs") {
        if (backup.hidden) throw new Error("Turn on full backups in Settings to import this file.");
        selected = PackBackup.validate(data);
        previewMeta.textContent = `${quantity(data.packs.length, "pack")}. Import adds copies and keeps existing bookmarks.` +
          bookshelfNotice(PackBackup.countPages(data.bookshelf || []), true);
        importBtn.textContent = "Import backup";
      } else {
        selected = validateImportData(data);
        if (!selected) throw new Error("Choose a JSON file with tabs exported by Porter.");
        const date = formatExportTimestamp(selected.exported) || "unknown date";
        const count = selected.tabs.length;
        const skipped = data.tabs.length - count;
        previewMeta.textContent = `${selected.source}, ${date} · ${quantity(count, "tab")}` +
          (skipped ? ` · Skipped ${quantity(skipped, "invalid URL")}` : "");
      }
      renderPreview(selected);
      preview.hidden = false;
      importBtn.disabled = false;
    } catch (error) {
      if (file !== fileInput.files[0]) return;
      resetPreview();
      statusLine(importResult, error instanceof SyntaxError ? "Invalid JSON file." : error.message, true);
    }
  });

  importBtn.addEventListener("click", async () => {
    const data = selected;
    if (!data || importBtn.disabled) return;
    importBtn.disabled = true;
    fileInput.disabled = true;
    try {
      if (data.packs) {
        statusLine(importResult, "Importing backup…");
        const result = await sendRequest({ action: "importBackup", data }, 120000);
        if (!Number.isInteger(result.packs) || !Number.isInteger(result.skippedBookshelf)) {
          throw new Error("Chrome did not confirm the import. Check your bookmarks before retrying.");
        }
        let summary = `Imported ${quantity(result.packs, "pack")}.`;
        if (result.renamedPack) summary += ` Used “${result.renamedPack}” for the pack named “Bookshelf”.`;
        statusLine(importResult, summary + bookshelfNotice(result.skippedBookshelf));
      } else {
        statusLine(importResult, "Opening tabs…");
        const result = await openPorterTabs(data.tabs);
        if (!result) {
          statusLine(importResult, "No tabs opened.");
          importBtn.disabled = false;
          return;
        }
        const total = result.total ?? data.tabs.length;
        statusLine(importResult, `Opened ${result.opened} of ${quantity(total, "tab")}.`, result.opened !== total);
      }
    } catch (error) {
      statusLine(importResult, error.message, true);
      importBtn.disabled = selected !== data;
    } finally { fileInput.disabled = false; }
  });

  function showBackup(enabled) {
    backup.hidden = !enabled;
    if (!enabled && selected?.packs) {
      resetPreview();
      fileInput.value = "";
      fileName.textContent = "";
    }
  }
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.fullBackup) showBackup(changes.fullBackup.newValue !== false);
  });
  await Promise.all([
    PackSettings.read().then(settings => showBackup(settings.fullBackup))
      .catch(error => statusLine(importResult, error.message, true)),
    windowTabs().then(tabs => {
      tabCount.textContent = tabs.length ? `${quantity(tabs.length, "tab")} in this window` : "No exportable tabs in this window.";
    }).catch(error => statusLine(tabCount, error.message, true))
  ]);
});
