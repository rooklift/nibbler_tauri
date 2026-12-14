"use strict";

// The ordinary business of the shim: starting up, the menu, keyboard shortcuts, files, quitting.

const test = require("node:test");
const assert = require("node:assert/strict");
const node_path = require("node:path");
const { start, sleep, until, PLATFORMS } = require("./harness");

async function with_app(options, fn) {
	let app = await start(options);
	try {
		await fn(app);
	} finally {
		app.close();
	}
}

for (let platform of ["linux", "win32", "darwin"]) {

	test(`${platform}: starts up, finds its files, and launches the engine`, async () => {

		await with_app({platform, scale_factor: 1.5}, async (app) => {

			let p = app.paths;

			assert.equal(app.eval("config_io.filepath"), p.user_data + p.sep + "config.json");
			assert.equal(app.eval("engineconfig_io.filepath"), p.user_data + p.sep + "engines.json");
			assert.equal(app.eval("custom_uci.script_dir_path"), p.user_data + p.sep + "scripts");
			assert.equal(app.config.path, p.engine);

			let engine = app.backend.engine();
			assert.equal(engine.path, p.engine);
			assert.equal(engine.cwd, p.engine.slice(0, p.engine.lastIndexOf(p.sep)));
			assert.deepEqual(engine.args, ["--show-hidden"]);						// Since the name includes "lc0"
			assert.ok(engine.received.includes("uci"));
			assert.equal(app.hub.engine.leelaish, true);

			// The window is zoomed to undo the display scaling, as in the Electron version...

			let zoom_call = app.backend.calls_of("window_set_zoom")[0];
			assert.ok(Math.abs(zoom_call.args.zoom - 1 / 1.5) < 0.0001);
			assert.deepEqual(app.backend.calls_of("window_set_content_size")[0].args, {width: 1280, height: 835});

			// First run things...

			assert.ok(app.backend.files.has(p.user_data + p.sep + "engines.json"));
			assert.ok(app.backend.files.has(p.user_data + p.sep + "scripts" + p.sep + "example.txt"));

			assert.deepEqual(app.backend.alerts, []);
			assert.deepEqual(app.problems(), []);
		});
	});
}

test("the menu is sent to the native side, with shortcut hints in the right style for the platform", async () => {

	let labels = {};

	for (let platform of ["linux", "win32", "darwin"]) {
		await with_app({platform}, async (app) => {
			let items = app.backend.menu_items();
			assert.ok(items.length > 400);
			assert.deepEqual(app.backend.menu.map(o => o.label), ["File", "Tree", "Analysis", "Display", "Sizes", "Engine", "Play", "Dev", "Language"]);
			labels[platform] = {
				new_game: app.menu_item("File", "New game"),
				forward: app.menu_item("Tree", "Forward"),
				cut: app.menu_item("File", "Cut"),
				native_count: items.filter(o => o.accelerator).length,
			};
		});
	}

	// Windows and Linux: we handle every shortcut ourselves, so the native side gets none, only a hint in the label.

	assert.equal(labels.win32.new_game.label, "New game\tCtrl+N");
	assert.equal(labels.win32.forward.label, "Forward\tRight");
	assert.equal(labels.win32.native_count, 0);

	assert.equal(labels.linux.new_game.label, "New game    (Ctrl+N)");
	assert.equal(labels.linux.native_count, 0);

	// Mac: shortcuts are native, except the keys a text box needs.

	assert.equal(labels.darwin.new_game.label, "New game");
	assert.equal(labels.darwin.new_game.accelerator, "CommandOrControl+N");
	assert.equal(labels.darwin.forward.label, "Forward    (Right)");
	assert.equal(labels.darwin.forward.accelerator, null);
	assert.ok(labels.darwin.native_count > 30);

	// Cut / Copy / Paste are left to the native side everywhere.

	for (let platform of ["linux", "win32", "darwin"]) {
		assert.equal(labels[platform].cut.role, "cut");
	}
});

test("menu check marks follow the config, and clicks toggle them", async () => {

	await with_app({config: {show_cp: true, board_size: 480}}, async (app) => {

		assert.equal(app.menu_item("Display", "Infobox stats", "Centipawns").checked, true);
		assert.equal(app.menu_item("Engine", "Choose engine...").checked, true);
		assert.equal(app.menu_item("Sizes", "Board", "480").checked, true);
		assert.equal(app.menu_item("Sizes", "Board", "640").checked, false);

		app.menu_click("Display", "Infobox stats", "Centipawns");
		await until(() => app.config.show_cp === false, 3000, "the toggle");
		assert.equal(app.menu_item("Display", "Infobox stats", "Centipawns").checked, false);

		// A group that behaves like radio buttons...

		app.menu_click("Sizes", "Board", "640");
		await until(() => app.config.board_size === 640, 3000, "the board size to change");
		await until(() => app.menu_item("Sizes", "Board", "640").checked && !app.menu_item("Sizes", "Board", "480").checked, 3000, "the check marks to follow");

		assert.deepEqual(app.problems(), []);
	});
});

test("keyboard shortcuts work, but leave the FEN box alone", async () => {

	await with_app({}, async (app) => {

		// Ctrl+O --> open dialog --> the PGN loads.

		app.backend.dialog_results.open = [app.paths.pgn];
		let event = app.key({key: "o", code: "KeyO", ctrlKey: true});
		assert.equal(event.defaultPrevented, true);

		await until(() => app.backend.title === "Nibbler: Alpha - Beta", 3000, "the PGN to load");
		assert.equal(app.config.pgn_dialog_folder, "/games");

		// Arrow keys step through the game...

		// (One at a time, because Nibbler deliberately drops such keys if it hasn't dealt with the last one.)

		app.key({key: "ArrowRight", code: "ArrowRight"});
		await until(() => app.hub.tree.node.move === "e2e4", 3000, "a step forward");
		app.key({key: "ArrowRight", code: "ArrowRight"});
		await until(() => app.hub.tree.node.move === "e7e5", 3000, "another step forward");

		app.key({key: "End", code: "End"});
		await until(() => app.hub.tree.node.move === "b8c6", 3000, "going to the end");

		// ...unless the user is typing in the FEN box, in which case the box gets them.

		let fenbox = app.window.document.getElementById("fenbox");
		fenbox.focus();

		for (let init of [{key: "ArrowLeft"}, {key: "Home"}, {key: "Backspace", ctrlKey: true}, {key: "c", ctrlKey: true}, {key: "x"}]) {
			assert.equal(app.key(init).defaultPrevented, false, `${JSON.stringify(init)} should be left to the FEN box`);
		}
		await sleep(100);
		assert.equal(app.hub.tree.node.move, "b8c6");

		// But things that mean nothing to a text box still work from there.

		assert.equal(app.key({key: "F2"}).defaultPrevented, true);
		fenbox.blur();

		// With a layout that produces non-Latin characters, we go by the physical key.

		app.key({key: "\u0442", code: "KeyN", ctrlKey: true});						// Cyrillic letter on the N key
		await until(() => app.hub.tree.root.children.length === 0, 3000, "a new game");

		assert.deepEqual(app.problems(), []);
	});
});

test("on the Mac, native shortcuts aren't also handled by us", async () => {

	await with_app({platform: "darwin"}, async (app) => {

		// Cmd+N belongs to the native menu, which would tell us via a menu click. So we ignore the key itself.

		assert.equal(app.key({key: "n", code: "KeyN", metaKey: true}).defaultPrevented, false);

		// But arrows are ours.

		app.hub.move("e2e4");
		assert.equal(app.key({key: "ArrowLeft", code: "ArrowLeft"}).defaultPrevented, true);
		await until(() => app.hub.tree.node.move === undefined || app.hub.tree.node === app.hub.tree.root, 3000, "a step back");

		assert.deepEqual(app.problems(), []);
	});
});

test("a game can be saved via the menu, and comes back identical via the clipboard", async () => {

	await with_app({config: {save_enabled: true}}, async (app) => {

		for (let move of ["e2e4", "c7c5", "g1f3"]) {
			app.hub.move(move);
		}

		app.backend.dialog_results.save = "/games/out.pgn";
		app.menu_click("File", "Save this game...");
		await until(() => app.backend.files.has("/games/out.pgn"), 3000, "the save");
		assert.match(app.backend.files.get("/games/out.pgn"), /1\. e4 c5 2\. Nf3 \*/);

		app.menu_click("File", "Write PGN to clipboard");
		await until(() => app.backend.clipboard.includes("1. e4 c5"), 3000, "the clipboard to be written");

		app.menu_click("File", "New game");
		await until(() => app.hub.tree.root.children.length === 0, 3000, "a new game");

		app.menu_click("File", "Load FEN / PGN from clipboard");
		await until(() => app.hub.tree.root.children.length === 1 && app.hub.tree.root.children[0].move === "e2e4", 3000, "the game to come back");

		assert.deepEqual(app.backend.alerts, []);
		assert.deepEqual(app.problems(), []);
	});
});

test("saving is refused until enabled, and a failed save is reported", async () => {

	await with_app({}, async (app) => {

		app.backend.dialog_results.save = "/games/out.pgn";
		app.menu_click("File", "Save this game...");
		await until(() => app.backend.alerts.some(s => s.includes("Save is disabled")), 3000, "the warning");
		assert.equal(app.backend.files.has("/games/out.pgn"), false);

		app.menu_click("Dev", "Permanently enable save");
		await until(() => app.config.save_enabled === true, 3000, "save to be enabled");

		app.backend.fail("fs_write_text", "Access is denied. (os error 5)", a => a.path === "/games/out.pgn");
		app.menu_click("File", "Save this game...");
		await until(() => app.backend.alerts.some(s => s.includes("Access is denied")), 3000, "the failure to be reported");

		assert.deepEqual(app.problems(), []);
	});
});

test("a dropped file is opened", async () => {
	await with_app({}, async (app) => {
		app.backend.emit("tauri://drag-drop", {paths: [app.paths.pgn], position: {x: 10, y: 10}});
		await until(() => app.backend.title === "Nibbler: Alpha - Beta", 3000, "the PGN to load");
		assert.deepEqual(app.problems(), []);
	});
});

test("analysis reaches the engine and its output reaches the screen", async () => {

	await with_app({}, async (app) => {

		let engine = app.backend.engine();
		app.hub.set_behaviour("analysis_free");

		await until(() => engine.received.some(s => s.startsWith("go")), 3000, "a search to start");
		assert.ok(engine.received.some(s => s.startsWith("position fen")));
		await until(() => app.window.document.getElementById("infobox").textContent.includes("e4"), 3000, "the engine's move to be shown");

		app.hub.set_behaviour("halt");
		await until(() => engine.received.includes("stop"), 3000, "the search to be stopped");

		// Output can arrive split up in any old way; only whole lines should be acted on.

		app.eval("hub.engine.ever_received_readyok = false; hub.engine.ever_received_uciok = false;");

		app.backend.to_channel(engine.channel, {type: "stdout", data: "read"});
		app.backend.to_channel(engine.channel, {type: "stdout", data: "yok\r\nuciok"});
		await until(() => app.hub.engine.ever_received_readyok, 3000, "the split line to be put back together");
		await sleep(50);
		assert.equal(app.hub.engine.ever_received_uciok, false, "an unfinished line shouldn't be acted on");

		app.backend.to_channel(engine.channel, {type: "stdout", data: "\n"});
		await until(() => app.hub.engine.ever_received_uciok, 3000, "the line to be finished");

		assert.deepEqual(app.problems(), []);
	});
});

test("quitting tells the engine, saves both config files, and only then exits", async () => {

	await with_app({config: {board_size: 480}}, async (app) => {

		let engine = app.backend.engine();
		let config_path = app.paths.user_data + "/config.json";

		app.config.board_size = 560;
		app.request_close();
		await until(() => app.backend.exited, 5000, "exit");

		assert.ok(engine.received.includes("quit"));
		assert.equal(JSON.parse(app.backend.files.get(config_path)).board_size, 560);

		let calls = app.backend.calls.map(c => c.cmd);
		assert.ok(calls.lastIndexOf("fs_write_text") < calls.indexOf("app_exit"), "writes should come before exit");
		assert.equal(app.backend.calls_of("app_exit").length, 1);
		assert.deepEqual(app.problems(), []);
	});
});

test("the quit menu item and a second close request don't cause a second exit", async () => {
	await with_app({}, async (app) => {
		app.menu_click("File", "Quit");
		app.request_close();
		await until(() => app.backend.exited, 5000, "exit");
		await sleep(200);
		assert.equal(app.backend.calls_of("app_exit").length, 1);
	});
});

test("with no engine configured, nothing is launched and the user is told what to do", async () => {
	await with_app({config: {path: null}, wait_for_engine: false}, async (app) => {
		await until(() => app.window.document.getElementById("infobox").textContent.includes("Engine not found"), 3000, "the hint");
		assert.equal(app.backend.engines.length, 0);
		assert.equal(app.menu_item("Engine", "Choose engine...").checked, false);
		assert.deepEqual(app.problems(), []);
	});
});

// ------------------------------------------------------------------------------------------------
// The shim's version of Node's path module, against the real thing.

for (let [platform, real] of [["win32", node_path.win32], ["linux", node_path.posix]]) {

	test(`${platform}: the path module agrees with Node's`, async () => {

		await with_app({platform}, async (app) => {

			let path = app.window.require("path");

			let samples = platform === "win32" ? [
				"C:\\Users\\Bob\\AppData\\Roaming\\Nibbler", "C:\\lc0\\lc0.exe", "C:\\lc0\\", "C:\\", "C:foo", "D:/chess/engines/sf 16/stockfish.exe",
				"\\\\server\\share\\dir\\file.pgn", "\\\\server\\share\\file.pgn", "relative\\file.txt", "file.txt", ".", "",
				"C:\\a\\b\\..\\c\\.\\d.bin", "C:\\dir.with.dots\\file", "C:\\dir\\.hidden", "C:\\dir\\file.tar.gz", "\\foo\\bar",
				"C:\\Program Files (x86)\\Lc0\\lc0.exe", "C:\\\u00fcn\u00ef\\c\u00f6d\u00e9\\engine.exe",
			] : [
				"/home/bob/.config/Nibbler", "/usr/games/stockfish", "/usr/games/", "/", "relative/file.txt", "file.txt", ".", "",
				"/a/b/../c/./d.bin", "/dir.with.dots/file", "/dir/.hidden", "/dir/file.tar.gz", "/tmp/eng dir \u00e9/stock fish", "../x/y", "a/../../b",
			];

			assert.equal(path.sep, real.sep);
			assert.equal(path.delimiter, real.delimiter);

			for (let p of samples) {
				assert.equal(path.dirname(p), real.dirname(p), `dirname(${JSON.stringify(p)})`);
				assert.equal(path.basename(p), real.basename(p), `basename(${JSON.stringify(p)})`);
				assert.equal(path.extname(p), real.extname(p), `extname(${JSON.stringify(p)})`);
				assert.equal(path.basename(p, path.extname(p)), real.basename(p, real.extname(p)), `basename(${JSON.stringify(p)}, ext)`);
				for (let leaf of ["config.json", "scripts", "K.svg"]) {
					assert.equal(path.join(p, leaf), real.join(p, leaf), `join(${JSON.stringify(p)}, ${JSON.stringify(leaf)})`);
				}
			}

			assert.equal(path.join(".", "pieces"), real.join(".", "pieces"));
			assert.ok(PLATFORMS[platform]);
		});
	});
}
