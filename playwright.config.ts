import { defineConfig } from "@playwright/test";
const externalURL = process.env.PLAYWRIGHT_BASE_URL;

export default defineConfig({
	testDir: "tests",
	testMatch: "**/*.spec.ts",
	workers: 1,
	use: {
		baseURL: externalURL ?? "http://127.0.0.1:18796",
		permissions: ["microphone"],
		launchOptions: {
			args: [
				"--use-fake-device-for-media-stream",
				"--use-fake-ui-for-media-stream",
			],
		},
	},
	webServer: externalURL
		? undefined
		: {
				command: "PORT=18796 bun start",
				env: { PUBLIC_ORIGIN: "http://127.0.0.1:18796" },
				url: "http://127.0.0.1:18796/health",
			},
});
