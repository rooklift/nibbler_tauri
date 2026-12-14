"use strict";

nibbler_define("stringify", function(require, module, exports) {		// Tauri: see tauri/shim.js

// Given anything, create a string from it.
// Helps with sending messages over IPC, displaying alerts, etc.

module.exports = (msg) => {

	try {

		if (msg instanceof Error) {
			msg = msg.toString();
		}
		if (typeof msg === "object") {
			msg = JSON.stringify(msg);
		}
		if (typeof msg === "undefined") {
			msg = "undefined";
		}
		msg = msg.toString().trim();
		return msg;

	} catch (err) {

		return "stringify() failed";

	}
};

});
