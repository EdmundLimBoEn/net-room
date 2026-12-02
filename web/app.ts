import { normalizeCall } from "../src/room";
import { s } from "./strings";
const el = <T extends HTMLElement = HTMLElement>(id: string) =>
	document.getElementById(id) as T;
const callInput = el<HTMLInputElement>("call"),
	ptt = el<HTMLButtonElement>("ptt"),
	join = el<HTMLButtonElement>("join");
for (const [id, label] of Object.entries({
	brand: s.title,
	signin: s.signIn,
	callLabel: s.call,
	join: s.join,
	cancel: s.cancel,
	leave: s.leave,
	hint: s.space,
	stations: s.roster,
	activity: s.activity,
	send: s.send,
	resume: s.resume,
}))
	el(id).textContent = label;
document.title = s.title;
const message = el<HTMLInputElement>("message");
message.placeholder = s.chat;
message.setAttribute("aria-label", s.chat);
let chatSequence = 0;
let submittedChat: { id: number; text: string } | undefined;
message.oninput = () => {
	submittedChat = undefined;
};
type JoinAttempt = {
	audio: AudioContext;
	mic?: MediaStream;
	capture?: AudioWorkletNode;
	ws?: WebSocket;
};
let attempt: JoinAttempt | undefined;
type HoldInput = "Space" | `pointer:${number}`;
let members = new Set<string>();
const rosterRows = new Map<string, HTMLLIElement>();
let call = "",
	talker: string | null = null,
	held: HoldInput | null = null,
	press = 0,
	end = 0,
	limit = 180000,
	nextAudio = 0;
function send(type: string, extra = {}) {
	const ws = attempt?.ws;
	if (ws?.readyState === WebSocket.OPEN)
		ws.send(JSON.stringify({ type, ...extra }));
}
function gate(on: boolean) {
	for (const track of attempt?.mic?.getAudioTracks() ?? []) track.enabled = on;
	attempt?.capture?.port.postMessage(on);
}
let retry: ReturnType<typeof setTimeout> | undefined;
let countdown: ReturnType<typeof setInterval> | undefined;
function cancelRetry() {
	clearTimeout(retry);
	retry = undefined;
}
function up(input?: HoldInput) {
	if (!held || (input !== undefined && held !== input)) return;
	held = null;
	cancelRetry();
	gate(false);
	send("release");
}
function micAvailable(owner: JoinAttempt | undefined) {
	return owner?.mic?.getAudioTracks().every((track) => !track.muted);
}
function renderPtt() {
	const own = talker === call;
	const audioRunning = attempt?.audio.state === "running";
	ptt.disabled = !canTransmit(attempt) || Boolean(talker && !own);
	const hint = el("hint");
	const microphoneAvailable = micAvailable(attempt);
	hint.classList.toggle("keyboard-shortcut", Boolean(audioRunning && microphoneAvailable));
	hint.textContent = !audioRunning
		? s.audioPausedHint
		: microphoneAvailable
			? s.space
			: s.micUnavailable;
	ptt.dataset.state = own ? "own" : "listen";
	el("action").textContent = !audioRunning
		? s.audioPaused
		: own ? s.release : talker ? s.locked : s.hold;
}
function canTransmit(owner: JoinAttempt | undefined) {
	return (
		owner?.audio.state === "running" &&
		micAvailable(owner)
	);
}
function down(input: HoldInput) {
	if (held || (talker && talker !== call) || el("room").hidden || !canTransmit(attempt))
		return;
	held = input;
	send("take", { press: ++press });
}
function reset(error = "") {
	const old = attempt;
	attempt = undefined;
	message.value = "";
	submittedChat = undefined;
	old?.ws?.close();
	for (const track of old?.mic?.getTracks() ?? []) track.stop();
	if (old) {
		if (old.capture) old.capture.port.onmessage = null;
		old.audio.onstatechange = null;
		void old.audio.close();
	}
	held = null;
	cancelRetry();
	talker = null;
	updateCountdown();
	members.clear();
	rosterRows.clear();
	el("roster").replaceChildren();
	nextAudio = 0;
	el("room").hidden = el("leave").hidden = el("resume").hidden = true;
	el("identity").textContent = "";
	el("resumeError").textContent = "";
	el("log").replaceChildren();
	el("login").hidden = false;
	el("cancel").hidden = true;
	join.disabled = false;
	callInput.readOnly = false;
	join.textContent = s.join;
	el("error").textContent = error;
}
function tick() {
	const remaining = Math.ceil(
		(talker ? Math.max(0, end - performance.now()) : limit) / 1000,
	);
	const clock = el("clock");
	const display = `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}`;
	if (clock.textContent !== display) clock.textContent = display;
}
function updateCountdown() {
	tick();
	if (talker) {
		countdown ??= setInterval(tick, 200);
	} else {
		clearInterval(countdown);
		countdown = undefined;
	}
}
updateCountdown();
function log(line: string) {
	const item = document.createElement("li"),
		time = document.createElement("time");
	time.textContent = new Date().toLocaleTimeString([], {
		hour: "2-digit",
		minute: "2-digit",
	});
	item.append(time, line);
	const list = el("log");
	const atBottom = list.scrollHeight - list.clientHeight - list.scrollTop <= 1;
	const trimming = list.children.length >= 80;
	const anchor =
		trimming && !atBottom
			? Array.from(list.children)
					.slice(1)
					.find((row) => {
						const bounds = row.getBoundingClientRect();
						const viewport = list.getBoundingClientRect();
						return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
					})
			: undefined;
	const top = anchor?.getBoundingClientRect().top ?? 0;
	list.append(item);
	if (trimming) list.firstElementChild?.remove();
	if (atBottom) list.scrollTop = list.scrollHeight;
	else if (anchor) list.scrollTop += anchor.getBoundingClientRect().top - top;
	else if (trimming) list.scrollTop = 0;
}
function play(data: ArrayBuffer) {
	const audio = attempt?.audio;
	if (!audio || audio.state !== "running" || data.byteLength !== 640) return;
	if (nextAudio < audio.currentTime) nextAudio = audio.currentTime + 0.05;
	if (nextAudio > audio.currentTime + 0.25) return;
	const samples = new Int16Array(data);
	const buffer = audio.createBuffer(1, samples.length, 16000);
	const channel = buffer.getChannelData(0);
	for (let i = 0; i < samples.length; i++) channel[i] = samples[i] / 32768;
	const source = audio.createBufferSource();
	source.buffer = buffer;
	source.connect(audio.destination);
	source.start(nextAudio);
	nextAudio += buffer.duration;
}
function connect(owner: JoinAttempt) {
	const sock = new WebSocket(
		new URL("/socket", location.href.replace(/^http/, "ws")),
	);
	owner.ws = sock;
	sock.binaryType = "arraybuffer";
	sock.onopen = () => {
		if (attempt === owner) send("join", { call });
	};
	sock.onclose = () => {
		if (attempt === owner) reset(s.offline);
	};
	sock.onmessage = ({ data }) => {
		if (attempt !== owner) return;
		if (data instanceof ArrayBuffer) {
			play(data);
			return;
		}
		const m = JSON.parse(data);
		if (m.type === "error") {
			reset(m.code === "duplicate" ? s.duplicate : s.invalid);
			return;
		}
		if (m.type === "chat") {
			log(`${m.call} · ${m.text}`);
			if (
				m.call === call &&
				submittedChat !== undefined &&
				m.id === submittedChat.id &&
				message.value === submittedChat.text &&
				m.text === submittedChat.text.trim().slice(0, 240)
			) {
				message.value = "";
				submittedChat = undefined;
			}
			return;
		}
		if (m.type === "takeCooldown") {
			if (!held || talker || m.press !== press) return;
			cancelRetry();
			retry = setTimeout(() => {
				if (attempt !== owner) return;
				retry = undefined;
				if (
					held &&
					!talker &&
					m.press === press &&
					canTransmit(owner)
				)
					send("take", { press });
			}, m.retryAfter);
			return;
		}
		if (m.type !== "state") return;
		el("room").hidden = el("leave").hidden = false;
		el("login").hidden = el("cancel").hidden = true;
		el("identity").textContent = call;
		const own = m.talker === call;
		const previousTalker = talker;
		if (m.talker !== talker) gate(own && held !== null);
		talker = m.talker;
		if (talker) cancelRetry();
		limit = m.limit;
		end = performance.now() + m.remaining;
		el("status").textContent = talker ? `${s.now}: ${talker}` : s.idle;
		renderPtt();
		const nextMembers = new Set<string>(m.members);
		if (
			members.size !== nextMembers.size ||
			m.members.some((id: string) => !members.has(id))
		) {
			el("count").textContent = String(m.members.length);
			rosterRows.clear();
			el("roster").replaceChildren(
				...m.members.map((id: string) => {
					const item = document.createElement("li");
					item.textContent = id;
					if (id === talker) item.className = "active";
					rosterRows.set(id, item);
					return item;
				}),
			);
		} else if (previousTalker !== talker) {
			if (previousTalker) rosterRows.get(previousTalker)?.classList.remove("active");
			if (talker) rosterRows.get(talker)?.classList.add("active");
		}
		updateCountdown();
		if (members.size === 0) log(`${call} ${s.joined}`);
		else {
			for (const id of nextMembers) {
				if (!members.has(id)) log(`${id} ${s.joined}`);
			}
		}
		if (m.event !== "joined" && m.event !== "left")
			log(`${m.call} ${s[m.event as keyof typeof s]}`);
		for (const id of members) {
			if (!nextMembers.has(id)) log(`${id} ${s.left}`);
		}
		members = nextMembers;
	};
}
el("entry").onsubmit = async (event) => {
	event.preventDefault();
	if (join.disabled) return;
	const normalized = normalizeCall(callInput.value);
	if (!normalized) {
		el("error").textContent = s.invalid;
		return;
	}
	if (!navigator.mediaDevices?.getUserMedia) {
		el("error").textContent = s.micApiUnavailable;
		return;
	}
	call = normalized;
	join.disabled = true;
	callInput.readOnly = true;
	el("cancel").hidden = false;
	join.textContent = s.connecting;
	el("error").textContent = "";
	let started: JoinAttempt | undefined;
	try {
		const audio = new AudioContext();
		const owner: JoinAttempt = { audio };
		started = attempt = owner;
		await audio.resume();
		if (attempt !== owner) return;
		audio.onstatechange = () => {
			if (attempt !== owner) return;
			const running = audio.state === "running";
			el("resume").hidden = running;
			if (running) el("resumeError").textContent = "";
			else up();
			renderPtt();
		};
		let mic: MediaStream;
		try {
			mic = await navigator.mediaDevices.getUserMedia({
				audio: { channelCount: 1, echoCancellation: true },
			});
		} catch (error) {
			if (attempt === owner) {
				const name = error instanceof DOMException ? error.name : "";
				switch (name) {
					case "NotFoundError":
						reset(s.micNotFound);
						break;
					case "NotReadableError":
					case "AbortError":
						reset(s.micStartError);
						break;
					default:
						reset(s.micPermissionError);
				}
			}
			return;
		}
		if (attempt !== owner) {
			for (const track of mic.getTracks()) track.stop();
			return;
		}
		owner.mic = mic;
		for (const track of mic.getAudioTracks()) {
			track.onmute = () => {
				if (attempt !== owner) return;
				up();
				renderPtt();
			};
			track.onunmute = () => {
				if (attempt === owner) renderPtt();
			};
			track.onended = () => {
				if (attempt === owner) reset(s.micDisconnected);
			};
		}
		gate(false);
		await audio.audioWorklet.addModule("/capture.js");
		if (attempt !== owner) return;
		const capture = new AudioWorkletNode(audio, "capture");
		owner.capture = capture;
		capture.addEventListener("processorerror", () => {
			if (attempt === owner) reset(s.audioError);
		});
		audio.createMediaStreamSource(mic).connect(capture);
		capture.connect(audio.destination);
		capture.port.onmessage = ({ data }) => {
			if (attempt !== owner) return;
			const ws = owner.ws;
			if (
				held &&
				talker === call &&
				ws?.readyState === WebSocket.OPEN &&
				ws.bufferedAmount < 8192
			)
				ws.send(data);
		};
		connect(owner);
	} catch {
		if (attempt === started) reset(s.audioError);
	}
};
el("resume").onclick = async () => {
	const owner = attempt;
	if (!owner) return;
	try {
		await owner.audio.resume();
		if (attempt === owner) el("resumeError").textContent = "";
	} catch {
		if (attempt === owner && owner.audio.state !== "running")
			el("resumeError").textContent = s.resumeError;
	}
};
el("leave").onclick = el("cancel").onclick = () => reset();
ptt.onpointerdown = (e) => {
	if (e.button !== 0 || !e.isPrimary) return;
	e.preventDefault();
	ptt.setPointerCapture(e.pointerId);
	down(`pointer:${e.pointerId}`);
};
ptt.onpointermove = (e) => {
	// Chorded mouse button releases arrive as pointermove until all buttons are up.
	if (e.pointerType === "mouse" && (e.buttons & 1) === 0)
		up(`pointer:${e.pointerId}`);
};
ptt.oncontextmenu = (e) => e.preventDefault();
ptt.onlostpointercapture = ptt.onpointerup = ptt.onpointercancel = (e) =>
	up(`pointer:${e.pointerId}`);
window.onkeydown = (e) => {
	if (
		e.code !== "Space" ||
		e.shiftKey ||
		e.ctrlKey ||
		e.altKey ||
		e.metaKey ||
		el("room").hidden ||
		(e.target instanceof HTMLElement &&
			e.target.closest("input,textarea,button,#log") &&
			e.target !== ptt)
	)
		return;
	e.preventDefault();
	if (!e.repeat) down("Space");
};
window.onkeyup = (e) => {
	if (e.code === "Space") up("Space");
};
window.onblur = () => up();
document.onvisibilitychange = () => {
	if (document.hidden) up();
};
window.onpagehide = () => reset();
el("chat").onsubmit = (e) => {
	e.preventDefault();
	if (attempt?.ws?.readyState !== WebSocket.OPEN || !message.value.trim())
		return;
	submittedChat = { id: ++chatSequence, text: message.value };
	send("chat", submittedChat);
};
