import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../web/capture.js", import.meta.url), "utf8");

for (const sampleRate of [8000, 48000]) {
	test(`capture preserves one second of audio at ${sampleRate} Hz`, () => {
		const frames = [];
		let capture;
		runInNewContext(source, {
			sampleRate,
			AudioWorkletProcessor: class {
				port = {
					postMessage(buffer) {
						frames.push(new Int16Array(buffer));
					},
				};
			},
			registerProcessor(_name, Processor) {
				capture = new Processor();
			},
		});
		capture.port.onmessage({ data: true });
		for (let offset = 0; offset < sampleRate; offset += 128) {
			const input = new Float32Array(Math.min(128, sampleRate - offset));
			input.fill(0.5);
			capture.process([[input]]);
		}
		expect(frames).toHaveLength(50);
		for (const frame of frames) {
			expect(frame).toHaveLength(320);
			expect(frame.every((sample) => sample === 16384)).toBe(true);
		}
	});
}
