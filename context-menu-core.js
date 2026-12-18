(function exposeContextMenu(root, factory) {
  const copyFormat = typeof module === 'object' && module.exports
    ? require('./copy-format.js')
    : root.TabUrlCopyFormat;
  const api = factory(copyFormat);

  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }

  if (root) {
    root.TabUrlContextMenu = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createContextMenuApi(copyFormat) {
  function sortTabs(tabs) {
    return [...tabs].sort((left, right) => left.index - right.index);
  }

  function hasUrl(tab) {
    return typeof tab?.url === 'string' && tab.url.length > 0;
  }

  function selectContextTabs(clickedTab, highlightedTabs) {
    if (!clickedTab) return [];

    const sameWindowTabs = (highlightedTabs || []).filter(
      (tab) => tab.windowId === clickedTab.windowId
    );
    const clickedTabIsHighlighted = sameWindowTabs.some(
      (tab) => tab.id === clickedTab.id
    );
    const selectedTabs = clickedTabIsHighlighted ? sameWindowTabs : [clickedTab];

    return sortTabs(selectedTabs).filter(hasUrl);
  }

  function buildCopyPayload(clickedTab, highlightedTabs, format) {
    const tabs = selectContextTabs(clickedTab, highlightedTabs);
    return {
      count: tabs.length,
      urls: tabs.map((tab) => tab.url),
      text: copyFormat.formatTabs(tabs, format)
    };
  }

  return {
    buildCopyPayload,
    selectContextTabs,
    sortTabs
  };
});
