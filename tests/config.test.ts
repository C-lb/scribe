import { describe, it, expect } from "vitest";
import { loadConfig } from "../src/server/config.js";

const base = {
  GROQ_API_KEY: "gsk_test",
  ANTHROPIC_API_KEY: "sk-ant-test",
};

describe("loadConfig", () => {
  it("applies documented defaults when only keys are set", () => {
    const c = loadConfig({ ...base } as NodeJS.ProcessEnv);
    expect(c.chunkSeconds).toBe(20);
    expect(c.summaryIntervalMinutes).toBe(5);
    expect(c.runningModel).toBe("claude-opus-5");
    expect(c.finalModel).toBe("claude-opus-5");
    expect(c.keepAudio).toBe(true);
    expect(c.port).toBe(4747);
    expect(c.language).toBe("en");
  });

  it("throws a named error when GROQ_API_KEY is missing", () => {
    expect(() =>
      loadConfig({ ANTHROPIC_API_KEY: "sk-ant-test" } as NodeJS.ProcessEnv),
    ).toThrow(/GROQ_API_KEY/);
  });

  it("throws a named error when ANTHROPIC_API_KEY is missing", () => {
    expect(() =>
      loadConfig({ GROQ_API_KEY: "gsk_test" } as NodeJS.ProcessEnv),
    ).toThrow(/ANTHROPIC_API_KEY/);
  });

  it("reads SCRIBE_KEEP_AUDIO=false as a boolean false", () => {
    const c = loadConfig({
      ...base,
      SCRIBE_KEEP_AUDIO: "false",
    } as NodeJS.ProcessEnv);
    expect(c.keepAudio).toBe(false);
  });

  it("rejects a non-numeric chunk length rather than silently defaulting", () => {
    expect(() =>
      loadConfig({ ...base, SCRIBE_CHUNK_SECONDS: "abc" } as NodeJS.ProcessEnv),
    ).toThrow(/SCRIBE_CHUNK_SECONDS/);
  });
  it("defaults SCRIBE_STT to auto with the sidecar on 4748 and the turbo model", () => {
    const c = loadConfig({ ...base } as NodeJS.ProcessEnv);
    expect(c.sttEngine).toBe("auto");
    expect(c.localSttPort).toBe(4748);
    expect(c.localSttUrl).toBe("http://127.0.0.1:4748");
    expect(c.whisperModel).toBe("mlx-community/whisper-large-v3-turbo");
    expect(c.localSttWsUrl).toBe("ws://127.0.0.1:4748/stream");
  });

  it("lets GROQ_API_KEY be absent only when SCRIBE_STT=local", () => {
    const c = loadConfig({
      ANTHROPIC_API_KEY: "sk-ant-test",
      SCRIBE_STT: "local",
    } as NodeJS.ProcessEnv);
    expect(c.groqApiKey).toBeNull();
    expect(() =>
      loadConfig({ ANTHROPIC_API_KEY: "sk-ant-test", SCRIBE_STT: "auto" } as NodeJS.ProcessEnv),
    ).toThrow(/GROQ_API_KEY/);
  });

  it("derives the sidecar URL from the port and rejects unknown engines", () => {
    const c = loadConfig({ ...base, SCRIBE_LOCAL_STT_PORT: "9999" } as NodeJS.ProcessEnv);
    expect(c.localSttUrl).toBe("http://127.0.0.1:9999");
    expect(() => loadConfig({ ...base, SCRIBE_STT: "voicebox" } as NodeJS.ProcessEnv)).toThrow(/SCRIBE_STT/);
  });

  it("config: SCRIBE_PARAKEET_MODEL defaults to the pinned Q8_0", () => {
    const c = loadConfig({ ...base } as NodeJS.ProcessEnv);
    expect(c.parakeetModel).toEqual({
      repo: "handy-computer/parakeet-unified-en-0.6b-gguf",
      file: "parakeet-unified-en-0.6b-Q8_0.gguf",
      revision: "7e948f21b7bdbac698d3318db9d350f1096f3b6c",
    });
  });

  it("config: SCRIBE_PARAKEET_MODEL parses repo/file.gguf@rev", () => {
    const c = loadConfig({
      ...base,
      SCRIBE_PARAKEET_MODEL: "someone/parakeet-gguf/parakeet-Q4_K.gguf@abc123",
    } as NodeJS.ProcessEnv);
    expect(c.parakeetModel).toEqual({
      repo: "someone/parakeet-gguf",
      file: "parakeet-Q4_K.gguf",
      revision: "abc123",
    });
    expect(() =>
      loadConfig({ ...base, SCRIBE_PARAKEET_MODEL: "no-revision/x.gguf" } as NodeJS.ProcessEnv),
    ).toThrow(/SCRIBE_PARAKEET_MODEL/);
  });

  it("config: SCRIBE_STREAM=false disables streaming (default true)", () => {
    expect(loadConfig({ ...base } as NodeJS.ProcessEnv).streamEnabled).toBe(true);
    expect(
      loadConfig({ ...base, SCRIBE_STREAM: "false" } as NodeJS.ProcessEnv).streamEnabled,
    ).toBe(false);
  });
});
