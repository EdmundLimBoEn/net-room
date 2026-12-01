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
