import { test, expect } from "bun:test";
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
