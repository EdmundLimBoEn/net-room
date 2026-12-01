import assert from "node:assert/strict";
import { randomInt } from "node:crypto";

const target = new URL(process.argv[2] ?? "http://127.0.0.1:8796");
assert.ok(["http:", "https:"].includes(target.protocol));
const endpoint = new URL("/socket", target);
endpoint.protocol = target.protocol === "https:" ? "wss:" : "ws:";
const sockets = [];
const deadline = setTimeout(() => {
	console.error("Smoke timed out");
	process.exit(1);
}, 12000);
async function client(call) {
	const socket = new WebSocket(endpoint);
	sockets.push(socket);
	socket.binaryType = "arraybuffer";
	const inbox = [];
	let notify;
	let closed;
	socket.onmessage = ({ data }) => {
		inbox.push(
			typeof data === "string" ? JSON.parse(data) : new Uint8Array(data),
		);
		notify?.();
	};
	await new Promise((resolve, reject) => {
		socket.onclose = ({ code }) => {
			closed = Error(`Station ${call} socket closed (code ${code})`);
			notify?.();
			reject(closed);
		};
		socket.onopen = resolve;
		socket.onerror = () => reject(Error("Connection failed"));
	});
	function send(type, extra = {}) {
		socket.send(JSON.stringify({ type, ...extra }));
	}
	async function until(matches) {
		for (;;) {
			while (inbox.length) {
				const m = inbox.shift();
				if (m.type === "error") throw Error(m.code);
				if (matches(m)) return m;
			}
			if (closed) throw closed;
			await new Promise((resolve) => {
				notify = resolve;
			});
		}
	}
	send("join", { call });
	await until((m) => m.members?.includes(call));
	return { socket, send, until };
}
try {
	const suffix = Array.from({ length: 3 }, () =>
		String.fromCharCode(65 + randomInt(26)),
	).join("");
	const first = `K0${suffix}`,
		second = `K1${suffix}`;
	const a = await client(first),
		b = await client(second);
	await a.until((m) => m.members?.includes(second));
	a.send("take");
	await b.until((m) => m.talker === first);
	b.send("take");
	b.socket.send(new Uint8Array(640).fill(9));
	b.send("chat", { text: "Smoke check" });
	await a.until((m) => {
		assert.ok(!(m instanceof Uint8Array), "Locked station transmitted");
		assert.ok(!m.talker || m.talker === first);
		return m.type === "chat" && m.call === second;
	});
	const frame = new Uint8Array(640).fill(17);
	a.socket.send(frame);
	assert.deepEqual(await b.until((m) => m instanceof Uint8Array), frame);
	a.socket.close();
	await b.until(
		(m) => m.type === "state" && !m.talker && !m.members.includes(first),
	);
	console.log(
		"PASS sign-in, roster, floor lock, audio relay, disconnect release",
	);
} finally {
	clearTimeout(deadline);
	for (const socket of sockets) socket.close();
}
