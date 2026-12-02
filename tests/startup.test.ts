import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../src/server";

test("server binds to loopback by default and permits an explicit container bind", () => {
	const previous = process.env.BIND_HOST;
	try {
		delete process.env.BIND_HOST;
		const local = startServer(0);
		try {
			expect(local.hostname).toBe("127.0.0.1");
		} finally {
			local.stop(true);
		}
		process.env.BIND_HOST = "0.0.0.0";
		const container = startServer(0);
		try {
			expect(container.hostname).toBe("0.0.0.0");
		} finally {
			container.stop(true);
		}
	} finally {
		if (previous === undefined) delete process.env.BIND_HOST;
		else process.env.BIND_HOST = previous;
	}
});

test("production startup requires capture.js and a complete build serves it", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "net-room-startup-"));
	try {
		cpSync("web", join(cwd, "web"), { recursive: true });
		cpSync("src", join(cwd, "src"), { recursive: true });
		cpSync("package.json", join(cwd, "package.json"));
		const build = Bun.spawnSync([process.execPath, "run", "build"], { cwd });
		if (build.exitCode !== 0) {
			console.error(build.stdout.toString(), build.stderr.toString());
		}
		expect(build.exitCode).toBe(0);

		const capture = join(cwd, "dist/capture.js");
		const omitted = join(cwd, "capture.js");
		renameSync(capture, omitted);

		const cmd = [process.execPath, join(import.meta.dir, "../src/server.ts")];
		const env = { ...process.env, PORT: "0", PUBLIC_ORIGIN: "" };
		const missing = Bun.spawnSync(cmd, { cwd, env, timeout: 2000 });
		expect(missing.exitCode).toBe(1);
		expect(missing.stderr.toString()).toContain(
			"Missing browser assets: dist/capture.js",
		);
		expect(missing.stderr.toString()).toContain("bun run build");

		renameSync(omitted, capture);
		const reservation = Bun.serve({ port: 0, fetch: () => new Response() });
		const port = reservation.port;
		reservation.stop(true);
		const server = Bun.spawn(cmd, { cwd, env: { ...env, PORT: String(port) } });
		try {
			const base = `http://127.0.0.1:${port}`;
			const deadline = performance.now() + 3000;
			let health: Response | undefined;
			while (performance.now() < deadline && server.exitCode === null) {
				health = await fetch(`${base}/health`).catch(() => undefined);
				if (health) break;
				await Bun.sleep(20);
			}
			expect(health?.status).toBe(200);
			expect(await health?.text()).toBe("ok");
			for (const path of ["/", "/index.html"]) {
				const page = await fetch(`${base}${path}`);
				expect(page.status).toBe(200);
				expect(page.headers.get("Content-Security-Policy")).toBe(
					"frame-ancestors 'self'",
				);
				await page.text();
			}
			const response = await fetch(`${base}/capture.js`);
			expect(response.status).toBe(200);
			expect(await response.text()).toBe(await Bun.file(capture).text());
		} finally {
			server.kill();
			await server.exited;
		}
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
