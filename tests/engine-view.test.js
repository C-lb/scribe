import { describe, it, expect, vi } from "vitest";
import {
  formatReadout,
  loadNote,
  pickerModel,
  createEnginePoll,
  ENGINE_POLL_MS,
} from "../src/web/engine.js";

describe("formatReadout", () => {
  it("names the engine, its memory and the load", () => {
    expect(formatReadout({ current: "parakeet", footprintMb: 410, load: "normal", sidecar: "ready" }))
      .toBe("Parakeet · 410 MB · Load: normal");
  });

  it("rounds the memory to whole megabytes", () => {
    expect(formatReadout({ current: "whisper", footprintMb: 1203.6, load: "heavy", sidecar: "ready" }))
      .toBe("Whisper · 1204 MB · Load: heavy");
  });

  it("reads a dash on Groq", () => {
    expect(formatReadout({ current: "groq", footprintMb: null, load: "normal", sidecar: null }))
      .toBe("Groq · – · Load: normal");
  });

  it("reads a dash when the memory is unknown", () => {
    expect(formatReadout({ current: "whisper", footprintMb: null, load: "normal", sidecar: "ready" }))
      .toBe("Whisper · – · Load: normal");
  });

  it("shows the sidecar's state in place of the memory until it is ready", () => {
    expect(formatReadout({ current: "parakeet", footprintMb: 180, load: "normal", sidecar: "loading" }))
      .toBe("Parakeet · loading · Load: normal");
    expect(formatReadout({ current: "whisper", footprintMb: null, load: "normal", sidecar: "starting" }))
      .toBe("Whisper · starting · Load: normal");
    expect(formatReadout({ current: "parakeet", footprintMb: null, load: "normal", sidecar: "stopped" }))
      .toBe("Parakeet · not running · Load: normal");
  });
});

describe("loadNote", () => {
  const groqOn = [{ id: "parakeet", available: true }, { id: "groq", available: true }];
  const groqOff = [{ id: "parakeet", available: true }, { id: "groq", available: false, reason: "SCRIBE_STT=local keeps audio on this Mac" }];

  it("adds one line only when the load is critical", () => {
    expect(loadNote("critical", groqOn)).toBe("Memory is tight. Groq would lighten the next recording.");
    expect(loadNote("heavy", groqOn)).toBe("");
    expect(loadNote("normal", groqOn)).toBe("");
  });

  it("never suggests Groq when Groq is not an available option", () => {
    expect(loadNote("critical", groqOff)).toBe("");
    expect(loadNote("critical", [])).toBe("");
  });
});

describe("pickerModel", () => {
  const options = [
    { id: "parakeet", available: false, reason: "transcribe.cpp is not built; run stt/build_transcribe.sh" },
    { id: "whisper", available: true },
    { id: "groq", available: false, reason: "no GROQ_API_KEY is set" },
  ];

  it("picker disables options marked unavailable and the whole control while locked", () => {
    const open = pickerModel({ current: "whisper", options, locked: false });
    expect(open.disabled).toBe(false);
    expect(open.value).toBe("whisper");
    expect(open.options.map((o) => [o.value, o.disabled])).toEqual([
      ["parakeet", true],
      ["whisper", false],
      ["groq", true],
    ]);

    const locked = pickerModel({ current: "whisper", options, locked: true });
    expect(locked.disabled).toBe(true);
  });

  it("keeps an unavailable option's reason visible, in its text and its title", () => {
    const { options: shown } = pickerModel({ current: "whisper", options, locked: false });
    const groq = shown.find((o) => o.value === "groq");
    expect(groq.label).toBe("Groq (cloud) · no GROQ_API_KEY is set");
    expect(groq.title).toBe("no GROQ_API_KEY is set");
    const whisper = shown.find((o) => o.value === "whisper");
    expect(whisper.label).toBe("Whisper (chunk by chunk)");
  });

  it("says why the control is fixed while recording", () => {
    expect(pickerModel({ current: "whisper", options, locked: true }).reason)
      .toBe("The engine is fixed once recording starts.");
    expect(pickerModel({ current: "whisper", options, locked: false }).reason).toBe("");
  });
});

describe("createEnginePoll", () => {
  function fakeDoc(state = "visible") {
    const listeners = [];
    return {
      visibilityState: state,
      addEventListener: (type, fn) => {
        if (type === "visibilitychange") listeners.push(fn);
      },
      set(next) {
        this.visibilityState = next;
        for (const fn of listeners) fn();
      },
    };
  }

  it(`polls every ${ENGINE_POLL_MS} ms only while the page is visible`, () => {
    vi.useFakeTimers();
    try {
      const doc = fakeDoc("visible");
      const refresh = vi.fn().mockResolvedValue(undefined);
      createEnginePoll({ refresh, doc }).start();
      expect(refresh).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(ENGINE_POLL_MS);
      expect(refresh).toHaveBeenCalledTimes(2);

      doc.set("hidden");
      vi.advanceTimersByTime(ENGINE_POLL_MS * 3);
      expect(refresh).toHaveBeenCalledTimes(2);

      // Back in view: read at once rather than show a 5 s old figure, then
      // carry on at the interval.
      doc.set("visible");
      expect(refresh).toHaveBeenCalledTimes(3);
      vi.advanceTimersByTime(ENGINE_POLL_MS);
      expect(refresh).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not start polling a page that opens hidden", () => {
    vi.useFakeTimers();
    try {
      const doc = fakeDoc("hidden");
      const refresh = vi.fn().mockResolvedValue(undefined);
      createEnginePoll({ refresh, doc }).start();
      vi.advanceTimersByTime(ENGINE_POLL_MS * 2);
      expect(refresh).not.toHaveBeenCalled();
      doc.set("visible");
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
