"use strict";

// Starts the real Nibbler page - files/src/nibbler.html and every script it loads - inside jsdom, with
// a fake native side (see fake_backend.js) where the Tauri one would be. No webview, no engine.

const path = require("path");
const { JSDOM, VirtualConsole } = require("jsdom");
const { FakeBackend } = require("./fake_backend");

const HTML = path.join(__dirname, "..", "files", "src", "nibbler.html");

const PLATFORMS = {
	linux: {
		user_data: "/home/test/.config/Nibbler",
		engine: "/engines/lc0",
		other_engine: "/engines/stockfish",
		pgn: "/games/test.pgn",
		sep: "/",
	},
	win32: {
		user_data: "C:\\Users\\Test\\AppData\\Roaming\\Nibbler",
		engine: "C:\\Chess Engines\\lc0\\lc0.exe",
		other_engine: "C:\\Chess Engines\\sf\\stockfish.exe",
		pgn: "D:\\games\\test.pgn",
		sep: "\\",
	},
	darwin: {
		user_data: "/Users/test/Library/Application Support/Nibbler",
		engine: "/Applications/lc0/lc0",
		other_engine: "/Applications/sf/stockfish",
		pgn: "/Users/test/games/test.pgn",
		sep: "/",
	},
};

const TEST_PGN = `[White "Alpha"]\n[Black "Beta"]\n\n1. e4 e5 2. Nf3 Nc6 *\n`;

// Unhandled promise rejections anywhere (including inside the page) end up here, so tests can check.

const rejections = [];
process.on("unhandledRejection", (reason) => {
	rejections.push(reason);
});

function sleep(ms) {
	return new Promise(resolve => setTimeout(resolve, ms));
}

async function until(fn, timeout = 3000, what = "condition") {
	let start = Date.now();
	while (true) {
		let result = fn();
		if (result) {
			return result;
		}
		if (Date.now() - start > timeout) {
			throw new Error(`Timed out waiting for ${what}`);
		}
		await sleep(5);
	}
}

// Options:
//
//		platform		"linux" (default), "win32" or "darwin"
//		config			object to be the contents of config.json, or null for no such file. The engine
//						path is filled in by default.
//		engines			likewise for engines.json
//		startup_files	override what the native side reports about config.json / engines.json at startup,
//						e.g. {"config.json": {error: "Access denied"}}
//		prepare			function(backend, paths) called before the page loads
//		wait_for_engine	whether to wait for the engine handshake before returning (default true)
//		image_load_ms	how long images take to load (default 0, i.e. they load on the next turn of the event loop)

async function start(options = {}) {

	let platform = options.platform || "linux";
	let paths = PLATFORMS[platform];
	let backend = new FakeBackend();
	let join = (...parts) => parts.join(paths.sep);

	backend.files.set(paths.engine, "(engine binary)");
	backend.files.set(paths.other_engine, "(engine binary)");
	backend.files.set(paths.pgn, TEST_PGN);
	backend.dirs.add(paths.user_data);

	let startup_files = {};

	for (let [name, key] of [["config.json", "config"], ["engines.json", "engines"]]) {
		let object = options[key];
		if (object === undefined && key === "config") {
			object = {};
		}
		if (object === undefined || object === null) {
			startup_files[name] = {missing: true};
		} else {
			if (key === "config" && object.path === undefined) {
				object = Object.assign({path: paths.engine}, object);
			}
			let text = JSON.stringify(object, null, "\t");
			backend.files.set(join(paths.user_data, name), text);
			startup_files[name] = {text: text};
		}
	}

	Object.assign(startup_files, options.startup_files || {});

	if (options.prepare) {
		options.prepare(backend, paths);
	}

	let page_errors = [];
	let console_lines = [];

	let virtual_console = new VirtualConsole();
	virtual_console.on("jsdomError", (err) => {
		page_errors.push(err.detail && err.detail.stack ? err.detail.stack : (err.stack || String(err)));
	});
	for (let level of ["log", "warn", "error", "info"]) {
		virtual_console.on(level, (...args) => console_lines.push(args.map(String).join(" ")));
	}

	let dom = await JSDOM.fromFile(HTML, {
		runScripts: "dangerously",
		resources: "usable",
		pretendToBeVisual: true,
		virtualConsole: virtual_console,

		beforeParse(window) {

			// What the real native side sends arrives as JSON (or as an ArrayBuffer); mimic that, so
			// that everything the page receives belongs to the page's own realm.

			backend.to_window = (value) => {
				if (value instanceof ArrayBuffer) {
					return window.Uint8Array.from(new Uint8Array(value)).buffer;
				}
				return value === undefined ? null : window.JSON.parse(JSON.stringify(value));
			};

			let from_window = (args) => {
				let ret = {};
				for (let [key, value] of Object.entries(args || {})) {
					if (value && typeof value === "object" && "onmessage" in value) {
						ret[key] = value;									// A channel. Keep the actual object.
					} else {
						ret[key] = value === undefined ? null : JSON.parse(JSON.stringify(value));
					}
				}
				return ret;
			};

			window.__NIBBLER_STARTUP__ = backend.to_window({
				platform: platform,
				argv: options.argv || [platform === "win32" ? "C:\\Program Files\\Nibbler\\nibbler.exe" : "/usr/bin/nibbler"],
				version: "0.0.0",
				tauri_version: "0.0.0",
				user_data_path: paths.user_data,
				scale_factor: options.scale_factor || 1,
				hw_accel_disabled: false,
				debug: false,
				files: startup_files,
				dirs: {"scripts": {missing: true}},
			});

			window.__TAURI__ = {
				core: {
					invoke: (cmd, args) => {
						return backend.invoke(cmd, from_window(args)).then(
							(value) => backend.to_window(value),
							(err) => { throw String(err); }
						);
					},
					Channel: class {
						constructor() {
							this.onmessage = () => {};
						}
					},
				},
				event: {
					listen: async (name, fn) => {
						if (!backend.listeners[name]) {
							backend.listeners[name] = [];
						}
						backend.listeners[name].push(fn);
						return () => {};
					},
				},
			};

			// Things jsdom lacks...

			window.structuredClone = (x) => window.JSON.parse(JSON.stringify(x));
			window.TextDecoder = TextDecoder;
			window.TextEncoder = TextEncoder;

			let fake_context = new Proxy({}, {
				get: (target, key) => {
					if (key in target) {
						return target[key];
					}
					if (key === "measureText") {
						return () => ({width: 10});
					}
					return () => {};
				},
				set: (target, key, value) => {
					target[key] = value;
					return true;
				},
			});

			window.HTMLCanvasElement.prototype.getContext = () => fake_context;
			window.HTMLCanvasElement.prototype.toDataURL = () => "data:image/png;base64,AAAA";

			// jsdom doesn't load images. Pretend that they load a moment after their source is set -
			// or fail to, if made from a file whose contents are the string "(corrupt)".

			let blobs = new Map();

			Object.defineProperty(window.HTMLImageElement.prototype, "src", {
				get: function() {
					return this.__src || "";
				},
				set: function(value) {
					this.__src = String(value);
					let blob = blobs.get(this.__src);
					let contents = blob ? blob.text() : Promise.resolve("");
					contents.then((text) => {
						setTimeout(() => this.dispatchEvent(new window.Event(text === "(corrupt)" ? "error" : "load")), options.image_load_ms || 0);
					});
				},
			});

			let next_blob = 1;
			window.URL.createObjectURL = (blob) => {
				let url = `blob:fake/${next_blob++}`;
				blobs.set(url, blob);
				return url;
			};
			window.URL.revokeObjectURL = (url) => {
				(backend.revoked_urls = backend.revoked_urls || []).push(url);
			};
		},
	});

	let window = dom.window;

	let app = {
		platform, paths, backend, window, page_errors, console_lines, rejections, sleep, until,

		eval: (code) => window.eval(code),

		get hub() {
			return window.eval("hub");
		},

		get config() {
			return window.eval("config");
		},

		// Find a menu item by its labels, e.g. ("File", "New game"). The labels sent to the native side
		// may have a keyboard shortcut hint appended, which we ignore.

		menu_item: (...labels) => {
			let items = backend.menu || [];
			let item = null;
			for (let label of labels) {
				item = items.find(o => o.label.split("\t")[0].replace(/ {4}\(.*\)$/, "") === label);
				if (!item) {
					throw new Error(`No such menu item: ${labels.join(" > ")}`);
				}
				items = item.submenu || [];
			}
			return item;
		},

		menu_click: (...labels) => {
			backend.emit("nibbler-menu-click", app.menu_item(...labels).id);
		},

		key: (init) => {						// e.g. {key: "o", ctrlKey: true}
			let event = new window.KeyboardEvent("keydown", Object.assign({bubbles: true, cancelable: true}, init));
			(window.document.activeElement || window).dispatchEvent(event);
			return event;
		},

		request_close: () => {
			backend.emit("nibbler-close-requested");
		},

		// Anything that suggests something went wrong, for tests to assert is empty.

		problems: () => {
			return page_errors.concat(rejections.map(r => "Unhandled rejection: " + (r && r.stack ? r.stack : String(r))));
		},

		close: () => {
			window.close();
			rejections.length = 0;
		},
	};

	await until(() => backend.shown, 5000, "the window to be shown");

	if (options.wait_for_engine !== false) {
		await until(() => window.eval("typeof hub !== 'undefined' && hub.engine.ever_received_readyok"), 5000, "the engine handshake");
	}

	return app;
}

module.exports = {start, sleep, until, PLATFORMS, TEST_PGN};
