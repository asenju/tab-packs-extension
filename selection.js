(function exposeSelection(root, factory) {
  const api = factory();

  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }

  if (root) {
    root.TabUrlSelection = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createSelectionApi() {
  const hasGroup = tab => Number.isInteger(tab.groupId) && tab.groupId >= 0;

  function sortTabs(tabs) {
    return [...tabs].sort((left, right) => left.index - right.index);
  }

  function buildListItems(tabs, groupsById) {
    const orderedTabs = sortTabs(tabs);
    const seenGroupIds = new Set();
    const groupTabIds = new Map();

    orderedTabs.forEach((tab) => {
      if (!hasGroup(tab)) return;
      const tabIds = groupTabIds.get(tab.groupId) || [];
      tabIds.push(tab.id);
      groupTabIds.set(tab.groupId, tabIds);
    });

    const items = [];
    orderedTabs.forEach((tab) => {
      if (hasGroup(tab) && !seenGroupIds.has(tab.groupId)) {
        const group = groupsById.get(tab.groupId) || {};
        items.push({
          type: 'group',
          groupId: tab.groupId,
          title: group.title || 'Unnamed group',
          color: group.color || 'grey',
          tabIds: groupTabIds.get(tab.groupId) || []
        });
        seenGroupIds.add(tab.groupId);
      }

      items.push({ type: 'tab', tab });
    });

    return items;
  }

  function getSelectionState(tabIds, selectedIds) {
    const selectedCount = tabIds.reduce(
      (count, tabId) => count + (selectedIds.has(tabId) ? 1 : 0),
      0
    );

    return {
      checked: tabIds.length > 0 && selectedCount === tabIds.length,
      indeterminate: selectedCount > 0 && selectedCount < tabIds.length,
      selectedCount
    };
  }

  function setTabsSelected(selectedIds, tabIds, checked) {
    const nextSelectedIds = new Set(selectedIds);
    tabIds.forEach((tabId) => {
      if (checked) {
        nextSelectedIds.add(tabId);
      } else {
        nextSelectedIds.delete(tabId);
      }
    });
    return nextSelectedIds;
  }

  function filterTabs(tabs, query) {
    const normalizedQuery = String(query || '').trim().toLocaleLowerCase();
    const orderedTabs = sortTabs(tabs);
    if (!normalizedQuery) return orderedTabs;

    return orderedTabs.filter((tab) => {
      const haystack = `${tab.title || ''}\n${tab.url || ''}`.toLocaleLowerCase();
      return haystack.includes(normalizedQuery);
    });
  }

  function getSelectedTabs(tabs, selectedIds) {
    return sortTabs(tabs)
      .filter((tab) => selectedIds.has(tab.id) && typeof tab.url === 'string' && tab.url.length > 0);
  }

  function getSelectedUrls(tabs, selectedIds) {
    return getSelectedTabs(tabs, selectedIds).map((tab) => tab.url);
  }

  // Ids that a bulk action may touch: tabs matching the search, with a URL, optionally in one group.
  function getVisibleTabIds(tabs, query, groupId) {
    return filterTabs(tabs, query)
      .filter((tab) => tab.url && (groupId === undefined || tab.groupId === groupId))
      .map((tab) => tab.id);
  }

  return {
    buildListItems,
    filterTabs,
    getSelectedTabs,
    getSelectedUrls,
    getVisibleTabIds,
    getSelectionState,
    setTabsSelected,
    sortTabs
  };
});
