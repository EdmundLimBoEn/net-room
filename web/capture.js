// Resample native-rate microphone samples into 20 ms, 16 kHz mono PCM frames.
class Capture extends AudioWorkletProcessor {
	constructor() {
		super();
		if (sampleRate > 16000) {
			// Windowed-sinc low-pass filter before decimation, with unity DC gain.
			const radius = Math.ceil(sampleRate / 1500);
			const cutoff = 7000 / sampleRate;
			this.taps = new Float64Array(2 * radius + 1);
			let sum = 0;
			for (let i = 0; i < this.taps.length; i++) {
				const x = i - radius;
				const sinc = x === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x);
				const window = 0.42 + 0.5 * Math.cos(Math.PI * x / radius) + 0.08 * Math.cos(2 * Math.PI * x / radius);
				sum += this.taps[i] = sinc * window;
			}
			for (let i = 0; i < this.taps.length; i++) this.taps[i] /= sum;
			this.history = new Float32Array(this.taps.length);
		}
		this.port.onmessage = ({ data }) => {
			this.enabled = data;
			this.phase = this.index = this.historyIndex = 0;
			this.historyReady = false;
			this.frame = new Int16Array(320);
		};
	}
	process(inputs) {
		const channel = inputs[0]?.[0];
		if (!this.enabled || !channel) return true;
		for (const value of channel) {
			if (this.history) {
				if (!this.historyReady) {
					this.history.fill(value);
					this.historyReady = true;
				}
				this.history[this.historyIndex] = value;
				this.historyIndex = (this.historyIndex + 1) % this.history.length;
			}
			this.phase += 16000;
			if (this.phase < sampleRate) continue;
			let filtered = value;
			if (this.history) {
				filtered = 0;
				let index = this.historyIndex;
				for (const tap of this.taps) {
					filtered += tap * this.history[index];
					if (++index === this.history.length) index = 0;
				}
			}
			const sample = Math.round(
				Math.max(-1, Math.min(1, filtered)) * 32767,
			);
			while (this.phase >= sampleRate) {
				this.phase -= sampleRate;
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
