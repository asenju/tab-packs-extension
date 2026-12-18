// Shared by the extension pages and the service worker. Each preference has its
// own key so two pages changing different controls cannot overwrite each other.
globalThis.PackSettings = (() => {
  const defaults = Object.freeze({
    filterPacks: true,
    renamePacks: true,
    undoDeletes: true,
    shortcutBadge: true,
    rememberPinned: true,
    includePinned: true,
    shortcutIncludePinned: false,
    addIncludePinned: true,
    confirmMany: true,
    confirmThreshold: 20,
    copyTabMenu: true,
    copyFormat: "url",
    mirrorPinnedTabs: false,
    neverClose: false,
    neverCloseSites: Object.freeze([]),
    restoreNewWindow: false,
    oneShot: false,
    fullBackup: true,
    sortPacks: "manual"
  });

  function hostFor(site) {
    if (typeof site !== "string" || !site || /[\s*\\]/.test(site)) return "";
    try {
      const url = new URL(/^[a-z]+:\/\//i.test(site) ? site : "https://" + site);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return "";
      return url.hostname.replace(/\.$/, "");
    } catch {
      return "";
    }
  }

  function parseSites(text) {
    const hosts = text.split(/[\s,]+/).filter(Boolean).map(hostFor);
    if (hosts.includes("")) throw new Error("Enter a site like mail.example.com for each entry.");
    return [...new Set(hosts)];
  }

  function matchesSite(url, sites) {
    try {
      const host = new URL(url).hostname.replace(/\.$/, "");
      return !!host && sites.some(site => host === site || host.endsWith("." + site));
    } catch {
      return false;
    }
  }

  function normalize(stored = {}) {
    const settings = { ...defaults };
    for (const key of Object.keys(defaults)) {
      if (typeof defaults[key] === "boolean" && typeof stored[key] === "boolean") {
        settings[key] = stored[key];
      }
    }
    if (Number.isSafeInteger(stored.confirmThreshold) && stored.confirmThreshold > 0) {
      settings.confirmThreshold = stored.confirmThreshold;
    }
    if (["manual", "name", "recent"].includes(stored.sortPacks)) settings.sortPacks = stored.sortPacks;
    if (["url", "markdown", "title-url"].includes(stored.copyFormat)) settings.copyFormat = stored.copyFormat;
    if (Array.isArray(stored.neverCloseSites)) {
      settings.neverCloseSites = [...new Set(stored.neverCloseSites.map(hostFor).filter(Boolean))];
    }
    return settings;
  }

  async function read() {
    return normalize(await chrome.storage.local.get(Object.keys(defaults)));
  }

  return Object.freeze({ defaults, read, normalize, parseSites, matchesSite });
})();
