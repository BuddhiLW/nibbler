"use strict";

// Control socket (fork addition). Lets another local program drive this window:
// load a game, go to a position, start or halt the engine.
//
// On by default: a Unix domain socket at $XDG_RUNTIME_DIR/nibbler-control.sock, mode
// 0600, so only the same user can reach it. The environment variable
// NIBBLER_CONTROL_SOCKET names another path, or turns it off with the value "off".
//
// Protocol: one JSON object per line, in both directions.
//
//		--> {"id": 1, "fn": "load_pgn", "args": ["<pgn text>", 22]}
//		<-- {"id": 1, "ok": true}
//
//		--> {"id": 2, "fn": "no_such_thing", "args": []}
//		<-- {"id": 2, "ok": false, "error": "unknown fn", "known": [...]}
//
// "fn" is a name from the table below, never a hub method name taken from the wire:
// the table is the whole surface. "ok" means the call was handed to the renderer's
// input queue; the renderer does not report back.

const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");

// name on the wire --> [hub method, how many arguments it takes at most]

const calls = {
	"load_pgn":				["control_load_pgn", 3],		// pgn text, ply to show (or -1 for the end), comments as a JSON object {ply: text}
	"say":					["control_say", 1],				// free text in the comment box, until the position changes
	"load_fen":				["load_fen", 1],
	"goto_ply":				["control_goto_ply", 1],		// 0 is the root; mainline only
	"goto_root":			["goto_root", 0],
	"goto_end":				["goto_end", 0],
	"next":					["next", 0],
	"prev":					["prev", 0],
	"return_to_main_line":	["return_to_main_line", 0],
	"move":					["move", 1],					// UCI move from the shown position, e.g. "e2e4"
	"new_game":				["new_game", 0],
	"go":					["control_go", 0],
	"halt":					["control_halt", 0],
	"flip":					["toggle_flip", 0],
};

function reply(socket, o) {
	try {
		socket.write(JSON.stringify(o) + "\n");
	} catch (err) {
		// The peer went away; nothing to tell it.
	}
}

function handle_line(win, socket, line) {

	let msg;

	try {
		msg = JSON.parse(line);
	} catch (err) {
		reply(socket, {id: null, ok: false, error: "not JSON"});
		return;
	}

	let id = (msg && msg.id !== undefined) ? msg.id : null;

	if (!msg || typeof msg.fn !== "string" || !Object.prototype.hasOwnProperty.call(calls, msg.fn)) {
		reply(socket, {id: id, ok: false, error: "unknown fn", known: Object.keys(calls)});
		return;
	}

	let [method, max_args] = calls[msg.fn];
	let args = Array.isArray(msg.args) ? msg.args.slice(0, max_args) : [];

	for (let arg of args) {
		if (typeof arg !== "string" && typeof arg !== "number") {
			reply(socket, {id: id, ok: false, error: "args must be strings or numbers"});
			return;
		}
	}

	if (win.isDestroyed()) {
		reply(socket, {id: id, ok: false, error: "window closed"});
		return;
	}

	win.webContents.send("call", {fn: method, args: args});
	reply(socket, {id: id, ok: true});
}

exports.default_path = function() {
	return path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), "nibbler-control.sock");
};

// The first window owns the socket. A second window must not take it away, so the
// path is probed first: only a socket nobody answers on is stale and replaced.

exports.start = function(win, socket_path) {

	let server = null;
	let owner = false;

	let probe = net.connect(socket_path);

	probe.once("connect", () => {
		probe.destroy();
		console.log(`Control socket ${socket_path} belongs to another window; this one has none.`);
	});

	probe.once("error", () => {
		try {
			fs.unlinkSync(socket_path);			// A stale socket from a previous run.
		} catch (err) {
			// Usually: there was none.
		}
		server = listen(win, socket_path);
		owner = true;
	});

	return function stop() {
		if (!owner) {
			return;
		}
		try {
			server.close();
			fs.unlinkSync(socket_path);
		} catch (err) {
			// Already gone.
		}
	};
};

function listen(win, socket_path) {

	let server = net.createServer((socket) => {

		let pending = "";

		socket.setEncoding("utf8");

		socket.on("data", (chunk) => {
			pending += chunk;
			let lines = pending.split("\n");
			pending = lines.pop();
			for (let line of lines) {
				if (line.trim() !== "") {
					handle_line(win, socket, line);
				}
			}
		});

		socket.on("error", () => {});			// A peer that drops the connection is not our problem.
	});

	server.on("error", (err) => {
		console.log(`Control socket failed: ${err.toString()}`);
	});

	server.listen(socket_path, () => {
		try {
			fs.chmodSync(socket_path, 0o600);
		} catch (err) {
			console.log(`Control socket chmod failed: ${err.toString()}`);
		}
		console.log(`Control socket listening at ${socket_path}`);
	});

	return server;
}
