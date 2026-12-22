const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const read = file => fs.readFileSync(path.join(__dirname,"..",file),"utf8");

function popup(send) {
  const calls = [], elements = new Map();
  function element(name) {
    const listeners = {};
    return {
      name, listeners, style:{}, dataset:{}, textContent:"", value:"", hidden:false, checked:false,
      options:[{}], children:[], classList:{add(){},remove(){},toggle(){},contains(){return false;}},
      addEventListener(event, fn) { listeners[event]=fn; },
      setAttribute(){}, focus(){}, querySelectorAll(){return [];}, querySelector(){return null;},
      append(...children) { this.children.push(...children); },
      appendChild(child) { this.children.push(child); },
      prepend(child) { this.children.unshift(child); child.parentElement = this; },
      remove() {
        const parent = this.parentElement;
        if (parent) parent.children = parent.children.filter(child => child !== this);
      },
      replaceChildren(...children) { this.children=children; },
      get childElementCount(){ return this.children.length; }
    };
  }
  const undoRows = () => [...get("saveUndos").children, ...get("undoList").children];
  const get = key => {
    if (key.startsWith("undo-")) return undoRows().find(row => row.id === key) || null;
    if (!elements.has(key)) elements.set(key,element(key));
    return elements.get(key);
  };
  const document = Object.assign(element("document"),{
    getElementById:get,querySelector:get,createElement:element,createDocumentFragment:()=>element("fragment"),
    documentElement:element("html"),body:element("body")
  });
  const chrome = {
    runtime:{sendMessage: async m => { calls.push(m.action); return send(m); }},
    storage:{onChanged:{addListener(fn){this.fire=fn;}},local:{get:async()=>({})}}
  };
  const ctx = vm.createContext({
    document, chrome, URL, console, window:{addEventListener(){},close(){}},requestAnimationFrame(){},
    localStorage:{getItem(){return null;}},clearTimeout,confirm:()=>false,
    setTimeout(fn, ms) {
      const timer = setTimeout(fn, ms);
      return ms >= 1000 ? timer.unref() : timer;
    }
  });
  for(const f of ["settings.js","client.js","selection.js","copy-format.js","copy-popup.js","popup.js"]) {
    if(fs.existsSync(path.join(__dirname,"..",f))) vm.runInContext(read(f),ctx);
  }
  return {get,ctx,calls,undoRows,async start(){
    await document.listeners.DOMContentLoaded();
    await new Promise(resolve=>setImmediate(resolve));
  }};
}

test("Manifest registers Settings with only the three new clipboard and menu permissions",()=>{
  const manifest=JSON.parse(read("manifest.json"));
  assert.deepEqual(manifest.options_ui,{page:"options.html",open_in_tab:true});
  assert.deepEqual(manifest.permissions,["tabs","bookmarks","storage","tabGroups","favicon","contextMenus","clipboardWrite","offscreen"]);
  assert.equal(manifest.optional_host_permissions, undefined);
  assert.match(read("popup.html"),/Settings/);
  assert.equal(manifest.background.service_worker, "background.js");
  assert.equal(manifest.host_permissions, undefined);
  assert.doesNotMatch(manifest.description, /bookshelf/i);
  assert.notEqual(manifest.background.type,"module");
});

test("R6: background errors offer retry and never claim an empty library",async()=>{
  const p=popup(()=>({error:"Bookmarks are unavailable."}));
  await p.start();
  assert.notEqual(p.get("emptyState").style.display,"flex");
  assert.match(p.get("loadError").textContent,/unavailable/);
  assert.equal(typeof p.get("retryPacks").listeners.click,"function");
});

test("R7: rejected startup leaves picker, Porter, Copy and Settings usable",async()=>{
  const p=popup(()=>Promise.reject(Error("Worker stopped")));
  await p.start();
  for(const id of ["selectTabsBtn","porterOpenBtn","settingsBtn"]) {
    assert.equal(typeof p.get(id).listeners.click,"function",id);
  }
  assert.ok(p.get("loadError").textContent);
  p.ctx.chrome.tabs = { query: async () => { throw Error("Tabs unavailable"); } };
  await p.ctx.showTab("copy");
  assert.match(p.get("copy-status").textContent, /unavailable|couldn.t load/i);
  p.ctx.chrome.tabs.query = async () => [{id:1,groupId:-1,active:true,url:"https://example.test/"}];
  await p.ctx.showTab("copy");
  await p.get("copy-button").listeners.click();
  assert.equal(p.calls.at(-1), "copyTabLinks");
  assert.match(p.get("copy-status").textContent, /Worker stopped/);
});

test("P2: startup sends one request and keeps both secondary lists empty",async()=>{
  const p=popup(()=>({packs:[{id:"1",title:"First",count:1}],settings:{},saves:[],deletes:[]}));
  await p.start();
  assert.deepEqual(p.calls,["getPopupState"]);
  assert.equal(p.get("packsList").childElementCount,1);
  assert.equal(p.get("tab-list").childElementCount,0);
  assert.equal(p.get("targetPackSelect").childElementCount,0);
  assert.equal(p.get("loadError").textContent,"");
});

test("Message timeout, null and worker errors are visible, with no automatic retry",async()=>{
  for(const response of [new Promise(()=>{}),null,{error:"Could not read bookmarks"}]){
    const p=popup(()=>response);
    assert.equal(typeof p.ctx.sendRequest,"function");
    await assert.rejects(p.ctx.sendRequest({action:"saveCurrentWindow"},10),/timed out|reply|Could not read/i);
    assert.equal(p.calls.length,1);
  }
});

test("R11: expansion rejects an invalid items reply instead of treating it as an iterable",async()=>{
  const p=popup(()=>({error:"Missing pack"}));
  await assert.rejects(p.ctx.fetchPackItems("7"),/Missing pack/);
});

test("R17: declining a large pack confirmation does not send a restore",async()=>{
  const p=popup(()=>({accepted:true}));
  assert.equal(typeof p.ctx.requestOpen,"function");
  assert.equal(await p.ctx.requestOpen({action:"openSession",folderId:"pack"},21),null);
  assert.deepEqual(p.calls,[]);
});

test("Open captures the popup window once and keeps it through a changed tab count", async () => {
  const requests = [];
  const p = popup(message => {
    requests.push(message);
    return requests.length === 1 ? { needsConfirmation: true, count: 23 } : { accepted: true };
  });
  let current = 7, closed = false;
  p.ctx.chrome.windows = { getCurrent: async () => ({ id: current }) };
  p.ctx.confirm = () => { current = 12; return true; };
  p.ctx.window.close = () => { closed = true; };
  await p.ctx.restorePack({ action: "openSession", folderId: "work" }, 2);
  assert.deepEqual(requests.map(m => m.windowId), [7, 7]);
  assert.equal(requests[1].confirmedCount, 23);
  assert.equal(closed, true);
});

test("Open stops if Chrome cannot identify the popup window", async () => {
  const p = popup(() => ({ accepted: true }));
  p.ctx.chrome.windows = { getCurrent: async () => ({}) };
  await assert.rejects(p.ctx.restorePack({ action: "openSession", folderId: "work" }, 2), /this window/i);
  assert.deepEqual(p.calls, []);
});

test("The popup starts checked and remembers its own pinned choice across opens", async () => {
  const settings = {};
  const saves = [];
  const open = async () => {
    const p = popup(message => {
      if (message.action === "getPopupState") return { packs: [], settings };
      saves.push(message.includePinned);
      return { folderId: "work", label: "Work", savedCount: 1 };
    });
    p.ctx.chrome.storage.local.set = async patch => Object.assign(settings, patch);
    await p.start();
    return p;
  };
  const first = await open();
  const checkbox = first.get("includePinned");
  assert.equal(checkbox.checked, true);
  await first.get("saveBtn").listeners.click();
  checkbox.checked = false;
  await checkbox.listeners.change();
  assert.deepEqual(settings, { includePinned: false });
  const second = await open();
  assert.equal(second.get("includePinned").checked, false);
  await second.get("saveBtn").listeners.click();
  assert.deepEqual(saves, [true, false]);
});

test("On popup open, the last save keeps a quiet Undo beside a newer deletion", async () => {
  for (const at of [2000, 4000]) {
    const saves = [{ folderId: "3", label: "Pack 3", savedCount: 1, at: 3000, remainingMs: 3000 }];
    const deletes = [{ id: "d", label: "Deleted old pack", at, remainingMs: at }];
    const requests = [];
    const p = popup(message => {
      if (message.action === "getPopupState") return { packs: [], saves, deletes };
      if (message.action === "listSessions") return [];
      requests.push(message);
      return { reopened: 1, label: "Pack 3" };
    });
    await p.start();
    const rows = p.undoRows().map(row => row.children.map(c => c.textContent));
    if (at === 2000) assert.match(rows.join(), /Pack 3.*,Undo$/);
    else assert.deepEqual(rows.map(r => r.join("|")), ["|Undo last save", "Deleted old pack|Undo"]);
    assert.equal(rows.length, at === 2000 ? 1 : 2);
    await p.undoRows().at(-1).children[1].listeners.click();
    assert.equal(requests[0].action, at === 4000 ? "undoDelete" : "undoLastSave");
    assert.equal(p.undoRows().length, at === 4000 ? 1 : 0);
  }
});

test("A save older than the toast time offers only Undo last save, with no save message", async () => {
  const p = popup(() => ({ packs: [], deletes: [],
    saves: [{ folderId: "3", label: "Pack 3", savedCount: 1, at: 1, remainingMs: 0 }] }));
  await p.start();
  assert.deepEqual(p.undoRows()[0].children.map(c => c.textContent), ["", "Undo last save"]);
  assert.equal(p.get("saveStatus").textContent, "");
});

test("A newer Undo replaces the previous row and cancels its expiry message", async () => {
  const p = popup(() => ({}));
  const timers = new Map();
  p.ctx.setTimeout = fn => { timers.set(fn, fn); return fn; };
  p.ctx.clearTimeout = timer => timers.delete(timer);
  const save = { folderId: "1", label: "First", savedCount: 2, remainingMs: 500 };
  p.ctx.showUndo(save, "save");
  p.ctx.showUndo({ id: "d", label: "Deleted", remainingMs: 1000 }, "delete");
  assert.deepEqual(p.undoRows().map(row => row.children[1].textContent), ["Undo last save", "Undo"]);
  assert.equal(p.undoRows()[1].children[0].textContent, "Deleted");
  assert.equal(timers.size, 1);
  p.ctx.showUndo({ ...save, folderId: "2", label: "Second" }, "save");
  assert.equal(p.undoRows().length, 1);
  assert.equal(timers.size, 1);
  for (const expire of timers.values()) expire();
  assert.match(p.get("saveStatus").textContent, /Second/);
  assert.deepEqual(p.undoRows().map(row => row.children[1].textContent), ["Undo last save"]);
});

test("Saving only protected tabs replaces an older Undo even though nothing closed", async () => {
  const p = popup(message => message.action === "getPopupState"
    ? { packs: [], deletes: [{ id: "old", label: "Deleted", remainingMs: 12000 }] }
    : { folderId: "work", label: "Work", savedCount: 1, protectedCount: 1, undoMs: 0 });
  await p.start();
  assert.equal(p.undoRows().length, 1);
  await p.get("saveBtn").listeners.click();
  assert.equal(p.undoRows().length, 0);
  assert.match(p.get("saveStatus").textContent, /Kept 1 tab open/);
});

test("Quota warning and protected tab count are included in the save status",()=>{
  const p=popup(()=>({}));
  const status=p.ctx.describeSaveResult({savedCount:4,label:"Work",protectedCount:2,warning:"Storage is full."});
  assert.match(status,/Storage is full/);
  assert.match(status,/2 tabs/);
});

test("An already open popup refreshes after a restore ends, including a one-shot removal",async()=>{
  let active=true;
  const p=popup(()=>({
    settings:{oneShot:true}, packs:active?[{id:"7",title:"Work",count:1}]:[],
    notice:active?"Opening tabs…":""
  }));
  await p.start();
  active=false;
  p.ctx.chrome.storage.onChanged.fire({restoreJobs:{oldValue:{"7":{}},newValue:{}}},"session");
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(p.get("notice").textContent,"");
  assert.equal(p.get("emptyState").style.display,"flex");
});

test("Retry recovers the packs list without installing a second set of listeners",async()=>{
  let failed=true;
  const p=popup(()=>failed?{error:"Unavailable"}:{packs:[],settings:{filterPacks:false}});
  await p.start();
  const original=p.get("saveBtn").listeners.click;
  failed=false;
  await p.get("retryPacks").listeners.click();
  assert.equal(p.get("saveBtn").listeners.click,original);
  assert.equal(p.get("filterPacks").hidden,true);
  assert.equal(p.get("loadFailure").hidden,true);
  assert.equal(p.get("emptyState").style.display,"flex");
});

test("Copy replaces Bookshelf in the popup and uses the shared tab picker", () => {
  const html = read("popup.html");
  assert.match(html, /data-tab="copy"[^>]*>Copy<\/button>/);
  for (const id of ["tab-copy", "tab-search", "select-all", "tab-list", "copy-format", "copy-status", "copy-button"]) {
    assert.ok(html.includes('id="' + id + '"'), id);
  }
  for (const file of ["popup.html", "popup.js", "styles.css"]) {
    assert.doesNotMatch(read(file), /bookshelf|bs-item/i);
  }
});

test("Copy picks one tab, visible groups or all, remembers formats and copies in native order", async () => {
  const tabs = [
    { id: 1, index: 0, groupId: 7, title: "Inbox", url: "https://mail.example.com/inbox" },
    { id: 2, index: 1, groupId: 7, title: "Calendar", url: "https://calendar.example.com/week" },
    { id: 3, index: 2, groupId: -1, active: true, title: "Project plan", url: "https://docs.example.com/plan" },
    { id: 4, index: 3, groupId: 9, title: "Window postMessage() method", url: "https://developer.mozilla.org/docs/Web/API/Window/postMessage" },
    { id: 5, index: 4, groupId: 9, title: "Center a div", url: "https://stackoverflow.com/questions/10862507" },
    { id: 6, index: 5, groupId: -1, title: "New Tab", url: "chrome://newtab/" },
    { id: 7, index: 6, groupId: 9, title: "Loading", url: "" }
  ].map(tab => ({ windowId: 42, ...tab }));
  const storage = {};
  let queryCount = 0, copied;
  const p = popup(m => {
    if (m.action === "getPopupState") return { packs: [], settings: {} };
    assert.equal(m.action, "copyTabLinks");
    copied = m.text;
    return { ok: true };
  });
  p.ctx.chrome.runtime.getURL = path => "chrome-extension://packs/" + path;
  p.ctx.chrome.tabs = { query: async query => {
    assert.deepEqual({ ...query }, { currentWindow: true });
    queryCount++;
    return [...tabs].reverse();
  }};
  p.ctx.chrome.tabGroups = { query: async query => {
    assert.deepEqual({ ...query }, { windowId: 42 });
    return [{id: 7, title: "Work", color: "blue"}, {id: 9, title: "Research", color: "green"}];
  }};
  p.ctx.chrome.storage.local.get = async () => storage;
  p.ctx.chrome.storage.local.set = async patch => Object.assign(storage, patch);
  const list = p.get("tab-list"), all = p.get("select-all"), search = p.get("tab-search");
  const format = p.get("copy-format"), button = p.get("copy-button");
  const row = (key, id) => list.children.find(el => el.dataset[key] === String(id));
  const tab = id => row("tabId", id).children[0];
  const group = id => row("groupId", id).children[0];
  const set = (el, checked) => { el.checked = checked; return el.listeners.change(); };
  const filter = query => { search.value = query; search.listeners.input(); };
  const count = n => assert.equal(p.get("selection-count").textContent, n + " selected");
  const as = async value => {
    format.value = value;
    await format.listeners.change();
    assert.equal(storage.copyFormat, value);
    await button.listeners.click();
  };

  await p.start();
  assert.equal(queryCount, 0);
  await p.ctx.showTab("copy");
  assert.equal(queryCount, 1);
  assert.equal(tab(3).checked, true);
  assert.equal(tab(7).disabled, true);
  count(1);
  await button.listeners.click();
  assert.equal(copied, tabs[2].url);
  set(tab(2), true);
  set(tab(1), true);
  count(3);
  await button.listeners.click();
  assert.equal(copied, tabs.slice(0, 3).map(t => t.url).join("\n"));
  set(group(7), false);
  count(1);
  set(group(7), true);
  assert.equal(group(7).checked, true);
  set(tab(1), false);
  assert.equal(group(7).indeterminate, true);
  filter("postmessage");
  assert.equal(list.children.length, 2);
  assert.equal(tab(4).checked, false);
  filter("");
  set(all, false);
  count(0);
  assert.equal(button.disabled, true);
  filter("stack");
  set(group(9), true);
  count(1);
  filter("");
  assert.equal(tab(4).checked, false);
  assert.equal(tab(5).checked, true);
  filter("example.com");
  set(all, true);
  count(4);
  filter("");
  set(all, false);
  set(tab(1), true);
  set(tab(2), true);
  await as("markdown");
  assert.equal(copied, "[Inbox](https://mail.example.com/inbox)\n[Calendar](https://calendar.example.com/week)");
  await as("title-url");
  assert.equal(copied, "Inbox - https://mail.example.com/inbox\nCalendar - https://calendar.example.com/week");
  await as("url");
  set(all, true);
  count(6);
  await button.listeners.click();
  assert.equal(copied, tabs.slice(0,6).map(t => t.url).join("\n"));
  assert.equal(p.get("copy-status").textContent, "Copied");
  assert.equal(button.textContent, "Copy 6 URLs");
  p.ctx.chrome.storage.onChanged.fire({ copyFormat: { newValue: "markdown" } }, "local");
  assert.equal(format.value, "markdown");
  filter("xyzzy");
  assert.equal(all.disabled, true);
  count(6);
});

test("Undo displays a pin layout warning and distinguishes tabs already open", async () => {
  const p = popup(() => ({reopened:1, reused:1, failed:0, label:"Work", warning:"Couldn’t restore all pins and groups."}));
  p.ctx.showUndo({folderId:"a", label:"Work", count:2, savedCount:2, remainingMs:10000}, "save");
  await p.undoRows()[0].children[1].listeners.click();
  assert.match(p.get("saveStatus").textContent, /Reopened 1 tab/);
  assert.match(p.get("saveStatus").textContent, /1 tab was already open/);
  assert.match(p.get("saveStatus").textContent, /pins and groups/);
});
