const test = require('node:test');
const assert = require('node:assert/strict');

const selection = require('../selection.js');

const tabs = [
  { id: 30, index: 3, title: 'Notes', url: 'chrome://newtab/', groupId: -1 },
  { id: 10, index: 0, title: 'Inbox', url: 'https://mail.example.com/inbox', groupId: 7 },
  { id: 20, index: 2, title: 'Project plan', url: 'https://docs.example.com/plan', groupId: -1 },
  { id: 11, index: 1, title: 'Calendar', url: 'https://calendar.example.com/week', groupId: 7 }
];

const groups = new Map([
  [7, { id: 7, title: 'Work', color: 'blue' }]
]);

test('buildListItems keeps native tab order and inserts one group header', () => {
  assert.deepEqual(selection.buildListItems(tabs, groups), [
    { type: 'group', groupId: 7, title: 'Work', color: 'blue', tabIds: [10, 11] },
    { type: 'tab', tab: tabs[1] },
    { type: 'tab', tab: tabs[3] },
    { type: 'tab', tab: tabs[2] },
    { type: 'tab', tab: tabs[0] }
  ]);
});

test('getSelectionState reports unchecked, mixed, and checked groups', () => {
  assert.deepEqual(selection.getSelectionState([10, 11], new Set()), {
    checked: false,
    indeterminate: false,
    selectedCount: 0
  });
  assert.deepEqual(selection.getSelectionState([10, 11], new Set([10])), {
    checked: false,
    indeterminate: true,
    selectedCount: 1
  });
  assert.deepEqual(selection.getSelectionState([10, 11], new Set([10, 11])), {
    checked: true,
    indeterminate: false,
    selectedCount: 2
  });
});

test('setTabsSelected changes a group without losing outside selections', () => {
  const added = selection.setTabsSelected(new Set([30]), [10, 11], true);
  assert.deepEqual([...added].sort((a, b) => a - b), [10, 11, 30]);

  const removed = selection.setTabsSelected(added, [10, 11], false);
  assert.deepEqual([...removed], [30]);
});

test('filterTabs matches title and full URL case-insensitively', () => {
  assert.deepEqual(selection.filterTabs(tabs, 'PROJECT').map((tab) => tab.id), [20]);
  assert.deepEqual(selection.filterTabs(tabs, 'calendar.example').map((tab) => tab.id), [11]);
  assert.deepEqual(selection.filterTabs(tabs, '  ').map((tab) => tab.id), [10, 11, 20, 30]);
});

test('getSelectedUrls preserves exact URLs, duplicates, and native tab order', () => {
  const duplicated = [
    ...tabs,
    { id: 40, index: 4, title: 'Inbox again', url: 'https://mail.example.com/inbox', groupId: -1 },
    { id: 50, index: 5, title: 'Loading', url: '', groupId: -1 }
  ];

  assert.deepEqual(selection.getSelectedUrls(duplicated, new Set([40, 10, 30, 50])), [
    'https://mail.example.com/inbox',
    'chrome://newtab/',
    'https://mail.example.com/inbox'
  ]);
});

test('getVisibleTabIds limits bulk actions to tabs that match the search', () => {
  assert.deepEqual(selection.getVisibleTabIds(tabs, ''), [10, 11, 20, 30]);
  assert.deepEqual(selection.getVisibleTabIds(tabs, 'calendar'), [11]);
  assert.deepEqual(selection.getVisibleTabIds(tabs, 'calendar', 7), [11]);
  assert.deepEqual(selection.getVisibleTabIds(tabs, 'plan', 7), []);
  assert.deepEqual(selection.getVisibleTabIds([
    ...tabs,
    { id: 40, index: 4, title: 'Loading', url: '', groupId: 7 }
  ], '', 7), [10, 11]);
});

test('getSelectedTabs returns selected tabs with URLs in native order', () => {
  assert.deepEqual(selection.getSelectedTabs(tabs, new Set([30, 10])).map((tab) => tab.id), [10, 30]);
});

test('a missing Chrome group ID does not create a phantom unnamed group', () => {
  const ungrouped = { id: 8, index: 0, url: 'https://example.test/' };
  assert.deepEqual(selection.buildListItems([ungrouped], new Map()), [{type: 'tab', tab: ungrouped}]);
});
