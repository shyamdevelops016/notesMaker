export default defineBackground(() => {
  // Ensure clicking the toolbar icon fires action.onClicked instead of auto-opening
  browser.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: false })
    .catch(console.error);

  // Register right-click context menu on install
  browser.runtime.onInstalled.addListener(() => {
    browser.contextMenus.create({
      id: 'notesMaker-selection',
      title: 'Take Notes from Selection',
      contexts: ['selection'],
    });
  });

  // Toolbar icon click -> open Side Panel immediately
  browser.action.onClicked.addListener((tab) => {
    if (tab.windowId !== undefined) {
      browser.sidePanel.open({ windowId: tab.windowId }).catch(console.error);
    }
  });

  // Right-click selection -> open Side Panel & pass selected text via session storage
  browser.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === 'notesMaker-selection' && tab?.windowId !== undefined) {
      browser.sidePanel.open({ windowId: tab.windowId }).catch(console.error);
      browser.storage.session.set({
        pendingCapture: {
          sourceType: 'selection',
          text: info.selectionText ?? '',
          url: info.pageUrl ?? tab.url ?? '',
          title: tab.title ?? 'Selected Excerpt',
          capturedAt: new Date().toISOString(),
        },
      });
    }
  });
});