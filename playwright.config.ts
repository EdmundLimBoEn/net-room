import { defineConfig } from "@playwright/test";
export default defineConfig({
	testDir: "tests",
	testMatch: "**/*.spec.ts",
	workers: 1,
	use: {
		baseURL: "http://127.0.0.1:18796",
		permissions: ["microphone"],
		launchOptions: {
			args: [
				"--use-fake-device-for-media-stream",
				"--use-fake-ui-for-media-stream",
			],
		},
	},
	webServer: {
		command: "PORT=18796 bun start",
		env: { PUBLIC_ORIGIN: "http://127.0.0.1:18796" },
		url: "http://127.0.0.1:18796/health",
	},
});
