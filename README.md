# Nibbler (Tauri)

This is [Nibbler](https://github.com/rooklift/nibbler), the real-time analysis GUI for [Leela Chess Zero](https://lczero.org/) (and other UCI engines), running on [Tauri](https://tauri.app/) instead of Electron.

Electron ships a whole copy of Chromium and Node with every app. Tauri uses the webview the operating system already has (WebView2 on Windows, WKWebView on the Mac, WebKitGTK on Linux) plus a small native program, which has the entire GUI embedded in it:

| | Electron Nibbler 2.5.8 | This |
|---|---|---|
| Windows | 67.3 MB (zip) | 4.0 MB (`nibbler.exe`, which is all you need), or a 1.6 MB installer |
| Linux | 70.9 MB (zip) | 5.8 MB (`nibbler`), or a 2.7 MB `.deb` / `.rpm` |
| Mac | (no official build) | 4.6 MB (`.dmg`, universal) |

It is the same Nibbler: the chess and GUI code in `files/src` is the Electron version's code (2.5.9, upstream commit `772a023`) with a small number of marked changes. It uses the same `config.json`, `engines.json` and `scripts` folder, in the same place, so it can be used alongside or instead of the Electron version.

## Status

| | |
|---|---|
| Linux | Built and tested (Ubuntu 24.04, WebKitGTK 2.52): engine analysis, PGN / FEN loading, saving, clipboard, menus and their check marks, keyboard shortcuts, dialogs, logging, scripts, custom pieces and boards, window size, HiDPI, quitting. |
| Windows | Builds in CI; **not yet run by anyone**. WebView2 is Chromium, as Electron is, so the JS side should behave as it always did. |
| Mac | Builds in CI; **not yet run by anyone**. The build is only ad-hoc signed, so Gatekeeper will object to a downloaded copy until told otherwise. |

Things that could not be tested at all so far: the online API lookups (ChessDB / Lichess), and dragging a file onto the window.

## Building

You need [Rust](https://rustup.rs/), [Node](https://nodejs.org/) (only for Tauri's build tool), and the [system libraries Tauri wants](https://tauri.app/start/prerequisites/) - on Windows that's just the MSVC build tools, since WebView2 comes with Windows 10 / 11.

```bash
npm install
```

```bash
npm run tauri build
```

The results are in `src-tauri/target/release`: the bare executable (`nibbler` or `nibbler.exe`, which is all you need to run it) and, in the `bundle` folder, installers / packages for the platform you built on.

To run from source while working on it:

```bash
npm run tauri dev
```

There is no JS build step and there are no JS dependencies; `files/src` is served as-is.

The GitHub workflow in `.github/workflows/build.yml` builds for all three platforms and attaches the results to the workflow run. (It doesn't make an AppImage for Linux, because an AppImage has to contain WebKitGTK itself and so comes to about 80 MB.)

On Linux, if the window is blank or garbled, that's usually WebKitGTK disagreeing with the graphics driver; try running with the environment variable `WEBKIT_DISABLE_DMABUF_RENDERER=1`, or turn on "Disable hardware acceleration for GUI" in the Dev menu.

## How it works

Nibbler's code expects Node (`require`, `fs`, `path`, `child_process`...) and Electron (`ipcRenderer`, `ipcMain`, `Menu`, `dialog`...). A webview has neither. Rather than rewrite Nibbler, this port supplies lookalikes of just the parts Nibbler uses:

* `files/src/tauri/shim.js` is loaded before everything else. It defines `require()` and the fake Node / Electron modules. When they need something a webview can't do, they call the native side.
* `src-tauri/src/main.rs` is the native side: it runs the engine process and pipes its stdin / stdout, reads and writes files, builds the native menu, shows dialogs, and manages the window. It knows nothing about chess.
* Electron Nibbler has two processes, main (`main.js`) and renderer. Here both run in the one webview: `main.js` and each file in `modules/` is wrapped in a function so it keeps its own scope, as it would have in Node. "IPC" between the two is a deferred function call.
* The menu is still defined by the big template in `main.js`. The shim sends a description of it to the native side, which builds a real native menu, and reports clicks back by id.

### Changes to Nibbler's own code

Everything is marked with a comment containing `Tauri:`. In summary:

* Each file in `modules/`, and `main.js`, gained a wrapper line at the top and bottom.
* A webview can't do synchronous file access or synchronous dialogs, so:
	* `main.js` awaits its open / save dialogs (11 places).
	* In `95_hub.js`, the methods that checked whether a file exists or how big it is before using it are now `async`: `engine_start`, `switch_engine`, `restart_engine`, `reload_engineconfig`, `open`, `load_polyglot_book`, `load_pgn_book`, `change_piece_set`, `change_background`, `run_script`.
	* `FileExceedsGigabyte()` in `20_utils.js` is async, and there's a new `FileExists()`.
	* `modules/images.js` was rewritten: custom pieces and boards are read from disk and turned into blob URLs. A custom piece set is only used once all 12 images have loaded; if one can't be read or isn't a valid image, the set in use stays. (In the Electron version, such a file in the configured set stops Nibbler from starting.)
* Anything that waits can be overtaken, or can fail later than it used to. So, in `95_hub.js` and `90_engine.js`:
	* The methods that load a PGN, a book or a piece set, or reload `engines.json`, take a request id at the start (`new_request()`), and give up if a newer request of the same sort has begun by the time their file arrives (`request_is_stale()`). Unloading the book, or loading a PGN from the clipboard, counts as a newer request. (Board backgrounds get the same treatment inside `images.board_url()`.)
	* `engine_start` waits to hear that the new engine process really started (`wait_for_spawn()`) before shutting down the old engine, and keeps the old one if it didn't. It takes a request id too, so if two launches overlap, the one asked for last is the one that ends up running. It can return `null` as well as `true` / `false`, meaning "failed, but there's nothing the caller need tell the user".
	* Starting a new game, loading a FEN, or picking a game from the PGN chooser cancels any PGN file that is still being opened (`cancel_pgn_loading()`), so it can't turn up late and replace the new game. This one goes slightly beyond the Electron version, which has the same race while a file is being read.
	* `save_engineconfig` does nothing while a reload of `engines.json` is waiting for the file, since what's on disk is what the user wants. And if an engine is being launched when the reload gets its file, the reload waits for that to finish before restarting the engine.
	* There's a new `hub.echo()`, which just sends back what it was given. Before quitting, the shim uses it to find out when the renderer has acted on everything in its input queue, so that a save still sitting in that queue isn't missed.
	* `run_script` won't send a script to an engine other than the one that was running when the script was chosen.
	* A failed write to the engine arrives as an `error` event on its stdin, and is reported like a failed `send()`.
* `nibbler.html` loads the shim, the modules and `main.js` with script tags, and turns off spellcheck for the FEN box. The Content-Security-Policy moved to `src-tauri/tauri.conf.json`.
* `nibbler.css` has `-webkit-user-select` alongside `user-select`, which WebKit needs.
* `99_start.js` also shows the "uncaught exception" alert for unhandled promise rejections, since that's what an exception in an async method is.
* The About box says Tauri.

The async changes are written with Node's real `fs.promises` API and Electron's real promise-returning dialogs, so they aren't Tauri-specific as such.

The Electron-only files (`package.json`, the `scripts` folder with the Electron builder and installers) were removed.

### Keeping up with upstream

The first commit in this repo is the upstream source (at upstream's `772a023`), unmodified, so `git diff ede0bd1 -- files/src` shows exactly what was changed. One later upstream commit has been copied over since: `34fc909`, which handles the engine exiting unexpectedly. Upstream changes to the renderer can generally be copied straight over. Things to watch for in new upstream code:

* A new use of a Node or Electron API that the shim doesn't have yet. It needs adding to the shim (and possibly a new command in `main.rs`).
* New synchronous file access (`fs.existsSync`, `fs.readFileSync`, `fs.statSync`...) on anything other than the config files. The shim logs a message or throws, naming the function; the fix is to use `fs.promises`.
* A new module in `modules/` needs the wrapper lines, and a script tag in `nibbler.html`.

## Differences from the Electron version

* **Keyboard shortcuts** on Windows and Linux are handled by the shim rather than by the menu system, because native menus don't reliably see keypresses that happen inside a webview. The effect should be the same, including that keys do their normal job when you're typing in the FEN box. On Linux the shortcut is shown in brackets after the menu item's name. On the Mac, shortcuts are native, except for the arrow keys, Home and End, which are handled by the shim for the sake of the FEN box.
* **Engines are killed when Nibbler exits**, if they haven't gone within a second or so of being sent `quit`.
* **Quitting waits for files to be written.** A PGN or config save that's still in progress when you quit is allowed to finish (up to a limit of a minute, in case of a dead network drive), rather than being cut off. And if a game turns out not to have saved, Nibbler shows the error and doesn't quit, so you can save it somewhere else.
* **A failed engine launch leaves the previous engine running**, where Electron Nibbler would be left with no working engine.
* **"Disable hardware acceleration"** works on Windows and Linux, but can't be done on the Mac.
* **"Use unique logfile each time"** always uses the suffix `a`, since it can't check synchronously which names are taken. Two logs started in the same second would collide.
* **"Fire GC"** and the periodic forced garbage collection don't exist (there's no API for it in a webview), and "Log RAM state to console" reports the JS heap on Windows and nothing elsewhere.
* The **developer tools** are the webview's own (e.g. WebKit's inspector on Mac and Linux).
* File dialogs and alerts are whatever the platform's toolkit provides, so they look a little different.
* On Mac and Linux the browser engine is WebKit, not Chromium. Everything that was tested rendered correctly, but Nibbler was only ever written with Chromium in mind, so small rendering differences are possible.

## Testing

`npm test` runs the suite in `tests/`. It loads the real `nibbler.html` and all of Nibbler's JS into [jsdom](https://github.com/jsdom/jsdom), with a fake native side (`tests/fake_backend.js`) that includes a fake UCI engine and an in-memory filesystem. The fake can be told to hold up or fail any native call, which is the point: most of the ways a port like this goes wrong involve a file or process operation that finishes later than Electron's did, or in a different order, or not at all. `tests/harness.js` can pretend to be Windows, Mac or Linux. Neither the Rust code nor a real webview is involved, so the tests need only Node.

`cargo test` (in `src-tauri`) runs a few unit tests of the native side.

Debug builds have two aids. The JS console is mirrored to the terminal. And if the environment variable `NIBBLER_TEST_SCRIPT` names a JS file, it is run in the page once Nibbler has started; inside it, `nibbler_debug.menu_click("Analysis", "Go")` and the like will "click" menu items.

## Thanks

All of the credit for Nibbler itself belongs to its author and contributors - see the [original repo](https://github.com/rooklift/nibbler). The pieces are from [Lichess](https://lichess.org/). Icon design by [ciriousjoker](https://github.com/ciriousjoker) based on [this](https://www.svgrepo.com/svg/155301/chess).

Licensed under the GPL v3, like Nibbler.
