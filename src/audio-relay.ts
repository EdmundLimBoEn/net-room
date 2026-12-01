type AudioPeer = {
	getBufferedAmount(): number;
	sendBinary(data: Uint8Array): unknown;
};

export class AudioRelay {
	private creditMs = 60;
	private lastFrameAt: number;

	constructor(private now = () => performance.now()) {
		this.lastFrameAt = now();
	}

	forward(sender: AudioPeer, data: Uint8Array, peers: Iterable<AudioPeer>) {
		const now = this.now();
		// One frame per 20 ms, with up to three frames banked for jitter.
		this.creditMs = Math.min(60, this.creditMs + now - this.lastFrameAt);
		this.lastFrameAt = now;
		if (this.creditMs < 20) return;
		this.creditMs -= 20;

		for (const other of peers)
			if (other !== sender && other.getBufferedAmount() < 8192)
				other.sendBinary(data);
	}
}
