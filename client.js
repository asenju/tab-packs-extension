// Timeouts describe an unknown outcome. Never retry a mutation automatically.
async function sendRequest(message, timeoutMs = 12000) {
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error("Tab Packs timed out. Check your tabs and bookmarks before trying again.")), timeoutMs);
    });
    const response = await Promise.race([chrome.runtime.sendMessage(message), timeout]);
    if (response == null) throw Error("No reply from Tab Packs. Reopen the popup and try again.");
    if (response.error) throw Error(response.error);
    return response;
  } catch (error) {
    if (/receiving end|connection|port closed|message channel/i.test(error.message)) {
      throw Error("Couldn’t reach Tab Packs. Reopen the popup and try again.");
    }
    throw error;
  } finally { clearTimeout(timer); }
}
