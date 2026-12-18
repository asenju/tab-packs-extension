const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

test("popup includes the compact brand mark and reorder guidance", () => {
  const html = read("popup.html");

  assert.match(html, /class="brand-mark"/);
  assert.match(html, /Drag to reorder/);
});

test("saved packs expose a drag and keyboard reorder handle", () => {
  const script = read("popup.js");

  assert.match(script, /reorder-handle/);
  assert.match(script, /reorderSessions/);
  assert.match(script, /ArrowUp/);
  assert.match(script, /ArrowDown/);
});

test("popup styling uses the shared extension family tokens", () => {
  const css = read("styles.css");
  const html = read("popup.html");
  const family = read("family.css");

  assert.match(html, /href="family\.css"/);
  assert.match(family, /--accent:/);
  assert.match(css, /var\(--accent\)/);
  assert.match(css, /\.reorder-handle/);
});

test("toolbar icon has a code-native vector source", () => {
  assert.equal(fs.existsSync(path.join(root, "icons", "tab-packs-mark.svg")), true);
});

test("save status says which tabs were left open when some could not be saved", () => {
  const vm = require("node:vm");
  const context = vm.createContext({ document: { addEventListener() {} }, chrome: {}, console });
  vm.runInContext(read("popup.js"), context);
  const describe = (res) => {
    context.testRes = res;
    return vm.runInContext("describeSaveResult(testRes)", context);
  };

  assert.equal(
    describe({ savedCount: 11, attemptedCount: 12, failed: [{ url: "https://x.test/" }], label: "Work" }),
    "Saved 11 of 12 tabs to “Work”. 1 tab was left open because it could not be saved."
  );
  assert.equal(describe({ savedCount: 3, attemptedCount: 3, failed: [], label: "Work" }), "Saved 3 tabs to “Work”.");
});
