(function exposeCopyFormat(root, factory) {
  const api = factory();

  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }

  if (root) {
    root.TabUrlCopyFormat = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createCopyFormatApi() {
  const STORAGE_KEY = 'copyFormat';
  const DEFAULT_FORMAT = 'url';
  const FORMATS = ['url', 'markdown', 'title-url'];

  function normalizeFormat(value) {
    return FORMATS.includes(value) ? value : DEFAULT_FORMAT;
  }

  function cleanTitle(tab) {
    return String(tab.title || '').replace(/\s+/g, ' ').trim();
  }

  function formatTab(tab, format) {
    const title = cleanTitle(tab);

    if (format === 'markdown') {
      const label = (title || tab.url).replace(/([\\[\]])/g, '\\$1');
      const target = tab.url.replace(/ /g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29');
      return `[${label}](${target})`;
    }

    if (format === 'title-url') {
      return title ? `${title} - ${tab.url}` : tab.url;
    }

    return tab.url;
  }

  function formatTabs(tabs, format) {
    const normalized = normalizeFormat(format);
    return tabs.map((tab) => formatTab(tab, normalized)).join('\n');
  }

  return {
    DEFAULT_FORMAT,
    FORMATS,
    STORAGE_KEY,
    formatTab,
    formatTabs,
    normalizeFormat
  };
});
