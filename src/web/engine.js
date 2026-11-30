/**
 * The engine picker beside the record button and the readout in the
 * recording bar. Both draw from GET /api/engine, which the page polls every
 * 5 s while it is visible.
 *
 * The pure parts (formatReadout, loadNote, pickerModel, createEnginePoll)
 * take no DOM, so the tests run them under node.
 */

export const ENGINE_POLL_MS = 5000;

const NAMES = { parakeet: "Parakeet", whisper: "Whisper", groq: "Groq" };

const OPTION_LABELS = {
  parakeet: "Parakeet (live text)",
  whisper: "Whisper (chunk by chunk)",
  groq: "Groq (cloud)",
};

/** What the memory slot says while the sidecar has no figure worth showing. */
const SIDECAR_WORDS = {
  starting: "starting",
  loading: "loading",
  error: "error",
  stopped: "not running",
};

/** `Parakeet · 410 MB · Load: normal`. Until the sidecar is ready its state
 *  stands in for the memory, so a switch reads "loading" until it is done. */
export function formatReadout({ current, footprintMb, load, sidecar = "ready" }) {
  const name = NAMES[current] ?? String(current);
  let memory;
  if (current === "groq") memory = "–";
  else if (sidecar && sidecar !== "ready") memory = SIDECAR_WORDS[sidecar] ?? sidecar;
  else memory = typeof footprintMb === "number" ? `${Math.round(footprintMb)} MB` : "–";
  return `${name} · ${memory} · Load: ${load}`;
}

/** The one extra line under the readout, only at critical, and only when
 *  Groq is an option the picker would actually take. */
export function loadNote(load, options = []) {
  const groq = options.some((o) => o.id === "groq" && o.available);
  return load === "critical" && groq ? "Memory is tight. Groq would lighten the next recording." : "";
}

/**
 * The select as data. An unavailable option stays in the list, disabled,
 * with its reason in its own text: a native dropdown never shows an
 * option's title on hover, so a reason only there would be hidden.
 */
export function pickerModel({ current, options, locked }) {
  return {
    value: current,
    disabled: Boolean(locked),
    reason: locked ? "The engine is fixed once recording starts." : "",
    options: options.map((o) => {
      const label = OPTION_LABELS[o.id] ?? o.id;
      return o.available
        ? { value: o.id, label, disabled: false, title: label }
        : { value: o.id, label: `${label} · ${o.reason}`, disabled: true, title: o.reason ?? "" };
    }),
  };
}

/**
 * Calls refresh() now and every ENGINE_POLL_MS while the page is visible.
 * A hidden tab stops polling; coming back reads at once, so the readout is
 * never a stale figure from before the tab was hidden.
 */
export function createEnginePoll({ refresh, doc = document, intervalMs = ENGINE_POLL_MS }) {
  let timer = null;
  // A failed read leaves the last readout up until the next tick.
  const tick = () => {
    try {
      void Promise.resolve(refresh()).catch(() => {});
    } catch {
      // Same as a rejected read.
    }
  };
  const resume = () => {
    if (timer !== null) return;
    tick();
    timer = setInterval(tick, intervalMs);
  };
  const pause = () => {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
  };
  const sync = () => (doc.visibilityState === "visible" ? resume() : pause());
  return {
    start() {
      doc.addEventListener("visibilitychange", sync);
      sync();
    },
    /** An extra read now (after a switch), without moving the interval. */
    now: tick,
  };
}

/**
 * Wires the picker and readout elements to the server. `isRecording` is the
 * page's own flag, so the picker locks the moment Start is pressed rather
 * than at the next poll.
 */
export function createEngineView({ select, reasonEl, readoutEl, noteEl, isRecording, fetchImpl = fetch }) {
  let state = null;
  let error = "";
  let switching = false;

  function render() {
    if (!state) return;
    const model = pickerModel({ ...state, locked: state.locked || isRecording() });
    if (!switching) {
      select.replaceChildren(
        ...model.options.map((o) => {
          const option = document.createElement("option");
          option.value = o.value;
          option.textContent = o.label;
          option.disabled = o.disabled;
          option.title = o.title;
          return option;
        }),
      );
      select.value = model.value;
    }
    select.disabled = model.disabled || switching;
    const reason = switching ? "Switching engine." : error || model.reason;
    reasonEl.textContent = reason;
    reasonEl.hidden = !reason;

    readoutEl.textContent = formatReadout(state);
    readoutEl.dataset.load = state.load;
    readoutEl.title = "Engine, the memory its model uses, and how hard the Mac is working";
    const note = loadNote(state.load, state.options ?? []);
    noteEl.textContent = note;
    noteEl.hidden = !note;
  }

  async function refresh() {
    const res = await fetchImpl("/api/engine");
    if (!res.ok) return;
    state = await res.json();
    render();
  }

  select.addEventListener("change", async () => {
    const wanted = select.value;
    switching = true;
    error = "";
    render();
    try {
      const res = await fetchImpl("/api/engine", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ engine: wanted }),
      });
      if (!res.ok) {
        // A 409 can come from a switch already in flight, which GET's
        // `locked` does not show, so the server's own words are the reason.
        const body = await res.json().catch(() => ({}));
        error = body.error ? `Could not switch: ${body.error}.` : "Could not switch engine.";
      }
    } catch {
      error = "Could not reach Scribe to switch engine.";
    } finally {
      switching = false;
      // Re-read either way: on success the new sidecar now reads
      // "starting" or "loading"; on failure the select goes back to the
      // engine that is actually running.
      await refresh().catch(() => render());
      followSwitch(0);
    }
  });

  // A new sidecar is "starting" then "loading" for a few seconds. The 5 s
  // poll can step straight over that, so after a switch the readout is read
  // once a second until the sidecar is ready (or a minute has passed).
  function followSwitch(tries) {
    const settled = !state || state.sidecar === null || state.sidecar === "ready" || state.sidecar === "error";
    if (settled || tries >= 60) return;
    setTimeout(() => {
      if (document.visibilityState !== "visible") return;
      refresh().then(() => followSwitch(tries + 1), () => followSwitch(tries + 1));
    }, 1000);
  }

  return { refresh, render };
}
