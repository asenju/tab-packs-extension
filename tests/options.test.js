const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const read = name => fs.readFileSync(path.join(__dirname, "..", name), "utf8");
const defaults = {
  filterPacks: true, renamePacks: true, undoDeletes: true, shortcutBadge: true,
  rememberPinned: true, includePinned: true, shortcutIncludePinned: false, addIncludePinned: true,
  confirmMany: true, confirmThreshold: 20, copyTabMenu: true, copyFormat: "url", mirrorPinnedTabs: false, neverClose: false,
  neverCloseSites: [], restoreNewWindow: false, oneShot: false, fullBackup: true, sortPacks: "manual"
};

function settings(stored = {}) {
  const local = {
    async get(keys) {
      if (keys === "pinnedUrls") return {pinnedUrls: stored.pinnedUrls};
      assert.deepEqual([...keys].sort(), Object.keys(defaults).sort());
      return stored;
    },
    async set(patch) { Object.assign(stored, patch); }
  };
  const ctx = vm.createContext({ URL, chrome: { storage: { local } } });
  vm.runInContext(read("settings.js"), ctx);
  return ctx;
}

test("settings read only the named preferences and default missing or malformed values", async () => {
  const stored = { filterPacks: "false", confirmThreshold: -1, sortPacks: "random", neverCloseSites: {}, packOrder: ["42"] };
  const { PackSettings } = settings(stored);
  assert.deepEqual(structuredClone(await PackSettings.read()), defaults);
  Object.assign(stored, { filterPacks: false, sortPacks: "recent", confirmThreshold: 8, includePinned: false });
  const next = await PackSettings.read();
  assert.equal(next.filterPacks, false);
  assert.equal(next.sortPacks, "recent");
  assert.equal(next.confirmThreshold, 8);
  assert.equal(next.includePinned, false);
  assert.equal(PackSettings.normalize({ confirmThreshold: 1.5 }).confirmThreshold, 20);
  assert.equal(PackSettings.normalize({ sortPacks: "name" }).sortPacks, "name");
});

test("never-close hosts are normalized and match only the site and its subdomains", () => {
  const { PackSettings } = settings();
  const sites = PackSettings.parseSites(" Mail.Example.com,https://Work.test/a\nmail.example.com. ");
  assert.deepEqual([...sites], ["mail.example.com", "work.test"]);
  for (const url of ["https://mail.example.com", "http://a.work.test:4040/", "https://work.test./"]) {
    assert.equal(PackSettings.matchesSite(url, sites), true, url);
  }
  for (const url of ["https://notwork.test/", "https://work.test.example/", "file:///work.test/a", "invalid"]) {
    assert.equal(PackSettings.matchesSite(url, sites), false, url);
  }
  for (const input of ["*.com", "fixture:invalid@localhost", "file:///stuff", "://"]) {
    assert.throws(() => PackSettings.parseSites(input), /site|host/i);
  }
  const dirty = PackSettings.normalize({ neverCloseSites: ["*.test", "work.test", null] });
  assert.deepEqual([...dirty.neverCloseSites], ["work.test"]);
});

test("the options page exposes every preference, permission, shortcut and legacy panel setting", () => {
  const html = read("options.html");
  for (const id of [...Object.keys(defaults), "addToPackOpen", "richTitles", "shortcuts", "reset"]) {
    assert.equal(html.split('id="' + id + '"').length, 2, id);
  }
  assert.match(html, /<link rel="icon"/);
  assert.match(html, /family\.css/);
  assert.match(html, /Reset to defaults/);
  assert.match(html, /Alt\+S includes pinned tabs/);
});

test("Filter packs uses the same checkbox sizing as the other settings", () => {
  assert.match(read("options.html"), /type="checkbox" id="filterPacks"/);
  const css = read("styles.css");
  assert.doesNotMatch(css, /^#filterPacks\s*\{/m);
  assert.match(css, /\.list-heading #filterPacks\s*\{/);
});

test("Saving a window and adding to a saved pack have separate settings headings", () => {
  const sections = read("options.html").match(/<section>[\s\S]*?<\/section>/g);
  const saving = sections.find(s => s.includes("<h2>Saving tabs</h2>"));
  const adding = sections.find(s => s.includes('id="addIncludePinned"'));
  assert.match(saving, /id="richTitles"[\s\S]*id="neverClose"[\s\S]*id="neverCloseSites"/);
  assert.doesNotMatch(saving, /id="addIncludePinned"/);
  assert.match(adding, /<h2>Adding[^<]*<\/h2>[\s\S]*id="addToPackOpen"/);
});

async function openOptions() {
  const stored = { oneShot: true, confirmThreshold: 42, packOrder: ["21"], "packMeta:21": { tabs: {} } };
  const ctx = settings(stored);
  const controls = {};
  function element(id) {
    if (!controls[id]) controls[id] = {
      id, value: "", checked: false, dataset: {}, listeners: {},
      addEventListener(event, fn) { this.listeners[event] = fn; },
      dispatch(event) { return this.listeners[event]?.({ target: this }); }
    };
    return controls[id];
  }
  let permission = false;
  const events = {};
  const listeners = key => ({ addListener(fn) { events[key] = fn; } });
  Object.assign(ctx.chrome, {
    permissions: {
      contains: async () => permission,
      request: async () => (permission = true),
      remove: async () => { permission = false; return true; },
      onAdded: listeners("onAdded"), onRemoved: listeners("onRemoved")
    }
  });
  ctx.chrome.storage.onChanged = listeners("changed");
  ctx.localStorage = {
    addToPackOpen: "1",
    getItem(key) { return this[key]; },
    setItem(key, value) { this[key] = value; }
  };
  ctx.window = { addEventListener() {} };
  ctx.document = { getElementById: element, addEventListener: (name, fn) => { events[name] = fn; } };
  vm.runInContext(read("options.js"), ctx);
  await events.DOMContentLoaded();
  return { ctx, controls, stored, events };
}

test("reset restores settings and the legacy panel without touching packs or their order", async () => {
  const { ctx, controls, stored } = await openOptions();
  assert.equal(controls.oneShot.checked, true);
  assert.equal(controls.addToPackOpen.checked, true);
  controls.richTitles.checked = true;
  await controls.richTitles.dispatch("change");
  assert.equal(await ctx.chrome.permissions.contains(), true);
  await controls.reset.dispatch("click");
  assert.equal(await ctx.chrome.permissions.contains(), false);
  assert.equal(ctx.localStorage.addToPackOpen, "0");
  assert.deepEqual(structuredClone(stored), { ...defaults, packOrder: ["21"], "packMeta:21": { tabs: {} } });
  assert.equal(controls.oneShot.checked, false);
});

test("single-key edits survive other pages changing preferences and surface rejected writes", async () => {
  const { ctx, controls, stored, events } = await openOptions();
  controls.includePinned.checked = false;
  await controls.includePinned.dispatch("change");
  assert.equal(stored.includePinned, false);
  assert.equal(stored.oneShot, true);
  events.changed({ confirmMany: { newValue: false } }, "local");
  assert.equal(controls.confirmThreshold.disabled, true);
  controls.neverCloseSites.value = "not*a.site";
  await controls.neverCloseSites.dispatch("change");
  assert.match(controls.status.textContent, /host|site/i);
  assert.equal(stored.neverCloseSites, undefined);
  ctx.chrome.storage.local.set = async () => { throw new Error("Quota exceeded"); };
  controls.oneShot.checked = false;
  await controls.oneShot.dispatch("change");
  assert.match(controls.status.textContent, /storage|quota/i);
  assert.equal(controls.oneShot.checked, true);
});

test("Alt+S has its own opt-in even when the popup no longer remembers pins", async () => {
  const { controls, stored } = await openOptions();
  assert.equal(controls.shortcutIncludePinned.checked, false);
  controls.rememberPinned.checked = false;
  await controls.rememberPinned.dispatch("change");
  assert.equal(controls.includePinned.disabled, true);
  assert.ok(!controls.shortcutIncludePinned.disabled);
  controls.shortcutIncludePinned.checked = true;
  await controls.shortcutIncludePinned.dispatch("change");
  assert.equal(stored.shortcutIncludePinned, true);
  assert.equal(stored.includePinned, undefined);
  await controls.reset.dispatch("click");
  assert.equal(controls.shortcutIncludePinned.checked, false);
  assert.equal(controls.includePinned.checked, true);
});

test("Copy and pin settings reset without clearing the global list or retired preferences", async () => {
  const {controls, stored, events, ctx} = await openOptions();
  assert.equal(controls.pinActions.hidden, true);
  assert.equal(controls.copyTabMenu.checked, true);
  assert.equal(controls.copyFormat.value, "url");
  assert.doesNotMatch(read("options.html"), /Bookshelf|skipDuplicates/);
  Object.assign(stored, {skipDuplicates: false, pinnedUrls: ["https://a/"]});
  controls.copyFormat.value = "markdown";
  await controls.copyFormat.dispatch("change");
  controls.copyTabMenu.checked = false;
  await controls.copyTabMenu.dispatch("change");
  controls.mirrorPinnedTabs.checked = true;
  await controls.mirrorPinnedTabs.dispatch("change");
  assert.equal(stored.copyTabMenu, false);
  assert.equal(stored.copyFormat, "markdown");
  assert.equal(stored.mirrorPinnedTabs, true);
  assert.equal(controls.pinActions.hidden, false);
  events.changed({pinnedUrls: {newValue: ["https://a/"]}}, "local");
  assert.match(controls.pinCount.textContent, /1 pin\b/);
  const calls = [];
  ctx.chrome.windows = {getCurrent: async () => ({id: 9})};
  ctx.sendRequest = async m => { calls.push({...m}); return {count: 2}; };
  await controls.importCurrent.dispatch("click");
  await controls.importAll.dispatch("click");
  assert.deepEqual(calls, [{action: "importPins", scope: "current", windowId: 9}, {action: "importPins", scope: "all"}]);
  events.changed({copyMenuError: {newValue: "Menu unavailable"}}, "session");
  assert.match(controls.copyMenuError.textContent, /unavailable/);
  await controls.reset.dispatch("click");
  assert.equal(controls.pinActions.hidden, true);
  assert.equal(stored.mirrorPinnedTabs, false);
  assert.equal(stored.copyTabMenu, true);
  assert.equal(stored.copyFormat, "url");
  assert.deepEqual(stored.pinnedUrls, ["https://a/"]);
  assert.equal(stored.skipDuplicates, false);
});

test("Temporary status storage failure cannot block turning off pin sharing", async () => {
  const {ctx, controls, events, stored} = await openOptions();
  stored.mirrorPinnedTabs = true;
  ctx.chrome.storage.session = {get: async () => { throw Error("Session unavailable"); }};
  controls.preferences.disabled = true;
  await events.DOMContentLoaded();
  assert.equal(controls.preferences.disabled, false);
  assert.equal(controls.mirrorPinnedTabs.checked, true);
  assert.match(controls.status.textContent, /status/i);
  controls.mirrorPinnedTabs.checked = false;
  await controls.mirrorPinnedTabs.dispatch("change");
  assert.equal(stored.mirrorPinnedTabs, false);
});

test("Settings uses a neutral description for the icon fallback on load and live updates", async () => {
  const {ctx, controls, events} = await openOptions();
  assert.match(read("options.html"), /Use this window’s pins/);
  assert.match(read("options.html"), /Copy links from the tab menu<small id="copyMenuHint"/);
  ctx.chrome.storage.session = {get: async () => ({copyMenuOnIcon:true})};
  await events.DOMContentLoaded();
  assert.match(controls.copyMenuHint.textContent, /Tab Packs icon/i);
  assert.equal(controls.copyMenuError.textContent, "");
  events.changed({copyMenuOnIcon:{newValue:false}}, "session");
  assert.match(controls.copyMenuHint.textContent, /Right-click a tab/);
  events.changed({copyMenuOnIcon:{newValue:true}}, "session");
  assert.match(controls.copyMenuHint.textContent, /Tab Packs icon/i);
});

test("An empty current-window pin import requires explicit confirmation and respects Cancel", async () => {
  const {ctx, controls} = await openOptions();
  controls.mirrorPinnedTabs.checked = true;
  ctx.chrome.windows = {getCurrent:async () => ({id:5})};
  const calls = [], prompts = [];
  ctx.sendRequest = async m => {
    calls.push({...m});
    return m.confirmedClear ? {count:0} : {needsConfirmation:true};
  };
  ctx.confirm = question => { prompts.push(question); return prompts.length === 2; };
  await controls.importCurrent.dispatch("click");
  assert.deepEqual(prompts, ["This window has no pinned tabs. Clear the shared list?"]);
  assert.equal(calls.length, 1);
  assert.match(controls.status.textContent, /unchanged/i);
  await controls.importCurrent.dispatch("click");
  assert.equal(prompts.length, 2);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2], {action:"importPins", scope:"current", windowId:5, confirmedClear:true});
  assert.equal(controls.status.textContent, "Updated pinned tabs.");
});
