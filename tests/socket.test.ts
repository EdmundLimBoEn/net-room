import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { Room } from "../src/room";
import { isDefaultLoopbackOrigin, startServer } from "../src/server";

type Packet = {
	type: string;
	call: string;
	event?: string;
	talker?: string | null;
	members?: string[];
	text?: string;
	retryAfter?: number;
};
let server: ReturnType<typeof startServer>;
const sockets: WebSocket[] = [];

beforeEach(() => {
	server = startServer(0, { publicOrigin: "" });
});
afterEach(() => {
	for (const socket of sockets.splice(0)) socket.close();
	server.stop(true);
	mock.restore();
});

async function eventually(predicate: () => boolean) {
	const deadline = performance.now() + 2000;
	while (!predicate() && performance.now() < deadline) await Bun.sleep(5);
	expect(predicate()).toBe(true);
}

async function openSocket(origin?: string) {
	const socket = new WebSocket(
		`ws://127.0.0.1:${server.port}/socket`,
		origin === undefined ? undefined : { headers: { Origin: origin } },
	);
	sockets.push(socket);
	const packets: Packet[] = [];
	socket.onmessage = (event) => packets.push(JSON.parse(event.data));
	await new Promise<void>((resolve, reject) => {
		socket.onopen = () => resolve();
		socket.onerror = reject;
	});
	return { socket, packets };
}

async function connect(call: string) {
	const { socket, packets } = await openSocket();
	const send = (type: string, text?: string) =>
		socket.send(JSON.stringify({ type, call, text }));
	send("join");
	await eventually(() =>
		packets.some((p) => p.event === "joined" && p.call === call),
	);
	return { socket, packets, send };
}

test.each([
	["malformed", "not-a-url"],
	["opaque null", "null"],
	["opaque URL", "data:text/plain,example"],
	["empty", ""],
	["mismatched", "https://example.invalid"],
])("rejects %s Origin with 403", async (_name, origin) => {
	const url = `http://127.0.0.1:${server.port}/socket`;
	expect((await fetch(url, { headers: { Origin: origin } })).status).toBe(403);
});

test.each(["127.0.0.1", "localhost"])(
	"accepts the canonical HTTP port 80 Origin for %s",
	(host) => {
		expect(isDefaultLoopbackOrigin(`http://${host}`, 80)).toBe(true);
		expect(isDefaultLoopbackOrigin(`http://${host}:8796`, 80)).toBe(false);
		expect(isDefaultLoopbackOrigin(`https://${host}`, 80)).toBe(false);
	},
);

test.each(["127.0.0.1", "localhost"])(
	"joins from %s when PUBLIC_ORIGIN is empty",
	async (host) => {
		const { socket, packets } = await openSocket(`http://${host}:${server.port}`);
		socket.send(JSON.stringify({ type: "join", call: "K0EDL" }));
		await eventually(() =>
			packets.some((p) => p.event === "joined" && p.call === "K0EDL"),
		);
	},
);

test("accepts a matching Origin for upgrade", async () => {
	const origin = `http://127.0.0.1:${server.port}`;
	expect(
		(await fetch(`${origin}/socket`, { headers: { Origin: origin } })).status,
	).toBe(426);
	const { socket } = await openSocket(origin);
	expect(socket.readyState).toBe(WebSocket.OPEN);
});

test("rejects a same-host Origin with a different scheme", async () => {
	const response = await fetch(`http://127.0.0.1:${server.port}/socket`, {
		headers: { Origin: `https://127.0.0.1:${server.port}` },
	});
	expect(response.status).toBe(403);
});

test("accepts the configured HTTPS public Origin over HTTP transport", async () => {
	server.stop(true);
	server = startServer(0, { publicOrigin: "https://net.example.com" });
	const { socket } = await openSocket("https://net.example.com");
	expect(socket.readyState).toBe(WebSocket.OPEN);
});

test("rejects HTTP Origin for a configured HTTPS public Origin", async () => {
	server.stop(true);
	server = startServer(0, { publicOrigin: "https://net.example.com" });
	const response = await fetch(`http://127.0.0.1:${server.port}/socket`, {
		headers: { Origin: "http://net.example.com" },
	});
	expect(response.status).toBe(403);
});

test("accepts a socket without an Origin", async () => {
	expect((await fetch(`http://127.0.0.1:${server.port}/socket`)).status).toBe(
		426,
	);
	const { socket } = await openSocket();
	expect(socket.readyState).toBe(WebSocket.OPEN);
});

test("rapid chat is limited per socket independently of floor acquisition", async () => {
	const listener = await connect("K0EDL");
	const sender = await connect("9V1SST");
	sender.send("chat", "first");
	sender.send("chat", "second");
	sender.send("take");
	await eventually(() => listener.packets.some((p) => p.event === "talking"));
	expect(
		listener.packets.filter((p) => p.type === "chat").map((p) => p.text),
	).toEqual(["first"]);
	listener.send("chat", "reply");
	await eventually(() => sender.packets.some((p) => p.text === "reply"));
	sender.send("release");
	await Bun.sleep(260);
	sender.send("chat", "later");
	await eventually(() => listener.packets.some((p) => p.text === "later"));
});

test("rapid floor acquisition is limited and the owner can still release", async () => {
	const listener = await connect("K0EDL");
	const sender = await connect("9V1SST");
	sender.send("take");
	sender.send("take");
	sender.send("release");
	sender.send("take");
	sender.send("chat", "done");
	await eventually(() => listener.packets.some((p) => p.text === "done"));
	expect(
		listener.packets
			.filter((p) => p.event === "talking" || p.event === "released")
			.map((p) => [p.event, p.talker]),
	).toEqual([
		["talking", "9V1SST"],
		["released", null],
	]);
	await eventually(() => sender.packets.some((p) => p.type === "takeCooldown"));
	const cooldown = sender.packets.find((p) => p.type === "takeCooldown");
	expect(cooldown?.retryAfter).toBeGreaterThan(0);
	expect(cooldown?.retryAfter).toBeLessThanOrEqual(500);
	expect(listener.packets.some((p) => p.type === "takeCooldown")).toBe(false);
	listener.send("take");
	await eventually(() =>
		sender.packets.some((p) => p.event === "talking" && p.talker === "K0EDL"),
	);
	listener.send("release");
	await eventually(() =>
		sender.packets.some((p) => p.event === "released" && p.call === "K0EDL"),
	);
	await Bun.sleep(510);
	sender.send("take");
	await eventually(
		() =>
			listener.packets.filter(
				(p) => p.event === "talking" && p.talker === "9V1SST",
			).length === 2,
	);
	sender.send("release");
});

test("disconnect frees the floor during the acquisition cooldown", async () => {
	const listener = await connect("K0EDL");
	const sender = await connect("9V1SST");
	sender.send("take");
	await eventually(() => listener.packets.some((p) => p.event === "talking"));
	sender.socket.close();
	await eventually(() =>
		listener.packets.some((p) => p.event === "left" && p.talker === null),
	);
	listener.send("take");
	await eventually(() =>
		listener.packets.some((p) => p.event === "talking" && p.talker === "K0EDL"),
	);
	listener.send("release");
});

function controlMembershipTimer() {
	server.stop(true);
	const membershipIntervalMs = 123456;
	const realSetTimeout = globalThis.setTimeout;
	const pending: (() => void)[] = [];
	spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) => {
		if (delay !== membershipIntervalMs)
			return realSetTimeout(callback, delay, ...args);
		pending.push(() => callback(...args));
		// Supply a real timer handle for unref/clearTimeout without running the callback.
		const handle = realSetTimeout(() => {}, delay);
		clearTimeout(handle);
		return handle;
	});
	server = startServer(0, { publicOrigin: "", membershipIntervalMs });
	return {
		flush() {
			expect(pending).toHaveLength(1);
			pending.shift()?.();
		},
	};
}

test("membership roster broadcasts are bounded during repeated join/leave churn", async () => {
	const clock = controlMembershipTimer();
	const leaves = spyOn(Room.prototype, "leave");
	const listener = await connect("K0EDL");
	clock.flush();
	for (let batch = 0; batch < 2; batch++) {
		listener.packets.length = 0;
		leaves.mockClear();
		const calls = Array.from(
			{ length: 12 },
			(_, i) => `K1${String.fromCharCode(65 + i)}`,
		);
		const transient = await Promise.all(calls.map(connect));
		for (const peer of transient) peer.socket.close();
		// Client close events alone do not acknowledge server-side roster removal.
		await eventually(() =>
			calls.every((id) =>
				leaves.mock.calls.some(([call]) => call === id),
			),
		);
		const survivor = await connect("K2ABC");
		survivor.send("chat", "ready");
		await eventually(() => listener.packets.some((p) => p.text === "ready"));
		expect(listener.packets.filter((p) => p.type === "state")).toHaveLength(0);
		clock.flush();
		await eventually(() =>
			listener.packets.some((p) => p.members?.join(",") === "K0EDL,K2ABC"),
		);
		expect(listener.packets.filter((p) => p.type === "state")).toHaveLength(1);
		survivor.socket.close();
		await eventually(() =>
			leaves.mock.calls.some(([call]) => call === "K2ABC"),
		);
		clock.flush();
		await eventually(
			() => listener.packets.at(-1)?.members?.join(",") === "K0EDL",
		);
		expect(listener.packets.filter((p) => p.type === "state")).toHaveLength(2);
	}
});

test("newly joined socket receives initial state before the membership broadcast", async () => {
	const clock = controlMembershipTimer();
	const listener = await connect("K0EDL");
	clock.flush();
	listener.send("take");
	await eventually(() => listener.packets.some((p) => p.event === "talking"));
	const newcomer = await connect("9V1SST");
	expect(newcomer.packets[0]).toMatchObject({
		type: "state",
		event: "joined",
		call: "9V1SST",
		members: ["K0EDL", "9V1SST"],
		talker: "K0EDL",
	});
	newcomer.send("chat", "ready");
	await eventually(() => listener.packets.some((p) => p.text === "ready"));
	expect(listener.packets.some((p) => p.members?.includes("9V1SST"))).toBe(
		false,
	);
	clock.flush();
	await eventually(() =>
		listener.packets.some((p) => p.members?.includes("9V1SST")),
	);
	listener.send("release");
});

test("floor release on disconnect is immediate even with a pending membership broadcast", async () => {
	const clock = controlMembershipTimer();
	const listener = await connect("K0EDL");
	const owner = await connect("9V1SST");
	owner.send("take");
	await eventually(() => listener.packets.some((p) => p.event === "talking"));
	owner.socket.close();
	await eventually(() => listener.packets.some((p) => p.event === "released"));
	expect(listener.packets.find((p) => p.event === "released")).toMatchObject({
		talker: null,
		members: ["K0EDL"],
	});
	listener.send("take");
	await eventually(() =>
		listener.packets.some((p) => p.event === "talking" && p.talker === "K0EDL"),
	);
	expect(listener.packets.some((p) => p.event === "left")).toBe(false);
	clock.flush();
	await eventually(() =>
		listener.packets.some((p) => p.event === "left" && p.call === "9V1SST"),
	);
	listener.send("release");
});

function restartWithLimits(maxSockets: number, joinTimeoutMs = 5000) {
	server.stop(true);
	server = startServer(0, { publicOrigin: "", maxSockets, joinTimeoutMs });
}

test("room socket cap includes joined and pending sockets", async () => {
	restartWithLimits(2);
	await connect("K0EDL");
	await openSocket();
	await expect(openSocket()).rejects.toBeDefined();
});

test("join deadline closes pending sockets and returns capacity", async () => {
	restartWithLimits(2, 250);
	const joined = await connect("K0EDL");
	const pending = await openSocket();
	await eventually(() => pending.socket.readyState === WebSocket.CLOSED);
	expect(joined.socket.readyState).toBe(WebSocket.OPEN);
	await connect("9V1SST");
});

test("rejected upgrades return socket capacity", async () => {
	restartWithLimits(1);
	const url = `http://127.0.0.1:${server.port}/socket`;
	expect((await fetch(url)).status).toBe(426);
	await connect("K0EDL");
});

test("pending and joined disconnects return socket capacity", async () => {
	restartWithLimits(1);
	const pending = await openSocket();
	pending.socket.close();
	await eventually(() => pending.socket.readyState === WebSocket.CLOSED);
	const joined = await connect("K0EDL");
	joined.socket.close();
	await eventually(() => joined.socket.readyState === WebSocket.CLOSED);
	await connect("K0EDL");
});
