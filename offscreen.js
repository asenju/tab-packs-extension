(function exposeOffscreen(root, factory) {
  const api = factory();

  if (typeof module === 'object' && module.exports) {
    module.exports = api;
    return;
  }

  if (root.PackClipboard) return;
  root.PackClipboard = api;
  api.register(root.chrome, root.document);
})(typeof globalThis !== 'undefined' ? globalThis : this, function createOffscreenApi() {
  function copyText(text, documentApi) {
    const buffer = documentApi.getElementById('clipboard-buffer');
    if (!buffer) throw new Error('Clipboard buffer is unavailable.');

    buffer.value = String(text);
    try {
      buffer.focus();
      buffer.select();
      return documentApi.execCommand('copy');
    } finally {
      buffer.value = '';
    }
  }

  function register(chromeApi, documentApi) {
    chromeApi.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message?.target !== 'offscreen' || message?.type !== 'copy-tab-urls') {
        return false;
      }

      try {
        const copied = copyText(message.text, documentApi);
        sendResponse(
          copied
            ? { ok: true }
            : { ok: false, error: 'Chrome rejected the clipboard copy.' }
        );
      } catch (error) {
        sendResponse({ ok: false, error: error.message });
      }

      return true;
    });
  }

  return {
    copyText,
    register
  };
});
