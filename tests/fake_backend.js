"use strict";

// A stand-in for the native side (src-tauri/src/main.rs), for tests. It has an in-memory filesystem
// and can "run" fake UCI engines. Crucially, any command can be made to fail, or be held up until the
// test says otherwise, so we can test what the JS does when the native side is slow or unhappy.

class FakeEngine {

	constructor(backend, id, args) {
		this.backend = backend;
		this.id = id;
		this.path = args.path;
		this.args = args.args;
		this.cwd = args.cwd;
		this.channel = args.on_event;
		this.received = [];					// Every line the GUI sent us.
		this.alive = true;
		this.stdin_open = true;
		this.searching = false;
		this.name = "Lc0 v0.31.0";			// Tests can change this before "uci" arrives.
	}

	say(...lines) {
		if (this.alive) {
			this.backend.to_channel(this.channel, {type: "stdout", data: lines.join("\r\n") + "\r\n"});
		}
	}

	receive(line) {
		this.received.push(line);
		if (line === "uci") {
			this.say(
				`id name ${this.name}`,
				"option name Threads type spin default 2 min 1 max 128",
				"option name WeightsFile type string default <autodiscover>",
				"option name MultiPV type spin default 1 min 1 max 500",
				"option name UCI_Chess960 type check default false",
				"uciok"
			);
		} else if (line === "isready") {
			this.say("readyok");
		} else if (line.startsWith("go")) {
			this.searching = true;
			this.say("info depth 1 seldepth 2 time 5 nodes 10 score cp 20 wdl 300 500 200 nps 1000 multipv 1 pv e2e4 e7e5");
		} else if (line === "stop") {
			if (this.searching) {
				this.searching = false;
				this.say("bestmove e2e4");
			}
		} else if (line === "quit") {
			this.exit(0);
		}
	}

	// The engine has stopped reading its input, without exiting. The native side finds out when a write fails.

	close_stdin() {
		this.stdin_open = false;
	}

	exit(code = 0) {
		if (this.alive) {
			this.alive = false;
			this.backend.to_channel(this.channel, {type: "exit", code: code});
		}
	}
}

class FakeBackend {

	constructor() {
		this.files = new Map();				// path --> string
		this.dirs = new Set();
		this.calls = [];					// {cmd, args, done} for every command, in the order they were made.
		this.engines = [];
		this.alerts = [];					// Messages of alert dialogs shown.
		this.listeners = Object.create(null);
		this.holds = [];
		this.slow_reads = [];
		this.failures = [];
		this.menu = null;
		this.title = null;
		this.clipboard = "";
		this.shown = false;
		this.exited = false;
		this.dialog_results = {open: null, save: null};
		this.to_window = (x) => x;			// Replaced by the harness.
	}

	// --- Test controls ---

	// Hold up every call of some command (optionally only those where filter(args) is true) until
	// release() is called on the returned object.

	hold(cmd, filter) {
		let hold = {cmd, filter, waiting: [], released: false};
		hold.release = () => {
			hold.released = true;
			this.holds = this.holds.filter(h => h !== hold);
			for (let resolve of hold.waiting) {
				resolve();
			}
		};
		this.holds.push(hold);
		return hold;
	}

	// Make the next read of a file slow, and return the given contents (what the file held when the
	// read began, say) whatever the file holds by the time finish() is called on the returned object.

	slow_read(filepath, contents) {
		let slow = {started: false, finish: null};
		this.slow_reads.push({filepath, contents, slow});
		return slow;
	}

	// Make calls of some command fail with the given message. Returns an object with a stop() method.

	fail(cmd, message, filter) {
		let failure = {cmd, message, filter};
		failure.stop = () => {
			this.failures = this.failures.filter(f => f !== failure);
		};
		this.failures.push(failure);
		return failure;
	}

	emit(event, payload) {					// Send an event to the webview, as the native side can.
		for (let fn of this.listeners[event] || []) {
			fn(this.to_window({event: event, payload: payload === undefined ? null : payload}));
		}
	}

	to_channel(channel, msg) {
		setTimeout(() => channel.onmessage(this.to_window(msg)), 0);
	}

	calls_of(cmd) {
		return this.calls.filter(c => c.cmd === cmd);
	}

	engine() {								// The most recently started engine.
		return this.engines[this.engines.length - 1];
	}

	menu_items() {							// All menu items, flattened.
		let ret = [];
		let walk = (items) => {
			for (let item of items) {
				ret.push(item);
				walk(item.submenu || []);
			}
		};
		walk(this.menu || []);
		return ret;
	}

	// --- The command dispatcher, called by the fake window.__TAURI__.core.invoke ---

	async invoke(cmd, args) {

		let record = {cmd, args, done: false, failed: false};
		this.calls.push(record);

		// A real native call never completes within the same turn of the event loop, and other things
		// (images finishing loading, say) do happen in the meantime. So neither does a fake one.

		await new Promise(resolve => setImmediate(resolve));

		if (cmd === "fs_read") {
			let i = this.slow_reads.findIndex(o => o.filepath === args.path);
			if (i !== -1) {
				let {contents, slow} = this.slow_reads.splice(i, 1)[0];
				slow.started = true;
				await new Promise(resolve => slow.finish = resolve);
				record.done = true;
				return new Uint8Array(Buffer.from(contents, "utf8")).buffer;
			}
		}

		for (let hold of this.holds.slice()) {
			if (hold.cmd === cmd && (!hold.filter || hold.filter(args))) {
				await new Promise(resolve => hold.waiting.push(resolve));
			}
		}

		for (let failure of this.failures) {
			if (failure.cmd === cmd && (!failure.filter || failure.filter(args))) {
				record.failed = true;
				throw failure.message;
			}
		}

		if (typeof this["cmd_" + cmd] !== "function") {
			record.failed = true;
			throw `The fake backend has no command "${cmd}"`;
		}

		try {
			let ret = this["cmd_" + cmd](args);
			record.done = true;
			return ret === undefined ? null : ret;
		} catch (err) {
			record.failed = true;
			throw err;
		}
	}

	// --- Commands. These should do what the real ones in main.rs do. ---

	cmd_engine_spawn(args) {
		if (!this.files.has(args.path)) {
			throw `spawn ${args.path}: No such file or directory (os error 2)`;
		}
		let engine = new FakeEngine(this, this.engines.length + 1, args);
		this.engines.push(engine);
		return engine.id;
	}

	cmd_engine_write(args) {
		let engine = this.engines[args.id - 1];
		if (!engine || !engine.alive) {
			throw "engine is not running";
		}
		if (engine.stdin_broken) {
			throw "engine stdin is closed";
		}
		if (!engine.stdin_open) {
			// As in main.rs: the command itself succeeds, since it only passes the data to a writer
			// thread. It's the writer thread that discovers the problem, and reports it as an event.
			engine.stdin_broken = true;
			this.to_channel(engine.channel, {type: "stdinerror", message: "Broken pipe (os error 32)"});
			return;
		}
		for (let line of args.data.split("\n")) {
			if (line !== "") {
				engine.receive(line);
			}
		}
	}

	cmd_engine_kill(args) {
		let engine = this.engines[args.id - 1];
		if (engine) {
			engine.exit(null);
		}
	}

	cmd_fs_read(args) {
		if (!this.files.has(args.path)) {
			throw "ENOENT: no such file or directory";
		}
		let contents = this.files.get(args.path);
		let bytes = typeof contents === "string" ? Buffer.from(contents, "utf8") : Buffer.from(contents);
		return new Uint8Array(bytes).buffer;
	}

	cmd_fs_write_text(args) {
		this.files.set(args.path, args.text);
	}

	cmd_fs_write_bytes(args) {
		this.files.set(args.path, Uint8Array.from(args.bytes));
	}

	cmd_fs_append_text(args) {
		this.files.set(args.path, (this.files.get(args.path) || "") + args.text);
	}

	cmd_fs_exists(args) {
		return this.files.has(args.path) || this.dirs.has(args.path);
	}

	cmd_fs_size(args) {
		return this.files.has(args.path) ? this.files.get(args.path).length : null;
	}

	cmd_fs_readdir(args) {
		if (!this.dirs.has(args.path)) {
			throw "ENOENT: no such file or directory";
		}
		return [];
	}

	cmd_fs_mkdir(args) {
		this.dirs.add(args.path);
	}

	cmd_menu_set(args) {
		this.menu = args.template;
	}

	cmd_menu_set_checked(args) {
		let item = this.menu_items().find(o => o.id === args.id);
		if (!item) {
			throw `no such check item: ${args.id}`;
		}
		item.checked = args.checked;
	}

	cmd_dialog_open() {
		return this.dialog_results.open;
	}

	cmd_dialog_save() {
		return this.dialog_results.save;
	}

	cmd_dialog_message(args) {
		this.alerts.push(args.message);
	}

	cmd_clipboard_read_text() {
		return this.clipboard;
	}

	cmd_clipboard_write_text(args) {
		this.clipboard = args.text;
	}

	cmd_window_show() {
		this.shown = true;
	}

	cmd_window_set_title(args) {
		this.title = args.title;
	}

	cmd_app_exit() {
		this.exited = true;
	}

	cmd_open_external() {}
	cmd_show_item_in_folder() {}
	cmd_window_set_content_size() {}
	cmd_window_adjust_size() {}
	cmd_window_set_zoom() {}
	cmd_window_toggle_devtools() {}
	cmd_app_closing() {}
	cmd_app_close_cancelled() {}
	cmd_app_still_closing() {}
	cmd_dev_log() {}
	cmd_dev_run_test_script() {}
}

module.exports = {FakeBackend, FakeEngine};
