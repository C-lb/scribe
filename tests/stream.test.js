import { describe, it, expect, vi, afterEach } from "vitest";
import { createStreamer, streamerFor } from "../src/web/stream.js";

/** A stand-in for the browser's WebSocket: records what was sent and lets the
 *  test open and close it by hand. */
function fakeSockets() {
  const sockets = [];
  const connect = vi.fn((url) => {
    const ws = {
      url,
      readyState: 0,
      sent: [],
      send(data) {
        this.sent.push(data);
      },
      close: vi.fn(function (code = 1000) {
        this.readyState = 3;
        this.onclose?.({ code });
      }),
      open() {
        this.readyState = 1;
        this.onopen?.({});
      },
      drop(code = 1011) {
        this.readyState = 3;
        this.onclose?.({ code });
      },
      texts() {
        return this.sent.filter((d) => typeof d === "string").map((d) => JSON.parse(d));
      },
      frames() {
        return this.sent.filter((d) => typeof d !== "string").map((d) => new Float32Array(d));
      },
    };
    sockets.push(ws);
    return ws;
  });
  return { sockets, connect };
}

/** Samples numbered by their position, so a frame shows where it came from. */
function ramp(from, count) {
  const out = new Float32Array(count);
  for (let i = 0; i < count; i += 1) out[i] = from + i;
  return out;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("createStreamer", () => {
  it("connects to the session's stream on the page's own origin", () => {
    const { sockets, connect } = fakeSockets();
    createStreamer({ sessionId: "2026-11-29-10-00-00", connect, origin: "http://localhost:4747" });
    expect(sockets[0].url).toBe("ws://localhost:4747/api/sessions/2026-11-29-10-00-00/stream");
  });

  it("frames are exactly 8000 samples regardless of push sizes", () => {
    const { sockets, connect } = fakeSockets();
    const streamer = createStreamer({ sessionId: "s", connect });
    sockets[0].open();

    let offset = 0;
    for (const size of [128, 3000, 7999, 1, 12345, 500, 2027]) {
      streamer.push(ramp(offset, size), offset);
      offset += size;
    }
    // 26,000 samples pushed: three whole frames, 2,000 still waiting.
    const frames = sockets[0].frames();
    expect(frames.map((f) => f.length)).toEqual([8000, 8000, 8000]);
    expect(sockets[0].sent.filter((d) => typeof d !== "string").every((d) => d.byteLength === 32000)).toBe(true);
    // Contiguous and in order: frame k starts at sample 8000k.
    frames.forEach((frame, k) => {
      expect(frame[0]).toBe(8000 * k);
      expect(frame[7999]).toBe(8000 * k + 7999);
    });
  });

  it("sends startSample first, as the offset of the first sample it will frame", () => {
    const { sockets, connect } = fakeSockets();
    const streamer = createStreamer({ sessionId: "s", connect });
    // Audio before the socket opens is dropped; the chunk path has it.
    streamer.push(ramp(0, 4000), 0);
    sockets[0].open();
    streamer.push(ramp(4000, 8000), 4000);
    expect(sockets[0].sent[0]).toBe(JSON.stringify({ startSample: 4000 }));
    expect(sockets[0].frames()[0][0]).toBe(4000);
  });

  it("reconnect sends startSample equal to the next unsent sample", () => {
    vi.useFakeTimers();
    const { sockets, connect } = fakeSockets();
    const streamer = createStreamer({ sessionId: "s", connect });
    sockets[0].open();
    streamer.push(ramp(0, 10000), 0); // one frame sent, 2000 pending
    sockets[0].drop(1011);

    // While disconnected the audio is dropped, but the clock keeps counting.
    streamer.push(ramp(10000, 3000), 10000);
    vi.advanceTimersByTime(500);
    expect(sockets).toHaveLength(2);
    streamer.push(ramp(13000, 1000), 13000); // still connecting: dropped
    sockets[1].open();
    expect(sockets[1].texts()[0]).toEqual({ startSample: 14000 });

    streamer.push(ramp(14000, 8000), 14000);
    const frame = sockets[1].frames()[0];
    expect(frame[0]).toBe(14000);
    expect(frame.length).toBe(8000);
  });

  it("backoff follows 500, 1000, 2000, 5000, then stays at 5000", () => {
    vi.useFakeTimers();
    const { sockets, connect } = fakeSockets();
    createStreamer({ sessionId: "s", connect });
    const waits = [];
    for (let i = 0; i < 6; i += 1) {
      const socket = sockets[sockets.length - 1];
      // Opens, then the relay loses the sidecar at once: the storm case.
      socket.open();
      socket.drop(1011);
      const before = sockets.length;
      let waited = 0;
      while (sockets.length === before) {
        vi.advanceTimersByTime(50);
        waited += 50;
        if (waited > 60000) throw new Error("never reconnected");
      }
      waits.push(waited);
    }
    expect(waits).toEqual([500, 1000, 2000, 5000, 5000, 5000]);
  });

  it("backoff starts over after a connection that stayed up", () => {
    vi.useFakeTimers();
    const { sockets, connect } = fakeSockets();
    createStreamer({ sessionId: "s", connect, healthyMs: 15000 });
    sockets[0].open();
    sockets[0].drop(1011);
    vi.advanceTimersByTime(500);
    sockets[1].open();
    sockets[1].drop(1011);
    vi.advanceTimersByTime(1000);
    sockets[2].open();
    vi.advanceTimersByTime(15000);
    sockets[2].drop(1011);
    vi.advanceTimersByTime(499);
    expect(sockets).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(4);
  });

  for (const code of [1001, 1006]) {
    it(`survives a server restart (${code}, then refused while down) and resumes at the current offset`, () => {
      vi.useFakeTimers();
      const { sockets, connect } = fakeSockets();
      const streamer = createStreamer({ sessionId: "s", connect });
      sockets[0].open();
      let offset = 0;
      const pushFor = (ms) => {
        // 16 samples per ms of audio, as the recorder would hand them over.
        for (let t = 0; t < ms; t += 50) {
          streamer.push(ramp(offset, 800), offset);
          offset += 800;
          vi.advanceTimersByTime(50);
        }
      };
      pushFor(1000);
      // The server goes down: 1001 on a graceful stop, 1006 on a crash.
      sockets[0].drop(code);
      const waits = [];
      let since = 0;
      let count = sockets.length;
      const tick = () => {
        streamer.push(ramp(offset, 800), offset);
        offset += 800;
        vi.advanceTimersByTime(50);
        since += 50;
        if (sockets.length !== count) {
          waits.push(since);
          since = 0;
          count = sockets.length;
          return true;
        }
        return false;
      };
      // Two retries land while the server is still down: closed, never opened.
      for (let refused = 0; refused < 2; refused += 1) {
        while (!tick()) if (since > 60000) throw new Error("never retried");
        sockets[sockets.length - 1].drop(1006);
      }
      // Back up: the third retry opens.
      while (!tick()) if (since > 60000) throw new Error("never retried");
      const socket = sockets[sockets.length - 1];
      socket.open();
      expect(waits).toEqual([500, 1000, 2000]);
      expect(socket.texts()[0]).toEqual({ startSample: offset });
      streamer.push(ramp(offset, 8000), offset);
      expect(socket.frames()[0][0]).toBe(offset);
    });
  }

  it("keeps retrying a socket that never opens, at the 5 s ceiling, until close", () => {
    vi.useFakeTimers();
    const { sockets, connect } = fakeSockets();
    const streamer = createStreamer({ sessionId: "s", connect });
    sockets[0].drop(1006); // refused before it ever opened
    vi.advanceTimersByTime(500);
    expect(sockets).toHaveLength(2);
    for (const wait of [1000, 2000, 5000, 5000, 5000]) {
      sockets[sockets.length - 1].drop(1006);
      const before = sockets.length;
      vi.advanceTimersByTime(wait - 1);
      expect(sockets).toHaveLength(before);
      vi.advanceTimersByTime(1);
      expect(sockets).toHaveLength(before + 1);
    }
    sockets[sockets.length - 1].drop(1006);
    streamer.close();
    const before = sockets.length;
    vi.advanceTimersByTime(60000);
    expect(sockets).toHaveLength(before);
  });

  it("does not reconnect after a clean finish, a replacement or a bad start", () => {
    vi.useFakeTimers();
    for (const code of [1000, 1008, 4000]) {
      const { sockets, connect } = fakeSockets();
      createStreamer({ sessionId: "s", connect });
      sockets[0].open();
      sockets[0].drop(code);
      vi.advanceTimersByTime(60000);
      expect(sockets).toHaveLength(1);
    }
  });

  it("close pads the last partial frame, sends finish, and never reconnects", () => {
    vi.useFakeTimers();
    const { sockets, connect } = fakeSockets();
    const streamer = createStreamer({ sessionId: "s", connect });
    sockets[0].open();
    streamer.push(ramp(0, 9000), 0);
    streamer.close();

    const frames = sockets[0].frames();
    expect(frames.map((f) => f.length)).toEqual([8000, 8000]);
    expect(frames[1][0]).toBe(8000);
    expect(frames[1][999]).toBe(8999);
    expect(frames[1][1000]).toBe(0);
    expect(sockets[0].sent[sockets[0].sent.length - 1]).toBe(JSON.stringify({ type: "finish" }));

    // The relay closes with 1000 once the final words land; even a 1011 at
    // this point must not start a new stream for a stopped recording.
    sockets[0].drop(1011);
    streamer.push(ramp(9000, 8000), 9000);
    vi.advanceTimersByTime(60000);
    expect(sockets).toHaveLength(1);
  });

  it("close during a backoff wait cancels the reconnect", () => {
    vi.useFakeTimers();
    const { sockets, connect } = fakeSockets();
    const streamer = createStreamer({ sessionId: "s", connect });
    sockets[0].open();
    sockets[0].drop(1011);
    streamer.close();
    vi.advanceTimersByTime(60000);
    expect(sockets).toHaveLength(1);
  });

  it("a connect that throws ends streaming instead of throwing into the recorder", () => {
    const connect = vi.fn(() => {
      throw new Error("blocked");
    });
    const streamer = createStreamer({ sessionId: "s", connect });
    expect(() => streamer.push(ramp(0, 8000), 0)).not.toThrow();
    expect(() => streamer.close()).not.toThrow();
  });
});

describe("streamerFor", () => {
  it("no WebSocket is opened when the server says streaming is off", () => {
    const { connect } = fakeSockets();
    const streamer = streamerFor({ id: "s", streaming: false }, { connect });
    streamer.push(ramp(0, 16000), 0);
    streamer.close();
    expect(connect).not.toHaveBeenCalled();
  });

  it("opens one when it is on", () => {
    const { connect } = fakeSockets();
    streamerFor({ id: "s", streaming: true }, { connect });
    expect(connect).toHaveBeenCalledTimes(1);
  });
});
