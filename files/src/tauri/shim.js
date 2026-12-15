"use strict";

// Nibbler was written for Electron: its code expects Node's require(), fs, path, child_process and so
// on, plus Electron's own API (ipcRenderer, ipcMain, Menu, dialog, etc). In the Tauri version there is
// no Node and no Electron, just a webview, plus a small native program (src-tauri/src/main.rs) that
// we can send requests to.
//
// So this file provides lookalikes of the Node and Electron things which Nibbler actually uses - and
// ONLY those things - so that the rest of the source can stay very close to the Electron original.
//
// Things worth knowing:
//
//		- Electron Nibbler has 2 processes, main and renderer, which talk via IPC. Here, main.js runs
//		  in the webview alongside the renderer, in its own function scope, and "IPC" is just a
//		  function call that gets deferred a little.
//
//		- A webview cannot do synchronous file access. The few files that Nibbler needs to read
//		  synchronously at startup (config.json, engines.json, and the list of scripts) are handed
//		  to us by the native side before the page loads. Writes return instantly and are carried
//		  out in the background, in order. Other code uses async calls, e.g. fs.promises.
//
//		- This must be the first script loaded.

(function() {

	const startup = window.__NIBBLER_STARTUP__;
	const tauri = window.__TAURI__;

	if (!startup || !tauri) {
		return;				// We're in a normal browser. Not providing require() causes the renderer to notice.
	}

	const invoke = tauri.core.invoke;
	const is_windows = startup.platform === "win32";
	const is_mac = startup.platform === "darwin";

	// On the Mac we mostly let the OS handle the menu's keyboard shortcuts, as is normal there.
	// Elsewhere, native menus don't reliably see keypresses that happen inside a webview, so we watch
	// for the shortcuts ourselves. (See the Menu section.)

	const native_accelerators = is_mac;

	// --------------------------------------------------------------------------------------------
	// Dev stuff: in debug builds, mirror the console to the terminal.

	function describe(x) {
		if (typeof x === "string") {
			return x;
		}
		if (x instanceof Error) {
			return x.stack ? `${x.toString()}\n${x.stack}` : x.toString();
		}
		try {
			return JSON.stringify(x);
		} catch (err) {
			return String(x);
		}
	}

	if (startup.debug) {
		for (let level of ["log", "warn", "error"]) {
			let original = console[level].bind(console);
			console[level] = (...args) => {
				original(...args);
				invoke("dev_log", {msg: `[console.${level}] ` + args.map(describe).join(" ")}).catch(() => {});
			};
		}
		window.addEventListener("error", (event) => {
			invoke("dev_log", {msg: `[uncaught] ${event.message} at ${event.filename}:${event.lineno}`}).catch(() => {});
		});
		window.addEventListener("unhandledrejection", (event) => {
			invoke("dev_log", {msg: `[unhandled rejection] ${describe(event.reason)}`}).catch(() => {});
		});
	}

	// --------------------------------------------------------------------------------------------
	// A minimal version of Node's EventEmitter.

	class Emitter {

		constructor() {
			this._listeners = Object.create(null);
		}

		on(name, fn) {
			if (!this._listeners[name]) {
				this._listeners[name] = [];
			}
			this._listeners[name].push({fn, once: false});
			return this;
		}

		once(name, fn) {
			this.on(name, fn);
			let arr = this._listeners[name];
			arr[arr.length - 1].once = true;
			return this;
		}

		removeListener(name, fn) {
			if (this._listeners[name]) {
				this._listeners[name] = this._listeners[name].filter(o => o.fn !== fn);
			}
			return this;
		}

		emit(name, ...args) {
			let arr = this._listeners[name];
			if (!arr || arr.length === 0) {
				return false;
			}
			this._listeners[name] = arr.filter(o => !o.once);
			for (let o of arr) {
				o.fn(...args);
			}
			return true;
		}
	}

	// --------------------------------------------------------------------------------------------
	// Buffer. Nibbler treats loaded files as Node Buffers; this is a Uint8Array which has the handful
	// of Buffer features that are actually used.

	const utf8_encoder = new TextEncoder();
	const utf8_decoder = new TextDecoder("utf8");

	class Buffer extends Uint8Array {

		static from(foo) {
			if (typeof foo === "string") {
				let arr = utf8_encoder.encode(foo);
				return new Buffer(arr.buffer, arr.byteOffset, arr.byteLength);
			}
			if (foo instanceof ArrayBuffer || Object.prototype.toString.call(foo) === "[object ArrayBuffer]") {
				return new Buffer(foo);						// Shares the memory, like in Node.
			}
			let ret = new Buffer(foo.length);				// Anything else array-like is copied, like in Node.
			ret.set(foo);
			return ret;
		}

		static alloc(n) {
			return new Buffer(n);
		}

		static isBuffer(foo) {
			return foo instanceof Buffer;
		}

		slice(start, end) {									// In Node, Buffer.slice() doesn't copy, unlike Uint8Array.slice()
			return this.subarray(start, end);
		}

		toString() {
			return utf8_decoder.decode(this);
		}

		indexOf(needle, offset = 0) {

			if (typeof needle === "number") {
				return super.indexOf(needle, offset);
			}
			if (typeof needle === "string") {
				needle = Buffer.from(needle);
			}
			if (needle.length === 0) {
				return offset;
			}

			let first = needle[0];
			let final_possible = this.length - needle.length;
			let i = offset;

			while (true) {
				i = super.indexOf(first, i);
				if (i === -1 || i > final_possible) {
					return -1;
				}
				let j = 1;
				while (j < needle.length && this[i + j] === needle[j]) {
					j++;
				}
				if (j === needle.length) {
					return i;
				}
				i++;
			}
		}
	}

	// --------------------------------------------------------------------------------------------
	// path

	function make_path_module(win) {

		const sep = win ? "\\" : "/";
		const seps_regex = win ? /[\\/]+/ : /\/+/;
		const trailing_seps_regex = win ? /[\\/]+$/ : /\/+$/;

		// Split into the root - e.g. "/" or "C:\\" or "C:" or "\\\\server\\share\\" or "" - and the rest.

		function split_root(p) {
			let n = 0;
			if (!win) {
				n = p.startsWith("/") ? 1 : 0;
			} else if (/^[a-zA-Z]:/.test(p)) {
				n = (p[2] === "\\" || p[2] === "/") ? 3 : 2;
			} else {
				let m = /^[\\/]{2}[^\\/]+[\\/]+[^\\/]+[\\/]?/.exec(p);
				if (m) {
					n = m[0].length;
				} else {
					n = (p[0] === "\\" || p[0] === "/") ? 1 : 0;
				}
			}
			return [p.slice(0, n), p.slice(n)];
		}

		function normalize_root(root) {
			if (!win) {
				return root;
			}
			root = root.replace(/\//g, "\\");
			if (root.startsWith("\\\\") && !root.endsWith("\\")) {
				root += "\\";
			}
			return root;
		}

		function last_sep_index(s) {
			return win ? Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\")) : s.lastIndexOf("/");
		}

		let ret = {

			sep: sep,
			delimiter: win ? ";" : ":",

			normalize: (p) => {
				let [root, rest] = split_root(p);
				root = normalize_root(root);
				let absolute = root !== "" && root.endsWith(sep);
				let parts = [];
				for (let part of rest.split(seps_regex)) {
					if (part === "" || part === ".") {
						continue;
					}
					if (part === "..") {
						if (parts.length > 0 && parts[parts.length - 1] !== "..") {
							parts.pop();
						} else if (!absolute) {
							parts.push("..");
						}
						continue;
					}
					parts.push(part);
				}
				return (root + parts.join(sep)) || ".";
			},

			join: (...args) => {
				return ret.normalize(args.filter(s => typeof s === "string" && s !== "").join(sep));
			},

			basename: (p, ext) => {
				let rest = split_root(p)[1].replace(trailing_seps_regex, "");
				let base = rest.slice(last_sep_index(rest) + 1);
				if (ext && base.endsWith(ext) && base !== ext) {
					base = base.slice(0, -ext.length);
				}
				return base;
			},

			dirname: (p) => {
				let [root, rest] = split_root(p);
				rest = rest.replace(trailing_seps_regex, "");
				let i = last_sep_index(rest);
				if (i === -1) {
					return root || ".";
				}
				return root + rest.slice(0, i).replace(trailing_seps_regex, "");
			},

			extname: (p) => {
				let base = ret.basename(p);
				let i = base.lastIndexOf(".");
				return i <= 0 ? "" : base.slice(i);
			},
		};

		return ret;
	}

	const path = make_path_module(is_windows);

	// --------------------------------------------------------------------------------------------
	// fs

	// The native side tells us about some things in the user data folder, by name. We store them by
	// full path, constructed the same way that Nibbler's modules will construct it.
	//
	// The state of each is one of:
	//
	//		{text: "..."}		(for files)			{names: [...]}		(for folders)
	//		{missing: true}		It doesn't exist.
	//		{error: "..."}		It exists but couldn't be read.
	//
	// The difference between the last 2 matters a great deal: if a config file can't be read, the
	// reader must get an exception, not be told the file is absent - or Nibbler would carry on with
	// default settings, and later save those over the user's real settings.

	const known_files = new Map();
	const known_dirs = new Map();

	for (let [name, state] of Object.entries(startup.files)) {
		known_files.set(path.join(startup.user_data_path, name), state);
	}
	for (let [name, state] of Object.entries(startup.dirs)) {
		known_dirs.set(path.join(startup.user_data_path, name), state);
	}

	function known_state_or_throw(state, filepath, syscall) {		// Returns the state if it's readable, else throws as Node would.
		if (state.missing) {
			throw fs_error(`ENOENT: no such file or directory, ${syscall} '${filepath}'`, filepath);
		}
		if (typeof state.error === "string") {
			throw fs_error(`${state.error}, ${syscall} '${filepath}'`, filepath);
		}
		return state;
	}

	// Writes that matter - saved games, config files - go through a single queue, so they happen in
	// order. We count them, because Nibbler must not exit while any are outstanding. (Logging is not
	// in this queue: a slow or stuck logfile mustn't hold up, or be mistaken for, things that matter.)

	let fs_queue = Promise.resolve();
	let fs_pending = 0;

	function fs_enqueue(fn) {
		fs_pending++;
		let ret = fs_queue.then(fn);
		fs_queue = ret.catch(() => {}).then(() => {
			fs_pending--;
		});
		return ret;
	}

	async function fs_idle() {				// Resolves when every write requested so far (and any requested meanwhile) is done.
		while (fs_pending > 0) {
			await fs_queue;
		}
	}

	function fs_error(err, filepath) {
		if (err instanceof Error) {
			return err;
		}
		let message = typeof err === "string" ? err : describe(err);
		let ret = new Error(message.includes(filepath) ? message : `${message} (${filepath})`);
		ret.path = filepath;
		if (message.startsWith("ENOENT")) {
			ret.code = "ENOENT";
		}
		return ret;
	}

	// Anything that looks at a file must first wait for any write to that same file which is still in
	// the queue - or, having just saved a game, one could open it and get what the file used to hold.
	//
	// And if that write fails, so must the read: the caller wanted what was being written, not what
	// the file held before. (Imagine saving a game over an older one, reopening the file at once, and
	// the save failing - the older game would replace the only copy of the newer one.)

	const last_write_to = new Map();			// path --> promise, for paths with writes outstanding.

	function after_writes_to(filepath) {
		return last_write_to.get(path.normalize(filepath)) || Promise.resolve();
	}

	function write_file(filepath, data) {
		let writing = fs_enqueue(() => {
			if (typeof data === "string") {
				return invoke("fs_write_text", {path: filepath, text: data});
			} else {
				return invoke("fs_write_bytes", {path: filepath, bytes: Array.from(data)});
			}
		});
		let key = path.normalize(filepath);
		let outcome = writing.then(() => {}, (err) => {
			throw fs_error(`Not read, because writing to the file had just failed: ${fs_error(err, filepath).message}`, filepath);
		});
		outcome.catch(() => {});				// It's only a problem for someone who waits on it.
		last_write_to.set(key, outcome);
		outcome.catch(() => {}).then(() => {
			if (last_write_to.get(key) === outcome) {
				last_write_to.delete(key);
			}
		});
		return writing.catch((err) => {
			throw fs_error(err, filepath);
		});
	}

	function read_file(filepath) {
		return after_writes_to(filepath).then(() => invoke("fs_read", {path: filepath})).then((data) => {
			return Buffer.from(data);
		}, (err) => {
			throw fs_error(err, filepath);
		});
	}

	// A game that failed to save, which the user hasn't been told about yet, is a reason not to quit.
	// See BrowserWindow.close().

	let unseen_save_failures = 0;

	function report_save_failure(err) {
		unseen_save_failures++;
		electron.dialog.showMessageBox(null, {message: err.toString(), title: "Alert"}).catch(() => {}).then(() => {
			unseen_save_failures--;
		});
	}

	function not_available_sync(fn_name, filepath) {
		return new Error(`${fn_name}() can't be used on ${filepath} in the Tauri version of Nibbler - use fs.promises`);
	}

	const all_streams = new Set();
	const refresh_ids = new Map();				// See fs.refresh_known_file()
	const refreshes_applied = new Map();

	const fs = {

		// Sync functions. Reading only works on the files known at startup...

		existsSync: (filepath) => {
			filepath = path.normalize(filepath);
			let state = known_files.get(filepath) || known_dirs.get(filepath);
			if (state) {
				return !state.missing;					// Note that something unreadable does exist.
			}
			console.log(not_available_sync("fs.existsSync", filepath).message);
			return false;
		},

		readFileSync: (filepath, encoding) => {
			filepath = path.normalize(filepath);
			if (!known_files.has(filepath)) {
				throw not_available_sync("fs.readFileSync", filepath);
			}
			let text = known_state_or_throw(known_files.get(filepath), filepath, "open").text;
			return encoding ? text : Buffer.from(text);
		},

		readdirSync: (dirpath) => {
			dirpath = path.normalize(dirpath);
			if (!known_dirs.has(dirpath)) {
				throw not_available_sync("fs.readdirSync", dirpath);
			}
			return Array.from(known_state_or_throw(known_dirs.get(dirpath), dirpath, "scandir").names);
		},

		statSync: (filepath) => {
			throw not_available_sync("fs.statSync", filepath);
		},

		// Sync writes actually happen in the background. Since the caller can't catch any error, we
		// report it ourselves, with an alert - unless it's one of Nibbler's own config files, where
		// (like the original) we only log it.

		writeFileSync: (filepath, data) => {
			filepath = path.normalize(filepath);
			let is_own_file = known_files.has(filepath);
			if (is_own_file) {
				known_files.set(filepath, {text: typeof data === "string" ? data : utf8_decoder.decode(data)});
			}
			write_file(filepath, data).catch((err) => {
				console.log(err.toString());
				if (!is_own_file) {
					report_save_failure(err);
				}
			});
		},

		mkdirSync: (dirpath) => {
			dirpath = path.normalize(dirpath);
			if (known_dirs.has(dirpath) && known_dirs.get(dirpath).missing) {
				known_dirs.set(dirpath, {names: []});
			}
			fs_enqueue(() => invoke("fs_mkdir", {path: dirpath})).catch((err) => {
				console.log(fs_error(err, dirpath).toString());
			});
		},

		// Callback-style async...

		readFile: (filepath, callback) => {
			read_file(filepath).then((buf) => callback(null, buf), (err) => callback(err, null));
		},

		// A write stream, sufficient for logging. Writes are batched up while the previous batch is
		// still being written. Each stream looks after its own ordering.

		createWriteStream: (filepath, options) => {

			let stream = new Emitter();
			let pending = [];
			let busy = false;
			let failed = false;
			let need_truncate = !(options && options.flags === "a");
			let in_flight = Promise.resolve();

			let fail = (err) => {
				failed = true;
				pending = [];
				stream.emit("error", fs_error(err, filepath));
			};

			let flush = () => {
				if (busy || failed || (pending.length === 0 && !need_truncate)) {
					return;
				}
				busy = true;
				let text = pending.join("");
				pending = [];
				let truncate = need_truncate;
				need_truncate = false;
				in_flight = invoke(truncate ? "fs_write_text" : "fs_append_text", {path: filepath, text: text}).then(() => {
					busy = false;
					flush();
				}, (err) => {
					busy = false;
					fail(err);
				});
			};

			stream.drained = async () => {		// Not part of Node. Resolves when everything written so far is on disk (or has failed).
				while (busy) {
					await in_flight;
				}
			};

			stream.write = (s) => {
				if (!failed) {
					pending.push(s);
					flush();
				}
			};

			stream.end = () => {
				flush();
			};

			setTimeout(flush, 0);			// So the file gets created / truncated even if nothing is written.
			all_streams.add(stream);
			return stream;
		},

		// The async API, as in Node...

		promises: {

			readFile: (filepath, encoding) => {
				return read_file(filepath).then(buf => encoding ? buf.toString() : buf);
			},

			writeFile: (filepath, data) => {
				return write_file(filepath, data);
			},

			stat: (filepath) => {
				return after_writes_to(filepath).then(() => invoke("fs_size", {path: filepath})).then((size) => {
					if (typeof size !== "number") {
						throw new Error(`ENOENT: no such file or directory, stat '${filepath}'`);
					}
					return {size: size};
				});
			},

			access: (filepath) => {
				return after_writes_to(filepath).then(() => invoke("fs_exists", {path: filepath})).then((exists) => {
					if (!exists) {
						throw new Error(`ENOENT: no such file or directory, access '${filepath}'`);
					}
				});
			},

			readdir: (dirpath) => {
				return invoke("fs_readdir", {path: dirpath});
			},
		},

		// Not part of Node: re-read one of the startup files from disk, so that the sync functions
		// see its current contents. Only needed for "Reload engines.json".

		// The promise is of true - or of false, if a later call for the same file had already been
		// answered by the time this one was (reads needn't finish in the order they began), in which
		// case this one changed nothing.

		refresh_known_file: (filepath) => {
			filepath = path.normalize(filepath);
			let id = (refresh_ids.get(filepath) || 0) + 1;
			refresh_ids.set(filepath, id);
			let is_newest_so_far = () => {
				if ((refreshes_applied.get(filepath) || 0) > id) {
					return false;
				}
				refreshes_applied.set(filepath, id);
				return true;
			};
			return read_file(filepath).then((buf) => {
				if (!is_newest_so_far()) {
					return false;
				}
				known_files.set(filepath, {text: buf.toString()});
				return true;
			}, (err) => {
				if (!is_newest_so_far()) {
					return false;
				}
				known_files.set(filepath, err.code === "ENOENT" ? {missing: true} : {error: err.message});
				return true;
			});
		},
	};

	// --------------------------------------------------------------------------------------------
	// child_process and readline, i.e. the engine.
	//
	// Engine output arrives from the native side in chunks, always ending at a line boundary (except
	// maybe at the very end). The fake stdout and stderr objects emit "line" events, and the fake
	// readline interface just passes these on.

	const all_children = new Set();

	function spawn(filepath, args, options) {

		let exe = new Emitter();
		exe.stdout = new Emitter();
		exe.stderr = new Emitter();
		exe.stdin = new Emitter();

		let id = null;						// Not known until the native side replies.
		let dead = false;
		let stdin_broken = false;
		let kill_wanted = false;
		let pending = [];
		let busy = false;

		// If something goes wrong with sending to the engine, the caller's write() has long since
		// returned. So, as Node does, we emit an "error" event on stdin, and all later writes throw.

		let stdin_failed = (err) => {
			if (dead || stdin_broken) {
				return;
			}
			stdin_broken = true;
			pending = [];
			exe.stdin.emit("error", new Error(`write EPIPE (${describe(err)})`));
		};

		let leftover = {stdout: "", stderr: ""};

		let feed = (which, data) => {
			let lines = (leftover[which] + data).split("\n");
			leftover[which] = lines.pop();						// Usually ""
			for (let line of lines) {
				if (line.endsWith("\r")) {
					line = line.slice(0, -1);
				}
				exe[which].emit("line", line);
			}
		};

		let flush = () => {
			if (busy || dead || stdin_broken || id === null || pending.length === 0) {
				return;
			}
			busy = true;
			let data = pending.join("");
			pending = [];
			in_flight = invoke("engine_write", {id: id, data: data}).catch(stdin_failed).then(() => {
				busy = false;
				flush();
			});
		};

		let in_flight = Promise.resolve();

		exe.drained = async () => {					// Not part of Node. Resolves when everything written so far has been passed on.
			while (busy && !dead) {
				await in_flight;
			}
		};

		exe.stdin.write = (s) => {
			if (dead || stdin_broken) {
				throw new Error("write EPIPE");					// engine.send() catches this.
			}
			pending.push(s);
			flush();
		};

		exe.kill = () => {
			if (id === null) {
				kill_wanted = true;
			} else if (!dead) {
				invoke("engine_kill", {id: id}).catch(() => {});
			}
		};

		let channel = new tauri.core.Channel();

		channel.onmessage = (msg) => {
			if (msg.type === "stdout" || msg.type === "stderr") {
				feed(msg.type, msg.data);
			} else if (msg.type === "stdinerror") {
				stdin_failed(msg.message);
			} else if (msg.type === "exit") {
				for (let which of ["stdout", "stderr"]) {
					if (leftover[which] !== "") {
						feed(which, "\n");
					}
					exe[which].emit("close");
				}
				dead = true;
				all_children.delete(exe);
				exe.emit("exit", msg.code);
				exe.emit("close", msg.code);
			}
		};

		invoke("engine_spawn", {
			path: filepath,
			args: args || [],
			cwd: (options && options.cwd) ? options.cwd : null,
			on_event: channel,
		}).then((n) => {
			id = n;
			exe.emit("spawn");						// As in Node: the process has definitely started.
			if (kill_wanted) {
				exe.kill();
			} else {
				flush();
			}
		}, (err) => {
			dead = true;
			all_children.delete(exe);
			exe.emit("error", new Error(describe(err)));
		});

		all_children.add(exe);
		return exe;
	}

	const child_process = {spawn};

	const readline = {
		createInterface: (options) => {
			let rl = new Emitter();
			options.input.on("line", (line) => rl.emit("line", line));
			options.input.on("close", () => rl.emit("close"));
			rl.close = () => {};
			return rl;
		}
	};

	// --------------------------------------------------------------------------------------------
	// Small things

	const querystring = {
		parse: (s) => {
			let ret = Object.create(null);
			for (let [key, value] of new URLSearchParams(s)) {
				ret[key] = value;
			}
			return ret;
		}
	};

	const util = {
		TextDecoder: TextDecoder,
		TextEncoder: TextEncoder,
	};

	const process = {
		argv: Array.from(startup.argv),
		platform: startup.platform,
		versions: {
			electron: "99.0.0",					// Makes alert_main.js use the modern (promise-based) dialog API.
			tauri: startup.tauri_version,
		},
		// Chromium-based webviews have performance.memory; others have nothing to report. The names are
		// Node's where it has one, and in any case short: the renderer pads them to 12 characters, and
		// throws if one is longer.

		memoryUsage: () => {
			let ret = {};
			if (performance.memory) {
				ret.heapTotal = performance.memory.totalJSHeapSize;
				ret.heapUsed = performance.memory.usedJSHeapSize;
				ret.heapLimit = performance.memory.jsHeapSizeLimit;
			}
			return ret;
		},
	};

	// The renderer looks at global.location.search to get info from the main process. The real thing
	// isn't under our control, so we have a fake, which gets filled in by BrowserWindow.loadFile()

	const fake_global = {
		location: {search: ""},
		gc: undefined,
	};

	// --------------------------------------------------------------------------------------------
	// Electron: IPC.
	//
	// Messages are delivered soon rather than instantly, as with real IPC, since the sender won't be
	// expecting the receiver's code to run in the middle of whatever the sender is doing.

	function ipc_clone(args) {
		try {
			return structuredClone(args);
		} catch (err) {
			return args;
		}
	}

	const ipcMain = new Emitter();
	const ipcRenderer = new Emitter();

	ipcRenderer.send = (channel, ...args) => {
		args = ipc_clone(args);
		queueMicrotask(() => {
			ipcMain.emit(channel, {}, ...args);
		});
	};

	// --------------------------------------------------------------------------------------------
	// Electron: BrowserWindow. There is exactly one window and the native side has already made it;
	// it's hidden until show() is called.

	let the_window = null;

	// Before quitting:
	//
	//		- Writes that matter (saved games, config) must finish, however long that takes. The
	//		  Electron version got this for free, as its writes were synchronous.
	//		- Engine messages (i.e. "quit") and logging get a short while to go through, at most.

	function flush_everything() {

		let best_effort = [];
		for (let exe of all_children) {
			best_effort.push(exe.drained());
		}
		for (let stream of all_streams) {
			best_effort.push(stream.drained());
		}

		return Promise.all([
			fs_idle(),
			Promise.race([
				Promise.all(best_effort).catch(() => {}),
				new Promise(resolve => setTimeout(resolve, 1500)),
			]),
		]);
	}

	// Once we start closing, the native side will quit all by itself if it thinks we have hung (or
	// after a minute, regardless). So it must be told that we're closing - it only knows by itself
	// if the user closed the window, not if they used the Quit menu item - and then, while we're
	// legitimately busy writing things, we keep telling it so.

	let closing_heartbeat = null;
	let closing_announced = Promise.resolve();

	function announce_closing() {
		closing_announced = invoke("app_closing").catch(() => {});
		if (closing_heartbeat === null) {
			closing_heartbeat = setInterval(() => {
				if (fs_pending > 0) {
					invoke("app_still_closing").catch(() => {});
				}
			}, 500);
		}
	}

	function announce_not_closing() {
		clearInterval(closing_heartbeat);
		closing_heartbeat = null;
		closing_announced.then(() => invoke("app_close_cancelled")).catch(() => {});
	}

	// The renderer doesn't act on a "call" message at once; it queues it, and examines the queue every
	// few milliseconds. This returns a promise which resolves when the renderer has acted on every
	// call sent to it so far, by sending one more ("echo", see 95_hub.js) and awaiting the reply.
	//
	// If the renderer isn't in a state to reply, we'll wait forever, which is for the native side's
	// watchdog to deal with.

	let echo_count = 0;

	function renderer_caught_up(win) {
		return new Promise((resolve) => {
			let token = ++echo_count;
			let listener = (event, reply) => {
				if (reply === token) {
					ipcMain.removeListener("echo", listener);
					resolve();
				}
			};
			ipcMain.on("echo", listener);
			win.webContents.send("call", {fn: "echo", args: [token]});
		});
	}

	class BrowserWindow extends Emitter {

		constructor(options) {

			super();
			the_window = this;

			this.options = options || {};
			this.destroyed = false;
			this.close_is_waiting = false;
			this.close_has_begun = false;

			this.webContents = new Emitter();

			this.webContents.send = (channel, ...args) => {
				args = ipc_clone(args);
				queueMicrotask(() => {
					ipcRenderer.emit(channel, {}, ...args);
				});
			};

			this.webContents.setZoomFactor = (z) => {
				invoke("window_set_zoom", {zoom: z}).catch(console.log);
			};

			this.webContents.toggleDevTools = () => {
				invoke("window_toggle_devtools").catch(console.log);
			};
		}

		loadFile(filepath, options) {

			// The page is already loading, since we're running in it. But main.js uses the query to
			// pass some info to the renderer...

			if (options && options.query) {
				fake_global.location.search = "?" + new URLSearchParams(options.query).toString();
			}

			// The "ready-to-show" event is supposed to happen when the page has been rendered. We
			// emit it once everything has loaded and the window has the right size and menu.

			let prepare = async () => {

				await menu_is_set;

				let prefs = this.options.webPreferences || {};
				let zoom = (typeof prefs.zoomFactor === "number" && prefs.zoomFactor > 0) ? prefs.zoomFactor : 1;
				let width = this.options.width;
				let height = this.options.height;

				try {
					await invoke("window_set_zoom", {zoom: zoom});
					if (typeof width === "number" && typeof height === "number") {
						await invoke("window_set_content_size", {width: width, height: height});
					}
				} catch (err) {
					console.log(err);
				}

				this.emit("ready-to-show");

				// Electron Nibbler is created with useContentSize, i.e. the size in the config is the
				// size of the page, not counting the menu bar. The native side is supposed to have
				// allowed for that, but as a last resort, check, and fix if needed. We can only tell
				// once the page has actually been laid out at its new size, which we recognise by
				// the width being right.

				if (typeof width === "number" && typeof height === "number") {
					for (let n = 0; n < 40; n++) {
						await new Promise(resolve => setTimeout(resolve, 50));
						if (Math.abs(width - Math.round(window.innerWidth * zoom)) > 1) {
							continue;
						}
						let dh = height - Math.round(window.innerHeight * zoom);
						if (Math.abs(dh) > 1 && Math.abs(dh) < 200) {
							invoke("window_adjust_size", {dw: 0, dh: dh}).catch(console.log);
						}
						break;
					}
				}
			};

			if (document.readyState === "complete") {
				prepare();
			} else {
				window.addEventListener("load", prepare, {once: true});
			}
		}

		show() {
			invoke("window_show").catch(console.log);
		}

		focus() {
			// Done by show()
		}

		setTitle(s) {
			invoke("window_set_title", {title: String(s)}).catch(console.log);
		}

		isDestroyed() {
			return this.destroyed;
		}

		// In Electron this emits "close", and closes unless a handler prevents it. main.js prevents it the
		// first time, tells the renderer to quit - which shuts down the engine and saves the config - and
		// closes for real once that's done.
		//
		// But we don't let any of that begin until writes already under way are finished. In Electron
		// they would be: its writes are synchronous, so a save has either worked or shown its error
		// before the user can do anything else. If a game has failed to save, and the user hasn't seen
		// the message about it yet, the close is called off. They can try again.
		//
		// "Under way" includes a save that main.js has told the renderer to do, but which the renderer
		// hasn't got round to: see renderer_caught_up().

		close() {

			if (this.destroyed || this.close_is_waiting) {
				return;
			}

			if (this.close_has_begun) {
				this.close_now();
				return;
			}

			this.close_is_waiting = true;
			announce_closing();

			renderer_caught_up(this).then(() => {
				return fs_idle();
			}).then(() => {
				return new Promise(resolve => setTimeout(resolve, 0));		// So that whoever asked for a write has heard how it went.
			}).then(() => {
				this.close_is_waiting = false;
				if (unseen_save_failures > 0) {
					announce_not_closing();
				} else {
					this.close_has_begun = true;
					this.close_now();
				}
			});
		}

		close_now() {
			let event = {
				defaultPrevented: false,
				preventDefault: function() {
					this.defaultPrevented = true;
				}
			};
			this.emit("close", event);
			if (!event.defaultPrevented) {
				this.destroyed = true;
				flush_everything().then(() => invoke("app_exit"));
			}
		}
	}

	// The native side tells us when the user tries to close the window...

	tauri.event.listen("nibbler-close-requested", () => {
		if (the_window) {
			the_window.close();
		} else {
			invoke("app_exit");
		}
	});

	// Files dropped onto the window. (In Electron the renderer handles this with a normal HTML "drop"
	// event, but in a webview that doesn't tell us the file's path.)

	tauri.event.listen("tauri://drag-drop", (event) => {
		let paths = event.payload && event.payload.paths;
		if (Array.isArray(paths) && paths.length > 0 && the_window) {
			the_window.webContents.send("call", {fn: "open", args: [paths[0]]});
		}
	});

	// --------------------------------------------------------------------------------------------
	// Electron: Menu.
	//
	// main.js builds its menu from a big template. We create objects with the same properties that
	// Electron's Menu and MenuItem have (as far as main.js cares), and send a simplified description
	// to the native side, which builds the real menu. When the user clicks an item, the native side
	// tells us its id and we call the click handler from the template.

	let menu_items_by_id = new Map();
	let the_menu = null;
	let menu_is_live = false;
	let menu_items_changed_early = new Set();
	let resolve_menu_is_set;
	let menu_is_set = new Promise((resolve) => {
		resolve_menu_is_set = resolve;
	});

	class MenuItem {

		constructor(template) {

			this.id = `item_${menu_items_by_id.size + 1}`;
			menu_items_by_id.set(this.id, this);

			this.label = typeof template.label === "string" ? template.label : "";
			this.role = template.role;
			this.accelerator = template.accelerator;
			this.click = template.click;
			this.submenu = Array.isArray(template.submenu) ? new Menu(template.submenu) : undefined;

			if (this.submenu) {
				this.type = "submenu";
			} else {
				this.type = template.type || "normal";
			}

			this._checked = template.checked ? true : false;
		}

		get checked() {
			return this.type === "checkbox" ? this._checked : undefined;
		}

		set checked(val) {
			if (this.type !== "checkbox") {
				return;
			}
			this._checked = val ? true : false;
			if (menu_is_live) {
				invoke("menu_set_checked", {id: this.id, checked: this._checked}).catch(console.log);
			} else {
				menu_items_changed_early.add(this);			// The native menu doesn't exist yet, or was sent the old value.
			}
		}

		activate() {		// The user clicked the item or pressed its keyboard shortcut.

			if (this.type === "checkbox") {
				this.checked = !this._checked;		// Native menus toggle themselves, but setting it does no harm.
			}

			if (this.role === "quit") {
				if (the_window) the_window.close();
			} else if (this.role === "toggledevtools") {
				if (the_window) the_window.webContents.toggleDevTools();
			} else if (typeof this.click === "function") {
				Promise.resolve().then(() => this.click(this, the_window, {})).catch((err) => {
					console.log(err);
				});
			}
		}

		description() {

			let label = this.label.replace(/&/g, "&&");			// Since a single & would mark a mnemonic.
			let native_role = ["cut", "copy", "paste"].includes(this.role) ? this.role : null;

			let ret = {
				id: this.id,
				label: label,
				kind: this.type,
				checked: this._checked,
				accelerator: null,
				role: native_role,
				submenu: this.submenu ? this.submenu.items.map(item => item.description()) : [],
			};

			if (this.accelerator && !native_role) {
				if (accelerator_is_native(this.accelerator)) {
					ret.accelerator = this.accelerator;
				} else if (is_windows) {
					ret.label += "\t" + accelerator_for_display(this.accelerator);	// Windows right-aligns whatever is after the tab.
				} else {
					ret.label += "    (" + accelerator_for_display(this.accelerator) + ")";
				}
			}

			return ret;
		}
	}

	class Menu {

		constructor(template) {
			this.items = template.map(t => new MenuItem(t));
		}

		static buildFromTemplate(template) {
			return new Menu(template);
		}

		static setApplicationMenu(menu) {
			the_menu = menu;
			invoke("menu_set", {template: menu.items.map(item => item.description())}).then(() => {
				menu_is_live = true;
				register_accelerators(menu);
				for (let item of menu_items_changed_early) {
					item.checked = item._checked;
				}
				menu_items_changed_early.clear();
			}).catch(console.log).then(resolve_menu_is_set);
		}
	}

	tauri.event.listen("nibbler-menu-click", (event) => {
		let item = menu_items_by_id.get(event.payload);
		if (item) {
			item.activate();
		}
	});

	// Keyboard shortcuts. Electron's accelerators look like "CommandOrControl+Shift+N" or "F5" or "Left".
	// We convert both these, and keyboard events, to a canonical string like "Ctrl+Shift+N".

	const accelerator_modifiers = {
		"commandorcontrol": is_mac ? "Meta" : "Ctrl",
		"cmdorctrl": is_mac ? "Meta" : "Ctrl",
		"control": "Ctrl",
		"ctrl": "Ctrl",
		"command": "Meta",
		"cmd": "Meta",
		"super": "Meta",
		"meta": "Meta",
		"alt": "Alt",
		"option": "Alt",
		"shift": "Shift",
	};

	const accelerator_key_aliases = {
		"esc": "Escape",
		"return": "Enter",
		"plus": "+",
		"del": "Delete",
		"arrowup": "Up",
		"arrowdown": "Down",
		"arrowleft": "Left",
		"arrowright": "Right",
		" ": "Space",
	};

	const key_codes_to_names = {		// For when a keyboard layout produces some character we don't expect.
		"Minus": "-", "Equal": "=", "BracketLeft": "[", "BracketRight": "]", "Backslash": "\\", "Semicolon": ";",
		"Quote": "'", "Backquote": "`", "Comma": ",", "Period": ".", "Slash": "/",
	};

	function canonical_combo(mods, key) {
		let lower = key.toLowerCase();
		if (accelerator_key_aliases[lower]) {
			key = accelerator_key_aliases[lower];
		} else if (key.length === 1) {
			key = key.toUpperCase();
		} else {
			key = key[0].toUpperCase() + key.slice(1);		// e.g. "Backspace", "Home", "F11"
		}
		let ret = "";
		for (let mod of ["Ctrl", "Meta", "Alt", "Shift"]) {
			if (mods.includes(mod)) {
				ret += mod + "+";
			}
		}
		return ret + key;
	}

	function canonical_accelerator(accelerator) {
		let parts = accelerator.split("+");
		let key = parts.pop();
		if (key === "" && parts.length > 0) {				// Something like "Ctrl++"
			parts.pop();
			key = "+";
		}
		let mods = parts.map(s => accelerator_modifiers[s.trim().toLowerCase()]).filter(s => s);
		return canonical_combo(mods, key.trim() || key);
	}

	// Even on the Mac, we handle these ourselves, because the OS would act on them before the webview
	// ever saw them, making it impossible to move around in the FEN box with the keyboard. (Whereas
	// shortcuts involving Cmd are offered to the webview first.)

	const never_native = ["Up", "Down", "Left", "Right", "Home", "End"];

	function accelerator_is_native(accelerator) {
		return native_accelerators && !never_native.includes(canonical_accelerator(accelerator));
	}

	function accelerator_for_display(accelerator) {
		return canonical_accelerator(accelerator).replace("Meta+", is_mac ? "Cmd+" : "Super+");
	}

	function canonical_keyboard_event(event) {

		let key = event.key;

		if (typeof key !== "string" || key === "" || ["Control", "Shift", "Alt", "Meta", "Dead", "Unidentified"].includes(key)) {
			return null;
		}

		if (key.length === 1 && key !== " " && (key.charCodeAt(0) < 33 || key.charCodeAt(0) > 126)) {

			// Not an ASCII character, perhaps the user has a non-Latin keyboard layout active. Fall back
			// to the physical key...

			let code = event.code || "";

			if (code.startsWith("Key") && code.length === 4) {
				key = code[3];
			} else if (code.startsWith("Digit") && code.length === 6) {
				key = code[5];
			} else if (key_codes_to_names[code]) {
				key = key_codes_to_names[code];
			} else {
				return null;
			}
		}

		let mods = [];
		if (event.ctrlKey) mods.push("Ctrl");
		if (event.metaKey) mods.push("Meta");
		if (event.altKey) mods.push("Alt");
		if (event.shiftKey) mods.push("Shift");

		return canonical_combo(mods, key);
	}

	// When the user is typing in a text box (i.e. the FEN box) most keys should do their normal job
	// there rather than trigger a menu item...

	function text_box_wants(event, combo) {
		let ae = document.activeElement;
		if (!ae || (ae.tagName !== "INPUT" && ae.tagName !== "TEXTAREA" && !ae.isContentEditable)) {
			return false;
		}
		if (/^F\d+$/.test(event.key) || event.key === "Escape") {
			return false;
		}
		if (event.altKey) {
			return false;
		}
		if (!event.ctrlKey && !event.metaKey) {
			return true;									// Plain typing, arrows, Home, End, Backspace, etc.
		}
		return [
			"Ctrl+A", "Ctrl+C", "Ctrl+V", "Ctrl+X", "Ctrl+Z", "Ctrl+Y", "Ctrl+Shift+Z", "Ctrl+Left", "Ctrl+Right", "Ctrl+Up", "Ctrl+Down",
			"Ctrl+Shift+Left", "Ctrl+Shift+Right", "Ctrl+Backspace", "Ctrl+Delete", "Ctrl+Home", "Ctrl+End",
		].includes(combo.replace("Meta+", "Ctrl+"));
	}

	let accelerator_table = new Map();						// canonical combo --> MenuItem, for the shortcuts we handle ourselves

	function register_accelerators(menu) {
		for (let item of menu.items) {
			if (item.submenu) {
				register_accelerators(item.submenu);
			} else if (item.accelerator && !["cut", "copy", "paste"].includes(item.role) && !accelerator_is_native(item.accelerator)) {
				accelerator_table.set(canonical_accelerator(item.accelerator), item);
			}
		}
	}

	window.addEventListener("keydown", (event) => {
		let combo = canonical_keyboard_event(event);
		if (!combo) {
			return;
		}
		let item = accelerator_table.get(combo);
		if (!item || text_box_wants(event, combo)) {
			return;
		}
		event.preventDefault();
		item.activate();
	}, true);

	// --------------------------------------------------------------------------------------------
	// Electron: everything else.

	function dialog_filters(options) {
		if (!options || !Array.isArray(options.filters)) {
			return [];
		}
		return options.filters.map(f => ({name: String(f.name), extensions: Array.from(f.extensions || [])}));
	}

	function dialog_args(args) {			// Dialog functions can be called as (win, options) or just (options)
		return (args.length >= 2 ? args[1] : args[0]) || {};
	}

	const electron = {

		ipcMain: ipcMain,
		ipcRenderer: ipcRenderer,
		BrowserWindow: BrowserWindow,
		Menu: Menu,

		app: {
			commandLine: {
				appendSwitch: () => {},
			},
			disableHardwareAcceleration: () => {
				if (!startup.hw_accel_disabled) {				// The native side had to do this before the webview existed.
					throw new Error("Not supported on this platform");
				}
			},
			isReady: () => true,
			on: () => {},
			once: () => {},
			getPath: (name) => {
				if (name !== "userData") {
					throw new Error(`app.getPath("${name}") not supported`);
				}
				return startup.user_data_path;
			},
			getVersion: () => startup.version,
			quit: () => {
				if (the_window) the_window.close();
			},
		},

		screen: {
			getPrimaryDisplay: () => ({scaleFactor: startup.scale_factor}),
		},

		// The dialogs are the promise-returning sort. There can't be sync versions.

		dialog: {

			showOpenDialog: async (...args) => {
				let options = dialog_args(args);
				let properties = Array.isArray(options.properties) ? options.properties : [];
				let files = await invoke("dialog_open", {
					default_path: typeof options.defaultPath === "string" ? options.defaultPath : null,
					directory: properties.includes("openDirectory"),
					multiple: properties.includes("multiSelections"),
					filters: dialog_filters(options),
				});
				if (Array.isArray(files) && files.length > 0) {
					return {canceled: false, filePaths: files};
				} else {
					return {canceled: true, filePaths: []};
				}
			},

			showSaveDialog: async (...args) => {
				let options = dialog_args(args);
				let file = await invoke("dialog_save", {
					default_path: typeof options.defaultPath === "string" ? options.defaultPath : null,
					filters: dialog_filters(options),
				});
				if (typeof file === "string" && file !== "") {
					return {canceled: false, filePath: file};
				} else {
					return {canceled: true, filePath: ""};
				}
			},

			showMessageBox: async (...args) => {
				let options = dialog_args(args);
				await invoke("dialog_message", {
					title: typeof options.title === "string" ? options.title : "Nibbler",
					message: String(options.message),
				});
				return {response: 0};
			},
		},

		clipboard: {
			readText: () => invoke("clipboard_read_text"),			// Returns a promise, as newer Electrons do.
			writeText: (text) => {
				invoke("clipboard_write_text", {text: String(text)}).catch(console.log);
			},
		},

		shell: {
			openExternal: (url) => invoke("open_external", {url: String(url)}).catch(console.log),
			showItemInFolder: (filepath) => {
				invoke("show_item_in_folder", {path: String(filepath)}).catch(console.log);
			},
		},

		webUtils: {
			getPathForFile: (file) => file.path,
		},
	};

	// In debug builds the native side can run a test script once Nibbler has started, and such a
	// script can use this to "click" a menu item, given its labels, e.g. ("Analysis", "Go")

	if (startup.debug) {
		window.nibbler_debug = {
			menu_item: (...labels) => {
				let items = the_menu ? the_menu.items : [];
				let item = null;
				for (let label of labels) {
					item = items.find(o => o.label === label);
					if (!item) {
						throw new Error(`No such menu item: ${labels.join(" > ")}`);
					}
					items = item.submenu ? item.submenu.items : [];
				}
				return item;
			},
			menu_click: (...labels) => {
				window.nibbler_debug.menu_item(...labels).activate();
			},
		};
	}

	ipcMain.once("renderer_ready", () => {
		invoke("dev_run_test_script").catch(() => {});				// Does nothing in release builds.
	});

	// Webviews tend to have a right-click menu with things like "Reload" in it. Electron doesn't.

	window.addEventListener("contextmenu", (event) => {
		let tag = event.target && event.target.tagName;
		if (tag !== "INPUT" && tag !== "TEXTAREA") {
			event.preventDefault();
		}
	});

	// --------------------------------------------------------------------------------------------
	// require()
	//
	// Nibbler's own modules (and main.js) are wrapped in a call to nibbler_define(), which stores a
	// function. The function is run the first time something requires the module. As in Node, each
	// module sees its own "module" and "exports" objects.

	const builtin_modules = {
		"child_process": child_process,
		"electron": electron,
		"fs": fs,
		"path": path,
		"querystring": querystring,
		"readline": readline,
		"util": util,
		"url": {},
	};

	const module_definitions = Object.create(null);
	const loaded_modules = Object.create(null);

	function module_key(name) {								// So "./modules/foo" and "./foo" and "foo.js" are the same thing.
		return name.replace(/\\/g, "/").split("/").pop().replace(/\.js$/, "");
	}

	function require(name) {

		if (builtin_modules[name]) {
			return builtin_modules[name];
		}

		let key = module_key(name);

		if (loaded_modules[key]) {
			return loaded_modules[key].exports;
		}
		if (!module_definitions[key]) {
			throw new Error(`Cannot find module '${name}'`);
		}

		let module = {exports: {}};
		loaded_modules[key] = module;
		module_definitions[key](require, module, module.exports);
		return module.exports;
	}

	// The actual globals we provide...

	window.nibbler_define = (name, fn) => {
		module_definitions[module_key(name)] = fn;
	};

	window.require = require;
	window.Buffer = Buffer;
	window.process = process;
	window.global = fake_global;
	window.__dirname = ".";

})();
