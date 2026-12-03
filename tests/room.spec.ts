import { createServer } from "node:http";
import { test, expect, type Page } from "@playwright/test";
import { s } from "../web/strings";

const waveform = [0x1234, -0x2345, 0x3456, -0x4567];

async function observePlayback(page: Page, horizon = false) {
	await page.addInitScript(({ horizon, waveform }) => {
		const connected = new WeakSet<AudioBufferSourceNode>();
		const connect = AudioBufferSourceNode.prototype.connect;
		AudioBufferSourceNode.prototype.connect = function (
			this: AudioBufferSourceNode,
			...args: unknown[]
		) {
			const result = Reflect.apply(connect, this, args);
			if (args[0] === this.context.destination) connected.add(this);
			return result;
		} as typeof connect;
		const start = AudioBufferSourceNode.prototype.start;
		AudioBufferSourceNode.prototype.start = function (...args) {
			const result = start.apply(this, args);
			const data = document.body.dataset;
			if (horizon) data.scheduled = String(Number(data.scheduled ?? 0) + 1);
			const samples = this.buffer?.getChannelData(0);
			if (
				connected.has(this) &&
				(horizon
					? samples?.every((sample) => sample === 0.5)
					: samples?.length === 320 &&
					samples.every((sample, i) => sample === waveform[i % waveform.length] / 32768))
			) {
				data.heard = "yes";
				data.routed = String(Number(data.routed ?? 0) + 1);
			}
			return result;
		};
	}, { horizon, waveform });
}

for (const [name, width, height] of [
	["desktop", 1280, 840],
	["phone", 390, 844],
] as const) {
	test(`${name} room`, async ({ browser, page, baseURL }) => {
		const listener = await browser.newPage({
			baseURL,
			permissions: ["microphone"],
		});
		await observePlayback(listener);
		// Keep the real microphone capture and floor gating, but give the relay
		// a deterministic payload once capture produces a non-silent frame.
		await page.addInitScript((waveform) => {
			const send = WebSocket.prototype.send;
			WebSocket.prototype.send = function (data) {
				if (data instanceof ArrayBuffer && data.byteLength === 640 &&
					new Int16Array(data).some((sample) => Math.abs(sample) > 33)) {
					const frame = new ArrayBuffer(640);
					const pcm = new DataView(frame);
					for (let i = 0; i < 320; i++)
						pcm.setInt16(i * 2, waveform[i % waveform.length], true);
					data = frame;
				}
				return send.call(this, data);
			};
		}, waveform);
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
			await expect(listener.locator("#count")).toHaveText("2");
			const rosters = await Promise.all(
				[page, listener].map((p) =>
					p.locator("#roster li").evaluateAll((rows) => {
						for (const row of rows) row.setAttribute("data-original-row", "");
						return rows.map((row) => row.textContent);
					}),
				),
			);
			async function expectRoster(talker: string | null) {
				for (const [index, p] of [page, listener].entries()) {
					await expect(p.locator("#roster li[data-original-row]")).toHaveText(rosters[index]);
					await expect(p.locator("#roster li.active")).toHaveText(talker ? [talker] : []);
				}
			}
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
			await expectRoster("K0EDL");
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
			await expectRoster(null);
			await listener.locator("#ptt").hover();
			await listener.mouse.down();
			await expect(page.locator("#ptt")).toBeDisabled();
			await expectRoster("9V1SST");
			await shot("locked");
			await listener.close();
			await expect(page.locator("#ptt")).toBeEnabled();
			await expect(page.locator("#roster li")).toHaveText(["K0EDL"]);
			await expect(page.locator("#roster li.active")).toHaveCount(0);
		} finally {
			if (!listener.isClosed()) await listener.close();
		}
	});
}

test("playback discards frames beyond the scheduling horizon before allocation", async ({
	page,
}) => {
	await page.addInitScript(() => {
		// Freeze the scheduling clock so a burst always fills the same horizon.
		Object.defineProperty(AudioContext.prototype, "currentTime", {
			get: () => 0,
		});
		const createBuffer = AudioContext.prototype.createBuffer;
		AudioContext.prototype.createBuffer = function (...args) {
			const data = document.body.dataset;
			data.allocations = String(Number(data.allocations ?? 0) + 1);
			return createBuffer.apply(this, args);
		};
	});
	await observePlayback(page, true);
	await page.routeWebSocket("**/socket", (socket) => {
		socket.onMessage((message) => {
			if (typeof message !== "string" || JSON.parse(message).type !== "join")
				return;
			socket.send(
				JSON.stringify({
					type: "state",
					event: "joined",
					call: "K0EDL",
					talker: "9V1SST",
					members: ["K0EDL", "9V1SST"],
					limit: 180000,
					remaining: 180000,
				}),
			);
			const frame = Buffer.alloc(640);
			for (let i = 0; i < frame.length; i += 2) frame.writeInt16LE(16384, i);
			for (let i = 0; i < 20; i++) socket.send(frame);
			socket.send(
				JSON.stringify({
					type: "chat",
					call: "9V1SST",
					text: "burst complete",
				}),
			);
		});
	});
	await page.goto("/");
	await page.getByLabel(s.call, { exact: true }).fill("K0EDL");
	await page.getByRole("button", { name: s.join }).click();
	await expect(page.getByRole("log")).toContainText("burst complete");
	const body = page.locator("body");
	await expect(body).toHaveAttribute("data-heard", "yes");
	await expect(body).toHaveAttribute("data-scheduled", "13");
	await expect(body).toHaveAttribute("data-routed", "13");
	await expect(body).toHaveAttribute("data-allocations", "13");
});

for (const input of ["pointer", "Space"] as const) {
	test(`${input} hold ignores an unrelated release`, async ({ page }) => {
		await page.goto("/");
		await page.getByLabel(s.call, { exact: true }).fill("K0EDL");
		await page.getByRole("button", { name: s.join }).click();
		await expect(page.locator("#room")).toBeVisible();
		const ptt = page.locator("#ptt");
		const action = page.locator("#action");
		await ptt.hover();
		if (input === "pointer") await page.mouse.down();
		else await page.keyboard.down("Space");
		await expect(action).toHaveText(s.release);

		if (input === "pointer") await page.keyboard.up("Space");
		else await ptt.dispatchEvent("pointerup", { pointerId: 1 });

		// The chat echo confirms the server processed any preceding release.
		await page.getByLabel(s.chat).fill("still holding");
		await page
			.locator("#chat")
			.evaluate((form: HTMLFormElement) => form.requestSubmit());
		await expect(page.getByRole("log")).toContainText("K0EDL · still holding");
		await expect(action).toHaveText(s.release);

		if (input === "pointer") await page.mouse.up();
		else await page.keyboard.up("Space");
		await expect(action).toHaveText(s.hold);
	});
}

test("releasing the primary mouse button closes the microphone while another button is held", async ({
	page,
}) => {
	await page.addInitScript(() => {
		const getUserMedia = navigator.mediaDevices.getUserMedia.bind(
			navigator.mediaDevices,
		);
		navigator.mediaDevices.getUserMedia = async (constraints) => {
			const stream = await getUserMedia(constraints);
			Object.assign(window, { micTrack: stream.getAudioTracks()[0] });
			return stream;
		};
	});
	const micEnabled = () =>
		page.evaluate(() => (window as unknown as { micTrack: MediaStreamTrack }).micTrack.enabled);
	await page.goto("/");
	await page.getByLabel(s.call, { exact: true }).fill("K0EDL");
	await page.getByRole("button", { name: s.join }).click();
	await expect(page.locator("#room")).toBeVisible();
	await page.locator("#ptt").hover();
	await page.mouse.down({ button: "left" });
	await expect(page.locator("#status")).toHaveText(`${s.now}: K0EDL`);
	await expect.poll(micEnabled).toBe(true);

	await page.mouse.down({ button: "right" });
	await expect.poll(micEnabled).toBe(true);
	await page.mouse.up({ button: "left" });
	await expect.poll(micEnabled).toBe(false);
	await expect(page.locator("#status")).toHaveText(s.idle);
	await page.mouse.up({ button: "right" });
});

test("a second press takes the floor before the previous release is acknowledged", async ({
	page,
}) => {
	const call = "K0EDL";
	const floorMessages: string[] = [];
	await page.routeWebSocket("**/socket", (socket) => {
		const state = (event: string, talker: string | null) =>
			socket.send(
				JSON.stringify({
					type: "state",
					event,
					call,
					talker,
					members: [call],
					limit: 180000,
					remaining: talker ? 180000 : 0,
				}),
			);
		socket.onMessage((message) => {
			if (typeof message !== "string") return;
			const { type, press } = JSON.parse(message);
			if (type === "join") state("joined", null);
			if (type === "release") floorMessages.push(type);
			if (type === "take") {
				floorMessages.push(`take:${press}`);
				if (press === 2) state("released", null);
				state("talking", call);
			}
			if (type === "release" && floorMessages.length === 4)
				state("released", null);
		});
	});
	await page.goto("/");
	await page.getByLabel(s.call, { exact: true }).fill(call);
	await page.getByRole("button", { name: s.join }).click();
	await expect(page.locator("#room")).toBeVisible();
	const action = page.locator("#action");
	await page.keyboard.down("Space");
	await expect(action).toHaveText(s.release);
	await page.keyboard.up("Space");
	await expect.poll(() => floorMessages).toEqual(["take:1", "release"]);
	await expect(action).toHaveText(s.release);

	await page.keyboard.down("Space");
	await expect.poll(() => floorMessages).toEqual(["take:1", "release", "take:2"]);
	await expect(page.getByRole("log")).toContainText(`${call} ${s.released}`);
	await expect(action).toHaveText(s.release);
	await page.keyboard.up("Space");
	await expect(action).toHaveText(s.hold);
	expect(floorMessages).toEqual(["take:1", "release", "take:2", "release"]);
});

for (const releaseEarly of [false, true]) {
	test(
		releaseEarly
			? "releasing before cooldown expiry cancels the retry"
			: "holding through cooldown expiry acquires the floor",
		async ({ page }) => {
			const call = "K0EDL";
			const takes: number[] = [];
			const retryAfter = 500;
			let cooling = false;
			let expired = false;
			let cooldowns = 0;
			await page.routeWebSocket("**/socket", (socket) => {
				const state = (event: string, talker: string | null) =>
					socket.send(
						JSON.stringify({
							type: "state",
							event,
							call,
							talker,
							members: [call],
							limit: 180000,
							remaining: talker ? 180000 : 0,
						}),
					);
				socket.onMessage((message) => {
					if (typeof message !== "string") return;
					const packet = JSON.parse(message);
					if (packet.type === "join") state("joined", null);
					if (packet.type === "release") {
						cooling = true;
						state("released", null);
					}
					if (packet.type !== "take") return;
					takes.push(packet.press);
					if (cooling && !expired) {
						socket.send(
							JSON.stringify({
								type: "takeCooldown",
								press: packet.press,
								retryAfter,
							}),
						);
						// An ordered, visible acknowledgement that the client handled the cooldown.
						socket.send(
							JSON.stringify({
								type: "chat",
								call,
								text: `cooldown ${++cooldowns}`,
							}),
						);
					} else state("talking", call);
				});
			});
			const now = new Date("2026-01-01T00:00:00Z");
			await page.clock.install({ time: now });
			await page.clock.pauseAt(new Date(now.getTime() + 1000));
			await page.goto("/");
			await page.getByLabel(s.call, { exact: true }).fill(call);
			await page.getByRole("button", { name: s.join }).click();
			await expect(page.locator("#room")).toBeVisible();
			await page.keyboard.down("Space");
			await expect(page.locator("#action")).toHaveText(s.release);
			await page.keyboard.up("Space");
			await expect(page.locator("#action")).toHaveText(s.hold);
			await page.keyboard.down("Space");
			const log = page.getByRole("log");
			await expect(log).toContainText("cooldown 1");
			const heldPress = takes.at(-1);
			expect(typeof heldPress).toBe("number");
			expect(heldPress).not.toBe(takes[0]);
			const initialTakeCount = takes.length;
			await page.clock.runFor(retryAfter - 1);
			expect(takes).toHaveLength(initialTakeCount);
			if (releaseEarly) {
				await page.keyboard.up("Space");
				expired = true;
				await page.clock.runFor(retryAfter * 2);
				await expect(page.locator("#action")).toHaveText(s.hold);
				// A fresh press provides a socket round trip after the cancelled timer.
				await page.keyboard.down("Space");
				await expect(page.locator("#action")).toHaveText(s.release);
				expect(takes.slice(initialTakeCount)).toEqual([expect.any(Number)]);
				expect(takes.at(-1)).not.toBe(heldPress);
				await page.keyboard.up("Space");
				await expect(page.locator("#action")).toHaveText(s.hold);
			} else {
				// A retry may still receive a cooldown; the original test assumed exactly one.
				await page.clock.runFor(1);
				await expect(log).toContainText("cooldown 2");
				await expect(page.locator("#action")).toHaveText(s.hold);
				expired = true;
				await page.clock.runFor(retryAfter);
				await expect(page.locator("#action")).toHaveText(s.release);
				const retries = takes.slice(initialTakeCount);
				expect(retries.length).toBeGreaterThan(0);
				expect(retries.every((press) => press === heldPress)).toBe(true);
				await page.keyboard.up("Space");
				await expect(page.locator("#action")).toHaveText(s.hold);
			}
		},
	);
}

test("peer chat preserves the reader's scroll position unless at the bottom", async ({
	page,
}) => {
	let sendPeerChat: (text: string) => void = () => {
		throw Error("Peer socket not connected");
	};
	await page.routeWebSocket("**/socket", (socket) => {
		sendPeerChat = (text) =>
			socket.send(JSON.stringify({ type: "chat", call: "9V1SST", text }));
		socket.onMessage((message) => {
			if (typeof message !== "string" || JSON.parse(message).type !== "join")
				return;
			socket.send(
				JSON.stringify({
					type: "state",
					event: "joined",
					call: "K0EDL",
					talker: null,
					members: ["K0EDL", "9V1SST"],
					limit: 180000,
					remaining: 0,
				}),
			);
			for (let i = 1; i <= 10; i++) sendPeerChat(`message ${i}`);
		});
	});
	await page.goto("/");
	await page.getByLabel(s.call, { exact: true }).fill("K0EDL");
	await page.getByRole("button", { name: s.join }).click();
	const log = page.getByRole("log");
	const rows = log.locator("li");
	await expect(rows).toHaveCount(11);
	await log.evaluate((list) => {
		if (list.scrollHeight <= list.clientHeight) throw Error("Log must overflow");
		list.scrollTop = 0;
	});
	const first = rows.first();
	await expect(first).toBeInViewport();
	const position = await first.boundingBox();

	sendPeerChat("while reading");
	await expect(rows.last()).toHaveText(/9V1SST · while reading$/);
	await expect(first).toBeInViewport();
	expect(await first.boundingBox()).toEqual(position);
	expect(await log.evaluate((list) => list.scrollTop)).toBe(0);

	await log.evaluate((list) => {
		list.scrollTop = list.scrollHeight;
	});
	sendPeerChat("at the bottom");
	await expect(rows.last()).toHaveText(/9V1SST · at the bottom$/);
	await expect(rows.last()).toBeInViewport({ ratio: 1 });
	expect(
		await log.evaluate(
			(list) => list.scrollHeight - list.clientHeight - list.scrollTop,
		),
	).toBeLessThanOrEqual(1);

	for (let i = 14; i <= 80; i++) sendPeerChat(`message ${i}`);
	await expect(rows).toHaveCount(80);
	await expect(rows.last()).toHaveText(/9V1SST · message 80$/);
	const retained = rows.filter({ hasText: /9V1SST · message 30$/ });
	const relativeTop = () =>
		retained.evaluate((row) => {
			const list = row.parentElement;
			if (!list) throw Error("Missing log");
			return row.getBoundingClientRect().top - list.getBoundingClientRect().top;
		});
	await retained.evaluate((row) => {
		const list = row.parentElement;
		if (!list) throw Error("Missing log");
		list.style.overflowAnchor = "none";
		list.scrollTop +=
			row.getBoundingClientRect().top - list.getBoundingClientRect().top;
	});
	const before = await relativeTop();
	expect(Math.abs(before)).toBeLessThanOrEqual(1);

	sendPeerChat("message 81");
	await expect(rows.last()).toHaveText(/9V1SST · message 81$/);
	await expect(rows).toHaveCount(80);
	expect(Math.abs((await relativeTop()) - before)).toBeLessThanOrEqual(1);

	sendPeerChat(`tall message ${"long text ".repeat(320)}`);
	for (let i = 2; i <= 80; i++) sendPeerChat(`tall case ${i}`);
	await expect(rows.last()).toHaveText(/9V1SST · tall case 80$/);
	await expect(rows).toHaveCount(80);
	await expect(rows.first()).toContainText("tall message");
	await log.evaluate((list) => {
		const first = list.firstElementChild;
		if (!first) throw Error("Missing first entry");
		list.scrollTop = list.clientHeight;
		if (
			first.getBoundingClientRect().bottom <=
			list.getBoundingClientRect().bottom
		)
			throw Error("First entry must extend beyond the viewport");
	});

	sendPeerChat("tall case 81");
	await expect(rows.last()).toHaveText(/9V1SST · tall case 81$/);
	await expect(rows).toHaveCount(80);
	await expect(rows.first()).toHaveText(/9V1SST · tall case 2$/);
	expect(
		Math.abs(
			await rows.first().evaluate((row) => {
				const list = row.parentElement;
				if (!list) throw Error("Missing log");
				return (
					row.getBoundingClientRect().top - list.getBoundingClientRect().top
				);
			}),
		),
	).toBeLessThanOrEqual(1);
});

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

test("identical rapid chat submissions retain the rejected draft", async ({
	page,
}) => {
	await page.goto("/");
	await page.getByLabel(s.call, { exact: true }).fill("K0EDL");
	await page.getByRole("button", { name: s.join }).click();
	await expect(page.locator("#room")).toBeVisible();
	const draft = page.getByLabel(s.chat);
	const echoes = page.getByRole("log").getByText("K0EDL · repeated");
	await draft.evaluate((input: HTMLInputElement) => {
		input.value = "repeated";
		input.form?.requestSubmit();
		input.form?.requestSubmit();
	});
	await expect(echoes).toHaveCount(1);
	await expect(draft).toHaveValue("repeated");
	await page.waitForTimeout(260);
	await draft.press("Enter");
	await expect(echoes).toHaveCount(2);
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

test("worklet load failure stops the microphone and allows retry", async ({
	page,
	context,
	baseURL,
}) => {
	// Chromium's AudioWorklet fetch bypasses Playwright page routing.
	const server = createServer(async (request, response) => {
		if (request.url === "/capture.js") {
			response.writeHead(404).end();
			return;
		}
		const path = request.url ?? "/";
		if (!["/", "/app.js", "/style.css"].includes(path)) {
			response.writeHead(404).end();
			return;
		}
		const asset = await fetch(new URL(path, baseURL));
		response.writeHead(asset.status, {
			"Content-Type": asset.headers.get("content-type") ?? "",
		});
		response.end(Buffer.from(await asset.arrayBuffer()));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string")
		throw new Error("No test server address");
	const origin = `http://127.0.0.1:${address.port}`;
	try {
		await context.grantPermissions(["microphone"], { origin });
		await page.addInitScript(() => {
			const getUserMedia = navigator.mediaDevices.getUserMedia.bind(
				navigator.mediaDevices,
			);
			navigator.mediaDevices.getUserMedia = async (constraints) => {
				const stream = await getUserMedia(constraints);
				const track = stream.getAudioTracks()[0];
				const stop = track.stop.bind(track);
				track.stop = () => {
					stop();
					document.body.dataset.trackState = track.readyState;
				};
				return stream;
			};
		});
		await page.goto(origin);
		await page.getByLabel(s.call, { exact: true }).fill("K0EDL");
		const join = page.getByRole("button", { name: s.join });
		await join.click();
		await expect(page.locator("#error")).toHaveText(
			"Audio setup failed. Join again.",
		);
		await expect(page.locator("body")).toHaveAttribute(
			"data-track-state",
			"ended",
		);
		await expect(join).toBeEnabled();
	} finally {
		server.closeAllConnections();
		server.close();
	}
});

test("invalid call sign is rejected before accessing the microphone", async ({
	page,
}) => {
	await page.addInitScript(() => {
		const getUserMedia = navigator.mediaDevices.getUserMedia.bind(
			navigator.mediaDevices,
		);
		let requests = 0;
		navigator.mediaDevices.getUserMedia = async (constraints) => {
			document.body.dataset.micRequests = String(++requests);
			return getUserMedia(constraints);
		};
	});
	let sockets = 0;
	page.on("websocket", () => sockets++);
	await page.goto("/");
	const callField = page.getByLabel(s.call, { exact: true });
	const join = page.getByRole("button", { name: s.join });
	await callField.fill("ABC");
	await join.click();
	await expect(page.locator("#error")).toHaveText(s.invalid);
	await expect(join).toBeEnabled();
	await expect(callField).toBeEditable();
	await expect(page.locator("body")).not.toHaveAttribute("data-mic-requests");
	expect(sockets).toBe(0);

	await callField.fill("K1ABC");
	await join.click();
	await expect(page.locator("#identity")).toHaveText("K1ABC");
	await expect(page.locator("#error")).toBeEmpty();
	await expect(page.locator("body")).toHaveAttribute("data-mic-requests", "1");
	expect(sockets).toBe(1);
});

test("unavailable microphone API gives secure-origin guidance", async ({
	page,
}) => {
	await page.addInitScript(() => {
		Object.defineProperty(navigator, "mediaDevices", { value: undefined });
	});
	let sockets = 0;
	page.on("websocket", () => sockets++);
	await page.goto("/");
	const callField = page.getByLabel(s.call, { exact: true });
	await callField.fill("K0EDL");
	const join = page.getByRole("button", { name: s.join });
	await join.click();
	await expect(page.locator("#error")).toHaveText(
		"Microphone access is unavailable. Open this room over HTTPS in a browser that supports microphone access, then join again.",
	);
	await expect(join).toBeEnabled();
	await expect(callField).toBeEditable();
	expect(sockets).toBe(0);
});

test("microphone permission denial retains its own message", async ({
	page,
}) => {
	await page.addInitScript(() => {
		navigator.mediaDevices.getUserMedia = async () => {
			throw new DOMException("Permission denied", "NotAllowedError");
		};
	});
	await page.goto("/");
	await page.getByLabel(s.call, { exact: true }).fill("K0EDL");
	const join = page.getByRole("button", { name: s.join });
	await join.click();
	await expect(page.locator("#error")).toHaveText(
		"Allow microphone access and join again.",
	);
	await expect(join).toBeEnabled();
});

test("missing microphone prompts the user to connect one", async ({
	page,
}) => {
	await page.addInitScript(() => {
		navigator.mediaDevices.getUserMedia = async () => {
			throw new DOMException("No input device", "NotFoundError");
		};
	});
	await page.goto("/");
	await page.getByLabel(s.call, { exact: true }).fill("K0EDL");
	const join = page.getByRole("button", { name: s.join });
	await join.click();
	await expect(page.locator("#error")).toHaveText(
		"Connect a microphone and join again.",
	);
	await expect(join).toBeEnabled();
});

for (const name of ["NotReadableError", "AbortError"]) {
	test(`microphone start failure (${name}) gives device guidance and allows retry`, async ({
		page,
	}) => {
		await page.addInitScript((errorName) => {
			const getUserMedia = navigator.mediaDevices.getUserMedia.bind(
				navigator.mediaDevices,
			);
			let first = true;
			navigator.mediaDevices.getUserMedia = async (constraints) => {
				if (first) {
					first = false;
					throw new DOMException("Could not start audio source", errorName);
				}
				return getUserMedia(constraints);
			};
		}, name);
		await page.goto("/");
		const callField = page.getByLabel(s.call, { exact: true });
		await callField.fill("K0EDL");
		const join = page.getByRole("button", { name: s.join });
		await join.click();
		await expect(page.getByRole("alert")).toHaveText(
			"Microphone could not start. Check the device or close other apps using it, then join again.",
		);
		await expect(callField).toBeEditable();
		await expect(join).toBeEnabled();
		await join.click();
		await expect(page.locator("#identity")).toHaveText("K0EDL");
		await expect(page.getByRole("alert")).toBeEmpty();
	});
}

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
	const joins: string[] = [];
	page.on("websocket", (socket) => {
		sockets.push(socket);
		socket.on("framesent", ({ payload }) => {
			if (typeof payload !== "string") return;
			const frame = JSON.parse(payload);
			if (frame.type === "join") joins.push(frame.call);
		});
	});
	await page.goto("/");
	const callField = page.getByLabel(s.call, { exact: true });
	await callField.fill("K1ABC");
	await page.getByRole("button", { name: s.join }).click();
	await expect(page.locator("body")).toHaveAttribute(
		"data-permission-pending",
		"yes",
	);

	await expect(callField).not.toBeEditable();
	await callField.press("ControlOrMeta+a");
	await callField.pressSequentially("W2XYZ");
	await expect(callField).toHaveValue("K1ABC");

	await page.getByRole("button", { name: s.cancel }).click();
	await expect(page.getByRole("button", { name: s.cancel })).toBeHidden();
	await expect(page.getByRole("button", { name: s.join })).toBeEnabled();
	await expect(callField).toBeEditable();
	await callField.fill("W2XYZ");
	await page.getByRole("button", { name: s.join }).click();
	await expect(page.locator("#room")).toBeVisible();
	await expect(page.locator("#identity")).toHaveText("W2XYZ");
	expect(sockets).toHaveLength(1);
	expect(joins).toEqual(["W2XYZ"]);

	await page.evaluate(() => window.dispatchEvent(new Event("grant-first-mic")));
	await expect(page.locator("body")).toHaveAttribute("data-stopped-1", "ended");
	await expect(page.locator("#identity")).toHaveText("W2XYZ");
	await page.keyboard.down("Space");
	await expect(page.locator("#action")).toHaveText(s.release);
	await page.keyboard.up("Space");
	await expect(page.locator("#action")).toHaveText(s.hold);
	expect(sockets).toHaveLength(1);
	expect(joins).toEqual(["W2XYZ"]);

	await page.getByRole("button", { name: s.leave }).click();
	await expect(page.locator("#login")).toBeVisible();
	await expect(page.locator("body")).toHaveAttribute("data-stopped-2", "ended");
	await expect
		.poll(() => sockets.every((socket) => socket.isClosed()))
		.toBe(true);
});

test("microphone loss resets only the owning join attempt", async ({
	page,
}) => {
	await page.addInitScript(() => {
		const getUserMedia = navigator.mediaDevices.getUserMedia.bind(
			navigator.mediaDevices,
		);
		let requests = 0;
		navigator.mediaDevices.getUserMedia = async (constraints) => {
			const stream = await getUserMedia(constraints);
			const track = stream.getAudioTracks()[0];
			window.addEventListener(`end-mic-${++requests}`, () => {
				track.stop();
				track.dispatchEvent(new Event("ended"));
			});
			return stream;
		};
	});
	let closed = 0;
	await page.routeWebSocket("**/socket", (socket) => {
		socket.onClose(() => {
			closed++;
		});
		socket.onMessage((message) => {
			if (typeof message !== "string") return;
			const packet = JSON.parse(message);
			if (packet.type !== "join" && packet.type !== "take") return;
			socket.send(
				JSON.stringify({
					type: "state",
					event: packet.type === "join" ? "joined" : "talking",
					call: "K0EDL",
					talker: packet.type === "take" ? "K0EDL" : null,
					members: ["K0EDL"],
					limit: 180000,
					remaining: 180000,
				}),
			);
		});
	});
	await page.goto("/");
	await page.getByLabel(s.call, { exact: true }).fill("K0EDL");
	const join = page.getByRole("button", { name: s.join });
	await join.click();
	await expect(page.locator("#room")).toBeVisible();
	await page.keyboard.down("Space");
	await expect(page.locator("#action")).toHaveText(s.release);

	await page.evaluate(() => window.dispatchEvent(new Event("end-mic-1")));
	await expect(page.locator("#room")).toBeHidden();
	await expect.poll(() => closed).toBe(1);
	await expect(page.locator("#error")).toHaveText(
		"Microphone disconnected. Reconnect it and join again.",
	);
	await page.keyboard.up("Space");

	await join.click();
	await expect(page.locator("#room")).toBeVisible();
	await page.evaluate(() => window.dispatchEvent(new Event("end-mic-1")));
	await expect(page.locator("#room")).toBeVisible();
	await expect(page.locator("#error")).toBeEmpty();
	await page.keyboard.down("Space");
	await expect(page.locator("#action")).toHaveText(s.release);
	expect(closed).toBe(1);
	await page.keyboard.up("Space");
});

test("capture failure releases the floor and resets only the owning join", async ({
	browser,
	page,
	baseURL,
}) => {
	await page.addInitScript(() => {
		const getUserMedia = navigator.mediaDevices.getUserMedia.bind(
			navigator.mediaDevices,
		);
		let requests = 0;
		navigator.mediaDevices.getUserMedia = async (constraints) => {
			const stream = await getUserMedia(constraints);
			const track = stream.getAudioTracks()[0];
			const request = ++requests;
			const stop = track.stop.bind(track);
			track.stop = () => {
				stop();
				document.body.setAttribute(`data-stopped-${request}`, track.readyState);
			};
			return stream;
		};
		const WorkletNode = AudioWorkletNode;
		let nodes = 0;
		window.AudioWorkletNode = class extends WorkletNode {
			constructor(...args: ConstructorParameters<typeof WorkletNode>) {
				super(...args);
				window.addEventListener(`fail-capture-${++nodes}`, () => {
					this.dispatchEvent(new Event("processorerror"));
				});
			}
		};
	});
	const listener = await browser.newPage({
		baseURL,
		permissions: ["microphone"],
	});
	try {
		await listener.goto("/");
		await listener.getByLabel(s.call, { exact: true }).fill("9V1SST");
		await listener.getByRole("button", { name: s.join }).click();
		await expect(listener.locator("#room")).toBeVisible();

		await page.goto("/");
		await page.getByLabel(s.call, { exact: true }).fill("K0EDL");
		const join = page.getByRole("button", { name: s.join });
		await join.click();
		await expect(page.locator("#room")).toBeVisible();
		await page.keyboard.down("Space");
		await expect(page.locator("#action")).toHaveText(s.release);
		await expect(listener.locator("#ptt")).toBeDisabled();

		await page.evaluate(() =>
			window.dispatchEvent(new Event("fail-capture-1")),
		);
		await expect(page.locator("#room")).toBeHidden();
		await expect(page.locator("#error")).toHaveText(s.audioError);
		await expect(page.locator("body")).toHaveAttribute(
			"data-stopped-1",
			"ended",
		);
		await expect(listener.locator("#ptt")).toBeEnabled();
		await expect(listener.locator("#count")).toHaveText("1");
		await page.keyboard.up("Space");

		await join.click();
		await expect(page.locator("#room")).toBeVisible();
		await page.evaluate(() =>
			window.dispatchEvent(new Event("fail-capture-1")),
		);
		await expect(page.locator("#room")).toBeVisible();
		await expect(page.locator("#error")).toBeEmpty();
		await expect(page.locator("body")).not.toHaveAttribute("data-stopped-2");
		await page.keyboard.down("Space");
		await expect(page.locator("#action")).toHaveText(s.release);
		await expect(listener.locator("#ptt")).toBeDisabled();
		await page.keyboard.up("Space");
		await expect(listener.locator("#ptt")).toBeEnabled();
	} finally {
		await listener.close();
	}
});

test("countdown only ticks on an occupied floor and mutates when the displayed second changes", async ({
	page,
}) => {
	await page.routeWebSocket("**/socket", (socket) => {
		socket.onMessage((message) => {
			if (typeof message !== "string") return;
			const { type } = JSON.parse(message);
			if (!["join", "take", "release"].includes(type)) return;
			socket.send(
				JSON.stringify({
					type: "state",
					event: type === "take" ? "talking" : "joined",
					call: "K0EDL",
					talker: type === "take" ? "K0EDL" : null,
					members: ["K0EDL"],
					limit: 180000,
					remaining: type === "take" ? 180000 : 0,
				}),
			);
		});
	});
	const now = new Date("2026-01-01T00:00:00Z");
	await page.clock.install({ time: now });
	await page.clock.pauseAt(new Date(now.getTime() + 1000));
	await page.goto("/");
	await page.clock.runFor(200);
	const clock = page.locator("#clock");
	await expect(clock).toHaveText("3:00");
	await clock.evaluate((element: HTMLElement) => {
		element.dataset.mutations = "0";
		element.dataset.ticks = "0";
		const getElementById = document.getElementById.bind(document);
		document.getElementById = (id) => {
			if (id === "clock")
				element.dataset.ticks = String(Number(element.dataset.ticks) + 1);
			return getElementById(id);
		};
		new MutationObserver((records) => {
			element.dataset.mutations = String(
				Number(element.dataset.mutations) + records.length,
			);
		}).observe(element, { childList: true, characterData: true, subtree: true });
	});

	await page.clock.runFor(2000);
	await expect(clock).toHaveAttribute("data-mutations", "0");
	await expect(clock).toHaveAttribute("data-ticks", "0");

	await page.getByLabel(s.call, { exact: true }).fill("K0EDL");
	await page.getByRole("button", { name: s.join }).click();
	await expect(page.locator("#room")).toBeVisible();
	await page.clock.runFor(2000);
	await expect(clock).toHaveAttribute("data-ticks", "1");
	await expect(clock).toHaveAttribute("data-mutations", "0");

	await page.keyboard.down("Space");
	await expect(page.locator("#action")).toHaveText(s.release);
	await page.clock.runFor(800);
	await expect(clock).toHaveText("3:00");
	await expect(clock).toHaveAttribute("data-mutations", "0");
	await page.clock.runFor(200);
	await expect(clock).toHaveText("2:59");
	await expect(clock).toHaveAttribute("data-mutations", "1");
	await page.clock.runFor(1000);
	await expect(clock).toHaveText("2:58");
	await expect(clock).toHaveAttribute("data-mutations", "2");

	await page.keyboard.up("Space");
	await expect(clock).toHaveText("3:00");
	await page.clock.runFor(2000);
	await expect(clock).toHaveAttribute("data-mutations", "3");
	const releasedTicks = await clock.getAttribute("data-ticks");
	await page.clock.runFor(2000);
	expect(await clock.getAttribute("data-ticks")).toBe(releasedTicks);

	await page.keyboard.down("Space");
	await expect(page.locator("#action")).toHaveText(s.release);
	await page.getByRole("button", { name: s.leave }).click();
	await expect(page.locator("#login")).toBeVisible();
	const resetTicks = await clock.getAttribute("data-ticks");
	await page.clock.runFor(2000);
	expect(await clock.getAttribute("data-ticks")).toBe(resetTicks);
});

test("Space preserves scrolling shortcuts and only takes the floor unmodified", async ({
	page,
}) => {
	const floorMessages: string[] = [];
	await page.routeWebSocket("**/socket", (socket) => {
		socket.onMessage((message) => {
			if (typeof message !== "string") return;
			const { type } = JSON.parse(message);
			if (type === "take" || type === "release") floorMessages.push(type);
			if (type !== "join") return;
			socket.send(
				JSON.stringify({
					type: "state",
					event: "joined",
					call: "K0EDL",
					talker: null,
					members: ["K0EDL"],
					limit: 180000,
					remaining: 0,
				}),
			);
			for (let i = 1; i <= 20; i++)
				socket.send(
					JSON.stringify({ type: "chat", call: "9V1SST", text: `message ${i}` }),
				);
		});
	});
	await page.goto("/");
	await page.getByLabel(s.call, { exact: true }).fill("K0EDL");
	await page.getByRole("button", { name: s.join }).click();
	const log = page.getByRole("log", { name: s.activity });
	await expect(log.locator("li")).toHaveCount(21);
	const ptt = page.locator("#ptt");
	await ptt.focus();
	await page.keyboard.press("Tab");
	await expect(log).toBeFocused();
	await log.evaluate((list) => {
		if (list.scrollHeight <= list.clientHeight) throw Error("Log must overflow");
		list.scrollTop = 0;
	});
	await page.keyboard.press("Space");
	await expect.poll(() => log.evaluate((list) => list.scrollTop)).toBeGreaterThan(0);
	expect(floorMessages).toEqual([]);

	await log.evaluate((element) => element.blur());
	const body = page.locator("body");
	await expect(body).toBeFocused();
	await body.evaluate((element) => {
		window.addEventListener("keydown", (event) => {
			if (event.code === "Space")
				element.dataset.spacePrevented = String(event.defaultPrevented);
		});
	});
	for (const modifier of ["Shift", "Control", "Alt", "Meta"]) {
		await page.keyboard.press(`${modifier}+Space`);
		await expect(body).toHaveAttribute("data-space-prevented", "false");
		expect(floorMessages).toEqual([]);
	}

	await page.keyboard.down("Space");
	await expect(body).toHaveAttribute("data-space-prevented", "true");
	await expect.poll(() => floorMessages).toEqual(["take"]);
	await page.keyboard.up("Space");
	await expect.poll(() => floorMessages).toEqual(["take", "release"]);

	await ptt.focus();
	await page.keyboard.down("Space");
	await expect.poll(() => floorMessages).toEqual(["take", "release", "take"]);
	await page.keyboard.down("Shift");
	await page.keyboard.up("Space");
	await page.keyboard.up("Shift");
	await expect.poll(() => floorMessages).toEqual(["take", "release", "take", "release"]);
});

test("a suspended audio context cannot take or keep the floor", async ({
	page,
	browser,
	baseURL,
}) => {
	const pageErrors: Error[] = [];
	page.on("pageerror", (error) => pageErrors.push(error));
	await page.addInitScript(() => {
		class ObservedAudioContext extends AudioContext {
			constructor() {
				super();
				Object.assign(window, { testAudio: this });
			}
		}
		window.AudioContext = ObservedAudioContext;
	});
	const listener = await browser.newPage({
		baseURL,
		permissions: ["microphone"],
	});
	try {
		for (const [station, call] of [
			[listener, "9V1SST"],
			[page, "K0EDL"],
		] as const) {
			await station.goto("/");
			await station.getByLabel(s.call, { exact: true }).fill(call);
			await station.getByRole("button", { name: s.join }).click();
			await expect(station.locator("#room")).toBeVisible();
		}
		await expect(listener.locator("#count")).toHaveText("2");
		const suspend = () =>
			page.evaluate(() =>
				(window as unknown as { testAudio: AudioContext }).testAudio.suspend(),
			);
		const resume = page.getByRole("button", { name: s.resume });
		const floor = listener.locator("#status");
		await page.locator("#ptt").focus();
		await suspend();
		await expect(resume).toBeVisible();
		await expect(page.locator("#ptt")).toBeDisabled();
		await expect(page.locator("#action")).toHaveText(s.audioPaused);
		await expect(page.locator("#hint")).toHaveText(s.audioPausedHint);
		await page.keyboard.down("Space");
		await page.locator("#message").fill("Still listening");
		await page.locator("#chat").evaluate((form: HTMLFormElement) => form.requestSubmit());
		await expect(listener.locator("#log")).toContainText("K0EDL · Still listening");
		await expect(floor).toHaveText(s.idle);
		await expect(listener.locator("#log")).not.toContainText(`K0EDL ${s.talking}`);
		await page.keyboard.up("Space");
		await page.evaluate(() => {
			const audio = (window as unknown as { testAudio: AudioContext }).testAudio;
			const resume = audio.resume.bind(audio);
			audio.resume = () => {
				audio.resume = resume;
				return Promise.reject(new Error("Resume failed"));
			};
		});
		await resume.click();
		await expect(page.locator("#resumeError")).toBeVisible();
		await expect(page.locator("#resumeError")).toHaveText(s.resumeError);
		await expect(resume).toBeEnabled();
		await expect(page.locator("#ptt")).toBeDisabled();
		await resume.click();
		await expect(resume).toBeHidden();
		await expect(page.locator("#ptt")).toBeEnabled();
		await expect(page.locator("#action")).toHaveText(s.hold);
		await expect(page.locator("#hint")).toHaveText(s.space);
		await expect(page.locator("#resumeError")).toBeEmpty();
		expect(pageErrors).toEqual([]);
		await page.locator("#ptt").focus();
		await page.keyboard.down("Space");
		await expect(floor).toHaveText(`${s.now}: K0EDL`);
		await suspend();
		await expect(resume).toBeVisible();
		await expect(page.locator("#ptt")).toBeDisabled();
		await expect(page.locator("#action")).toHaveText(s.audioPaused);
		await expect(page.locator("#hint")).toHaveText(s.audioPausedHint);
		await expect(floor).toHaveText(s.idle);
		await page.keyboard.up("Space");
		await resume.click();
		await expect(resume).toBeHidden();
		await expect(page.locator("#ptt")).toBeEnabled();
		await expect(page.locator("#action")).toHaveText(s.hold);
		await expect(page.locator("#hint")).toHaveText(s.space);
		await page.locator("#ptt").focus();
		await page.keyboard.down("Space");
		await expect(floor).toHaveText(`${s.now}: K0EDL`);
		await page.keyboard.up("Space");
		await expect(floor).toHaveText(s.idle);
	} finally {
		await listener.close();
	}
});

test("a muted microphone cannot take or keep the floor", async ({
	page,
	browser,
	baseURL,
}) => {
	const floorMessages: string[] = [];
	page.on("websocket", (socket) => {
		socket.on("framesent", ({ payload }) => {
			if (typeof payload !== "string") return;
			const { type, press } = JSON.parse(payload);
			if (type === "take") floorMessages.push(`take:${press}`);
			if (type === "release") floorMessages.push(type);
		});
	});
	await page.addInitScript(() => {
		const getUserMedia = navigator.mediaDevices.getUserMedia.bind(
			navigator.mediaDevices,
		);
		navigator.mediaDevices.getUserMedia = async (constraints) => {
			const stream = await getUserMedia(constraints);
			const track = stream.getAudioTracks()[0];
			let muted = false;
			Object.defineProperty(track, "muted", { get: () => muted });
			Object.assign(window, {
				setMicMuted(value: boolean) {
					muted = value;
					track.dispatchEvent(new Event(value ? "mute" : "unmute"));
				},
			});
			return stream;
		};
	});
	const listener = await browser.newPage({
		baseURL,
		permissions: ["microphone"],
	});
	try {
		for (const [station, call] of [
			[listener, "9V1SST"],
			[page, "K0EDL"],
		] as const) {
			await station.goto("/");
			await station.getByLabel(s.call, { exact: true }).fill(call);
			await station.getByRole("button", { name: s.join }).click();
			await expect(station.locator("#room")).toBeVisible();
		}
		await expect(listener.locator("#count")).toHaveText("2");
		const mute = (value: boolean) =>
			page.evaluate((muted) => {
				(window as unknown as { setMicMuted(value: boolean): void }).setMicMuted(muted);
			}, value);
		const floor = listener.locator("#status");
		const hint = page.locator("#hint");
		await expect(hint).toBeVisible();
		await page.setViewportSize({ width: 390, height: 844 });
		await expect(hint).toBeHidden();

		await page.locator("#ptt").focus();
		await page.keyboard.down("Space");
		await expect(floor).toHaveText(`${s.now}: K0EDL`);
		await mute(true);
		await expect(page.locator("#ptt")).toBeDisabled();
		await expect(hint).toHaveText(s.micUnavailable);
		await expect(hint).toBeVisible();
		await expect(floor).toHaveText(s.idle);
		await page.keyboard.up("Space");

		await listener.locator("#ptt").focus();
		await listener.keyboard.down("Space");
		await expect(page.locator("#status")).toHaveText(`${s.now}: 9V1SST`);
		await listener.keyboard.up("Space");
		await expect(page.locator("#status")).toHaveText(s.idle);
		await expect(page.locator("#action")).toHaveText(s.hold);
		await expect(page.locator("#ptt")).toBeDisabled();
		await expect(hint).toHaveText(s.micUnavailable);
		await expect(hint).toBeVisible();

		await page.locator("#ptt").focus();
		await page.keyboard.down("Space");
		await page.locator("#message").fill("Still muted");
		await page.locator("#chat").evaluate((form: HTMLFormElement) => form.requestSubmit());
		await expect(listener.locator("#log")).toContainText("K0EDL · Still muted");
		await expect(floor).toHaveText(s.idle);
		expect(floorMessages).toEqual(["take:1", "release"]);

		await mute(false);
		await expect(page.locator("#ptt")).toBeEnabled();
		await expect(hint).toHaveText(s.space);
		await expect(hint).toBeHidden();
		await page.setViewportSize({ width: 1280, height: 720 });
		await expect(hint).toBeVisible();
		await expect(floor).toHaveText(s.idle);
		expect(floorMessages).toEqual(["take:1", "release"]);
		await page.keyboard.up("Space");
		await page.locator("#ptt").focus();
		await page.keyboard.down("Space");
		await expect(floor).toHaveText(`${s.now}: K0EDL`);
		await page.keyboard.up("Space");
		await expect(floor).toHaveText(s.idle);
		expect(floorMessages.slice(0, 2)).toEqual(["take:1", "release"]);
		const reacquisition = floorMessages.slice(2, -1);
		// The client may retry the same press during its acquisition cooldown.
		expect(reacquisition.length).toBeGreaterThan(0);
		expect(reacquisition.every((message) => message === "take:2")).toBe(true);
		expect(floorMessages.at(-1)).toBe("release");
	} finally {
		await listener.close();
	}
});

test("activity shows joins before immediate floor events without duplicates", async ({
	page,
}) => {
	await page.routeWebSocket("**/socket", (socket) => {
		socket.onMessage((message) => {
			if (typeof message !== "string" || JSON.parse(message).type !== "join")
				return;
			for (const [event, call, members, talker] of [
				["joined", "K0EDL", ["K0EDL"], null],
				["talking", "9V1SST", ["K0EDL", "9V1SST"], "9V1SST"],
				["joined", "9V1SST", ["K0EDL", "9V1SST"], "9V1SST"],
				["released", "9V1SST", ["K0EDL"], null],
				["left", "9V1SST", ["K0EDL"], null],
			]) {
				socket.send(
					JSON.stringify({
						type: "state",
						event,
						call,
						members,
						talker,
						limit: 180000,
						remaining: 0,
					}),
				);
			}
		});
	});
	await page.goto("/");
	await page.getByLabel(s.call, { exact: true }).fill("K0EDL");
	await page.getByRole("button", { name: s.join }).click();
	await expect(
		page.getByRole("log", { name: s.activity }).locator("li"),
	).toHaveText([
		/K0EDL joined$/,
		/9V1SST joined$/,
		/9V1SST is talking$/,
		/9V1SST released the floor$/,
		/9V1SST left$/,
	]);
});
