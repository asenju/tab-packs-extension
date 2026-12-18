// Load tabs only when Copy is opened. Selecting a row updates the existing
// controls so scrolling, focus and selections outside the search survive.
globalThis.PackCopyPopup ??= (() => {
  const selection = TabUrlSelection;
  const formats = TabUrlCopyFormat;
  const colors = {
    grey: "#80868b", blue: "#1a73e8", red: "#d93025", yellow: "#f9ab00", green: "#1e8e3e",
    pink: "#d01884", purple: "#9334e6", cyan: "#12a4af", orange: "#e8710a"
  };
  let tabs = [], groups, selected, controls;
  let version = 0, bound = false, copying = false;

  function status(text, error = false) {
    const el = byId("copy-status");
    el.textContent = text;
    el.dataset.error = String(error);
  }

  function setFormat(value) {
    byId("copy-format").value = formats.normalizeFormat(value);
    status("");
  }

  function updateControls() {
    for (const [box, ids] of controls) {
      const state = selection.getSelectionState(ids, selected);
      box.checked = state.checked;
      box.indeterminate = state.indeterminate;
      box.disabled = !ids.length;
    }
    const count = selected.size;
    byId("selection-count").textContent = count + " selected";
    byId("copy-button").disabled = copying || !count;
    byId("copy-button").textContent = count ? "Copy " + plural(count, "URL") : "Copy URLs";
  }

  function choose(box) {
    selected = selection.setTabsSelected(selected, controls.get(box), box.checked);
    status("");
    updateControls();
  }

  function render() {
    const list = byId("tab-list");
    const query = byId("tab-search").value;
    const visible = selection.filterTabs(tabs, query);
    const available = selection.getVisibleTabIds(visible, "");
    const ids = new Set(available);
    controls = new Map([[byId("select-all"), available]]);
    const rows = [];
    for (const item of selection.buildListItems(visible, groups)) {
      const row = document.createElement("label");
      const box = document.createElement("input");
      const title = document.createElement("span");
      title.className = "tab-title";
      box.type = "checkbox";
      box.addEventListener("change", () => choose(box));
      row.className = "tab-select-item";
      if (item.type === "group") {
        const members = item.tabIds.filter(id => ids.has(id));
        controls.set(box, members);
        row.classList.add("copy-group");
        row.dataset.groupId = String(item.groupId);
        const mark = document.createElement("span");
        mark.className = "swatch";
        mark.style.backgroundColor = colors[item.color] || colors.grey;
        title.textContent = item.title;
        const count = document.createElement("span");
        count.className = "muted small";
        count.textContent = String(members.length);
        row.append(box, mark, title, count);
      } else {
        const { tab } = item;
        controls.set(box, tab.url ? [tab.id] : []);
        row.dataset.tabId = String(tab.id);
        const img = document.createElement("img");
        img.className = "fav";
        img.alt = "";
        img.loading = "lazy";
        setFavicon(img, tab.url, tab.favIconUrl);
        title.textContent = tab.title || tab.url || "Untitled tab";
        const url = document.createElement("span");
        url.className = "copy-url muted small";
        url.textContent = tab.url || "URL unavailable";
        title.title = tab.url || "";
        title.appendChild(url);
        row.append(box, img, title);
      }
      rows.push(row);
    }
    if (!rows.length) {
      const empty = document.createElement("p");
      empty.className = "empty-state muted";
      empty.textContent = query ? "No tabs match your search." : "No tabs in this window.";
      rows.push(empty);
    }
    list.replaceChildren(...rows);
    updateControls();
  }

  function bind() {
    const format = byId("copy-format");
    const all = byId("select-all");
    byId("tab-search").addEventListener("input", render);
    all.addEventListener("change", () => choose(all));
    format.addEventListener("change", async () => {
      setFormat(format.value);
      try { await chrome.storage.local.set({ [formats.STORAGE_KEY]: format.value }); }
      catch { status("Couldn’t remember the format. It still applies here.", true); }
    });
    byId("copy-button").addEventListener("click", async () => {
      if (copying || !selected.size) return;
      copying = true;
      updateControls();
      try {
        const text = formats.formatTabs(selection.getSelectedTabs(tabs, selected), format.value);
        const result = await sendRequest({ action: "copyTabLinks", text });
        if (!result.ok) throw Error("Chrome couldn’t copy the links.");
        status("Copied");
      } catch (error) { status(error.message, true); }
      finally { copying = false; updateControls(); }
    });
    bound = true;
  }

  async function open() {
    const current = ++version;
    byId("copy-button").disabled = byId("select-all").disabled = true;
    byId("tab-search").disabled = byId("copy-format").disabled = true;
    byId("tab-list").replaceChildren();
    byId("tab-count").textContent = "Loading…";
    status("");
    try {
      const [items, stored] = await Promise.all([
        chrome.tabs.query({ currentWindow: true }),
        chrome.storage.local.get(formats.STORAGE_KEY).catch(() => null)
      ]);
      const groupList = items.length && chrome.tabGroups?.query
        ? await chrome.tabGroups.query({ windowId: items[0].windowId }).catch(() => []) : [];
      if (version !== current) return;
      tabs = selection.sortTabs(items);
      groups = new Map(groupList.map(group => [group.id, group]));
      const active = tabs.find(tab => tab.active && tab.url);
      selected = selected ? new Set(selection.getSelectedTabs(tabs, selected).map(tab => tab.id))
        : new Set(active ? [active.id] : []);
      if (!bound) bind();
      setFormat(stored?.[formats.STORAGE_KEY]);
      if (!stored) status("Couldn’t read your copy format. Using plain URLs.", true);
      byId("tab-search").disabled = byId("copy-format").disabled = false;
      byId("tab-count").textContent = plural(tabs.length, "tab");
      render();
    } catch (error) {
      if (version !== current) return;
      byId("tab-count").textContent = "Unavailable";
      status("Couldn’t load tabs. Open Copy again to retry.", true);
    }
  }

  return { open, setFormat };
})();
