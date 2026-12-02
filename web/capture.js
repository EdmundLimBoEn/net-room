// Resample native-rate microphone samples into 20 ms, 16 kHz mono PCM frames.
class Capture extends AudioWorkletProcessor {
	constructor() {
		super();
		if (sampleRate !== 16000) {
			// Precompute a bounded low-pass filter table for fractional output positions.
			const radius = Math.ceil(sampleRate / (sampleRate > 16000 ? 1500 : 500));
			const cutoff = Math.min(7000 / sampleRate, 0.5);
			// The phase accumulator only visits multiples of the rates’ GCD.
			let step = 16000;
			let remainder = sampleRate;
			while (remainder) [step, remainder] = [remainder, step % remainder];
			this.phaseStep = Math.max(step, 16000 / 256);
			this.taps = [];
			for (let phase = 0; phase <= 16000; phase += this.phaseStep) {
				const taps = new Float64Array(2 * radius + 1);
				let sum = 0;
				for (let i = 0; i < taps.length; i++) {
					const x = i - radius + phase / 16000;
					if (Math.abs(x) > radius) continue;
					const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
					const window = 0.42 + 0.5 * Math.cos(Math.PI * x / radius) + 0.08 * Math.cos(2 * Math.PI * x / radius);
					sum += taps[i] = sinc * window;
				}
				for (let i = 0; i < taps.length; i++) taps[i] /= sum;
				this.taps.push(taps);
			}
			this.history = new Float32Array(2 * radius + 1);
		}
		this.port.onmessage = ({ data }) => {
			this.enabled = data;
			this.phase = this.index = this.historyIndex = 0;
			this.historyReady = false;
			this.frame = new Int16Array(320);
		};
	}
	process(inputs) {
		const channels = inputs[0];
		if (!this.enabled || !channels?.length) return true;
		for (let i = 0; i < channels[0].length; i++) {
			let value = channels[0][i];
			for (let c = 1; c < channels.length; c++) value += channels[c][i];
			value /= channels.length;
			if (this.history) {
				if (!this.historyReady) {
					this.history.fill(value);
					this.historyReady = true;
				}
				this.history[this.historyIndex] = value;
				this.historyIndex = (this.historyIndex + 1) % this.history.length;
			}
			this.phase += 16000;
			while (this.phase >= sampleRate) {
				this.phase -= sampleRate;
				let filtered = value;
				if (this.history) {
					let index = this.historyIndex;
					// Sum deviations to preserve constant signals exactly at unity gain.
					const position = this.phase / this.phaseStep;
					const lower = Math.floor(position);
					const fraction = position - lower;
					const taps = this.taps[lower];
					const next = this.taps[lower + 1];
					for (let i = 0; i < taps.length; i++) {
						const tap = fraction ? taps[i] + fraction * (next[i] - taps[i]) : taps[i];
						filtered += tap * (this.history[index] - value);
						if (++index === this.history.length) index = 0;
					}
				}
				const sample = Math.round(
					Math.max(-1, Math.min(1, filtered)) * 32767,
				);
				this.frame[this.index++] = sample;
				if (this.index === 320) {
					this.port.postMessage(this.frame.buffer, [this.frame.buffer]);
					this.frame = new Int16Array(320);
					this.index = 0;
				}
			}
		}
		return true;
	}
}
registerProcessor("capture", Capture);
