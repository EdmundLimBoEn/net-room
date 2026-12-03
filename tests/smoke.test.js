import { expect, test } from "bun:test";

test("smoke reports a station's early socket close before the watchdog", () => {
	const result = Bun.spawnSync({
		cmd: [
			process.execPath,
			"--eval",
			`
			const schedule = globalThis.setTimeout;
			globalThis.setTimeout = (callback, delay) =>
				schedule(callback, delay === 12000 ? 100 : delay);
			globalThis.WebSocket = class {
				constructor() {
					queueMicrotask(() => this.onopen());
				}
				send() {
					queueMicrotask(() => this.onclose?.({ code: 1006 }));
				}
				close() {}
			};
			await import("./scripts/smoke.mjs");
			`,
		],
		stdout: "pipe",
		stderr: "pipe",
	});

	expect(result.exitCode).toBe(1);
	const stderr = result.stderr.toString();
	expect(stderr).toMatch(/Station K0[A-Z]{3} socket closed \(code 1006\)/);
	expect(stderr).not.toContain("Smoke timed out");
});

function runJoinedSmoke(
	unexpectedClose,
	target,
	publicOrigin,
	delayedChat = false,
	chatText,
	swapAudioBytes = false,
) {
	return Bun.spawnSync({
		cmd: [
			process.execPath,
			"--eval",
			`
			const schedule = globalThis.setTimeout;
			globalThis.setTimeout = (callback, delay) =>
				schedule(callback, delay === 12000 ? (${delayedChat} ? 2000 : 250) : delay);
			const stations = [];
			const target = ${JSON.stringify(target)};
			const publicOrigin = ${JSON.stringify(publicOrigin)};
			if (target) process.argv[2] = target;
			let talker;
			globalThis.WebSocket = class {
				constructor(_endpoint, options) {
					const origin = options?.headers?.Origin;
					if (origin !== undefined && origin !== publicOrigin) {
						queueMicrotask(() => this.onerror());
						return;
					}
					stations.push(this);
					queueMicrotask(() => this.onopen());
				}
				deliver(message) {
					queueMicrotask(() => this.onmessage({
						data: message instanceof ArrayBuffer ? message : JSON.stringify(message),
					}));
				}
				state() {
					for (const station of stations) {
						if (!station.closed) station.deliver({
							type: "state",
							members: stations.filter(s => !s.closed).map(s => s.call),
							talker,
						});
					}
				}
				send(data) {
					if (typeof data !== "string") {
						if (talker === this.call) {
							for (const station of stations) {
								if (station !== this) {
									const frame = data.slice();
									if (${swapAudioBytes}) {
										for (let i = 0; i < frame.length; i += 2)
											[frame[i], frame[i + 1]] = [frame[i + 1], frame[i]];
									}
									station.deliver(frame.buffer);
								}
							}
						}
						return;
					}
					const message = JSON.parse(data);
					if (message.type === "join") {
						this.call = message.call;
						this.state();
					} else if (message.type === "take" && !talker) {
						if (${unexpectedClose}) {
							this.closed = true;
							queueMicrotask(() => this.onclose({ code: 1006 }));
							return;
						}
						talker = this.call;
						this.state();
						if (${delayedChat}) schedule(() => {
							talker = undefined;
							this.state();
						}, 1000);
					} else if (message.type === "chat") {
						const deliverChat = () => {
							for (const station of stations) {
								station.deliver({
									...message,
									call: this.call,
									text: ${chatText === undefined ? "message.text" : JSON.stringify(chatText ?? undefined)},
								});
							}
						};
						if (${delayedChat}) schedule(deliverChat, 1100);
						else deliverChat();
					}
				}
				close() {
					if (this.closed) return;
					this.closed = true;
					if (talker === this.call) talker = undefined;
					queueMicrotask(() => this.onclose({ code: 1000 }));
					this.state();
				}
			};
			await import("./scripts/smoke.mjs");
			`,
		],
		stdout: "pipe",
		stderr: "pipe",
	});
}

test("smoke reports A's unexpected close while waiting on B", () => {
	const result = runJoinedSmoke(true);
	expect(result.exitCode).toBe(1);
	const stderr = result.stderr.toString();
	expect(stderr).toMatch(/Station K0[A-Z]{3} socket closed \(code 1006\)/);
	expect(stderr).not.toContain("Smoke timed out");
});

test("smoke accepts A's planned disconnect and floor release", () => {
	const result = runJoinedSmoke(false);
	expect(result.exitCode).toBe(0);
	expect(result.stdout.toString()).toContain("PASS");
	expect(result.stderr.toString()).not.toContain("Smoke timed out");
});

test("public smoke accepts the matching page Origin", () => {
	const result = runJoinedSmoke(
		false,
		"https://net.example.com/room",
		"https://net.example.com",
	);
	expect(result.exitCode).toBe(0);
	expect(result.stdout.toString()).toContain("PASS");
});

test("public smoke fails when the page Origin is not accepted", () => {
	const result = runJoinedSmoke(
		false,
		"https://net.example.com",
		"https://other.example.com",
	);
	expect(result.exitCode).toBe(1);
	expect(result.stderr.toString()).toContain("Connection failed");
	expect(result.stdout.toString()).not.toContain("PASS");
});

test("direct loopback smoke works with a configured public Origin", () => {
	const result = runJoinedSmoke(
		false,
		"http://127.0.0.1:8796",
		"https://net.example.com",
	);
	expect(result.exitCode).toBe(0);
	expect(result.stdout.toString()).toContain("PASS");
});

test("smoke accepts a one-second floor with a delayed chat marker", () => {
	const result = runJoinedSmoke(false, undefined, undefined, true);
	expect(result.exitCode).toBe(0);
	expect(result.stdout.toString()).toContain("PASS");
});

for (const [label, chatText] of [
	["missing", null],
	["empty", ""],
	["incorrect", "Wrong text"],
]) {
	test(`smoke fails when chat text is ${label}`, () => {
		const result = runJoinedSmoke(false, undefined, undefined, false, chatText);
		expect(result.exitCode).toBe(1);
		expect(result.stderr.toString()).toContain("Chat text mismatch");
		expect(result.stdout.toString()).not.toContain("PASS");
	});
}

test("smoke rejects a relay that swaps PCM sample bytes", () => {
	const result = runJoinedSmoke(false, undefined, undefined, false, undefined, true);
	expect(result.exitCode).toBe(1);
	expect(result.stderr.toString()).toContain("PCM frame mismatch");
	expect(result.stdout.toString()).not.toContain("PASS");
});
