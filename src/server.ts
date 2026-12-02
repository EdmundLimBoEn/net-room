import type { ServerWebSocket } from "bun";
import { AudioRelay } from "./audio-relay";
import { Room, normalizeCall } from "./room";
const seconds = Number(process.env.TALK_LIMIT_SECONDS ?? 180);
if (!Number.isInteger(seconds) || seconds < 1 || seconds > 86400)
	throw Error("Invalid TALK_LIMIT_SECONDS");
type SocketData = {
	call: string;
	nextChat: number;
	nextTake: number;
	joinTimer?: ReturnType<typeof setTimeout>;
};
type Peer = ServerWebSocket<SocketData>;
const CHAT_INTERVAL_MS = 250;
const TAKE_INTERVAL_MS = 500;
const MEMBERSHIP_INTERVAL_MS = 250;
const assets = new Set([
	"/index.html",
	"/style.css",
	"/app.js",
	"/capture.js",
]);

export function isDefaultLoopbackOrigin(origin: string, port: number) {
	return (
		origin === new URL(`http://127.0.0.1:${port}`).origin ||
		origin === new URL(`http://localhost:${port}`).origin
	);
}

export function startServer(
	port = Number(process.env.PORT ?? 8796),
	{
		hostname = process.env.BIND_HOST || "127.0.0.1",
		publicOrigin = process.env.PUBLIC_ORIGIN,
		maxSockets = 64,
		joinTimeoutMs = 5000,
		membershipIntervalMs = MEMBERSHIP_INTERVAL_MS,
	} = {},
) {
	if (publicOrigin) {
		if (!URL.canParse(publicOrigin)) throw Error("Invalid PUBLIC_ORIGIN");
		const parsed = new URL(publicOrigin);
		if (
			!["http:", "https:"].includes(parsed.protocol) ||
			parsed.origin !== publicOrigin
		)
			throw Error("Invalid PUBLIC_ORIGIN");
	}
	let admitted = 0;
	const peers = new Map<string, Peer>();
	const audioRelay = new AudioRelay();
	let membershipTimer: ReturnType<typeof setTimeout> | undefined;
	let pendingMembership: { event: string; call: string };
	const stateMessage = (event: string, call: string) =>
		JSON.stringify({ type: "state", ...room.snapshot(), event, call });
	const room = new Room(seconds * 1000, (event, call) => {
		if (event !== "joined" && event !== "left") {
			const message = stateMessage(event, call);
			for (const peer of peers.values()) peer.send(message);
			return;
		}
		if (event === "joined") peers.get(call)?.send(stateMessage(event, call));
		if (peers.size === 0) {
			clearTimeout(membershipTimer);
			membershipTimer = undefined;
			return;
		}
		pendingMembership = { event, call };
		// Keep a fixed window so continuous churn cannot postpone roster updates.
		membershipTimer ??= setTimeout(() => {
			membershipTimer = undefined;
			const { event, call } = pendingMembership;
			const message = stateMessage(event, call);
			for (const [id, peer] of peers) {
				if (event !== "joined" || id !== call) peer.send(message);
			}
		}, membershipIntervalMs).unref();
	});
	return Bun.serve<SocketData>({
		hostname,
		port,
		fetch(req, server) {
			const url = new URL(req.url);
			if (url.pathname === "/socket") {
				const origin = req.headers.get("origin");
				if (origin !== null) {
					try {
						const parsed = new URL(origin);
						if (
							parsed.origin === "null" ||
							parsed.origin !== origin ||
							(publicOrigin
								? parsed.origin !== publicOrigin
								: !isDefaultLoopbackOrigin(parsed.origin, server.port))
						)
							return new Response(null, { status: 403 });
					} catch {
						return new Response(null, { status: 403 });
					}
				}
				if (admitted >= maxSockets)
					return new Response(null, { status: 503 });
				admitted++;
				let upgraded = false;
				try {
					upgraded = server.upgrade(req, {
						data: { call: "", nextChat: 0, nextTake: 0 },
					});
					if (upgraded) return;
					return new Response(null, { status: 426 });
				} finally {
					if (!upgraded) admitted--;
				}
			}
			if (url.pathname === "/health") return new Response("ok");
			const path = url.pathname === "/" ? "/index.html" : url.pathname;
			if (!assets.has(path)) return new Response(null, { status: 404 });
			return new Response(Bun.file(`dist${path}`), {
				headers: {
					"Cache-Control": "no-cache",
					...(path === "/index.html" && {
						"Content-Security-Policy": "frame-ancestors 'self'",
					}),
				},
			});
		},
		websocket: {
			idleTimeout: 30,
			sendPings: true,
			maxPayloadLength: 4096,
			backpressureLimit: 65536,
			closeOnBackpressureLimit: true,
			open(peer) {
				peer.data.joinTimer = setTimeout(() => peer.terminate(), joinTimeoutMs);
			},
			message(peer, data) {
				const call = peer.data.call;
				if (typeof data !== "string") {
					if (data.byteLength === 640 && room.owns(call))
						audioRelay.forward(peer, data, peers.values());
					return;
				}
				let msg: {
					type?: unknown;
					call?: unknown;
					text?: unknown;
					id?: unknown;
					press?: unknown;
				} | null;
				try {
					msg = JSON.parse(data);
				} catch {
					return;
				}
				if (!call && msg?.type === "join") {
					const id = normalizeCall(msg.call);
					if (!id || peers.has(id)) {
						peer.send(
							JSON.stringify({
								type: "error",
								code: id ? "duplicate" : "invalid",
							}),
						);
						return;
					}
					clearTimeout(peer.data.joinTimer);
					peer.data.call = id;
					peers.set(id, peer);
					room.join(id);
				} else if (call && msg?.type === "take") {
					const now = performance.now();
					if (room.talker) return;
					if (now < peer.data.nextTake) {
						peer.send(
							JSON.stringify({
								type: "takeCooldown",
								press: typeof msg.press === "number" ? msg.press : undefined,
								retryAfter: Math.ceil(peer.data.nextTake - now),
							}),
						);
						return;
					}
					if (room.take(call)) peer.data.nextTake = now + TAKE_INTERVAL_MS;
				} else if (call && msg?.type === "release") room.release(call);
				else if (
					call &&
					msg?.type === "chat" &&
					typeof msg.text === "string" &&
					msg.text.trim()
				) {
					const now = performance.now();
					if (now < peer.data.nextChat) return;
					peer.data.nextChat = now + CHAT_INTERVAL_MS;
					const packet = JSON.stringify({
						type: "chat",
						call,
						text: msg.text.trim().slice(0, 240),
						id: typeof msg.id === "number" ? msg.id : undefined,
					});
					for (const other of peers.values()) other.send(packet);
				}
			},
			close(peer) {
				clearTimeout(peer.data.joinTimer);
				admitted--;
				const call = peer.data.call;
				if (peers.delete(call)) room.leave(call);
			},
		},
	});
}

if (import.meta.main) {
	const missing = [];
	for (const path of assets) {
		if (!(await Bun.file(`dist${path}`).exists())) missing.push(`dist${path}`);
	}
	if (missing.length) {
		console.error(
			`Missing browser assets: ${missing.join(", ")}. Run bun run build before starting the server.`,
		);
		process.exit(1);
	}
	startServer();
}
