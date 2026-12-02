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

function runJoinedSmoke(unexpectedClose) {
	return Bun.spawnSync({
		cmd: [
			process.execPath,
			"--eval",
			`
			const schedule = globalThis.setTimeout;
			globalThis.setTimeout = (callback, delay) =>
				schedule(callback, delay === 12000 ? 250 : delay);
			const stations = [];
			let talker;
			globalThis.WebSocket = class {
				constructor() {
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
								if (station !== this) station.deliver(data.buffer);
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
					} else if (message.type === "chat") {
						for (const station of stations) {
							station.deliver({ ...message, call: this.call });
						}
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
