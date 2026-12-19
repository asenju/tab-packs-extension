# Tab Packs

[![Tests](https://github.com/asenju/tab-packs-extension/actions/workflows/tests.yml/badge.svg?branch=main)](https://github.com/asenju/tab-packs-extension/actions/workflows/tests.yml)

Save a Chrome window as a named bookmark folder, then reopen its tabs when you want to pick up where you left off. You can also copy links from several tabs at once or move a collection of packs to another Chrome profile.

![Tab Packs showing four saved windows and four selected links ready to copy as Markdown](docs/preview.png)

## Install in Chrome

1. [Download Tab Packs for Chrome](https://github.com/asenju/tab-packs-extension/releases/latest/download/tab-packs.zip) and extract the ZIP, or clone this repository. There’s no build step.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the folder containing `manifest.json`.
4. Pin **Tab Packs** from Chrome’s Extensions menu.

## Save and reopen a window

**Save window closes the tabs it saves.** Finish any unsaved work first. A pack stores links and titles. Reopening a link won’t recover an unsent form or your place on the page.

1. Open Tab Packs and give the window a name. Leave the name blank to use the date and time.
2. Clear **Include pinned tabs** if you want to leave your pins open. The popup includes them at first and remembers your choice by default.
3. Click **Save window**. The extension creates a folder under **Tab Packs** in Chrome bookmarks. To reopen the closed tabs and keep the pack, click **Undo** within 15 seconds.
4. Under **Saved packs**, choose **Open** to add the pages to the current window. Choose **Open in new window** to restore saved pins and tab groups too.

To save links **without closing tabs**, expand **Add tabs to a saved pack**, choose a pack and click **Add window** or **Pick specific tabs**. Tab Packs skips duplicate URLs when adding to a pack. You can set this section to open by default in Settings.

To save certain sites but always leave them open, enable **Never close listed sites** in Settings. Each entry includes its subdomains.

Tab Packs saves web pages and local file links. Chrome’s internal pages and extension pages stay open. A local file link only works where the file exists at that path.

## Shortcuts and settings

| Action | Shortcut |
| --- | --- |
| Save and close eligible tabs in this window | `Alt+S` |
| Restore the last saved pack | `Alt+R` |
| Search saved packs by name, page title or URL | `/` in the popup |

On macOS, use Option instead of Alt. You can change the save and restore shortcuts at `chrome://extensions/shortcuts`. A toolbar badge reports the result unless you turn it off in Settings.

| Setting | What it does |
| --- | --- |
| **Alt+S includes pinned tabs** | The shortcut leaves pins open by default, even if the popup includes them. Enable this to save and close pins with the shortcut. |
| **Restore in a new window** | Let the restore shortcut bring back pins and groups. |
| **Ask before opening many tabs** | Tab Packs asks for confirmation above 20 tabs by default. You can change the limit or disable the prompt. |
| **Pack order** | Drag packs into order or sort by name or most recently opened. Click a pack to see its links. Use the pencil to rename it. |
| **Undo deletes** | Recover deleted packs and links within 15 seconds. If you turn this off, Tab Packs asks you to confirm manual deletions. |
| **One-shot packs** | Remove a pack after a successful restore. This starts off. |
| **Same pinned tabs in every window** | Share pins across regular windows. Pinning, unpinning or closing a pin applies to all of them. Closing a window or saving a pack leaves pins in other windows alone. |

When you turn on shared pins for the first time, Tab Packs starts with the current window’s pins. You can replace the list with pins from one window or all windows. Turning the feature off keeps your tabs and the saved list.

**Reset to defaults** keeps your bookmarks and manual pack order.

## Copy links and back up packs

**Copy** starts with the active tab selected. Search by title or URL, then choose individual tabs or groups. **Select all** and the group checkboxes affect only visible results. Copy plain URLs, Markdown links or `Title - URL` lines in tab order.

If your browser supports it, right-click a highlighted tab and choose **Copy Selected Tab URLs**. Right-clicking an unselected tab copies only its link. If the tab menu is unavailable, look for **Copy selected tab links** on the extension icon. The menu and popup share your format choice.

Choose **Porter > Open Tab Porter**. Use **Download tabs as file** to export the current window. To move all packs, choose **Download backup**. The JSON backup includes the packs’ pins, groups, manual order and last-opened dates. Importing a backup adds copies without opening the tabs or replacing existing bookmarks. Turning off **Full backup in Porter** leaves single-window export and import available.

## Privacy and permissions

Chrome stores saved links and titles as bookmarks. If you sync bookmarks, Chrome can copy those links and titles to other devices. Tab Packs keeps settings, manual order and group details in the current profile. It uses browser storage for temporary Undo records.

**Review links before sharing a backup or pasting a list.** Full URLs can contain private search terms, access links and local file paths.

| Chrome permission | What Tab Packs uses it for |
| --- | --- |
| `tabs`, `tabGroups`, `favicon` | Read tab titles and addresses, display site icons, and restore pins and groups. |
| `bookmarks` | Create, find, update and remove bookmark folders and links. |
| `storage` | Remember preferences, pack details and Undo information. |
| `contextMenus`, `clipboardWrite`, `offscreen` | Copy selected links from a menu even when the popup is closed. |
| `scripting` and optional access to all sites | **Read page titles** can check a page’s title and metadata when saving. It starts off. You can save packs using the titles Chrome already provides without granting site access. |

## Development

Run `node --test` from the repository root with Node.js installed. No packages are required. To try changes in Chrome, reload Tab Packs at `chrome://extensions`. Use a separate browser profile with sample tabs and bookmarks when testing saves, deletes or shared pins.

## License

The code uses the [MIT License](LICENSE). The bundled fonts use the [SIL Open Font License](fonts/OFL.txt).
