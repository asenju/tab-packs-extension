const test = require('node:test');
const assert = require('node:assert/strict');

const copyFormat = require('../copy-format.js');

const tabs = [
  { id: 1, title: 'Inbox', url: 'https://mail.example.com/inbox' },
  { id: 2, title: '  Notes\n [draft] ', url: 'https://docs.example.com/a (1)' },
  { id: 3, title: '', url: 'https://example.com/untitled' }
];

test('plain URLs are the default and stay exact', () => {
  assert.equal(copyFormat.DEFAULT_FORMAT, 'url');
  assert.equal(copyFormat.formatTabs(tabs, 'url'), tabs.map((tab) => tab.url).join('\n'));
  assert.equal(copyFormat.formatTabs(tabs, undefined), tabs.map((tab) => tab.url).join('\n'));
});

test('markdown links escape brackets in titles and parentheses in URLs', () => {
  assert.equal(copyFormat.formatTabs(tabs, 'markdown'), [
    '[Inbox](https://mail.example.com/inbox)',
    '[Notes \\[draft\\]](https://docs.example.com/a%20%281%29)',
    '[https://example.com/untitled](https://example.com/untitled)'
  ].join('\n'));
});

test('title and URL format falls back to the bare URL without a title', () => {
  assert.equal(copyFormat.formatTabs(tabs, 'title-url'), [
    'Inbox - https://mail.example.com/inbox',
    'Notes [draft] - https://docs.example.com/a (1)',
    'https://example.com/untitled'
  ].join('\n'));
});

test('unknown stored formats fall back to plain URLs', () => {
  assert.equal(copyFormat.normalizeFormat('nonsense'), 'url');
  assert.equal(copyFormat.normalizeFormat('markdown'), 'markdown');
});
