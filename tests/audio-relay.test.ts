import { expect, test } from "bun:test";
import { AudioRelay } from "../src/audio-relay";

function peer(bufferedAmount = 0) {
	const received: Uint8Array[] = [];
	let checks = 0;
	return {
		received,
		get checks() {
			return checks;
		},
		getBufferedAmount() {
			checks++;
			return bufferedAmount;
		},
		sendBinary(data: Uint8Array) {
			received.push(data);
		},
	};
}

test("excess frames are dropped before fan-out", () => {
	let now = 0;
	const relay = new AudioRelay(() => now);
	const sender = peer();
	const first = peer();
	const second = peer();
	const slow = peer(8192);
	const peers = [sender, first, second, slow];
	const frames = Array.from({ length: 4 }, (_, i) =>
		new Uint8Array(640).fill(i),
	);
	for (const frame of frames) relay.forward(sender, frame, peers);

	expect(first.received).toEqual(frames.slice(0, 3));
	expect(second.received).toEqual(first.received);
	expect(first.checks).toBe(3);
	expect(second.checks).toBe(3);
	expect(slow.checks).toBe(3);
	expect(slow.received).toEqual([]);
	expect(sender.received).toEqual([]);

	now = 20;
	relay.forward(sender, frames[3], peers);
	expect(first.received).toEqual(frames);
	expect(second.received).toEqual(frames);
});

test("ordinary 50fps speech still passes", () => {
	let now = 0;
	const relay = new AudioRelay(() => now);
	const sender = peer();
	const listener = peer();
	const frames = Array.from({ length: 150 }, (_, i) =>
		new Uint8Array(640).fill(i),
	);
	for (const [i, frame] of frames.entries()) {
		// Alternate 30 ms and 10 ms gaps around the 20 ms cadence.
		now = i * 20 + (i % 2 ? 10 : 0);
		relay.forward(sender, frame, [sender, listener]);
	}
	expect(listener.received).toEqual(frames);
});
