import { test, expect, type Page } from "@playwright/test";
import { s } from "../web/strings";

for (const [name, width, height] of [
	["desktop", 1280, 840],
	["phone", 390, 844],
] as const) {
	test(`${name} room`, async ({ browser, page, baseURL }) => {
		const listener = await browser.newPage({
			baseURL,
			permissions: ["microphone"],
		});
		await listener.addInitScript(() => {
			const start = AudioBufferSourceNode.prototype.start;
			AudioBufferSourceNode.prototype.start = function (...args) {
				if (this.buffer?.getChannelData(0).some((x) => Math.abs(x) > 0.001))
					document.body.dataset.heard = "yes";
				return start.apply(this, args);
			};
		});
		const shot = async (state: string) => {
			if (process.env.SCREENSHOTS)
				await page.screenshot({
					path: `docs/screenshots/${name}-${state}.png`,
					fullPage: true,
				});
		};
		async function join(p: Page, id: string) {
			await p.getByLabel(s.call, { exact: true }).fill(id);
			await p.getByRole("button", { name: s.join }).click();
			await expect(p.locator("#room")).toBeVisible();
		}
		await page.setViewportSize({ width, height });
		try {
			await page.goto("/");
			await shot("sign-in");
			await listener.goto("/");
			await join(listener, "9V1SST");
			await join(page, "K0EDL");
			await expect(page.locator("#count")).toHaveText("2");
			await shot("idle");
			const touch =
				name === "phone" ? await page.context().newCDPSession(page) : null;
			if (touch) {
				const bounds = await page.locator("#ptt").boundingBox();
				if (!bounds) throw Error("Missing talk button");
				await touch.send("Input.dispatchTouchEvent", {
					type: "touchStart",
					touchPoints: [
						{ x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 },
					],
				});
			} else await page.keyboard.down("Space");
			await expect(page.locator("#action")).toHaveText(s.release);
			await expect(listener.locator("#ptt")).toBeDisabled();
			await listener.keyboard.down("Space");
			await listener.keyboard.up("Space");
			await expect(listener.locator("body")).toHaveAttribute(
				"data-heard",
				"yes",
			);
			await shot("talking");
			if (touch)
				await touch.send("Input.dispatchTouchEvent", {
					type: "touchEnd",
					touchPoints: [],
				});
			else await page.keyboard.up("Space");
			await expect(listener.locator("#ptt")).toBeEnabled();
			await listener.locator("#ptt").hover();
			await listener.mouse.down();
			await expect(page.locator("#ptt")).toBeDisabled();
			await shot("locked");
			await listener.close();
			await expect(page.locator("#ptt")).toBeEnabled();
		} finally {
			if (!listener.isClosed()) await listener.close();
		}
	});
}

for (const releaseEarly of [false, true]) {
	test(
		releaseEarly
			? "releasing before cooldown expiry cancels the retry"
			: "holding through cooldown expiry acquires the floor",
		async ({ page }) => {
			const takes: number[] = [];
			let cooldowns = 0;
			page.on("websocket", (socket) => {
				socket.on("framesent", ({ payload }) => {
					if (typeof payload !== "string") return;
					const packet = JSON.parse(payload);
					if (packet.type === "take") takes.push(packet.press);
				});
				socket.on("framereceived", ({ payload }) => {
					if (
						typeof payload === "string" &&
						JSON.parse(payload).type === "takeCooldown"
					)
						cooldowns++;
				});
			});
			await page.goto("/");
			await page.getByLabel(s.call, { exact: true }).fill("K0EDL");
			await page.getByRole("button", { name: s.join }).click();
			await expect(page.locator("#room")).toBeVisible();
			await page.keyboard.down("Space");
			await expect(page.locator("#action")).toHaveText(s.release);
			await page.keyboard.up("Space");
			await expect(page.locator("#action")).toHaveText(s.hold);
			await page.keyboard.down("Space");
			await expect.poll(() => cooldowns, { intervals: [10] }).toBe(1);
			if (releaseEarly) {
				await page.keyboard.up("Space");
				await page.waitForTimeout(550);
				expect(takes).toHaveLength(2);
				await expect(page.locator("#action")).toHaveText(s.hold);
			} else {
				await expect(page.locator("#action")).toHaveText(s.release);
				expect(takes).toHaveLength(3);
				expect(takes[2]).toBe(takes[1]);
				await page.keyboard.up("Space");
				await expect(page.locator("#action")).toHaveText(s.hold);
			}
		},
	);
}

test("two rapid chat submissions retain the rejected draft", async ({ page }) => {
	await page.goto("/");
	await page.getByLabel(s.call, { exact: true }).fill("K0EDL");
	await page.getByRole("button", { name: s.join }).click();
	await expect(page.locator("#room")).toBeVisible();
	const draft = page.getByLabel(s.chat);
	const log = page.getByRole("log");
	await draft.evaluate((input: HTMLInputElement) => {
		// Submit both drafts in one browser task, before the first echo arrives.
		for (const text of ["first", "second"]) {
			input.value = text;
			input.dispatchEvent(new Event("input", { bubbles: true }));
			input.form?.requestSubmit();
		}
	});
	await expect(log).toContainText("K0EDL · first");
	await page.waitForTimeout(260);
	await expect(log).not.toContainText("K0EDL · second");
	await expect(draft).toHaveValue("second");
	await draft.press("Enter");
	await expect(log).toContainText("K0EDL · second");
	await expect(draft).toHaveValue("");
});

test("chat echo preserves text edited after submission", async ({ page }) => {
	await page.goto("/");
	await page.getByLabel(s.call, { exact: true }).fill("K0EDL");
	await page.getByRole("button", { name: s.join }).click();
	await expect(page.locator("#room")).toBeVisible();
	const draft = page.getByLabel(s.chat);
	await draft.evaluate((input: HTMLInputElement) => {
		input.value = "  accepted  ";
		input.form?.requestSubmit();
		input.value = "next draft";
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await expect(page.getByRole("log")).toContainText("K0EDL · accepted");
	await expect(draft).toHaveValue("next draft");
});

test("leaving clears an unsent chat draft before another operator joins", async ({
	page,
}) => {
	await page.goto("/");
	const call = page.getByLabel(s.call, { exact: true });
	const draft = page.getByLabel(s.chat);
	await call.fill("K0EDL");
	await page.getByRole("button", { name: s.join }).click();
	await expect(page.locator("#identity")).toHaveText("K0EDL");
	await draft.fill("unsent draft");
	await expect(draft).toHaveValue("unsent draft");
	await page.getByRole("button", { name: s.leave }).click();
	await expect(page.locator("#login")).toBeVisible();
	await call.fill("9V1SST");
	await page.getByRole("button", { name: s.join }).click();
	await expect(page.locator("#identity")).toHaveText("9V1SST");
	await expect(draft).toHaveValue("");
});

test("a late microphone grant cannot take over a newer join", async ({
	page,
}) => {
	await page.addInitScript(() => {
		const getUserMedia = navigator.mediaDevices.getUserMedia.bind(
			navigator.mediaDevices,
		);
		let requests = 0;
		navigator.mediaDevices.getUserMedia = async (constraints) => {
			const request = ++requests;
			if (request === 1) {
				document.body.dataset.permissionPending = "yes";
				await new Promise<void>((resolve) => {
					window.addEventListener("grant-first-mic", () => resolve(), {
						once: true,
					});
				});
			}
			const stream = await getUserMedia(constraints);
			const track = stream.getAudioTracks()[0];
			const stop = track.stop.bind(track);
			track.stop = () => {
				stop();
				document.body.setAttribute(`data-stopped-${request}`, track.readyState);
			};
			return stream;
		};
	});
	const sockets: import("@playwright/test").WebSocket[] = [];
	page.on("websocket", (socket) => sockets.push(socket));
	await page.goto("/");
	await page.getByLabel(s.call, { exact: true }).fill("K0EDL");
	await page.getByRole("button", { name: s.join }).click();
	await expect(page.locator("body")).toHaveAttribute(
		"data-permission-pending",
		"yes",
	);

	await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
	await page.getByLabel(s.call, { exact: true }).fill("9V1SST");
	await page.getByRole("button", { name: s.join }).click();
	await expect(page.locator("#room")).toBeVisible();
	await expect(page.locator("#identity")).toHaveText("9V1SST");
	expect(sockets).toHaveLength(1);

	await page.evaluate(() => window.dispatchEvent(new Event("grant-first-mic")));
	await expect(page.locator("body")).toHaveAttribute("data-stopped-1", "ended");
	await expect(page.locator("#identity")).toHaveText("9V1SST");
	await page.keyboard.down("Space");
	await expect(page.locator("#action")).toHaveText(s.release);
	await page.keyboard.up("Space");
	await expect(page.locator("#action")).toHaveText(s.hold);
	expect(sockets).toHaveLength(1);

	await page.getByRole("button", { name: s.leave }).click();
	await expect(page.locator("#login")).toBeVisible();
	await expect(page.locator("body")).toHaveAttribute("data-stopped-2", "ended");
	await expect
		.poll(() => sockets.every((socket) => socket.isClosed()))
		.toBe(true);
});
