// Distinct IDs preserve the click rules across worker restarts.
globalThis.PackCopy ??= (() => {
  const menuId = "copy-selected-tab-urls";
  const iconMenuId = "copy-selected-tab-links";
  const path = "offscreen.html";
  let registered = false;
  let creating;
  let menuChanges = Promise.resolve();

  async function ensureDocument() {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [chrome.runtime.getURL(path)]
    });
    if (contexts.length) return;
    await chrome.offscreen.createDocument({
      url: path,
      reasons: ["CLIPBOARD"],
      justification: "Copy selected tab URLs to the clipboard."
    });
  }

  async function write(text) {
    if (typeof text !== "string" || !text) throw Error("Select a tab with a URL.");
    creating ??= ensureDocument().finally(() => { creating = null; });
    await creating;
    const result = await chrome.runtime.sendMessage({ target: "offscreen", type: "copy-tab-urls", text });
    if (!result?.ok) throw Error(result?.error || "Chrome couldn’t copy the links.");
    return { ok: true };
  }

  async function menuClick(info, tab) {
    const onIcon = info?.menuItemId === iconMenuId;
    if (!onIcon && (info?.menuItemId !== menuId || !tab)) return;
    try {
      const target = tab?.windowId == null ? { currentWindow: true } : { windowId: tab.windowId };
      const [{ copyTabMenu, copyFormat }, highlighted] = await Promise.all([
        chrome.storage.local.get(["copyTabMenu", "copyFormat"]),
        chrome.tabs.query({ ...target, highlighted: true })
      ]);
      if (copyTabMenu === false) return;
      // An icon click targets the selection, never an unhighlighted tab.
      const anchor = onIcon ? highlighted.find(t => target.currentWindow || t.windowId === target.windowId) : tab;
      const { text, count } = TabUrlContextMenu.buildCopyPayload(anchor, highlighted, copyFormat);
      await write(text);
      await badge(count > 999 ? "999+" : String(count), 3000, "#18873c");
    } catch {
      await badge("!", 3000, "#b42318").catch(console.warn);
    }
  }

  function createMenu(id, title, context) {
    // Unsupported contexts can throw immediately or report runtime.lastError.
    return new Promise((resolve, reject) => {
      const created = chrome.contextMenus.create({ id, title, contexts: [context] }, () => {
        const error = chrome.runtime.lastError;
        if (error) reject(Error(error.message));
        else resolve();
      });
      created?.then?.(resolve, reject);
    });
  }

  async function updateMenu() {
    let copyMenuOnIcon = false;
    try {
      const { copyTabMenu } = await chrome.storage.local.get("copyTabMenu");
      await chrome.contextMenus.removeAll();
      if (copyTabMenu !== false) {
        try { await createMenu(menuId, "Copy Selected Tab URLs", "tab"); }
        catch {
          await createMenu(iconMenuId, "Copy selected tab links", "action");
          copyMenuOnIcon = true;
        }
      }
    } catch {
      return chrome.storage.session.set({
        copyMenuOnIcon: false,
        copyMenuError: "Chrome couldn’t update the copy menu. You can still copy links from the Copy tab."
      });
    }
    await chrome.storage.session.remove("copyMenuError");
    await chrome.storage.session.set({ copyMenuOnIcon });
  }

  function refreshMenu() {
    menuChanges = menuChanges.then(updateMenu).catch(console.warn);
    return menuChanges;
  }

  function register() {
    if (registered) return;
    registered = true;
    chrome.runtime.onInstalled.addListener(refreshMenu);
    chrome.runtime.onStartup?.addListener(refreshMenu);
    chrome.contextMenus?.onClicked?.addListener(menuClick);
    chrome.storage.onChanged?.addListener((changes, area) => {
      if (area === "local" && changes.copyTabMenu) return refreshMenu();
    });
  }

  return { register, write };
})();
