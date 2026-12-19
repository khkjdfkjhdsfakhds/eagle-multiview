# Changelog

All notable public changes to Eagle MultiView are recorded here.

## 1.8.5 - 2026-12-19

Model recognition for AI generation metadata, virtualized grids and incremental performance work, quick folder navigation and filing dialogs, full-size HEIC previews, and touch and dual-stack web improvements.

### AI generation metadata

- Show `Model` and `Model family` (omitting `Model family` when empty or identical to `Model`) at the top of the inspector's 参数 list across desktop, web, and client-side stealth bitmap reads.
- Merge 33 NovelAI model hash mappings and multi-field extraction priority (`Source` → `Comment` → `v4_prompt` → `Software`), supporting CasRand Forge EXIF/XMP JPEGs, WebPs, sparse model-only records, big/little-endian UTF-16 `UserComment`, and ExtendedXMP reassembly.
- Parse modern ComfyUI API graphs and UI-only workflows (including subgraphs, disabled/bypassed nodes, `Reroute`/`Get`/`Set`/`Primitive` unwrapping, and linked switch selectors) for nodes such as `TextEncodeQwenImage21`, `MiniMaxH3ImageConditioning`, `ConditioningZeroOut`, `SamplerCustomAdvanced` + `CFGGuider`, `Power Lora Loader (rgthree)`, `Seed (rgthree)`, and cloud API generation nodes, alongside A1111/Forge, Civitai, SwarmUI, and InvokeAI models.
- Display generation prompts in the interface font with comma-separated tag wrapping while keeping copied text verbatim.

### Performance

- Virtualize all four grid layouts (自适应, 网格, 瀑布流, 列表) around the visible viewport so large libraries render, scroll, and select quickly.
- Update the sidebar folder tree in place, size off-screen branches without laying out the full tree, update folder moves optimistically in memory, and prepare drag icons asynchronously before dragging items.
- Batch filing and tagging writes with immediate source-view updates, patch only changed item cards on cross-window refreshes, check import duplicates with Eagle's header rules, compute thumbnail paths locally, reduce background polling via `stat` checks, and save/refresh the search index incrementally.
- Play desktop video and audio directly from files, show thumbnails before swapped originals in image preview, and hold search/filter queries during IME composition.

### Navigation, search and organization

- Add `⌘J` quick switcher across folders, tags, smart folders, and documents with name/pinyin matching; add the sidebar 筛选 filter box (`⌥⇧F`); match folder names and descriptions in search and list matching folder cards at the top of results.
- Add Eagle's centered 添加至文件夹… dialog (`⌘⇧J`, context menu, Organize menu) with recent folders, search, multi-select checkboxes, and optional removal from the current folder.
- Name each window after its panes with collision numbering, add "打开新窗口" to the Dock menu, add the global "顺序应用到文件夹" sort option, restore drag-reordering under name and other non-manual sorts, add batch "名称" editing to the multi-select inspector, and blur text inputs when clicking blank grid space.

### Preview, touch and web

- Render full-size JPEG previews for HEIC/HEIF files on macOS via `sips` (preserving Display P3 and EXIF orientation in a 1 GB LRU cache) instead of Eagle's small thumbnail.
- Add "显示 › 触控尺寸" (`自动` / `始终` / `关闭`) and touch target sizing across controls for touch Macs, tablets, and phones.
- Add long-press touch dragging for items and folder cards with tuned hold/menu timing, independent-selection synced dual-pane touch swipes, pointer-down dismissal outside context menus, and touch toggle state fixes.
- Bind the built-in web server dual-stack for IPv4 and global IPv6 addresses, and fix iPhone home-screen status-bar and drawer bottom spacing.

## 1.8.4 - 2026-10-20

A full review against Eagle 4.0 and the fixes and parity work that came out of it.

### Menus, shortcuts and undo

- The menu bar follows Eagle 4.0's menus (应用、资源库、文件、编辑、查找、整理、显示、窗口、帮助) and wording. Existing MultiView shortcuts are unchanged; Eagle's ⌘ shortcuts that MultiView did not use were added (⌘N, ⌘E, ⌘L, ⌘T, ⌘⌥F, ⌘⇧F, ⌘⌥R, ⌘⌥4–7 and more). "Web 访问…" moved to the app menu.
- Menu shortcuts are ignored while typing in a field, as in Eagle; Copy and Select All work on the text in a field and on items otherwise. Menu commands wait while a dialog is open.
- Undo works like Eagle's: the notice for the latest undoable action carries "撤销", and the link or ⌘Z undoes it until about 5 seconds after the notice goes. It covers deleting items, removing from or adding/moving to folders, renaming folders and smart folders, batch rename, deleting folders, smart folders and annotations, and clearing tags. In a text field ⌘Z undoes typing.
- ⌘A selects the whole view, past the 3,000 items loaded on screen; Shift-click and Shift-arrows extend from the last click; Enter and Space activate a focused button; Esc closes popovers.

### Folders

- Delete folders from the sidebar or a folder card (menu or ⌘⌫) through Eagle's own delete, with Eagle's "also delete contents" choice.
- Select several folders in the sidebar (⌘-click, Shift-click) to view their items together, or to move, colour, rename or delete them at once.
- Import local folders with their structure: drop folders on the sidebar's blank area or use 文件 › 导入本地文件夹…. Folders dropped on an existing folder import only their files, as in Eagle.
- A folder's "Eagle 顺序" now follows the sort set for it in Eagle, and dragging items writes only the moved items into Eagle's manual order.
- Filing items into a folder, or importing into it, adds the folder's auto tags.
- Set a folder's colour from its menu; colour dots read Eagle's colour field. The inspector shows the open folder (name, description, size) when nothing is selected.
- Eagle's 显示 switches for card name, details and annotation count, and "show subfolder content".
- Copying a folder asks first, is in the folder menu, keeps tagged copies in place and in colour, and carries the sorts MultiView remembers. The move-folder dialog no longer offers the current parent.

### Inspector, tags and filters

- The inspector follows Eagle: a folders block, five-star rating, Eagle's field order and date fields, one multi-select layout (batch annotation and link, common folders, total size), foldable and reorderable blocks, an 导出 button, and the next item selected when the current one leaves the view.
- Comments and tag colours are asked in the app (the old `prompt()` did nothing on the desktop); tag colours come from Eagle's palette.
- The tag manager is rebuilt after Eagle's: groups with colours and descriptions, initial-letter sections, a context menu, drag into groups, batch rename (⌘R), a list layout, and new tags showing up at once. Group order is kept in MultiView only (Eagle's API cannot reorder groups).
- New 整理 › 清除标签 and batch rename for items.
- The filter panel has Eagle's conditions: folders, modified date, duration, annotation and link (with or without), shape, rating, size, any/all/same and exclude, date presets. Search and filters clear on navigation unless locked, as in Eagle.
- Saving a search as a smart folder keeps the folder's subtree; "new smart folder" with nothing filtered opens the filter panel.

### Preview, layout and import

- Touch: tap the left or right third of the preview to page (the ‹ › buttons are gone), or drag to slide the next picture in, photo-album style. ⌘C copies the previewed item.
- 瀑布流 fills row by row into the shortest column; the list layout has a column header that sorts and chooses columns.
- Menus, popovers, the tag manager and dialogs stay usable in small windows and narrow panes; Eagle's wording, colours and hit areas across the app.
- Pictures and links dragged from a browser import, including inline `data:` images. Finder drops after an interrupted drag no longer turn into moves; each pane shows its own drop target.

### Web and Android

- Web: rebinding hosts and cross-site writes are refused; library media is served with `nosniff`; clients resync after a host restart or a back/forward-cache restore; long uploads stay alive with progress; downloads can resume; a duplicate upload is asked about on the device that sent it; PDFs open in Eagle's own viewer; the Web 访问 window explains that plain HTTP is not encrypted.
- Android: Back with an unsaved edit asks after the step instead of timing out; Back on the connection or failure screen leaves the app; only the app's own pages get the shell bridge; an update waiting for the install permission survives a restart; a renderer reclaimed by the system reloads; the connection screen scrolls; theme, font and display changes no longer reload the page; the WebView pauses in the background; a hint appears when a LAN address fails on mobile data. Release APKs are signed with the same key as before and are no longer debuggable.

### Reliability and security

- Windows close and the app quits even with a dead renderer or a pending save; reloading a window with unsaved edits asks first.
- Main windows stay on the app page, IPC senders are checked, page permission requests other than full screen and clipboard writes are refused, and Electron fuses disable `ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS` and `--inspect` and enforce the asar integrity check.
- Generation metadata is read in worker threads with size and time limits (PNG text chunks only, ImageMagick fed on stdin); the duplicate index and thumbnails refresh only what changed; large trash scans finish.
- TXT drafts are saved on a throttle with a bounded store; local order and pin records of deleted items are trimmed; the test suite no longer shows Electron in the Dock.

## 1.8.3 - 2026-10-13

### Android app

- The library menu (tap the library name at the top of the sidebar) now has "检查更新…" and "更换主机…", so updates and switching hosts no longer need the connection screen, which the app normally skips. Changing hosts asks first and says whether the current login is kept.

## 1.8.2 - 2026-10-12

### Software updates

- Mac: "Eagle MultiView → Check for Updates…" plus a once-a-day background check against the latest GitHub release. A new version shows its release notes with Download and Install / Remind Me Later / Skip This Version. The DMG is downloaded in the app with progress and cancel, checked against the release's `SHA256SUMS.txt`, its app bundle is verified (identity, version, code signature), and the app is replaced in place and relaunched — or installed silently on the next quit with "Later". Unsaved TXT prompts still run before quitting. Builds that cannot replace themselves (development runs, an unwritable install location) link to the download page instead.
- Android: "Check for updates" on the connection screen plus a once-a-day background check. The APK is downloaded, checked against `SHA256SUMS.txt` and handed to the system installer; the first time, Android asks to allow installs from Eagle MultiView and the install continues on return.

### Android app and touch

- Touch selection works like a click: a tap selects (replacing the selection), a tap on the selected item opens the preview and a tap on a selected folder card enters it. Long-press adds an item to the selection, or opens the menu when nothing is selected or on a selected item. Tapping blank space clears the selection.
- Back clears a selection first on wide tablets too, instead of leaving the app.
- A short network loss no longer covers the page or reloads it afterwards: the page keeps its folder, preview and drafts and reconnects by itself.
- The app icon is now the desktop app's icon (adaptive on every launcher shape).
- The connection screen stays readable in system dark mode; Enter on a hardware keyboard connects once; the keyboard closes once connected; "Change host" restores the light screen; the login banner no longer says the login expired on a first connection.
- Videos can go full screen; Back leaves full screen.
- "New window" entries are hidden in the app, which has a single window (they replaced the page).
- No more grey tap flash; the selection strip steps aside for the preview and no longer covers the bottom of the long-press menu.
- A second long-press on a card no longer freezes the whole page (Android WebView started a touch drag that never ended).
- On touch screens the preview keeps only ‹ ›; swipe down, Back or Esc closes it and rating stays in the inspector.
- A stylus swipes through and closes the preview like a finger.
- Optional remembered host addresses (off by default): recent addresses are kept, can be pinned and named, switching between them keeps each login, and an unreachable address fails over to the next saved one.

### Desktop and web

- "Open file location" finds the item anywhere in the first 3,000 of the view and selects it, instead of giving up silently after a few pages; a deeper or missing item gets a message.
- Sidebar rows, counts, card names and inspector text match Eagle 4.0's sizes, weights and colours; folder counts follow Eagle (a collapsed folder counts its subtree, an expanded one only itself).
- A sort applied with "Include subfolders" now sticks to every subfolder, including ones created later, instead of being pushed out on large libraries; setting such a folder back to Eagle's order also resets its subfolders.

## 1.8.1 - 2026-10-08

### Android app

- First Android APK (phones and tablets, Android 8.0+). The app connects to the Mac's Web Access service like a browser tab, without a native toolbar over the page; the system bars follow the page colour. Changing host is offered on the connection-failure and login screens.
- System Back and edge gestures follow the web client's own order: close menus, dialogs and the preview, leave the phone selection bar, then go back through browsing history; only an empty history leaves the app.
- Hardware keyboards: the page receives every key. Where macOS uses ⌘, Android uses Ctrl (Ctrl+1–4 layouts, Ctrl+[ / ], Ctrl+Shift+L / I and the rest), and shortcut hints read Ctrl/Alt/Shift. Arrows and Tab never move focus to native controls.
- Esc works as on the desktop: it leaves a text field, closes a dialog or the preview and clears the selection; an Esc the page does not use goes back once. HyperOS, which turns a keyboard's Esc into Back before apps see it, is handled the same way.
- Importing opens the system file picker (multi-select, any file type, no storage permission). "Download to this device" saves single files and ZIP bundles to Downloads through the system download manager with a completion notification.
- Rotation, split screen, freeform windows and connecting a keyboard no longer reload the page. Large system font sizes no longer overlap folder-card titles and counts.
- Returning from the background or the file picker reconnects live sync at once instead of after a growing back-off.
- The APK is signed with a development (debug) key; a later formally signed build will need the debug build uninstalled first.

### Desktop and web

- Ctrl/⌘+Z undoes the last move to Trash (up to 20 batches per window), also from 编辑 → 撤销 and now in browsers and the Android app. Text fields keep their own text undo.
- Re-importing a file whose earlier copy is in Trash imports it as new, matching Eagle, instead of reporting a failed duplicate.
- Dropping items onto an item card in another pane moves (or with Option copies) them into that pane's folder; reordering within the same folder is unchanged.
- Clicking another pane takes focus away from a TXT editor in the first pane (which autosaves), so pasting there no longer types file paths into the text.
- Opening a synchronized preview collapses the selection to the previewed item and scrolls its pane to it.

### Earlier in 1.8.1

- Metadata Viewer now reads NovelAI generation information hidden in PNG and WebP alpha pixels, including global prompts, character prompts and generation parameters.
- Added Metadata Viewer keyboard zoom and a bottom-right height resize handle. Cmd/Ctrl +/- affects the viewer only after clicking inside it; elsewhere the existing thumbnail zoom remains unchanged.
- Removed TXT reload/save buttons while retaining autosave and the save shortcut. Folder navigation in one pane no longer closes another pane's TXT through preview synchronization.
- Added context-menu pane swapping: two panes swap directly; larger layouts swap the two most recently activated panes while preserving open editors and scroll positions.
- Duplicate imports from the clipboard and dropped directories now offer their choice in MultiView. Keeping both and creating copies resolve Eagle's confirmation for only the newly imported IDs.
- New folders move to the top in both Eagle and MultiView, including nested folders.
- Future pin, folder-cover and restore-default operations save through Eagle's native API execution path. Existing local settings are not bulk migrated.
- Drag ordering now synchronizes folder siblings and items within ordinary folders to Eagle. Virtual item views such as All Items retain local ordering.
- Copying a folder now reproduces the source exactly: folder name, item order, folder order, pins, cover, folder properties and item metadata (name, tags, annotation, URL, star, modification time, thumbnail flags) all match the original. Eagle permits same-named sibling folders, so a copy keeps the source name instead of being renamed to "Name (1)".
- A copied folder's thumbnail now matches its source. Eagle derives a folder's default cover from the copied items' order and keeps that thumbnail cache in its renderer instead of the folder API, so a copy used to show whichever image the import landed last; the copy re-derives its covers once every item carries the source metadata, and pins the source cover image when Eagle cannot derive it.
- Large folders copy in one pass. Imports aimed at the new folders skip Eagle's duplicate queue instead of waiting for a dialog that only appears after the whole batch, and an accepted but still invisible item is restored rather than reported as a failure.
- Dragging a folder onto another pane moves it into that pane's folder; holding Option copies the whole subtree there with Eagle's "keep both" behaviour.
- Added an Eagle-side "在 Eagle 打开 MultiView 当前文件夹" action to the MultiView TXT plugin, mirroring MultiView's existing "Eagle 路径" button in the opposite direction.

## 1.8.0 - 2026-09-07

This public release includes the intervening 1.7.0 changes below. The previous GitHub release was 1.6.0.

### Workspace and organization

- Added moving folders themselves, with destination checks and library-switch protection.
- Added direct local manual ordering of folders and items without rewriting Eagle's order.
- Added reveal-in-another-pane context menus for items, folders and the current path.
- Unified the twelve pane layout icons and added a refresh-all-panes toolbar action.
- Added thumbnail refresh and custom-thumbnail operations from files or the clipboard, with per-item results.
- Added selective ArtStation author-page imports with paging, duplicate handling and fixed import destinations.

### TXT and metadata

- Added the bundled official Eagle Plugin API background service for TXT replacement, without direct library writes as a fallback.
- Added persistent drafts, content-version checks, save recovery and protection against uncertain or late save results.
- Stabilized TXT status to “editing” and “saved”; detailed failure information remains available without repeatedly shifting the editor.
- Added independently copyable NovelAI character-positive captions alongside global prompts, including WebP EXIF metadata.

### Preview, Web and reliability

- Added Shift-S to toggle fullscreen preview synchronization, with a fading status notice; normal grid selection and scrolling stay independent.
- Fixed navigation/sort inheritance, stale asynchronous replies, draft preservation and tag-color synchronization across panes and windows.
- Improved browser clipboard fallback, upload/download result handling, session recovery and modal keyboard isolation.
- Hardened export/library-switch handling, ZIP names, import and duplicate flows, and Android host-address validation.

### Distribution and documentation

- Consolidated the reviewed changes into the formal macOS app and its bundled TXT plugin.
- Discontinued Windows desktop packaging; macOS Apple silicon is the desktop release target. Other devices can connect to the Mac through a browser.
- Rewrote the project introduction around desktop workspaces and local-network phone/tablet access, with fresh public-demo screenshots and source attribution.

See [the complete 1.8.0 release guide](docs/release-notes-v1.8.0.md) for upgrade instructions and limits.

## 1.7.0 - 2026-09-05

### Metadata

- Added WebP RIFF/EXIF parsing so embedded NovelAI generation metadata appears in the Metadata panel instead of being treated as absent.

### Navigation, sorting, and panes

- Consolidated the reviewed navigation, path-bar, preview, scroll-memory, sorting, and responsive layout changes into the formal app.
- Improved per-folder sort recall, including inherited sort state and direction handling.
- Restricted synchronized-pane behavior to the intended fullscreen preview flow and added mobile/touch regression coverage.
- Preserved macOS window-control clearance when the sidebar is hidden.

### Creation and drag behavior

- Preserved Eagle logical folder-name semantics without applying local filename restrictions.
- Added a macOS conversion fallback for WebP drag thumbnails so Finder drags keep a usable icon.

## 1.6.0 - 2026-08-19

### Web access and mobile support

- Added built-in local-network Web access with PWA support, allowing phones, tablets, and remote browsers to browse, search, and manage the Eagle library.
- Added address QR code generation, one-time or keyless access modes, browser-side file downloads, and direct file uploads.
- Optimized mobile touch interactions, including pull-to-refresh, pinch-to-resize thumbnails, swipe gestures between previews, long-press context menus, and a bottom selection strip.
- Added native Android client scaffold with resilient session recovery and system back gesture handling.

### Views, layouts, and pane synchronization

- Cmd/Ctrl +/- now resize only the middle-grid thumbnail size (matching Eagle's own shortcut) instead of zooming the whole window; the toolbar size slider stays in sync and Cmd/Ctrl+0 resets to the default.
- Added Waterfall and List view modes alongside adaptive grid, with per-pane view mode memory. List view displays tags, ratings, and added date columns.
- Added synchronized multi-pane mode (Sync Panes) for coordinated scrolling, page navigation, preview switching, and rating across panes.
- Updated split layout with vector split-view icons, double-click splitter proportion reset, and responsive pane headers.
- Added top path bar breadcrumb navigation and logical path resolution.

### Search, filters, and sorting

- Added dominant color filtering with client-side palette matching; Option-clicking an inspector palette swatch instantly filters by that color.
- Added advanced filter criteria for file size, resolution dimensions, and added date ranges.
- Added field-specific targeted search.
- Added Random shuffle sort alongside Date Added, Rating, and Extension sort options, with per-folder sort memory.

### Selection and organization

- Added rubber-band marquee selection on empty grid areas with modifier-key unions and edge auto-scrolling.
- Added Option-drag to move items into folders (removing them from the drag-source folder).
- Added inspector auto-saving on input pause or blur, Eagle-style tag suggestions popover, and color dots.
- Added 0-5 number keys for rapid rating (with grid star overlays) and F2 for quick renaming.
- Added multi-select shared tag removal and batch tag assignment.

### Preview and media

- Added Slideshow presentation mode with configurable interval and seamless wrap-around.
- Added preview background switching (checkerboard, black, white, none) and one-click grayscale view.
- Expanded preview support to camera RAW formats (CR2, CR3, NEF, ARW, DNG, ORF, RAF, RW2) and high-res PSD/TIFF/HEIC renderings.
- Fixed PDF preview plugin integration in Chromium.
- Aligned preview directional arrow navigation with the geometric layout of the source grid.

### Performance, system, and reliability

- Added library switcher in the sidebar to switch active Eagle libraries.
- Added grid virtualization using `content-visibility` for smoother rendering of large libraries.
- Added scroll position memory across parent views and back navigation.
- Added rolling error logging to disk (`userData/logs/error.log`).
- Added recursive folder import safeguards skipping hidden files and circular symlinks.

## 1.5.2 - 2026-07-25

### Multi-pane workspace

- Added single, two-pane, three-pane, and four-pane layouts inside each window.
- Kept folder, search, filter, selection, scroll, preview, and inspector state independent for every pane.
- Bound delayed imports, bulk writes, inspector saves, TXT saves, pin updates, and refreshes to the pane that started them.

### Creation, organization, and file actions

- Added Eagle-style creation flows for folders, TXT and other supported documents, and smart folders.
- Added export, duplicate creation, native file copying, Finder dragging, default-app opening, and file-manager reveal actions.
- Added duplicate detection for imports and safer partial-success handling for bulk folder, tag, rating, trash, restore, export, and duplicate operations.
- Matched Eagle's folder-removal versus trash behavior when an item belongs to more than one folder.

### Metadata and navigation

- Added local reading for common NovelAI, Stable Diffusion WebUI, ComfyUI, and InvokeAI generation metadata.
- Expanded folder navigation, smart-folder conversion, history, multi-pane refresh behavior, and keyboard shortcuts.
- Added `Option-N` for folders, `Option-Shift-N` for TXT documents, and `Command-Option-N` for new windows without intercepting `Command-N`.

### Drag, drop, and asynchronous reliability

- Reworked native and HTML5 drag lifecycles so folder drops release the pointer session before Eagle API writes begin.
- Preserved source window, source pane, source folder, and library identity across cross-window and cross-pane drops.
- Added bounded concurrency, per-item timeouts, partial-failure reporting, close blocking for high-risk writes, and stale-response protection.
- Prevented slow background refreshes or failed pane queries from repainting unrelated panes or disabling the whole application.

### Folder covers and interface

- Matched Eagle's folder-card proportions, stacked sheet spacing, and dark radial cover surface.
- Fixed portrait folder covers being scaled by width and vertically clipped into a landscape strip.
- Kept Eagle's single-cover behavior while centering portrait, square, and landscape covers at their original aspect ratio.

### Windows experimental build

- Added a Windows x64 NSIS build and Windows application icon.
- The unsigned Windows artifact is provided from the current source without Windows hardware/VM GUI validation and without a maintenance commitment.

### Validation

- Added regression coverage for pane isolation, drag/drop lifecycle, asynchronous operations, shortcuts, smart folders, duplicate handling, metadata reading, exporting, new-file creation, Trash scanning, folder covers, and Eagle API behavior.
- Passed JavaScript syntax checks and the full automated test suite.
- Verified the signed arm64 installed app with an isolated public test-library copy; Windows runtime behavior remains unverified.

## 1.5.1 - 2026-07-23

### Library navigation

- Added Eagle-style sidebar entries for Recent, Random, Trash, Quick Access, and Smart Folders.
- Added recent-folder loading through Eagle's API and random ordering through Eagle item queries.
- Added a read-only Trash listing backed by deleted-item metadata scanning; restore and trash actions still go through Eagle.
- Preserved nested folder trees, folder cards, direct-child browsing, path navigation, and `/` expand/collapse positioning.

### Context menu and organization

- Replaced the renderer's basic context menu with an Eagle-style custom menu, including icons, separators, shortcut hints, hover states, and submenus.
- Added multi-item add/move/remove folder operations, tag assignment, rating, pinning, trash, and restore actions.
- Kept native main-process IPC context actions as a compatibility path.
- Added intent-based set mutations so concurrent tag and folder edits merge against the latest Eagle state.

### Filters, tags, and inspector

- Rebuilt keyword, extension, rating, and tag filters as a compact Eagle-style popover.
- Added a local tag color manager. Colors are stored in MultiView's own user-data directory because Eagle's public API does not expose tag-color updates.
- Split the inspector into Preview, Basic Information, Notes and Source, and File Information sections.
- Added a file-format badge to the inspector preview.

### Thumbnails and preview

- Removed PNG, JPG, JPEG, WEBP, GIF, SVG, AVIF, BMP, HEIC, TIFF, and TIF badges from image thumbnails.
- Kept format badges for PSD, TXT, PDF, audio, video, and other non-image formats.
- Added image Fit, Actual Size, zoom-in/out, wheel zoom, drag-to-pan, and current-position controls.
- Fixed tall and high-resolution images being laid out at intrinsic size in Fit mode. Fit now constrains both axes and shows the entire image inside the viewport.
- Kept Actual Size and zoomed images pannable, including at 100% scale.

### Reliability and safety

- Added Eagle library-switch invalidation for item caches, visible-item watchers, and queued mutations.
- Added cross-window broadcasts and field-level conflict checks for edits.
- Kept TXT external-change detection, recovery backups, and atomic saving.
- Added a bounded Trash metadata scan with an explicit retry state so an unavailable library directory cannot leave the interface stuck on the previous view.
- Added tests for recent folders, random queries, trash filtering behavior, and library switching.

### Interface

- Updated the app to Eagle's neutral dark palette and reused selected local Eagle interface icons.
- Added the original Eagle MultiView double-window mascot icon.
- Improved narrow-window layout, toolbar density, card metadata, selection states, and status feedback.

### Validation

- Passed syntax checks for `main.js`, `preload.js`, and `src/renderer.js`.
- Passed all 32 automated tests.
- Verified the signed arm64 installed app with a 1,484-item public demo library.
- Verified multi-window launch, folder hierarchy, preview navigation, long-image Fit, Actual Size, drag-to-pan, filters, context menus, inspector, and close/selection restoration.

## 1.5.0 - 2026-07-22

- Introduced the original double-window app icon.
- Reworked the title bar, toolbar, sidebar, grid, inspector, status bar, and preview visual hierarchy.
- Added safer title-bar spacing for macOS window controls.

## Initial public baseline

- Added independent MultiView windows for a running Eagle library.
- Added direct-child folder browsing, search, filters, preview, import, editing, and cross-window synchronization.
- Added conflict-aware metadata writes and TXT recovery handling.
