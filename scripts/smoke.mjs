import assert from "node:assert/strict";
import { randomInt } from "node:crypto";

const target = new URL(process.argv[2] ?? "http://127.0.0.1:8796");
assert.ok(["http:", "https:"].includes(target.protocol));
const endpoint = new URL("/socket", target);
endpoint.protocol = target.protocol === "https:" ? "wss:" : "ws:";
// The direct loopback probe must work even with a configured public origin.
const directProbe = target.protocol === "http:" && target.hostname === "127.0.0.1";
const sockets = [];
const expectedCloses = new Set();
const failure = Promise.withResolvers();
let unexpectedClose;
const deadline = setTimeout(() => {
	console.error("Smoke timed out");
	process.exit(1);
}, 12000);
async function client(call) {
	const socket = new WebSocket(
		endpoint,
		directProbe ? undefined : { headers: { Origin: target.origin } },
	);
	sockets.push(socket);
	socket.binaryType = "arraybuffer";
	const inbox = [];
	let notify;
	socket.onmessage = ({ data }) => {
		inbox.push(
			typeof data === "string" ? JSON.parse(data) : new Uint8Array(data),
		);
		notify?.();
	};
	socket.onclose = ({ code }) => {
		if (!expectedCloses.has(socket) && !unexpectedClose) {
			unexpectedClose = Error(`Station ${call} socket closed (code ${code})`);
			failure.reject(unexpectedClose);
		}
	};
	await Promise.race([
		failure.promise,
		new Promise((resolve, reject) => {
			socket.onopen = resolve;
			socket.onerror = () => reject(Error("Connection failed"));
		}),
	]);
	function send(type, extra = {}) {
		socket.send(JSON.stringify({ type, ...extra }));
	}
	async function until(matches) {
		for (;;) {
			if (unexpectedClose) throw unexpectedClose;
			while (inbox.length) {
				const m = inbox.shift();
				if (m.type === "error") throw Error(m.code);
				if (matches(m)) return m;
			}
			await Promise.race([
				failure.promise,
				new Promise((resolve) => {
					notify = resolve;
				}),
			]);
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
	const chatText = "Smoke check";
	b.send("chat", { text: chatText });
	const waveform = [0x1234, -0x2345, 0x3456, -0x4567];
	const frame = new Uint8Array(640);
	const pcm = new DataView(frame.buffer);
	for (let i = 0; i < 320; i++)
		pcm.setInt16(i * 2, waveform[i % waveform.length], true);
	a.socket.send(frame);
	const chat = await a.until((m) => {
		assert.ok(!(m instanceof Uint8Array), "Locked station transmitted");
		assert.ok(!m.talker || m.talker === first);
		return m.type === "chat" && m.call === second;
	});
	assert.equal(chat.text, chatText, "Chat text mismatch");
	assert.deepEqual(
		await b.until((m) => m instanceof Uint8Array),
		frame,
		"PCM frame mismatch",
	);
	expectedCloses.add(a.socket);
	a.socket.close();
	await b.until(
		(m) => m.type === "state" && !m.talker && !m.members.includes(first),
	);
	console.log(
		"PASS sign-in, roster, floor lock, audio relay, disconnect release",
	);
} finally {
	clearTimeout(deadline);
	for (const socket of sockets) {
		expectedCloses.add(socket);
		socket.close();
	}
}
