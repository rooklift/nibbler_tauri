"use strict";

nibbler_define("images", function(require, module, exports) {		// Tauri: see tauri/shim.js

// Tauri: this file differs from the Electron version, because a webview can't simply use a file path as
// an image source, nor check synchronously whether files exist. The built-in pieces are loaded via a
// normal relative URL. For a custom folder, we read each file and make a blob URL from it.
//
// Therefore validate_folder() and load_from() return promises - although loading the built-in pieces
// does all of its work at once, before returning.
//
// The rule that keeps the rest of Nibbler safe is that once startup() has been called, there is always
// a complete set of sprites: a new set only replaces the old one when every sprite of it exists, and
// (for a custom set) has actually loaded.

const fs = require("fs");
const path = require("path");

const builtin_directory = path.join(__dirname, "pieces");

const mime_types = {
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".bmp": "image/bmp",
};

function exists(filepath) {
	return fs.promises.access(filepath).then(() => true, () => false);
}

function piece_basename(c) {			// e.g. "K" for white king, "_K" for black king
	return c === c.toUpperCase() ? c : `_${c.toUpperCase()}`;
}

let sprites = {

	loads: 0,							// How many of the sprites currently in use have finished loading.
	load_id: 0,							// Identifies the most recent call of load_from()
	installed_id: 0,					// Likewise the call whose sprites are currently in use.
	busy: false,						// True while startup() is still deciding which set to use.
	current_board_url: null,
	board_id: 0,						// Identifies the most recent call of board_url()
	release_delay: 10000,

	fully_loaded: function() {
		return this.loads === 12 && !this.busy;
	},

	// Given the path of any image file, returns a promise of a URL that can be used as an image source.
	// The promise resolves to null if the file can't be read. When the URL is no longer needed it
	// should be passed to release_url().

	file_url: function(filepath) {
		if (typeof filepath !== "string" || filepath === "") {
			return Promise.resolve(null);
		}
		return fs.promises.readFile(filepath).then((buf) => {
			let type = mime_types[path.extname(filepath).toLowerCase()] || "";
			return URL.createObjectURL(new Blob([buf], {type: type}));
		}, () => {
			return null;
		});
	},

	// Blob URLs keep their data in memory until revoked. We wait a while before revoking, since
	// something on screen may still be using the old image until the next redraw.

	release_url: function(url) {
		if (typeof url === "string" && url.startsWith("blob:")) {
			setTimeout(() => {
				URL.revokeObjectURL(url);
			}, sprites.release_delay);
		}
	},

	// For the board background: like file_url(), but also releases whatever URL this returned last
	// time, there being only one board. Call with null when reverting to the normal board.
	//
	// If this gets called again before it's finished, the earlier call resolves to undefined, and its
	// caller should do nothing: the later call is the one that says what the board looks like.

	board_url: async function(filepath) {
		let board_id = ++sprites.board_id;
		let url = await sprites.file_url(filepath);
		if (sprites.board_id !== board_id) {
			sprites.release_url(url);
			return undefined;
		}
		sprites.release_url(sprites.current_board_url);
		sprites.current_board_url = url;
		return url;
	},

	validate_folder: async function(directory) {
		if (typeof directory !== "string") {
			return false;
		}
		for (let c of "KkQqRrBbNnPp") {
			let base = piece_basename(c);
			if (!await exists(path.join(directory, `${base}.svg`))) {
				if (!await exists(path.join(directory, `${base}.png`))) {
					return false;
				}
			}
		}
		return true;
	},

	// To be called once, as early as possible. The built-in pieces are set up before this returns.
	// Then, if there's a valid custom folder, its pieces replace them; until that's settled one way
	// or the other, fully_loaded() is false. Returns a promise of whether the custom set got used.

	startup: function(override_directory) {

		sprites.load_from(builtin_directory);

		if (typeof override_directory !== "string") {
			return Promise.resolve(false);
		}

		sprites.busy = true;
		let load_id = sprites.load_id;

		return sprites.validate_folder(override_directory).then((ok) => {
			if (sprites.load_id !== load_id) {			// Someone has chosen a piece set while we were checking the folder.
				return false;							// Theirs is the newer wish.
			}
			return ok ? sprites.load_from(override_directory) : false;
		}).catch((err) => {
			console.log(err);
			return false;
		}).then((replaced) => {
			sprites.busy = false;
			return replaced === true;
		});
	},

	// Returns a promise of:
	//
	//		true		The sprites have been replaced.
	//		false		Some image in the folder couldn't be read, or wasn't an image. Nothing has changed.
	//		null		Some later call overtook this one. Nothing has changed (on this call's account).
	//
	// For the built-in folder the replacement is done before this returns, and the images then load in
	// their own time: see fully_loaded(). For any other folder, we wait until we have all 12 images, loaded
	// and usable, before replacing anything - a custom set with a bad file in it must not leave us with
	// only 11 pieces, forever waiting for the 12th.

	load_from: async function(directory) {

		let new_sprites = Object.create(null);
		let load_id = ++sprites.load_id;
		let loaded = 0;
		let outcomes = [];					// Promises of true / false - whether each image loaded.

		let abandon = () => {
			for (let img of Object.values(new_sprites)) {
				sprites.release_url(img.src);
			}
		};

		for (let c of "KkQqRrBbNnPp") {

			let base = piece_basename(c);
			let src;

			if (directory === builtin_directory) {
				src = `pieces/${base}.png`;
			} else {
				src = await sprites.file_url(path.join(directory, `${base}.svg`));
				if (!src) {
					src = await sprites.file_url(path.join(directory, `${base}.png`));
				}
				if (sprites.load_id !== load_id) {			// Some other call to load_from() has happened meanwhile.
					sprites.release_url(src);
					abandon();
					return null;
				}
				if (!src) {
					console.log(`Failed to read image ${base}.svg or ${base}.png`);
					abandon();
					return false;
				}
			}

			let img = new Image();

			outcomes.push(new Promise((resolve) => {
				img.addEventListener("load", () => {
					loaded++;
					if (sprites.installed_id === load_id) {
						sprites.loads = loaded;
					}
					resolve(true);
				}, {once: true});
				img.addEventListener("error", () => {
					console.log(`Failed to load image ${base}.svg or ${base}.png`);
					resolve(false);
				}, {once: true});
			}));

			img.src = src;
			img.string_for_bg_style = `url("${img.src}")`;
			new_sprites[c] = img;
		}

		if (directory !== builtin_directory) {

			let all_loaded = (await Promise.all(outcomes)).every(ok => ok);

			if (sprites.load_id !== load_id) {
				abandon();
				return null;
			}
			if (!all_loaded) {
				abandon();
				return false;
			}
		}

		// Only now replace the old sprites, so the drawing code always has a full set...

		for (let c of "KkQqRrBbNnPp") {
			if (sprites[c]) {
				sprites.release_url(sprites[c].src);
			}
			sprites[c] = new_sprites[c];
		}

		sprites.loads = loaded;
		sprites.installed_id = load_id;

		return true;
	},
};

module.exports = sprites;

});
