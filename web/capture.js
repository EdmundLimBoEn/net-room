// Resample native-rate microphone samples into 20 ms, 16 kHz mono PCM frames.
class Capture extends AudioWorkletProcessor {
	constructor() {
		super();
		this.port.onmessage = ({ data }) => {
			this.enabled = data;
			this.phase = this.sum = this.count = this.index = 0;
			this.frame = new Int16Array(320);
		};
	}
	process(inputs) {
		const channel = inputs[0]?.[0];
		if (!this.enabled || !channel) return true;
		for (const value of channel) {
			this.sum += value;
			this.count++;
			this.phase += 16000;
			if (this.phase < sampleRate) continue;
			const sample = Math.round(
				Math.max(-1, Math.min(1, this.sum / this.count)) * 32767,
			);
			this.sum = this.count = 0;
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
