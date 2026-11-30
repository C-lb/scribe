/**
 * The browser end of the Parakeet live stream.
 *
 * Mic samples go to the server over a WebSocket in exact 0.5 s frames, and the
 * server sends live text back over the session's existing SSE feed, not over
 * this socket. Protocol (see src/server/stream-relay.ts):
 *   - first text message `{"startSample": n}`: the sample position, on the
 *     recorder's clock, of the first sample this socket will carry;
 *   - binary frames of exactly `frameSamples` float32 samples;
 *   - text `{"type":"finish"}` after the last frame, at stop time.
 *
 * The stream is a bonus on top of the chunk path, never a replacement. Audio
 * that arrives while the socket is down is simply dropped: the 20 s chunks
 * still carry it, and a chunk the stream did not cover is transcribed the old
 * way. So nothing here ever buffers across an outage or throws into the
 * recorder.
 *
 * Imports nothing on purpose: every web module must resolve inside the static
 * root (tests/module-graph.test.ts).
 */

/** Close codes after which a reconnect would be wrong:
 *  1000 the stream finished,
 *  1008 the relay rejected our start message (a retry would repeat it),
 *  4000 a newer socket for this session took over.
 *  1001 (server shutting down) is deliberately NOT here: the server restores
 *  live sessions on restart and expects the page to reopen the stream, or
 *  every later chunk waits out its take() timeout. */
const TERMINAL_CODES = new Set([1000, 1008, 4000]);

/** How long to wait for the relay's own close after `finish` before closing
 *  the socket ourselves. The relay gives up at 3 s. */
const FINISH_GRACE_MS = 5000;

/**
 * @param sessionId     the live session.
 * @param frameSamples  samples per binary frame; the relay expects 8000.
 * @param connect       opens a socket; swapped out in tests.
 * @param backoffMs     waits between reconnects, the last one repeating. This
 *                      is the only thing between a stuck sidecar and a
 *                      reconnect storm: the relay has no backoff of its own.
 *                      Retries go on for as long as the recording is live;
 *                      only close() ends them.
 * @param healthyMs     a socket that stayed open this long counts as healthy,
 *                      so the next failure starts the backoff over. A socket
 *                      that opens and is dropped at once (sidecar lost) does
 *                      not, or the 500 ms step would repeat forever.
 * @param origin        the page's origin, for the same-origin socket URL.
 */
export function createStreamer({
  sessionId,
  frameSamples = 8000,
  connect = (url) => new WebSocket(url),
  backoffMs = [500, 1000, 2000, 5000],
  healthyMs = 15000,
  origin = globalThis.location?.origin ?? "http://localhost",
}) {
  const url = `${origin.replace(/^http/, "ws")}/api/sessions/${encodeURIComponent(sessionId)}/stream`;
  const frame = new Float32Array(frameSamples);
  let fill = 0;
  /** Recorder position of the sample after the last one pushed. */
  let nextSample = 0;
  let socket = null;
  let open = false;
  let openedAt = 0;
  let attempt = 0;
  let retryTimer = null;
  /** Set once streaming is over for good: closed by the page, a connect that
   *  throws, or a terminal close code. */
  let done = false;
  let finished = false;

  function send(data) {
    try {
      socket.send(data);
    } catch (error) {
      console.warn("[scribe] stream send failed", error);
    }
  }

  function scheduleRetry() {
    const wait = backoffMs[Math.min(attempt, backoffMs.length - 1)];
    attempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!done) openSocket();
    }, wait);
  }

  function openSocket() {
    let ws;
    try {
      ws = connect(url);
    } catch (error) {
      console.warn("[scribe] could not open the live stream", error);
      done = true;
      return;
    }
    socket = ws;
    open = false;
    fill = 0;
    let opened = false;

    ws.onopen = () => {
      if (socket !== ws || done) return;
      opened = true;
      open = true;
      openedAt = Date.now();
      fill = 0;
      // Frames from this socket start at the next sample the recorder hands
      // over, so that is where the server's clock for this stream begins.
      send(JSON.stringify({ startSample: nextSample }));
    };

    ws.onclose = (event) => {
      if (socket !== ws) return;
      socket = null;
      open = false;
      fill = 0;
      if (done) return;
      // A close that never opened is a server that is down or restarting
      // (the page never asks when streaming is off), so it retries like any
      // other loss. Only a socket that actually opened and stayed up long
      // enough resets the backoff; a down server climbs to the 5 s ceiling.
      if (TERMINAL_CODES.has(event?.code)) {
        done = true;
        return;
      }
      if (opened && Date.now() - openedAt >= healthyMs) attempt = 0;
      scheduleRetry();
    };

    // Every error is followed by a close, which is where it is handled.
    ws.onerror = () => {};
  }

  openSocket();

  return {
    /**
     * Hand over mic samples. `offset` is the recorder's position of
     * samples[0], counted from the start of the recording, the same clock the
     * chunk times use.
     */
    push(samples, offset) {
      nextSample = offset + samples.length;
      if (!open || finished) return;
      let i = 0;
      while (i < samples.length) {
        const n = Math.min(frameSamples - fill, samples.length - i);
        frame.set(samples.subarray(i, i + n), fill);
        fill += n;
        i += n;
        if (fill === frameSamples) {
          send(frame.slice().buffer);
          fill = 0;
        }
      }
    },

    /**
     * The recording stopped. Sends what is left as one last frame, padded
     * with silence so every frame stays the same size, then `finish`. The
     * relay answers with a 1000 close once the final words are in.
     */
    close() {
      if (finished) return;
      finished = true;
      done = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      const ws = socket;
      if (!ws) return;
      if (!open) {
        try {
          ws.close(1000);
        } catch {}
        return;
      }
      if (fill > 0) {
        frame.fill(0, fill);
        send(frame.slice().buffer);
        fill = 0;
      }
      send(JSON.stringify({ type: "finish" }));
      setTimeout(() => {
        if (socket === ws) {
          try {
            ws.close(1000);
          } catch {}
        }
      }, FINISH_GRACE_MS);
    },
  };
}

/** A streamer for a session the server just created, or a no-op one when the
 *  server said this recording does not stream. */
export function streamerFor(session, options = {}) {
  if (!session.streaming) return { push() {}, close() {} };
  return createStreamer({ sessionId: session.id, ...options });
}
