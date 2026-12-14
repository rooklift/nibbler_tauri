"use strict";

nibbler_define("images", function(require, module, exports) {		// Tauri: see tauri/shim.js

// Tauri: this file differs from the Electron version, because a webview can't simply use a file path as
// an image source, nor check synchronously whether files exist. The built-in pieces are loaded via a
// normal relative URL. For a custom folder, we read each file and make a blob URL from it.
//
// Therefore validate_folder() and load_from() return promises.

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

	loads: 0,

	fully_loaded: function() {
		return this.loads === 12;
	},

	// Given the path of any image file, returns a promise of a URL that can be used as an image source.
	// The promise resolves to null if the file can't be read.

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

	// The promise returned resolves once every sprite has had its source set (not when the images have
	// actually finished loading - for that, see fully_loaded).

	load_from: async function(directory) {

		let new_sprites = Object.create(null);
		let load_id = (sprites.load_id || 0) + 1;

		sprites.load_id = load_id;
		sprites.loads = 0;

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
					return;
				}
			}

			let img = new Image();
			img.addEventListener("load", () => {
				if (sprites.load_id === load_id) {
					sprites.loads++;
				}
			}, {once: true});
			img.addEventListener("error", () => {console.log(`Failed to load image ${base}.svg or ${base}.png`);}, {once: true});
			if (src) {
				img.src = src;
			} else {
				console.log(`Failed to load image ${base}.svg or ${base}.png`);
			}
			img.string_for_bg_style = `url("${img.src}")`;
			new_sprites[c] = img;
		}

		// Only now replace the old sprites, so the drawing code always has a full set...

		for (let c of "KkQqRrBbNnPp") {
			sprites[c] = new_sprites[c];
		}
	},
};

module.exports = sprites;

});
