const test = require('node:test');
const assert = require('node:assert/strict');

const contextMenu = require('../context-menu-core.js');

const clickedTab = {
  id: 2,
  index: 1,
  windowId: 42,
  highlighted: true,
  url: 'https://calendar.example.com/week'
};

const highlightedTabs = [
  { id: 3, index: 2, windowId: 42, highlighted: true, url: 'chrome://newtab/' },
  clickedTab,
  { id: 1, index: 0, windowId: 42, highlighted: true, url: 'https://mail.example.com/inbox' }
];

test('buildCopyPayload copies every highlighted tab in native tab order', () => {
  assert.deepEqual(contextMenu.buildCopyPayload(clickedTab, highlightedTabs), {
    count: 3,
    urls: [
      'https://mail.example.com/inbox',
      'https://calendar.example.com/week',
      'chrome://newtab/'
    ],
    text: [
      'https://mail.example.com/inbox',
      'https://calendar.example.com/week',
      'chrome://newtab/'
    ].join('\n')
  });
});

test('buildCopyPayload copies only the clicked tab when it is outside the highlighted selection', () => {
  const outsideTab = {
    id: 9,
    index: 8,
    windowId: 42,
    highlighted: false,
    url: 'https://example.com/outside'
  };

  assert.deepEqual(contextMenu.buildCopyPayload(outsideTab, highlightedTabs), {
    count: 1,
    urls: ['https://example.com/outside'],
    text: 'https://example.com/outside'
  });
});

test('buildCopyPayload excludes other windows and tabs without URLs', () => {
  const mixedTabs = [
    ...highlightedTabs,
    { id: 4, index: 3, windowId: 42, highlighted: true, url: '' },
    { id: 5, index: 0, windowId: 99, highlighted: true, url: 'https://other-window.example.com' }
  ];

  assert.deepEqual(contextMenu.buildCopyPayload(clickedTab, mixedTabs)?.urls, [
    'https://mail.example.com/inbox',
    'https://calendar.example.com/week',
    'chrome://newtab/'
  ]);
});

test('buildCopyPayload preserves duplicate URLs', () => {
  const duplicate = {
    id: 4,
    index: 3,
    windowId: 42,
    highlighted: true,
    url: 'https://calendar.example.com/week'
  };

  assert.deepEqual(contextMenu.buildCopyPayload(clickedTab, [...highlightedTabs, duplicate])?.urls, [
    'https://mail.example.com/inbox',
    'https://calendar.example.com/week',
    'chrome://newtab/',
    'https://calendar.example.com/week'
  ]);
});

test('buildCopyPayload formats text with the requested copy format', () => {
  const titled = { ...clickedTab, title: 'Calendar [week]' };

  assert.equal(
    contextMenu.buildCopyPayload(titled, [titled], 'markdown')?.text,
    '[Calendar \\[week\\]](https://calendar.example.com/week)'
  );
  assert.equal(
    contextMenu.buildCopyPayload(titled, [titled], 'title-url')?.text,
    'Calendar [week] - https://calendar.example.com/week'
  );
  assert.equal(
    contextMenu.buildCopyPayload(titled, [titled], 'unknown')?.text,
    'https://calendar.example.com/week'
  );
});
