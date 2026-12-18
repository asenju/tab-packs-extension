document.addEventListener("DOMContentLoaded", async () => {
  const byId = id => document.getElementById(id);
  const { defaults, normalize, parseSites } = PackSettings;
  const origins = { origins: ["<all_urls>"] };
  const reset = byId("reset");
  const preferences = byId("preferences");
  const status = byId("status");
  let pending = 0;

  function report(text, error = false) {
    status.textContent = text;
    status.dataset.error = String(error);
  }

  function updateDependencies() {
    byId("pinActions").hidden = !byId("mirrorPinnedTabs").checked;
    byId("copyMenuError").hidden = !byId("copyTabMenu").checked;
    byId("confirmThreshold").disabled = !byId("confirmMany").checked;
    byId("neverCloseSites").disabled = !byId("neverClose").checked;
    byId("includePinned").disabled = !byId("rememberPinned").checked;
  }

  function display(key, value) {
    const input = byId(key);
    if (typeof value === "boolean") input.checked = value;
    else input.value = Array.isArray(value) ? value.join("\n") : String(value);
  }

  async function refreshPermission() {
    byId("richTitles").checked = await chrome.permissions.contains(origins);
  }

  function displayPins(urls) {
    const n = Array.isArray(urls) ? urls.length : 0;
    byId("pinCount").textContent = n + (n === 1 ? " pin" : " pins");
  }

  function displayMenuHint(onIcon) {
    byId("copyMenuHint").textContent = onIcon
      ? "Right-click the Tab Packs icon to copy links from highlighted tabs."
      : "Right-click a tab to copy its link or the links of highlighted tabs.";
  }

  async function load() {
    const [settings, pins, errors] = await Promise.all([
      PackSettings.read(), chrome.storage.local.get("pinnedUrls"),
      chrome.storage.session?.get(["pinError", "copyMenuError", "copyMenuOnIcon"]).catch(() => null)
    ]);
    displayPins(pins.pinnedUrls);
    displayMenuHint(errors?.copyMenuOnIcon);
    for (const id of ["pinError", "copyMenuError"]) byId(id).textContent = errors?.[id] || "";
    for (const [key, value] of Object.entries(settings)) display(key, value);
    byId("addToPackOpen").checked = localStorage.getItem("addToPackOpen") === "1";
    updateDependencies();
    await refreshPermission();
    return errors !== null;
  }

  function readControl(key) {
    const input = byId(key);
    if (key === "neverCloseSites") return parseSites(input.value);
    if (key === "confirmThreshold") {
      const value = Number(input.value);
      if (!Number.isSafeInteger(value) || value < 1) throw new Error("Enter a whole number of tabs greater than zero.");
      return value;
    }
    return typeof defaults[key] === "boolean" ? input.checked : input.value;
  }

  async function edit(save, success = "Saved.") {
    pending++;
    reset.disabled = true;
    try {
      if (await save() !== false) report(success);
    } catch (error) {
      report(error.message || "Couldn’t save settings. Try again.", true);
      try {
        await load();
      } catch {
        report("Couldn’t check your settings. Reload this page to try again.", true);
      }
    } finally {
      pending--;
      reset.disabled = pending > 0;
    }
  }

  for (const key of Object.keys(defaults)) {
    byId(key).addEventListener("change", () => edit(async () => {
      const value = readControl(key);
      await chrome.storage.local.set({ [key]: value });
      display(key, value);
      updateDependencies();
    }));
  }

  for (const scope of ["current", "all"]) {
    const button = byId(scope === "current" ? "importCurrent" : "importAll");
    button.addEventListener("click", () => edit(async () => {
      if (!byId("mirrorPinnedTabs").checked) throw Error("Turn on pinned tab sharing first.");
      const request = { action: "importPins", scope };
      if (scope === "current") request.windowId = (await chrome.windows.getCurrent()).id;
      const result = await sendRequest(request, 60000);
      if (result.needsConfirmation) {
        if (!confirm("This window has no pinned tabs. Clear the shared list?")) {
          report("Shared pins unchanged.");
          return false;
        }
        await sendRequest({ ...request, confirmedClear: true }, 60000);
      }
    }, "Updated pinned tabs."));
  }

  byId("addToPackOpen").addEventListener("change", () => edit(() => {
    localStorage.setItem("addToPackOpen", byId("addToPackOpen").checked ? "1" : "0");
  }));

  byId("richTitles").addEventListener("change", () => edit(async () => {
    // Permission requests must originate directly from this user gesture.
    const enable = byId("richTitles").checked;
    if (enable) await chrome.permissions.request(origins);
    else await chrome.permissions.remove(origins);
    await refreshPermission();
    if (byId("richTitles").checked !== enable) {
      throw new Error(enable ? "Access declined. Tab Packs will use tab titles." : "Chrome didn’t remove site access.");
    }
  }));

  byId("shortcuts").addEventListener("click", async () => {
    try {
      await chrome.tabs.create({ url: "chrome://extensions/shortcuts" });
    } catch {
      report("To change shortcuts, open chrome://extensions/shortcuts in Chrome.", true);
    }
  });

  reset.addEventListener("click", async () => {
    preferences.disabled = true;
    await edit(async () => {
      await chrome.storage.local.set(defaults);
      localStorage.setItem("addToPackOpen", "0");
      if (await chrome.permissions.contains(origins)) await chrome.permissions.remove(origins);
      await load();
      if (byId("richTitles").checked) throw new Error("Settings reset, but Chrome kept site access.");
    }, "Defaults restored.");
    preferences.disabled = false;
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "session") {
      if (changes.copyMenuOnIcon) displayMenuHint(changes.copyMenuOnIcon.newValue);
      for (const id of ["pinError", "copyMenuError"]) {
        if (changes[id]) byId(id).textContent = changes[id].newValue || "";
      }
    }
    if (area !== "local") return;
    if (changes.pinnedUrls) displayPins(changes.pinnedUrls.newValue);
    for (const [key, change] of Object.entries(changes)) {
      if (Object.hasOwn(defaults, key)) display(key, normalize({ [key]: change.newValue })[key]);
    }
    updateDependencies();
  });
  window.addEventListener("storage", event => {
    if (event.key === "addToPackOpen") byId("addToPackOpen").checked = event.newValue === "1";
  });
  const permissionChanged = () => refreshPermission().catch(() => report("Couldn’t check site access. Reload to try again.", true));
  chrome.permissions.onAdded.addListener(permissionChanged);
  chrome.permissions.onRemoved.addListener(permissionChanged);

  try {
    const hasStatus = await load();
    preferences.disabled = false;
    reset.disabled = false;
    if (hasStatus) report("Changes save automatically.");
    else report("Couldn’t check the tab menu or pinned tab status. You can still change settings.", true);
  } catch {
    report("Couldn’t load settings. Reload this page to try again.", true);
  }
});
