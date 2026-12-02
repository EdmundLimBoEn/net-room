import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../web/capture.js", import.meta.url), "utf8");

function createCapture(sampleRate, frames) {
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
	return capture;
}

function captureSamples(sampleRate, ...inputSamples) {
	const frames = [];
	const capture = createCapture(sampleRate, frames);
	capture.port.onmessage({ data: true });
	for (let offset = 0; offset < sampleRate; offset += 128) {
		const channels = inputSamples.map((inputSample) => {
			const input = new Float32Array(Math.min(128, sampleRate - offset));
			for (let i = 0; i < input.length; i++) input[i] = inputSample(offset + i);
			return input;
		});
		capture.process([channels]);
	}
	return frames;
}

for (const sampleRate of [8000, 16000, 44100, 48000]) {
	test(`capture preserves one second of audio at ${sampleRate} Hz`, () => {
		const frames = captureSamples(sampleRate, () => 0.5);
		expect(frames).toHaveLength(50);
		for (const frame of frames) {
			expect(frame).toHaveLength(320);
			expect(frame.every((sample) => sample === 16384)).toBe(true);
		}
	});
}

function toneAmplitude(frames, frequency) {
	// Discard the first frame to exclude filter startup transients.
	const samples = frames.slice(1).flatMap((frame) => Array.from(frame));
	let sine = 0;
	let cosine = 0;
	for (let i = 0; i < samples.length; i++) {
		const angle = 2 * Math.PI * frequency * i / 16000;
		sine += samples[i] * Math.sin(angle);
		cosine += samples[i] * Math.cos(angle);
	}
	return 2 * Math.hypot(sine, cosine) / (samples.length * 32767);
}

test("48 kHz capture preserves 1 kHz and rejects the 12 kHz alias", () => {
	const tone = (frequency) => captureSamples(48000, (i) => Math.sin(2 * Math.PI * frequency * i / 48000));
	const inBand = toneAmplitude(tone(1000), 1000);
	const alias = toneAmplitude(tone(12000), 4000);
	expect(inBand).toBeGreaterThan(0.98);
	expect(inBand).toBeLessThan(1.02);
	expect(alias).toBeLessThan(0.01);
});

for (const [sampleRate, frequency, aliasFrequency] of [
	[44100, 4000, 100],
	[8000, 3000, 5000],
]) {
	test(`${sampleRate} Hz capture preserves ${frequency} Hz without a ${aliasFrequency} Hz alias`, () => {
		const frames = captureSamples(sampleRate, (i) => Math.sin(2 * Math.PI * frequency * i / sampleRate));
		expect(frames).toHaveLength(50);
		expect(toneAmplitude(frames, frequency)).toBeGreaterThan(0.95);
		expect(toneAmplitude(frames, aliasFrequency)).toBeLessThan(0.001);
	});
}

test("capture bounds filter allocation at a near-48 kHz device rate", () => {
	const sampleRate = 48001;
	const capture = createCapture(sampleRate, []);
	expect(capture.taps.length).toBeLessThanOrEqual(257);
	const tone = (frequency) => captureSamples(sampleRate, (i) => Math.sin(2 * Math.PI * frequency * i / sampleRate));
	const frames = tone(4000);
	expect(frames).toHaveLength(50);
	expect(toneAmplitude(frames, 4000)).toBeGreaterThan(0.95);
	expect(toneAmplitude(tone(12000), 4000)).toBeLessThan(0.01);
});

for (const sampleRate of [16000, 48000]) {
	test(`capture mixes stereo channels at ${sampleRate} Hz`, () => {
		for (const channels of [[0, 0.5], [0.5, 0], [0.25, 0.25]]) {
			const frames = captureSamples(sampleRate, ...channels.map((value) => () => value));
			expect(frames).toHaveLength(50);
			for (const frame of frames) {
				expect(frame).toHaveLength(320);
				expect(frame.every((sample) => sample === 8192)).toBe(true);
			}
		}
	});
}
