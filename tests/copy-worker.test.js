const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function event() {
  const handlers = [];
  return {
    addListener(fn) { handlers.push(fn); },
    fire(...args) { return Promise.all(handlers.map(fn => fn(...args))); }
  };
}

const info = { menuItemId: "copy-selected-tab-urls" };
const clicked = { id: 2, windowId: 42, index: 1, url: "https://calendar.example.com/week", title: "Calendar" };
const highlighted = [
  { id: 3, index: 2, windowId: 42, url: "chrome://newtab/" },
  { id: 1, index: 0, windowId: 42, url: "https://mail.example.com/inbox" },
  clicked
];

function fixture(stored = {}) {
  const menu = [], documents = [], messages = [], badges = [], query = [], session = {};
  let removes = 0;
  const chrome = {
    contextMenus: {
      onClicked: event(),
      async removeAll() { removes++; menu.length = 0; },
      create(details, callback) { menu.push(structuredClone(details)); callback(); return details.id; }
    },
    storage: {
      local: { get: async () => stored },
      session: {
        set: async data => Object.assign(session, data),
        remove: async key => { delete session[key]; }
      },
      onChanged: event()
    },
    tabs: { query: async params => { query.push(structuredClone(params)); return highlighted; } },
    runtime: {
      onInstalled: event(), onStartup: event(),
      getURL: path => "chrome-extension://packs/" + path,
      async getContexts(options) {
        assert.deepEqual(structuredClone(options), {
          contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: ["chrome-extension://packs/offscreen.html"]
        });
        return documents;
      },
      async sendMessage(message) { messages.push(structuredClone(message)); return { ok: true }; }
    },
    offscreen: { async createDocument(options) { documents.push(structuredClone(options)); } }
  };
  const scope = vm.createContext({ chrome, console, badge: async (...args) => badges.push(args) });
  for (const file of ["copy-format.js", "context-menu-core.js", "copy-worker.js"]) {
    vm.runInContext(fs.readFileSync(path.resolve(__dirname, "..", file), "utf8"), scope, {filename: file});
  }
  scope.PackCopy.register();
  return { api: scope.PackCopy, chrome, menu, documents, messages, badges, query, session, removes: () => removes };
}

test("Copy menu installs on install and startup, and tracks the preference live", async () => {
  const stored = {};
  const f = fixture(stored);
  f.api.register();
  await f.chrome.runtime.onInstalled.fire();
  assert.equal(f.removes(), 1);
  assert.deepEqual(f.menu, [{id: info.menuItemId, title: "Copy Selected Tab URLs", contexts: ["tab"]}]);
  await f.chrome.runtime.onStartup.fire();
  assert.equal(f.removes(), 2);
  stored.copyTabMenu = false;
  await f.chrome.storage.onChanged.fire({copyTabMenu: {newValue: false}}, "local");
  assert.equal(f.menu.length, 0);
  await f.chrome.contextMenus.onClicked.fire(info, clicked);
  assert.equal(f.messages.length, 0);
  stored.copyTabMenu = true;
  await f.chrome.storage.onChanged.fire({copyTabMenu: {newValue: true}}, "local");
  assert.equal(f.menu.length, 1);
  await f.chrome.storage.onChanged.fire({copyFormat: {newValue: "markdown"}}, "local");
  assert.equal(f.removes(), 4);
});

test("Unsupported menu contexts and Chrome callback errors are isolated from popup copy", async () => {
  for (const failure of ["throw", "callback", "remove"]) {
    const f = fixture();
    if (failure === "remove") f.chrome.contextMenus.removeAll = async () => { throw Error("No menus"); };
    else f.chrome.contextMenus.create = (_, callback) => {
      if (failure === "throw") throw Error("Invalid context");
      f.chrome.runtime.lastError = { message: "Invalid context" };
      callback();
      delete f.chrome.runtime.lastError;
    };
    await f.chrome.runtime.onInstalled.fire();
    assert.match(f.session.copyMenuError, /menu/i);
    assert.equal((await f.api.write("https://example.test/")).ok, true);
  }
});

test("Menu uses the highlighted tabs in native order, or only the clicked tab", async () => {
  const f = fixture();
  await f.chrome.contextMenus.onClicked.fire(info, clicked);
  assert.deepEqual(f.query, [{windowId:42, highlighted:true}]);
  assert.deepEqual(f.documents, [{
    url:"offscreen.html", reasons:["CLIPBOARD"], justification:"Copy selected tab URLs to the clipboard."
  }]);
  assert.deepEqual(f.messages, [{
    target: "offscreen", type: "copy-tab-urls",
    text: "https://mail.example.com/inbox\nhttps://calendar.example.com/week\nchrome://newtab/"
  }]);
  assert.deepEqual(f.badges, [["3", 3000, "#18873c"]]);
  await f.chrome.contextMenus.onClicked.fire(info, { id: 8, windowId: 42, url: "https://other.test/" });
  assert.equal(f.messages[1].text, "https://other.test/");
  assert.equal(f.badges[1][0], "1");
  assert.equal(f.documents.length, 1);
});

test("Popup and menu reuse one offscreen document even for overlapping requests", async () => {
  const f = fixture();
  const ready = Promise.withResolvers();
  f.chrome.runtime.getContexts = () => ready.promise;
  const waiting = Promise.all([f.api.write("One"), f.api.write("Two")]);
  ready.resolve([]);
  await waiting;
  assert.equal(f.documents.length, 1);
  assert.deepEqual(f.messages.map(m => m.text), ["One", "Two"]);
});

test("Menu reads the saved format, reuses an existing document, and ignores unrelated clicks", async () => {
  const f = fixture({copyFormat:"markdown"});
  f.documents.push({});
  await f.chrome.contextMenus.onClicked.fire({menuItemId:"other"}, clicked);
  assert.equal(f.messages.length, 0);
  await f.chrome.contextMenus.onClicked.fire(info, clicked);
  assert.match(f.messages[0].text, /\[Calendar\]\(https:\/\/calendar.example.com\/week\)/);
  assert.equal(f.documents.length, 1);
});

test("Menu copy failure or unavailable URL produces a brief error badge", async () => {
  const f = fixture();
  f.chrome.runtime.sendMessage = async () => ({ok:false, error:"Copy failed"});
  await f.chrome.contextMenus.onClicked.fire(info, clicked);
  await f.chrome.contextMenus.onClicked.fire(info, {id:9,windowId:42,url:""});
  assert.deepEqual(f.badges, [["!", 3000, "#b42318"], ["!", 3000, "#b42318"]]);
  await assert.rejects(f.api.write("Hello"), /Copy failed/);
});

test("A rejected menu promise cannot block later preference changes", async () => {
  const f = fixture();
  const create = f.chrome.contextMenus.create;
  f.chrome.contextMenus.create = async () => { throw Error("Invalid menu context"); };
  await f.chrome.runtime.onInstalled.fire();
  assert.match(f.session.copyMenuError, /menu/i);
  f.chrome.contextMenus.create = create;
  await f.chrome.storage.onChanged.fire({copyTabMenu: {newValue: true}}, "local");
  assert.equal(f.menu.length, 1);
  assert.equal(f.session.copyMenuError, undefined);
});

test("A rejected tab context falls back to the icon, clears old errors and tracks the setting", async () => {
  for (const failure of ["throw", "callback", "promise"]) {
    const stored = {};
    const f = fixture(stored);
    const create = f.chrome.contextMenus.create;
    const attempts = [];
    f.session.copyMenuError = "Old menu error";
    f.chrome.contextMenus.create = (details, callback) => {
      const context = details.contexts[0];
      attempts.push(context);
      if (context === "action") return create(details, callback);
      if (failure === "throw") throw Error("Invalid context");
      if (failure === "promise") return Promise.reject(Error("Invalid context"));
      f.chrome.runtime.lastError = { message: "Invalid context" };
      callback();
      delete f.chrome.runtime.lastError;
    };
    await f.chrome.runtime.onInstalled.fire();
    assert.deepEqual(attempts, ["tab", "action"]);
    assert.equal(f.menu.length, 1);
    assert.deepEqual(f.menu[0].contexts, ["action"]);
    assert.equal(f.menu[0].title, "Copy selected tab links");
    assert.equal(f.session.copyMenuOnIcon, true);
    assert.equal(f.session.copyMenuError, undefined);
    stored.copyTabMenu = false;
    await f.chrome.storage.onChanged.fire({copyTabMenu: {newValue: false}}, "local");
    assert.equal(f.menu.length, 0);
    assert.ok(!f.session.copyMenuOnIcon);
    stored.copyTabMenu = true;
    await f.chrome.storage.onChanged.fire({copyTabMenu: {newValue: true}}, "local");
    assert.equal(f.menu[0].contexts[0], "action");
    f.chrome.contextMenus.create = create;
    await f.chrome.runtime.onStartup.fire();
    assert.deepEqual(f.menu[0].contexts, ["tab"]);
    assert.ok(!f.session.copyMenuOnIcon);
  }
});

test("Icon copies the click window’s highlights in order, including a single active tab, with format and badges", async () => {
  const f = fixture({copyFormat:"title-url"});
  const create = f.chrome.contextMenus.create;
  f.chrome.contextMenus.create = (details, cb) => {
    if (details.contexts[0] === "tab") throw Error("Unsupported context");
    return create(details, cb);
  };
  await f.chrome.runtime.onInstalled.fire();
  assert.equal(f.menu.length, 1);
  const item = {menuItemId:f.menu[0].id};
  await f.chrome.contextMenus.onClicked.fire(item, {windowId:42, id:99, url:"https://unselected.test/"});
  assert.deepEqual(f.query, [{windowId:42, highlighted:true}]);
  assert.equal(f.messages[0].text, "https://mail.example.com/inbox\nCalendar - https://calendar.example.com/week\nchrome://newtab/");
  assert.deepEqual(f.badges[0], ["3", 3000, "#18873c"]);
  f.chrome.tabs.query = async () => [{...clicked, active:true}];
  await f.chrome.contextMenus.onClicked.fire(item, clicked);
  assert.equal(f.messages[1].text, "Calendar - https://calendar.example.com/week");
  assert.deepEqual(f.badges[1], ["1", 3000, "#18873c"]);
  f.chrome.runtime.sendMessage = async () => ({ok:false});
  await f.chrome.contextMenus.onClicked.fire(item, clicked);
  assert.deepEqual(f.badges[2], ["!", 3000, "#b42318"]);
});
