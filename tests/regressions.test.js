"use strict";

// What happens when the native side is slow, or fails. In the Electron version most of these
// operations were synchronous, so there was no "meanwhile" for anything to go wrong in.

const test = require("node:test");
const assert = require("node:assert/strict");
const { start, sleep, until } = require("./harness");

async function with_app(options, fn) {
	let app = await start(options);
	try {
		await fn(app);
	} finally {
		app.close();
	}
}

function wrote_to(app, filepath) {
	return app.backend.calls.some(c => (c.cmd === "fs_write_text" || c.cmd === "fs_write_bytes") && c.args.path === filepath);
}

// ------------------------------------------------------------------------------------------------
// Config files that can't be read must never be overwritten.

test("an unreadable config.json at startup is reported, and not overwritten on quit", async () => {

	let original = JSON.stringify({path: "/engines/lc0", board_size: 480, save_enabled: true});

	await with_app({
		wait_for_engine: false,
		startup_files: {"config.json": {error: "Access is denied. (os error 5)"}},
		prepare: (backend, paths) => {
			backend.files.set(paths.user_data + "/config.json", original);
		},
	}, async (app) => {

		let config_path = app.paths.user_data + "/config.json";

		await until(() => app.window.document.getElementById("infobox").textContent.includes("While loading config.json"), 3000, "the error to be shown");
		assert.match(app.window.document.getElementById("infobox").textContent, /Access is denied/);

		app.request_close();
		await until(() => app.backend.exited, 5000, "exit");

		assert.equal(app.backend.files.get(config_path), original);
		assert.equal(wrote_to(app, config_path), false);
		assert.deepEqual(app.problems(), []);
	});
});

test("a missing config.json at startup is simply created", async () => {
	await with_app({config: null, wait_for_engine: false}, async (app) => {
		let config_path = app.paths.user_data + "/config.json";
		await until(() => app.backend.files.has(config_path), 3000, "config.json to be created");
		assert.equal(JSON.parse(app.backend.files.get(config_path)).language, "English");
		assert.deepEqual(app.problems(), []);
	});
});

test("if reloading engines.json fails, the file is not overwritten on quit", async () => {

	await with_app({}, async (app) => {

		let engines_path = app.paths.user_data + "/engines.json";
		let original = JSON.stringify({[app.paths.engine]: {args: [], options: {Hash: 512}, search_nodes: null, search_nodes_special: 10000, limit_by_time: false}});

		app.backend.files.set(engines_path, original);
		app.backend.fail("fs_read", "The process cannot access the file because it is being used by another process. (os error 32)", a => a.path === engines_path);

		app.menu_click("Dev", "Reload engines.json (and restart engine)");

		await until(() => app.backend.alerts.some(s => s.includes("being used by another process")), 3000, "an alert about the failure");

		app.request_close();
		await until(() => app.backend.exited, 5000, "exit");

		assert.equal(app.backend.files.get(engines_path), original);
		assert.deepEqual(app.problems(), []);
	});
});

test("if engines.json has vanished when reloading, that's not an error", async () => {

	await with_app({engines: {}}, async (app) => {

		let engines_path = app.paths.user_data + "/engines.json";
		app.backend.files.delete(engines_path);

		let engines_before = app.backend.engines.length;
		app.menu_click("Dev", "Reload engines.json (and restart engine)");
		await until(() => app.backend.engines.length > engines_before && app.hub.engine.ever_received_readyok, 3000, "the engine to restart");

		assert.equal(app.eval("load_err2"), null);
		assert.deepEqual(app.backend.alerts, []);
		assert.deepEqual(app.problems(), []);
	});
});

// ------------------------------------------------------------------------------------------------
// Quitting must not lose writes.

test("a stuck logfile doesn't stop a saved game (or the config) from being written before exit", async () => {

	await with_app({config: {logfile: "/logs/nibbler.log", save_enabled: true}}, async (app) => {

		let is_log = a => a.path === "/logs/nibbler.log";
		app.backend.hold("fs_append_text", is_log);					// Never released.
		app.backend.hold("fs_write_text", is_log);

		app.hub.move("e2e4");										// Causes some logging.
		app.hub.save("/games/saved.pgn");
		app.request_close();

		await until(() => app.backend.exited, 5000, "exit");

		assert.match(app.backend.files.get("/games/saved.pgn") || "", /1\. e4/);
		assert.ok(wrote_to(app, app.paths.user_data + "/config.json"));
		assert.ok(wrote_to(app, app.paths.user_data + "/engines.json"));
	});
});

test("exit waits for a slow game save, however long it takes", async () => {

	await with_app({config: {save_enabled: true}}, async (app) => {

		let hold = app.backend.hold("fs_write_text", a => a.path === "/games/saved.pgn");

		app.hub.move("e2e4");
		app.hub.save("/games/saved.pgn");
		app.request_close();

		await sleep(2500);

		assert.equal(app.backend.exited, false);
		assert.ok(app.backend.calls_of("app_still_closing").length > 0, "the native side should be told we're still busy");

		hold.release();
		await until(() => app.backend.exited, 5000, "exit");

		assert.match(app.backend.files.get("/games/saved.pgn"), /1\. e4/);
		assert.ok(wrote_to(app, app.paths.user_data + "/config.json"));
	});
});

// ------------------------------------------------------------------------------------------------
// Engines.

test("if a new engine fails to launch, the old engine stays", async () => {

	await with_app({}, async (app) => {

		let old_engine = app.backend.engine();

		app.backend.fail("engine_spawn", "spawn: %1 is not a valid Win32 application. (os error 193)");
		await app.hub.switch_engine(app.paths.other_engine);

		assert.equal(app.hub.engine.filepath, app.paths.engine);
		assert.equal(app.config.path, app.paths.engine);
		assert.equal(old_engine.alive, true);
		assert.equal(old_engine.received.includes("quit"), false);
		await until(() => app.backend.alerts.some(s => s.includes("not a valid Win32 application")), 3000, "the reason to be shown");
		await sleep(50);
		assert.equal(app.backend.alerts.length, 1, "one alert about it is enough");
		assert.equal(app.menu_item("Engine", "Choose engine...").checked, true);

		// And it still works...

		app.hub.set_behaviour("analysis_free");
		await until(() => old_engine.received.some(s => s.startsWith("go")), 3000, "the old engine to be given a search");
		assert.deepEqual(app.problems(), []);
	});
});

test("if the configured engine fails to launch at startup, the GUI still works", async () => {

	let options = {
		wait_for_engine: false,
		prepare: (backend) => {
			backend.fail("engine_spawn", "spawn: Permission denied (os error 13)");
		},
	};

	await with_app(options, async (app) => {

		await until(() => app.backend.alerts.some(s => s.includes("Permission denied")), 3000, "the reason to be shown");
		await until(() => app.window.document.getElementById("infobox").textContent.includes("failed to start"), 3000, "the message in the infobox");
		assert.equal(app.backend.engines.length, 0);

		// The board is drawn, moves can be made, and asking for analysis does no harm...

		app.hub.move("e2e4");
		app.hub.set_behaviour("analysis_free");
		await until(() => app.window.document.getElementById("fenbox").value.startsWith("rnbqkbnr/pppppppp/8/8/4P3"), 3000, "the move to be shown");

		// And a working engine can then be chosen...

		app.backend.failures.length = 0;
		app.hub.set_behaviour("halt");
		await app.hub.switch_engine(app.paths.other_engine);
		await until(() => app.hub.engine.ever_received_readyok, 3000, "the new engine's handshake");
		assert.equal(app.config.path, app.paths.other_engine);
		assert.deepEqual(app.problems(), []);
	});
});

test("switching engine works, and shuts down the old one", async () => {

	await with_app({}, async (app) => {

		let old_engine = app.backend.engine();
		await app.hub.switch_engine(app.paths.other_engine);
		await until(() => app.hub.engine.ever_received_readyok, 3000, "the new engine's handshake");

		assert.equal(app.hub.engine.filepath, app.paths.other_engine);
		assert.equal(app.config.path, app.paths.other_engine);
		assert.ok(old_engine.received.includes("quit"));
		assert.equal(app.backend.engines.length, 2);
		assert.deepEqual(app.problems(), []);
	});
});

test("drawing still works while engines.json is being reloaded without an entry for the current engine", async () => {

	await with_app({}, async (app) => {

		app.backend.files.set(app.paths.user_data + "/engines.json", "{}");

		let hold = app.backend.hold("fs_exists", a => a.path === app.paths.engine);
		let engines_before = app.backend.engines.length;

		app.menu_click("Dev", "Reload engines.json (and restart engine)");
		await until(() => hold.waiting.length > 0, 3000, "the restart to begin");

		assert.doesNotThrow(() => app.hub.draw());
		assert.doesNotThrow(() => app.hub.draw_statusbox());
		await sleep(400);												// Time for the redraw loop to go round a few times.

		hold.release();
		await until(() => app.backend.engines.length > engines_before && app.hub.engine.ever_received_readyok, 3000, "the engine to restart");

		let tick = app.hub.tick;
		await until(() => app.hub.tick > tick, 3000, "the redraw loop to still be running");
		assert.deepEqual(app.problems(), []);
	});
});

test("if the engine stops accepting input, analysis halts and the user is told", async () => {

	await with_app({}, async (app) => {

		app.backend.engine().close_stdin();
		app.hub.set_behaviour("analysis_free");

		await until(() => app.backend.alerts.some(s => s.includes("Sending to the engine failed")), 3000, "an alert");
		await until(() => app.config.behaviour === "halt", 3000, "analysis to halt");
		assert.deepEqual(app.problems(), []);
	});
});

test("if the native side rejects engine input, analysis halts and the user is told", async () => {

	await with_app({}, async (app) => {

		app.backend.fail("engine_write", "engine stdin is closed");
		app.hub.set_behaviour("analysis_free");

		await until(() => app.backend.alerts.some(s => s.includes("Sending to the engine failed")), 3000, "an alert");
		await until(() => app.config.behaviour === "halt", 3000, "analysis to halt");
		assert.deepEqual(app.problems(), []);
	});
});

// ------------------------------------------------------------------------------------------------
// Pieces and boards.

function add_piece_set(backend, directory, sep = "/") {
	for (let c of "KQRBNP") {
		backend.files.set(`${directory}${sep}${c}.svg`, `<svg xmlns="http://www.w3.org/2000/svg"/>`);
		backend.files.set(`${directory}${sep}_${c}.png`, "(png)");
	}
}

test("the GUI can be used while a custom piece set is still loading at startup", async () => {

	let hold;

	await with_app({
		config: {override_piece_directory: "/pieces"},
		wait_for_engine: false,
		prepare: (backend) => {
			add_piece_set(backend, "/pieces");
			hold = backend.hold("fs_exists", a => a.path.startsWith("/pieces"));
		},
	}, async (app) => {

		await until(() => hold.waiting.length > 0, 3000, "the piece set check to begin");

		app.menu_click("File", "New game");
		await sleep(100);
		assert.doesNotThrow(() => app.hub.draw());
		assert.deepEqual(app.problems(), []);

		// Input must still be getting processed...

		app.eval("hub.move('e2e4')");
		assert.equal(app.hub.tree.node.move, "e2e4");

		hold.release();
		await until(() => app.eval("images.fully_loaded() && images.K.src.startsWith('blob:')"), 3000, "the custom pieces to load");
		await until(() => app.hub.engine.ever_received_readyok, 3000, "the engine handshake");

		// The board must end up showing the custom pieces, not whatever was drawn meanwhile...

		// (The white king is in the underlay or the overlay depending on whose move it is.)

		await until(() => {
			let images = ["underlay_e1", "overlay_e1"].map(id => app.window.document.getElementById(id).style["background-image"]);
			return images.some(s => s.includes("blob:")) && !images.some(s => s.includes("pieces/K.png"));
		}, 3000, "the board to be redrawn with the custom pieces");

		assert.deepEqual(app.problems(), []);
	});
});

test("an invalid custom piece folder in the config falls back to the built-in pieces", async () => {
	await with_app({config: {override_piece_directory: "/nowhere"}}, async (app) => {
		await until(() => app.eval("images.fully_loaded()"), 3000, "pieces to load");
		assert.match(app.eval("images.K.src"), /pieces\/K\.png$/);
		assert.deepEqual(app.problems(), []);
	});
});

test("changing piece set twice in quick succession ends with the second set, in both display and config", async () => {

	await with_app({}, async (app) => {

		add_piece_set(app.backend, "/first");
		add_piece_set(app.backend, "/second");

		let hold = app.backend.hold("fs_read", a => a.path.startsWith("/first"));

		let a = app.hub.change_piece_set("/first");
		await until(() => hold.waiting.length > 0, 3000, "the first set to start loading");
		let b = app.hub.change_piece_set("/second");
		await b;
		hold.release();
		await a;
		await until(() => app.eval("images.fully_loaded()"), 3000, "pieces to load");

		assert.equal(app.config.override_piece_directory, "/second");
		assert.deepEqual(app.problems(), []);
	});
});

test("blob URLs of replaced board images are released", async () => {

	await with_app({}, async (app) => {

		app.eval("images.release_delay = 0");
		app.backend.files.set("/boards/a.png", "(png)");
		app.backend.files.set("/boards/b.png", "(png)");

		await app.hub.change_background("/boards/a.png");
		let first = app.window.document.getElementById("boardsquares").style["background-image"];
		assert.match(first, /blob:/);

		await app.hub.change_background("/boards/b.png");
		await until(() => (app.backend.revoked_urls || []).some(url => first.includes(url)), 3000, "the first URL to be revoked");

		await app.hub.change_background(null);
		assert.equal(app.config.override_board, null);
		await until(() => (app.backend.revoked_urls || []).length === 2, 3000, "the second URL to be revoked");
		assert.deepEqual(app.problems(), []);
	});
});

// ------------------------------------------------------------------------------------------------
// Things finishing in a different order than they were started.

test("a book load that was cancelled doesn't install the book later", async () => {

	await with_app({}, async (app) => {

		app.backend.files.set("/books/book.bin", new Uint8Array(32));
		let hold = app.backend.hold("fs_size", a => a.path === "/books/book.bin");

		let loading = app.hub.load_polyglot_book("/books/book.bin");
		await until(() => hold.waiting.length > 0, 3000, "the load to begin");

		app.hub.unload_book();
		hold.release();
		await loading;
		await sleep(300);

		assert.equal(app.hub.book, null);
		assert.equal(app.menu_item("Play", "Use Polyglot book...").checked, false);
		assert.deepEqual(app.problems(), []);
	});
});

test("a book load that isn't cancelled does install the book", async () => {

	await with_app({}, async (app) => {

		app.backend.files.set("/books/book.bin", new Uint8Array(32));
		await app.hub.load_polyglot_book("/books/book.bin");
		await until(() => app.hub.book !== null, 3000, "the book to load");

		assert.equal(app.hub.book.length, 32);
		assert.equal(app.menu_item("Play", "Use Polyglot book...").checked, true);
		assert.deepEqual(app.problems(), []);
	});
});

test("a slow file open doesn't clobber a newer load from the clipboard", async () => {

	await with_app({}, async (app) => {

		let hold = app.backend.hold("fs_exists", a => a.path === app.paths.pgn);

		let opening = app.hub.open(app.paths.pgn);						// 1. e4 e5 ...
		await until(() => hold.waiting.length > 0, 3000, "the open to begin");

		app.hub.load_pgn_from_string("1. d4 d5 2. c4 *");
		await sleep(100);

		hold.release();
		await opening;
		await sleep(300);

		assert.equal(app.hub.tree.root.children[0].move, "d2d4");
		assert.deepEqual(app.problems(), []);
	});
});

test("a script isn't sent to a different engine than the one it was meant for", async () => {

	await with_app({}, async (app) => {

		app.backend.files.set("/scripts/test.txt", "setoption name Foo value Bar\n");
		let hold = app.backend.hold("fs_read", a => a.path === "/scripts/test.txt");

		let running = app.hub.run_script("/scripts/test.txt");
		await until(() => hold.waiting.length > 0, 3000, "the script to be requested");

		await app.hub.switch_engine(app.paths.other_engine);
		await until(() => app.hub.engine.ever_received_readyok, 3000, "the new engine's handshake");

		hold.release();
		await running;
		await sleep(200);

		for (let engine of app.backend.engines) {
			assert.equal(engine.received.includes("setoption name Foo value Bar"), false);
		}
		assert.deepEqual(app.problems(), []);
	});
});

test("a script is sent to the engine it was meant for", async () => {

	await with_app({}, async (app) => {

		app.backend.files.set("/scripts/test.txt", "setoption name Foo value Bar\n");
		await app.hub.run_script("/scripts/test.txt");
		await until(() => app.backend.engine().received.includes("setoption name Foo value Bar"), 3000, "the script to be sent");
		assert.deepEqual(app.problems(), []);
	});
});

// ------------------------------------------------------------------------------------------------
// More about quitting.

test("quitting while engines.json is being reloaded doesn't overwrite the file with the old settings", async () => {

	await with_app({}, async (app) => {

		let engines_path = app.paths.user_data + "/engines.json";
		let edited = JSON.stringify({[app.paths.engine]: {args: [], options: {Hash: 4096}, search_nodes: null, search_nodes_special: 10000, limit_by_time: false}});

		app.backend.files.set(engines_path, edited);					// The user edits the file, then asks for a reload...
		let hold = app.backend.hold("fs_read", a => a.path === engines_path);
		let engines_before = app.backend.engines.length;
		let calls_before = app.backend.calls.length;

		app.menu_click("Dev", "Reload engines.json (and restart engine)");
		await until(() => hold.waiting.length > 0, 3000, "the reload to begin");

		app.request_close();
		await until(() => app.backend.exited, 5000, "exit");

		let writes = app.backend.calls.slice(calls_before).filter(c => c.cmd === "fs_write_text").map(c => c.args.path);

		assert.equal(app.backend.files.get(engines_path), edited);
		assert.deepEqual(writes, [app.paths.user_data + "/config.json"]);

		hold.release();													// The read finishes as we're exiting.
		await sleep(200);

		assert.equal(app.backend.engines.length, engines_before, "no engine should be launched once we've quit");
		assert.equal(app.backend.files.get(engines_path), edited);
		assert.deepEqual(app.problems(), []);
	});
});

for (let how of ["closing the window", "the Quit menu item"]) {

	test(`if a game save fails, ${how} doesn't quit, and the save can be retried`, async () => {

		await with_app({config: {save_enabled: true}}, async (app) => {

			let is_game = a => a.path === "/games/saved.pgn";
			let hold = app.backend.hold("fs_write_text", is_game);
			let failure = app.backend.fail("fs_write_text", "There is not enough space on the disk. (os error 112)", is_game);
			let dialog = app.backend.hold("dialog_message");				// i.e. the alert stays up until the user clicks OK.
			let engine = app.backend.engine();

			app.hub.move("e2e4");
			app.hub.save("/games/saved.pgn");

			if (how === "closing the window") {
				app.request_close();
			} else {
				app.menu_click("File", "Quit");
			}

			await sleep(100);
			hold.release();													// Whereupon the write fails.

			await until(() => app.backend.calls_of("dialog_message").some(c => c.args.message.includes("not enough space")), 3000, "the user to be told");
			await sleep(500);

			assert.equal(app.backend.exited, false);
			assert.equal(engine.received.includes("quit"), false, "the engine should still be running");
			assert.ok(app.backend.calls_of("app_closing").length > 0);
			assert.ok(app.backend.calls_of("app_close_cancelled").length > 0, "the native side should be told we're not closing after all");

			// So the user can try again...

			dialog.release();
			failure.stop();
			app.hub.save("/games/saved.pgn");
			app.request_close();
			await until(() => app.backend.exited, 5000, "exit");

			assert.match(app.backend.files.get("/games/saved.pgn"), /1\. e4/);
			assert.ok(engine.received.includes("quit"));
			assert.ok(wrote_to(app, app.paths.user_data + "/config.json"));
			assert.deepEqual(app.problems(), []);
		});
	});
}

test("the Quit menu item also starts the native side's timer, so a stuck write can't keep us open forever", async () => {

	await with_app({config: {save_enabled: true}}, async (app) => {

		app.backend.hold("fs_write_text", a => a.path === "/games/saved.pgn");		// Never released.

		app.hub.move("e2e4");
		app.hub.save("/games/saved.pgn");
		app.menu_click("File", "Quit");

		await until(() => app.backend.calls_of("app_closing").length > 0, 3000, "the native side to be told we're closing");
		await until(() => app.backend.calls_of("app_still_closing").length > 0, 3000, "the native side to be told we're still busy");

		assert.equal(app.backend.exited, false);		// The real native side gives up after a minute; the fake one never does.
		assert.deepEqual(app.problems(), []);
	});
});

test("a failed save that the user has already been told about doesn't prevent quitting", async () => {

	await with_app({config: {save_enabled: true}}, async (app) => {

		app.backend.fail("fs_write_text", "Access is denied. (os error 5)", a => a.path === "/games/saved.pgn");

		app.hub.move("e2e4");
		app.hub.save("/games/saved.pgn");
		await until(() => app.backend.alerts.some(s => s.includes("Access is denied")), 3000, "the user to be told");
		await sleep(100);

		app.request_close();
		await until(() => app.backend.exited, 5000, "exit");
		assert.deepEqual(app.problems(), []);
	});
});

// ------------------------------------------------------------------------------------------------
// More about engines.

test("a slow engine launch that finishes after a newer one doesn't replace the newer engine", async () => {

	await with_app({}, async (app) => {

		let first_engine = app.backend.engine();
		let hold = app.backend.hold("engine_spawn", a => a.path === app.paths.engine);

		let restarting = app.hub.restart_engine();							// Launches paths.engine again, slowly.
		await until(() => hold.waiting.length > 0, 3000, "the slow launch to begin");

		await app.hub.switch_engine(app.paths.other_engine);
		await until(() => app.hub.engine.ever_received_readyok, 3000, "the new engine's handshake");
		let chosen_engine = app.backend.engine();

		hold.release();
		await restarting;
		await sleep(300);

		assert.equal(app.hub.engine.filepath, app.paths.other_engine);
		assert.equal(app.config.path, app.paths.other_engine);
		assert.equal(chosen_engine.received.includes("quit"), false, "the engine the user chose last must be left alone");

		let late_engine = app.backend.engine();
		assert.notEqual(late_engine, chosen_engine);
		assert.ok(late_engine.received.includes("quit"), "the superseded engine should be shut down");
		assert.ok(first_engine.received.includes("quit"));
		assert.equal(late_engine.received.includes("uci"), false);
		assert.deepEqual(app.backend.alerts, []);

		// And the engine we ended up with works...

		app.hub.set_behaviour("analysis_free");
		await until(() => chosen_engine.received.some(s => s.startsWith("go")), 3000, "the chosen engine to be given a search");
		assert.deepEqual(app.problems(), []);
	});
});

// ------------------------------------------------------------------------------------------------
// More about files arriving late, or early.

for (let cmd of ["fs_exists", "fs_read"]) {

	test(`a slow file open (${cmd}) doesn't clobber a game the user has started since`, async () => {

		await with_app({}, async (app) => {

			let hold = app.backend.hold(cmd, a => a.path === app.paths.pgn);

			let opening = app.hub.open(app.paths.pgn);						// 1. e4 e5 ...
			await until(() => hold.waiting.length > 0, 3000, "the open to begin");

			app.menu_click("File", "New game");
			await sleep(50);
			app.hub.move("d2d4");

			hold.release();
			await opening;
			await sleep(300);

			assert.equal(app.hub.tree.root.children.length, 1);
			assert.equal(app.hub.tree.root.children[0].move, "d2d4");
			assert.deepEqual(app.problems(), []);
		});
	});
}

test("a file opened just after being saved has the new contents", async () => {

	await with_app({config: {save_enabled: true}}, async (app) => {

		app.backend.files.set("/games/saved.pgn", "1. e4 *\n");
		let hold = app.backend.hold("fs_write_text", a => a.path === "/games/saved.pgn");

		app.hub.move("d2d4");
		app.hub.save("/games/saved.pgn");
		app.hub.new_game();
		let opening = app.hub.open("/games/saved.pgn");

		await sleep(200);
		hold.release();
		await opening;

		await until(() => app.hub.tree.root.children.length > 0, 3000, "the game to load");
		assert.equal(app.hub.tree.root.children[0].move, "d2d4");
		assert.deepEqual(app.problems(), []);
	});
});

test("a file that's saved for the first time can be opened straight away", async () => {

	await with_app({config: {save_enabled: true}}, async (app) => {

		let hold = app.backend.hold("fs_write_text", a => a.path === "/games/new.pgn");

		app.hub.move("d2d4");
		app.hub.save("/games/new.pgn");
		app.hub.new_game();
		let opening = app.hub.open("/games/new.pgn");

		await sleep(200);
		hold.release();
		await opening;

		await until(() => app.hub.tree.root.children.length > 0, 3000, "the game to load");
		assert.equal(app.hub.tree.root.children[0].move, "d2d4");
		assert.deepEqual(app.problems(), []);
	});
});

// ------------------------------------------------------------------------------------------------
// More about custom pieces.

for (let [problem, sabotage] of [
	["can't be read", (backend) => backend.fail("fs_read", "Access is denied. (os error 5)", a => a.path === "/pieces/_Q.png")],
	["isn't a valid image", (backend) => backend.files.set("/pieces/_Q.png", "(corrupt)")],
]) {

	test(`at startup, if one of the custom pieces ${problem}, the built-in set is used`, async () => {

		let options = {
			config: {override_piece_directory: "/pieces"},
			image_load_ms: 150,					// So the built-in images are still loading when the custom set is given up on.
			prepare: (backend) => {
				add_piece_set(backend, "/pieces");
				sabotage(backend);
			},
		};

		await with_app(options, async (app) => {

			await until(() => app.eval("images.fully_loaded()"), 3000, "pieces to load");

			for (let c of "KkQqRrBbNnPp") {
				assert.match(app.eval(`images["${c}"].src`), /pieces\/_?[KQRBNP]\.png$/);
			}

			let tick = app.hub.tick;
			await until(() => app.hub.tick > tick, 3000, "the main loop to be running");
			assert.deepEqual(app.problems(), []);
		});
	});

	test(`when changing piece set, if one of the pieces ${problem}, the old set stays and the user is told`, async () => {

		await with_app({}, async (app) => {

			add_piece_set(app.backend, "/pieces");
			sabotage(app.backend);

			await app.hub.change_piece_set("/pieces");
			await until(() => app.backend.alerts.length > 0, 3000, "the user to be told");
			await until(() => app.eval("images.fully_loaded()"), 3000, "pieces to load");

			assert.match(app.eval("images.K.src"), /pieces\/K\.png$/);
			assert.match(app.eval("images.q.src"), /pieces\/_Q\.png$/);
			assert.equal(app.config.override_piece_directory, null);
			assert.deepEqual(app.problems(), []);
		});
	});
}
