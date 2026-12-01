import { test, expect, spyOn } from "bun:test";
import { Room, normalizeCall } from "../src/room";
test("basic call signs", () => {
	for (const id of ["K0EDL", "9V1SST", "9V1ABC/P"])
		expect(normalizeCall(id.toLowerCase())).toBe(id);
	for (const bad of [
		null,
		"",
		"123",
		"K0",
		"A/B",
		"9V1 ABC",
		"K0ABC//",
		"K0AAA",
		"K0AAA!",
	])
		expect(normalizeCall(bad)).toBeNull();
});
test("roster, exclusive floor and disconnect", () => {
	const room = new Room(1000, () => {});
	expect(room.take("A")).toBe(false);
	expect(room.join("A")).toBe(true);
	expect(room.join("A")).toBe(false);
	room.join("B");
	expect(room.snapshot().members).toEqual(["A", "B"]);
	expect(room.take("A")).toBe(true);
	expect(room.take("B")).toBe(false);
	room.release("B");
	expect(room.owns("A")).toBe(true);
	room.leave("A");
	expect(room.snapshot().members).toEqual(["B"]);
	expect(room.take("B")).toBe(true);
	room.release("B");
	expect(room.talker).toBeNull();
});
test("timeout returns floor", async () => {
	const events: string[] = [];
	const room = new Room(12, (e) => events.push(e));
	room.join("A");
	room.take("A");
	await Bun.sleep(30);
	expect(room.talker).toBeNull();
	expect(events.at(-1)).toBe("timedOut");
});
test("floor survives a forward wall clock correction until timeout", () => {
	const events: string[] = [];
	const room = new Room(180_000, (e) => events.push(e));
	const wall = spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
	const elapsed = spyOn(performance, "now").mockReturnValue(10_000);
	const timer = spyOn(globalThis, "setTimeout");
	try {
		room.join("A");
		expect(room.take("A")).toBe(true);
		const [timeout, delay] = timer.mock.calls[0];
		expect(delay).toBe(180_000);

		elapsed.mockReturnValue(11_000);
		wall.mockReturnValue(1_800_003_600_000);
		const afterCorrection = { owns: room.owns("A"), remaining: room.snapshot().remaining };

		elapsed.mockReturnValue(190_000);
		timeout();
		expect(room.talker).toBeNull();
		expect(room.snapshot().remaining).toBe(0);
		expect(events.at(-1)).toBe("timedOut");
		expect(afterCorrection).toEqual({ owns: true, remaining: 179_000 });
	} finally {
		room.release("A");
		timer.mockRestore();
		elapsed.mockRestore();
		wall.mockRestore();
	}
});
