export function normalizeCall(value: unknown) {
	if (typeof value !== "string") return null;
	const call = value.trim().toUpperCase();
	return /^(?:[A-Z]{1,2}|[0-9][A-Z])[0-9][A-Z]{1,4}(?:\/(?:P|M|MM|AM|QRP|[0-9]))?$/.test(
		call,
	) && /^[a-z0-9/]+$/i.test(value.trim())
		? call
		: null;
}

export class Room {
	members = new Set<string>();
	talker: string | null = null;
	deadline = 0;
	private timer?: ReturnType<typeof setTimeout>;
	constructor(
		readonly limitMs: number,
		private changed: (event: string, call: string) => void,
	) {}
	snapshot() {
		return {
			members: [...this.members],
			talker: this.talker,
			remaining: Math.max(0, this.deadline - performance.now()),
			limit: this.limitMs,
		};
	}
	join(call: string) {
		if (this.members.has(call)) return false;
		this.members.add(call);
		this.changed("joined", call);
		return true;
	}
	take(call: string) {
		if (!this.members.has(call) || this.talker) return false;
		this.talker = call;
		this.deadline = performance.now() + this.limitMs;
		this.timer = setTimeout(() => this.release(call, "timedOut"), this.limitMs);
		this.changed("talking", call);
		return true;
	}
	owns(call: string) {
		return this.talker === call && performance.now() < this.deadline;
	}
	release(call: string, event = "released") {
		if (this.talker !== call) return;
		clearTimeout(this.timer);
		this.talker = null;
		this.deadline = 0;
		this.changed(event, call);
	}
	leave(call: string) {
		if (!this.members.delete(call)) return;
		this.release(call);
		this.changed("left", call);
	}
}
