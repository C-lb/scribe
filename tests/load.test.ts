import { describe, it, expect, vi } from "vitest";
import { loadLevel, readPressure } from "../src/server/load.js";

describe("loadLevel", () => {
  it("loadLevel: normal at pressure 1 and 4000 ms", () => {
    expect(loadLevel({ pressure: 1, behindMs: 4000 })).toBe("normal");
  });

  it("loadLevel: heavy at pressure 2", () => {
    expect(loadLevel({ pressure: 2, behindMs: 0 })).toBe("heavy");
  });

  it("loadLevel: heavy at pressure 1 and 6000 ms", () => {
    expect(loadLevel({ pressure: 1, behindMs: 6000 })).toBe("heavy");
  });

  it("loadLevel: exactly 5000 ms behind is still normal", () => {
    expect(loadLevel({ pressure: 1, behindMs: 5000 })).toBe("normal");
  });

  it("loadLevel: critical at pressure 4", () => {
    expect(loadLevel({ pressure: 4, behindMs: 0 })).toBe("critical");
    expect(loadLevel({ pressure: 4, behindMs: 60_000 })).toBe("critical");
  });

  it("loadLevel: null pressure treated as 1", () => {
    expect(loadLevel({ pressure: null, behindMs: 0 })).toBe("normal");
    expect(loadLevel({ pressure: null, behindMs: 6000 })).toBe("heavy");
  });
});

describe("readPressure", () => {
  it('readPressure parses "2\\n" to 2 and returns null on error', async () => {
    const exec = vi.fn().mockResolvedValue("2\n");
    expect(await readPressure(exec)).toBe(2);
    expect(exec).toHaveBeenCalledWith("sysctl", ["-n", "kern.memorystatus_vm_pressure_level"]);
    expect(await readPressure(vi.fn().mockRejectedValue(new Error("no sysctl")))).toBeNull();
  });

  it("returns null for anything that is not 1, 2 or 4", async () => {
    expect(await readPressure(vi.fn().mockResolvedValue("3\n"))).toBeNull();
    expect(await readPressure(vi.fn().mockResolvedValue(""))).toBeNull();
    expect(await readPressure(vi.fn().mockResolvedValue("4"))).toBe(4);
  });
});
