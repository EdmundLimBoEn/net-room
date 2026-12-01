import { test, expect, type Page } from "@playwright/test";
import { s } from "../web/strings";

for (const [name, width, height] of [
	["desktop", 1280, 840],
	["phone", 390, 844],
] as const) {
	test(`${name} room`, async ({ browser, page }) => {
		const listener = await browser.newPage({ permissions: ["microphone"] });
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
			await listener.goto("http://127.0.0.1:18796");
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
