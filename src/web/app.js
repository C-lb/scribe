import { createRecorder } from "./audio/recorder.js";
import { streamerFor } from "./stream.js";
import { createUploader } from "./upload.js";
import { createExportControls, createTranscriptExportControls } from "./summary-export.js";
import { createHistory } from "./history.js";
import { createBanner } from "./banner.js";
import { createSilenceTracker, meterPosition } from "./audio/level.js";
import { createPlayback } from "./playback.js";
import { createFlags, createFlagKey } from "./flags.js";
import { createLineEdit } from "./line-edit.js";
import { createLineActivator } from "./line-click.js";
import { createEngineView, createEnginePoll } from "./engine.js";

const recordButton = document.getElementById("record");
const flagButton = document.getElementById("flag");
const flagReasonEl = document.getElementById("flag-reason");
const transcriptEl = document.getElementById("transcript");
const transcriptReasonEl = document.getElementById("transcript-reason");
const playerEl = document.getElementById("player");
const summaryEl = document.getElementById("summary");
const statusEl = document.getElementById("status");
const timerEl = document.getElementById("timer");
const jumpButton = document.getElementById("jump");
const reconnectButton = document.getElementById("reconnect");
const micSelect = document.getElementById("mic-select");
const courseSelect = document.getElementById("course");
const courseReasonEl = document.getElementById("course-reason");
const meterEl = document.getElementById("meter");
const meterTrackEl = document.getElementById("meter-track");
const meterFillEl = document.getElementById("meter-fill");

const banner = createBanner({ root: document.getElementById("banner") });

/**
 * Silence policy for the current recording.
 *
 * Whisper does not return an empty string for a chunk with no speech in it: it
 * returns the likeliest caption from its training data, which is why a quiet
 * lecture hall used to produce "Thank you." The gate in recorder.js means such
 * a chunk is never uploaded, and this tracker turns a RUN of them into advice,
 * because one silent chunk is a pause and four in a row is usually a mic that
 * is muted or a browser recording the wrong input.
 *
 * warnAfter is 3, so at the default 20s chunk the warning lands about a minute
 * in. Sooner cries wolf every time a lecturer changes a slide.
 */
const silence = createSilenceTracker({ warnAfter: 3 });
let silentChunks = 0;

const SILENCE_KEY = "silence";
// Distinct from SILENCE_KEY on purpose. show() no-ops when the key already on
// screen is re-shown, so reusing the key here would make the button a dead
// click: the user presses "Check microphone" and nothing at all happens.
const DEVICE_HELP_KEY = "device-help";
const DEVICE_KEY = "device-lost";
const CONTEXT_KEY = "context-suspended";
const MIC_STORAGE_KEY = "scribe.inputDeviceId";

/**
 * Which input device to record from.
 *
 * Remembered because the failure this fixes is sticky: Chrome's per-site
 * microphone preference outlives the device and overrides the system default,
 * so a user who picked the working mic once should not have to do it again
 * every session. localStorage can throw in a locked-down profile, and a
 * recording that will not start is far worse than a forgotten preference.
 */
function loadDeviceId() {
  try {
    return localStorage.getItem(MIC_STORAGE_KEY) || null;
  } catch {
    return null;
  }
}

function saveDeviceId(id) {
  try {
    if (id) localStorage.setItem(MIC_STORAGE_KEY, id);
    else localStorage.removeItem(MIC_STORAGE_KEY);
  } catch {
    // Preference lost, recording unaffected. Nothing worth telling the user.
  }
}

/**
 * Fill the picker. Labels are only readable once permission has been granted,
 * so before that this stays a single honest placeholder rather than a list of
 * blank entries.
 */
async function refreshDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  let devices = [];
  try {
    devices = await navigator.mediaDevices.enumerateDevices();
  } catch (error) {
    console.warn("[scribe] could not list input devices", error);
    return;
  }

  const inputs = devices.filter((d) => d.kind === "audioinput" && d.deviceId !== "communications");
  const saved = loadDeviceId();

  micSelect.replaceChildren();
  if (inputs.length === 0 || !inputs.some((d) => d.label)) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "Default microphone";
    micSelect.append(option);
    return;
  }

  for (const device of inputs) {
    const option = document.createElement("option");
    option.value = device.deviceId;
    option.textContent = device.label || "Microphone";
    micSelect.append(option);
  }
  if (saved && inputs.some((d) => d.deviceId === saved)) micSelect.value = saved;
}

const COURSE_STORAGE_KEY = "scribe.courseId";

/**
 * Which course a new recording files itself under, and whose term list binds
 * into transcription. Remembered the same way the microphone choice is: the
 * common case is one course's lectures recorded back to back, so re-picking
 * it every time would be pure friction.
 */
function loadCourseId() {
  try {
    return localStorage.getItem(COURSE_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

function saveCourseId(id) {
  try {
    if (id) localStorage.setItem(COURSE_STORAGE_KEY, id);
    else localStorage.removeItem(COURSE_STORAGE_KEY);
  } catch {
    // Preference lost, the next recording just starts unfiled.
  }
}

/**
 * Rebuilt from the library on every refresh rather than kept in step by hand,
 * the same disposable-view approach the drawer itself uses: this select never
 * becomes a second source of truth for what categories exist.
 */
function populateCourseSelect() {
  const saved = loadCourseId();
  const previous = courseSelect.value;
  courseSelect.replaceChildren();

  const none = document.createElement("option");
  none.value = "";
  none.textContent = "No course";
  courseSelect.append(none);

  for (const category of drawer.library.categories) {
    // Uncategorised is not a real LibraryCategory: it has no id a session can
    // be filed under and no term list to bind in.
    if (category.id === "uncategorised") continue;
    const option = document.createElement("option");
    option.value = category.id;
    option.textContent = category.name;
    courseSelect.append(option);
  }

  const known = new Set([...courseSelect.options].map((o) => o.value));
  // Prefer whatever was already showing (a rename or reorder just landed),
  // then the remembered choice, then "No course" -- never silently jump to a
  // different course because the saved one was deleted.
  courseSelect.value = known.has(previous) ? previous : known.has(saved) ? saved : "";
}

function updateCourseReason() {
  const reason = recording ? "The course is fixed once recording starts." : "";
  courseSelect.disabled = recording;
  courseReasonEl.textContent = reason;
  courseReasonEl.hidden = !reason;
  // The engine picker locks and unlocks on the same transitions.
  engineView.render();
}

/** Flagging only means something while a recording clock is actually
 *  running: there is no "moment" to mark against a page that has never
 *  started, or one that already stopped. */
function updateFlagReason() {
  const reason = recording ? "" : "Flagging needs a recording in progress.";
  flagButton.disabled = !recording;
  flagReasonEl.textContent = reason;
  flagReasonEl.hidden = !reason;
}

function setMeter(level) {
  if (!meterFillEl) return;
  const position = meterPosition(level);
  meterFillEl.style.width = `${Math.round(position * 100)}%`;
  meterTrackEl?.setAttribute("aria-valuenow", String(Math.round(position * 100)));
}

function setMeterState(state) {
  if (!meterEl) return;
  if (state) meterEl.dataset.state = state;
  else delete meterEl.dataset.state;
}

let recorder = null;
let uploader = null;
// The Parakeet live stream, or a no-op when this recording does not stream.
let streamer = null;
let events = null;
let sessionId = null;
let startedAt = null;
let timerHandle = null;
let pinnedToLive = true;

let recording = false;

// The engine picker and the memory/load readout. Locked by the page's own
// `recording` flag as well as the server's, so it fixes the moment Start is
// pressed rather than at the next poll.
const engineView = createEngineView({
  select: document.getElementById("engine"),
  reasonEl: document.getElementById("engine-reason"),
  readoutEl: document.getElementById("engine-readout"),
  noteEl: document.getElementById("engine-note"),
  isRecording: () => recording,
});
// True once a session has actually begun in this page load. Distinguishes
// "nothing has happened yet" (page load: stay quiet, the summary pane's own
// placeholder already explains the wait) from "a session ran and produced no
// summary" (say so). Never true before start() runs, never reset to false
// except when a start() attempt itself fails, in which case no session ever
// really began.
let started = false;

// Either "live" or `session:<id>`. The panes take their data from the source
// passed to render(), never from module state, so a third mode later is an
// addition rather than a restructuring.
let viewMode = "live";

/**
 * The live recording's own copy of what it has produced. SSE events always
 * update this, whether or not it is on screen, so a recording that continued
 * while the user read a past session is intact when they come back to it.
 *
 * `recording` and `started` are read through rather than copied: they are the
 * live view's export state by definition, and they change while this object
 * sits in `displayedSource`.
 */
const liveSource = {
  lines: [],
  flags: [],
  summary: null, // { kind: "running", summary } | { kind: "markdown", markdown }
  title: null,
  // Fixed for the life of a recording: set from the session-create response,
  // which reflects SCRIBE_KEEP_AUDIO at the moment the session started, not
  // whatever chunk files happen to exist on disk yet.
  hasAudio: false,
  // The stream's words not yet cut into a line: { committed, tentative }, or
  // null. Only ever the pending tail, so it is replaced, never appended to.
  live: null,
  get sessionId() {
    return sessionId;
  },
  get recording() {
    return recording;
  },
  get started() {
    return started;
  },
};

/** Whatever the panes are showing. Never read module state to decide this. */
let displayedSource = liveSource;

/**
 * One <audio> element for the whole page, whichever session is on screen.
 * Switching views stops whatever was playing: audio bound to a session that
 * just scrolled out from under the transcript pane has nothing left to be
 * feedback for.
 */
const playback = createPlayback({
  audioEl: playerEl,
  onState: ({ playingIndex }) => {
    for (const row of transcriptEl.querySelectorAll(".line")) {
      row.classList.toggle("line--playing", row.dataset.index === String(playingIndex));
    }
  },
});

/**
 * One key, no typing, no modal: the moment a listener wants marked is
 * whatever the recording clock reads right now, not whatever the server
 * happens to be doing with the chunk still in flight.
 */
const flags = createFlags({
  post: (atMs) =>
    fetch(`/api/sessions/${sessionId}/flag`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ atMs }),
    }).then(async (res) => {
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error ?? "the server rejected the flag");
      }
      return res.json();
    }),
  elapsedMs: () => Date.now() - startedAt,
  setStatus,
});

/** Whether the line just appended (or about to be) should be clickable. Set
 *  once per render() rather than re-read from displayedSource on every line,
 *  since a chunk arriving mid-recording never changes whether the session as
 *  a whole has audio. */
let playbackEnabled = false;

/** Chunk indexes a flag has resolved to, for whichever source is on screen.
 *  Rebuilt once per render() and topped up as "flag" events arrive live,
 *  the same split appendLine already uses for playbackEnabled. A flag whose
 *  chunkIndex is still null (the chunk it landed in hasn't been transcribed
 *  yet) has no row to mark, so it is left out of this set entirely. */
let flaggedIndices = new Set();

/** Adds the marker once, live or from a past session's own history alike.
 *  Idempotent so a flag event that outraces its own row (or a re-render) is
 *  never applied twice. */
function markRowFlagged(index) {
  flaggedIndices.add(index);
  const row = transcriptEl.querySelector(`.line[data-index="${index}"]`);
  if (!row || row.classList.contains("line--flagged")) return;
  row.classList.add("line--flagged");
  // Same Feather-style stroke icon family as every other glyph in this file
  // (see the hamburger and reconnect icons in index.html): no icon font, no
  // second library.
  row.querySelector(".line__time")?.insertAdjacentHTML(
    "beforeend",
    '<svg class="line__flag" width="12" height="12" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' +
      '<path d="M5 3v18M5 4h13l-3 4 3 4H5" fill="none" stroke="currentColor" ' +
      'stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  );
}

function updateTranscriptReason(source) {
  playbackEnabled = Boolean(source.hasAudio);
  // Before anything has happened at all (page load, nothing started) there is
  // nothing to explain, the same rule summary-export.js follows for its own
  // reason line: inventing a failure that never occurred is worse than
  // silence.
  //
  // Recording takes priority over the audio reason: while a session is still
  // recording, the reason a correction can't be saved (the live transcript
  // would overwrite it on the next chunk, per the route's own 409) is the
  // more actionable thing to tell the reader, even on a session that will
  // turn out to have no audio either.
  let reason = "";
  if (source.started && source.recording) {
    reason = "Stop recording to correct a line";
  } else if (source.started && !playbackEnabled) {
    reason = "This session was recorded with SCRIBE_KEEP_AUDIO off, so there is no audio to play.";
  }
  transcriptReasonEl.textContent = reason;
  transcriptReasonEl.hidden = !reason;
}

/**
 * Correcting a line, wired to whichever session is on screen (never the
 * live-recorder module state) the same way playback already reads
 * `displayedSource.sessionId` rather than `sessionId`: a past session opened
 * from the drawer is editable too. The server is the one that actually
 * enforces "not while recording" (409, see library-routes.ts); this is only
 * where the message from that rejection ends up.
 */
const lineEdit = createLineEdit({
  root: transcriptEl,
  // Opening a correction cancels the click that was about to play this line
  // and stops anything already playing, so the audio is not talking over the
  // reader while they type. Bumping the token makes any play() promise still
  // in flight, which the browser rejects with an AbortError the moment the
  // element is repointed or paused, land on the floor instead of in the
  // status line: a correction is not a playback failure.
  onEdit: () => {
    playToken += 1;
    lineActivator.cancel();
    playback.stop();
  },
  save: (index, text) =>
    fetch(`/api/sessions/${displayedSource.sessionId}/lines/${index}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    }).then(async (res) => {
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error ?? "the server rejected the correction");
      }
      return res.json();
    }),
  setStatus,
});
lineEdit.attach();

/** Bumped whenever a play is superseded, by an edit opening or by another
 *  line being clicked. A rejection carrying a stale token is the browser
 *  aborting a play we deliberately walked away from, not a failure to report. */
let playToken = 0;

function playRow(sessionForPlayback, index, continuous) {
  playToken += 1;
  const token = playToken;
  playback.playLine(sessionForPlayback, { index }, { continuous }).catch((error) => {
    if (token !== playToken) return;
    console.error("[scribe] playback failed", error);
    setStatus("Could not play that chunk");
  });
}

const lineActivator = createLineActivator({
  play: playRow,
  // Only a session that is not recording can be corrected, so only there does
  // a second click mean something other than "stop the audio". Live playback
  // stays instant.
  shouldDelay: () => !displayedSource.recording,
});

function handleLineActivate(event) {
  // A line open for correction has already lost `.line--playable` (see
  // line-edit.js), but that guard lives in a different module: checking
  // here too is one extra line against a click starting audio underneath
  // someone who is mid-correction.
  if (lineEdit.editing()) return;
  const row = event.target.closest(".line--playable");
  if (!row) return;
  const sessionForPlayback = displayedSource.sessionId;
  if (!sessionForPlayback) return;
  lineActivator.activate(sessionForPlayback, Number(row.dataset.index), event.shiftKey);
}

// One delegated listener for both the mouse and the keyboard, so a row added
// after the listener is attached (every line that streams in live) is
// clickable without a per-row listener to remember to add.
transcriptEl.addEventListener("click", handleLineActivate);
// The pending play is cancelled here as well as in lineEdit's onEdit, because
// a double-click on a row that cannot be edited (a line with no index, a
// second correction while one is already open) still means "not a play".
transcriptEl.addEventListener("dblclick", () => lineActivator.cancel());
transcriptEl.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  if (!event.target.closest(".line--playable")) return;
  event.preventDefault();
  handleLineActivate(event);
});

const exportControls = createExportControls({
  root: document.getElementById("summary-actions"),
  // The export controls act on the view, not on the recording: a past session
  // with no summary at all has to say so ("started", not "recording"), rather
  // than falling into the silent page-load state.
  getSummary: () => ({
    input: displayedSource.summary,
    title: displayedSource.title ?? "Summary",
    sessionId: displayedSource.sessionId,
    recording: displayedSource.recording,
    started: displayedSource.started,
  }),
  setStatus,
});

/** Text, SRT, VTT: same view-not-recording wiring as exportControls above,
 *  reading whichever source is on screen rather than the live recorder's own
 *  state. lineCount is read fresh on every refresh() rather than cached, so
 *  a line arriving mid-recording (SSE, below) turns the row on the moment
 *  there is something to export. */
const transcriptControls = createTranscriptExportControls({
  root: document.getElementById("transcript-actions"),
  getState: () => ({
    lineCount: displayedSource.lines.length,
    sessionId: displayedSource.sessionId,
    started: displayedSource.started,
  }),
  setStatus,
});

document.getElementById("summary-print").addEventListener("click", () => {
  // The browser's own print output, not a PDF library: see the README for
  // why. @media print in styles.css hides everything but the two panes.
  window.print();
});

function formatElapsed(ms) {
  const total = Math.floor(ms / 1000);
  const minutes = String(Math.floor(total / 60)).padStart(2, "0");
  const seconds = String(total % 60).padStart(2, "0");
  return `${minutes}:${seconds}`;
}

// Reading back a definition while the lecture continues is normal, so only
// auto-scroll when the reader is already at the bottom. "Jump to live" means
// nothing in a past session, so the pinning only tracks in the live view.
transcriptEl.addEventListener("scroll", () => {
  if (viewMode !== "live") return;
  const distanceFromBottom =
    transcriptEl.scrollHeight - transcriptEl.scrollTop - transcriptEl.clientHeight;
  pinnedToLive = distanceFromBottom < 40;
  jumpButton.hidden = pinnedToLive;
});

jumpButton.addEventListener("click", () => {
  pinnedToLive = true;
  jumpButton.hidden = true;
  transcriptEl.scrollTop = transcriptEl.scrollHeight;
});

function appendLine(line) {
  const el = document.createElement("p");
  const classes = ["line"];
  if (line.failed) classes.push("line--failed");
  // Only a quieter timestamp and a tooltip, per styles.css: a correction is a
  // hand fix to the record, not a new fact that needs its own colour.
  if (line.edited) classes.push("line--edited");
  el.className = classes.join(" ");
  el.dataset.index = String(line.index);
  if (line.edited) el.title = "Corrected by hand";
  if (playbackEnabled) {
    el.classList.add("line--playable");
    el.setAttribute("role", "button");
    el.tabIndex = 0;
  }
  const stamp = document.createElement("span");
  stamp.className = "line__time";
  stamp.textContent = formatElapsed(line.startMs);
  el.append(stamp, document.createTextNode(line.text));
  transcriptEl.append(el);
  if (pinnedToLive) transcriptEl.scrollTop = transcriptEl.scrollHeight;
  // A flag can resolve to this chunk before the line itself has streamed in
  // (the SSE events don't guarantee an order), so check both ways: on
  // arrival here, and again in markRowFlagged() when the flag event lands.
  if (flaggedIndices.has(line.index)) markRowFlagged(line.index);
}

function renderTranscript(lines) {
  transcriptEl.replaceChildren();
  for (const line of lines) appendLine(line);
}

/**
 * The live line: what Parakeet has heard since the last finished line, shown
 * under it until the next chunk's line takes those words over.
 *
 * The server's `committed` is only that pending tail (it shrinks when a line
 * takes its words), so each event replaces the text outright. Empty, the row
 * goes away rather than leaving a blank gap under the transcript.
 */
let liveEl = null;
function renderLive(live) {
  const committed = live?.committed ?? "";
  const tentative = live?.tentative ?? "";
  if (!committed && !tentative) {
    liveEl?.remove();
    return;
  }
  if (!liveEl) {
    liveEl = document.createElement("p");
    liveEl.className = "line line--live";
    liveEl.setAttribute("aria-live", "off");
    const stamp = document.createElement("span");
    stamp.className = "line__time";
    stamp.textContent = "Live";
    const committedEl = document.createElement("span");
    committedEl.className = "line__committed";
    const tentativeEl = document.createElement("span");
    tentativeEl.className = "line__tentative";
    liveEl.append(stamp, committedEl, tentativeEl);
  }
  const [, committedEl, tentativeEl] = liveEl.children;
  committedEl.textContent = committed;
  tentativeEl.textContent = committed && tentative ? ` ${tentative}` : tentative;
  // Always the last row, so it sits under the newest finished line.
  if (transcriptEl.lastElementChild !== liveEl) transcriptEl.append(liveEl);
  if (pinnedToLive) transcriptEl.scrollTop = transcriptEl.scrollHeight;
}

function renderSummary(summary) {
  const sections = [
    ["Topics", summary.topics],
    ["Key points", summary.keyPoints],
    ["Flagged", summary.flagged],
    ["Open questions", summary.openQuestions],
  ];

  summaryEl.replaceChildren();

  for (const [title, items] of sections) {
    if (!items?.length) continue;
    const heading = document.createElement("h3");
    heading.textContent = title;
    const list = document.createElement("ul");
    for (const item of items) {
      const li = document.createElement("li");
      li.textContent = item;
      list.append(li);
    }
    summaryEl.append(heading, list);
  }

  if (summary.definitions?.length) {
    const heading = document.createElement("h3");
    heading.textContent = "Definitions";
    const list = document.createElement("dl");
    for (const { term, definition } of summary.definitions) {
      const dt = document.createElement("dt");
      dt.textContent = term;
      const dd = document.createElement("dd");
      dd.textContent = definition;
      list.append(dt, dd);
    }
    summaryEl.append(heading, list);
  }
}

function renderFinal(markdown) {
  const done = document.createElement("pre");
  done.className = "final";
  done.textContent = markdown;
  summaryEl.replaceChildren(done);
}

/** A past session with nothing in it is finished, so it must not promise a
 *  summary in five minutes the way the live pane does. */
function renderEmptySummary(mode) {
  const empty = document.createElement("p");
  empty.className = "empty";
  empty.textContent =
    mode === "live"
      ? "The first summary appears after about five minutes."
      : "This session has no summary.";
  summaryEl.replaceChildren(empty);
}

function renderSummaryPane(mode, summary) {
  if (summary?.kind === "running") renderSummary(summary.summary);
  else if (summary?.kind === "markdown") renderFinal(summary.markdown);
  else renderEmptySummary(mode);
}

/** The one place the panes are filled. Mode and source in, DOM out. */
function render(mode, source) {
  viewMode = mode;
  displayedSource = source;

  // Whatever was playing belonged to the view being left, not this one.
  playback.stop();
  playback.setLines(source.lines);
  updateTranscriptReason(source);

  // Rebuilt per source rather than carried over: the live view's flags and a
  // past session's have nothing to do with each other.
  flaggedIndices = new Set(
    (source.flags ?? []).map((f) => f.chunkIndex).filter((i) => i !== null),
  );

  // A past session opens at its beginning and has nothing to jump to; the live
  // view snaps back to the newest line.
  pinnedToLive = mode === "live";
  jumpButton.hidden = true;

  renderTranscript(source.lines);
  renderLive(mode === "live" ? source.live : null);
  if (!pinnedToLive) transcriptEl.scrollTop = 0;

  renderSummaryPane(mode, source.summary);

  document.body.dataset.view = mode;
  exportControls.refresh();
  transcriptControls.refresh();
}

function setStatus(text) {
  statusEl.textContent = text;
}

// Named `drawer` rather than `history`: a module-level `history` shadows the
// global History API, and a later edit reaching for it would get this instead.
const drawer = createHistory({
  root: document.getElementById("history"),
  toggle: document.getElementById("sidebar-toggle"),
  setStatus,
  // The whole reading-while-recording restriction, on this side too: one
  // predicate, one place to change when the restriction is lifted.
  canOpen: () => !recording,
  onOpen: (session) => {
    render(`session:${session.id}`, {
      // The server's own lines, not a Markdown re-parse: they carry the real
      // chunk index, gaps and all, which is exactly what a click has to name
      // to play the right file.
      lines: session.lines ?? [],
      flags: session.flags ?? [],
      summary: session.summaryMarkdown
        ? { kind: "markdown", markdown: session.summaryMarkdown }
        : session.runningSummary
          ? { kind: "running", summary: session.runningSummary }
          : null,
      title: session.title,
      sessionId: session.id,
      hasAudio: session.hasAudio,
      // A session on disk always ran, so "no summary" here is a failure worth
      // naming rather than the silence of a page that has done nothing yet.
      recording: false,
      started: true,
    });
    setStatus(`Reading ${session.title}`);
  },
  onLive: () => {
    render("live", liveSource);
    setStatus("");
  },
});

/** A drawer that failed to repaint must not overwrite the recording's own
 *  status line, so this one only reports to the console. */
function refreshLibrary() {
  drawer.refresh().then(populateCourseSelect).catch((error) => console.error("[scribe] library refresh failed", error));
}

// A default the select shows before the first refresh lands, so it is never
// blank: drawer.library starts as an empty category list.
populateCourseSelect();
updateCourseReason();
updateFlagReason();
drawer
  .refresh()
  .then(populateCourseSelect)
  .catch((error) => setStatus(`Could not load the library: ${error.message}`));

courseSelect.addEventListener("change", () => {
  saveCourseId(courseSelect.value);
});
document.getElementById("scrim").addEventListener("click", () => drawer.close());

async function start() {
  // A stale final summary from a previous session in the same page load must
  // not stay exportable once a new recording begins. `recording` and
  // `started` flip here too, so the disabled reason reads "first summary in
  // five minutes" for the whole gap before mic permission resolves, not the
  // stale "failed" (or, on the very first recording, the page-load silence).
  liveSource.summary = null;
  // The same argument applies to the lines: the previous recording's transcript
  // must not sit above the new one's. Emptied in place rather than reassigned,
  // so anything already holding this array keeps holding the live one.
  liveSource.lines.length = 0;
  liveSource.flags.length = 0;
  liveSource.live = null;
  recording = true;
  started = true;
  updateCourseReason();
  updateFlagReason();

  // Recording always happens in the live view. If the user was reading a past
  // session, the panes come back before anything streams into them.
  render("live", liveSource);
  drawer.clearOpen();
  setStatus("");

  const created = await fetch("/api/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // Omitted rather than sent as "" when no course is picked: the server
    // treats a present-but-empty categoryId as an id to look up, not as "no
    // course", so JSON.stringify dropping the undefined key is what keeps an
    // unfiled recording unfiled.
    body: JSON.stringify({ categoryId: courseSelect.value || undefined }),
  });
  // Only reachable if the picked course was deleted between populating the
  // select and clicking Start, since the select never offers an id the
  // library does not have. Thrown here rather than pressed on with an
  // undefined session id, which the recordButton click handler's own catch
  // already knows how to report and roll back.
  if (!created.ok) {
    const body = await created.json().catch(() => ({}));
    throw new Error(body.error ?? "could not create a session");
  }
  // The server names the session, so an export taken mid-recording and one
  // taken after reopening the same session from the drawer produce the same
  // filename. Deriving a second date format here is how they drifted apart.
  const session = await created.json();
  sessionId = session.id;
  liveSource.title = session.title;
  liveSource.hasAudio = Boolean(session.hasAudio);
  // hasAudio was unknown (and defaulted to false) when render() ran above,
  // before the session existed to ask about. Now it does, so the reason line
  // and every line appended from here on reflect the real answer.
  updateTranscriptReason(liveSource);

  events = new EventSource(`/api/sessions/${sessionId}/events`);
  // This handler sits next to the capture path: a malformed or unexpected
  // event must never be able to throw and take the page down mid-lecture.
  // It always updates liveSource, and only touches the DOM in the live view.
  events.onmessage = (message) => {
    try {
      const event = JSON.parse(message.data);
      if (event.type === "transcript") {
        liveSource.lines.push(event.line);
        // The new line has taken some of the live words. Rather than guess
        // which, the live row goes until the next `live` event (the next
        // sidecar reply, well under a second later), so nothing shows twice.
        liveSource.live = null;
        if (viewMode === "live") {
          renderLive(null);
          appendLine(event.line);
          transcriptControls.refresh();
        }
      }
      if (event.type === "live") {
        liveSource.live = { committed: event.committed ?? "", tentative: event.tentative ?? "" };
        if (viewMode === "live") renderLive(liveSource.live);
      }
      if (event.type === "final") {
        liveSource.live = null;
        if (viewMode === "live") renderLive(null);
      }
      if (event.type === "summary") {
        liveSource.summary = { kind: "running", summary: event.summary };
        if (viewMode === "live") {
          renderSummary(event.summary);
          exportControls.refresh();
        }
      }
      if (event.type === "status" && event.failedChunks > 0) {
        setStatus(`${event.failedChunks} chunk(s) failed, audio kept`);
      }
      if (event.type === "flag") {
        liveSource.flags.push(event.flag);
        // A flag with no chunk yet has nothing on screen to mark; it stays
        // resolved only in liveSource, ready for the next render() once the
        // matching line finally streams in.
        if (event.flag.chunkIndex !== null && viewMode === "live") {
          markRowFlagged(event.flag.chunkIndex);
        }
      }
    } catch (error) {
      console.error("[scribe] failed to handle server event", error);
    }
  };

  uploader = createUploader({
    sessionId,
    onStatus: ({ queued, dropped }) => {
      if (dropped > 0) setStatus(`${dropped} chunk(s) dropped, server unreachable`);
      else if (queued > 1) setStatus(`${queued} chunks waiting to upload`);
      else setStatus("");
    },
  });

  // Only when the server said this recording streams (Parakeet, with
  // SCRIBE_STREAM on). Otherwise no socket is opened at all.
  streamer = streamerFor(session);

  recorder = createRecorder({
    onChunk: handleChunk,
    onSamples: (samples, offset) => streamer.push(samples, offset),
    onLevel: setMeter,
    onDeviceLost: handleDeviceLost,
    onDeviceBack: handleDeviceBack,
    onContextState: handleContextState,
    // Read fresh on every open, so switching device mid-recording and hitting
    // Reconnect actually moves to the new one.
    getDeviceId: () => micSelect.value || loadDeviceId(),
  });
  await recorder.start();

  silence.reset();
  silentChunks = 0;
  setMeter(0);
  setMeterState(null);
  meterEl.hidden = false;
  reconnectButton.hidden = false;
  reconnectButton.dataset.busy = "no";
  // Labels become readable only after permission is granted, so the list is
  // worth rebuilding now even though it was populated at load.
  refreshDevices().catch(() => {});
  banner.clear();

  exportControls.refresh();
  transcriptControls.refresh();

  startedAt = Date.now();
  timerHandle = setInterval(() => {
    timerEl.textContent = formatElapsed(Date.now() - startedAt);
  }, 1000);

  recordButton.textContent = "Stop recording";
  recordButton.dataset.state = "recording";

  // The new session is live now, so the drawer should say so.
  refreshLibrary();
}

/**
 * The gate itself. A chunk with no speech in it is dropped here rather than
 * uploaded: no request, no cost, and no opportunity for Whisper to answer
 * silence with "Thank you." Nothing is lost that was not already nothing, and
 * the audio is still on disk if keepAudio is on.
 */
function handleChunk(chunk) {
  if (!chunk.silent) {
    const { changed } = silence.observe(false);
    if (changed) {
      // Speech is back. Retract our own message, but never a device-lost
      // banner that arrived after it.
      banner.clearIf(SILENCE_KEY);
      banner.clearIf(DEVICE_HELP_KEY);
      setMeterState(null);
    }
    uploader.enqueue(chunk);
    return;
  }

  silentChunks += 1;
  const { state, consecutive, changed } = silence.observe(true);
  if (!changed) return;

  if (state === "silent") {
    setMeterState("silent");
    banner.show({
      key: SILENCE_KEY,
      severity: "warn",
      message: "No sound reaching Scribe for about a minute.",
      detail:
        "Check the input device in your browser's site settings, and that the mic is not muted. " +
        "Recording is still running, so fixing it now loses nothing but the silence.",
      action: { label: "Check microphone", onClick: showDevicePicker },
    });
    return;
  }

  banner.show({
    key: SILENCE_KEY,
    severity: "info",
    message: "That chunk had no speech in it, so nothing was sent.",
    detail: `Normal during a pause. ${consecutive} chunk so far.`,
  });
}

/**
 * The track died under us: unplugged, muted at the OS, or claimed by another
 * app. Deliberately does NOT stop the recording. A lecture that is still
 * running can be rescued by plugging the mic back in; one that stopped itself
 * cannot be, and auto-stopping would turn a recoverable fault into a lost
 * lecture.
 */
function handleDeviceLost({ reason }) {
  setMeterState("lost");
  setMeter(0);
  banner.show({
    key: DEVICE_KEY,
    severity: "danger",
    // Only claim what was actually observed. "Disconnected" is a diagnosis and
    // it is often wrong; "stopped sending audio" is what was measured, and it
    // covers the unplugged cable, the OS taking the device, and the app that
    // grabbed it exclusively, without asserting which one it was.
    message:
      reason === "ended"
        ? "The microphone was disconnected."
        : "No audio has reached Scribe for a few seconds.",
    detail:
      "Nothing is being transcribed until it comes back. The recording is still open and " +
      "everything captured so far is saved, so it picks up on its own the moment audio returns.",
    action: { label: "Reconnect microphone", onClick: reconnectMicrophone },
  });
}

/**
 * Frames are arriving again, so the red banner has stopped being true.
 *
 * It retracts itself. Leaving a stale alarm on screen is how an alarm stops
 * being believed, and the user has no way to tell a banner that is still
 * accurate from one that simply never got cleared.
 */
function handleDeviceBack() {
  banner.clearIf(DEVICE_KEY);
  banner.clearIf(CONTEXT_KEY);
  setMeterState(null);
  setStatus("");
}

/**
 * Put capture back without ending the recording.
 *
 * Never recorder.stop() here: that flushes the buffer as a final chunk and
 * tears the session down. recover() keeps the buffer, the chunk numbering and
 * the elapsed time, so a repair leaves no seam in the transcript.
 */
async function reconnectMicrophone() {
  if (reconnectButton.dataset.busy === "yes") return;
  reconnectButton.dataset.busy = "yes";
  setStatus("Reopening the microphone…");
  try {
    const { how } = await recorder.recover();
    banner.clearIf(DEVICE_KEY);
    banner.clearIf(DEVICE_HELP_KEY);
    silence.reset();
    setMeterState(null);
    // Every interaction gets a response, including the one that found nothing
    // wrong. A button that silently does nothing reads as broken.
    const label = recorder.deviceLabel;
    setStatus(
      `${how === "resumed" ? "Microphone resumed" : "Microphone reopened"}${label ? `: ${label}` : ""}`,
    );
    setTimeout(() => setStatus(""), 4000);
  } catch (error) {
    banner.show({
      key: DEVICE_KEY,
      severity: "danger",
      message: "Could not reach a microphone.",
      detail: `${error.message}. Check the input device in your browser's site settings, then try again.`,
      action: { label: "Try again", onClick: reconnectMicrophone },
    });
    setStatus("");
  } finally {
    reconnectButton.dataset.busy = "no";
  }
}

/**
 * macOS suspends the audio context when another application opens the input
 * device: Camera, a call, anything that claims the mic. The recorder tries to
 * resume it on its own, so this only has to say so if it is still not running.
 */
function handleContextState(state) {
  if (state === "running") {
    banner.clearIf(CONTEXT_KEY);
    return;
  }
  banner.show({
    key: CONTEXT_KEY,
    severity: "warn",
    message: "Another app took the microphone, so capture paused.",
    detail:
      "Opening Camera or joining a call suspends audio for the whole tab. Scribe is trying to " +
      "resume on its own. If the meter stays flat, use Reconnect mic.",
    action: { label: "Reconnect mic", onClick: reconnectMicrophone },
  });
}

/** There is no API to open the browser's device picker, so say where it is
 *  rather than pretending a button can do it. */
function showDevicePicker() {
  banner.show({
    key: DEVICE_HELP_KEY,
    severity: "warn",
    message: "Check which microphone this tab is using.",
    detail:
      "Click the icon at the left of the address bar, open the microphone setting, and pick the " +
      "device you are actually speaking into. The meter in the header moves when Scribe hears sound.",
  });
}

async function stop() {
  recordButton.disabled = true;
  recordButton.textContent = "Finishing…";

  clearInterval(timerHandle);
  await recorder.stop();
  // After the recorder's last samples, before /stop: the server waits on the
  // stream's final words while it finishes the session.
  streamer.close();
  await uploader.drain();

  setStatus("Writing the summary…");
  const response = await fetch(`/api/sessions/${sessionId}/stop`, { method: "POST" });
  const { markdown } = await response.json();

  recording = false;
  updateCourseReason();
  updateFlagReason();
  // Editing was refused while this recorded; now that it has stopped, the
  // reason line (if the live view is still what's on screen) has to catch up
  // the same way the course and flag reasons just did.
  if (viewMode === "live") updateTranscriptReason(liveSource);

  // If the final summary failed, markdown is empty: leave the live summary at
  // whatever the last running summary was, rather than overwriting it with
  // nothing. exportState() then falls back to that, or to the honest "the
  // summary failed" message if there was never a running summary either.
  if (markdown) {
    liveSource.summary = { kind: "markdown", markdown };
    if (viewMode === "live") renderFinal(markdown);
  }
  exportControls.refresh();
  transcriptControls.refresh();

  events.close();
  liveSource.live = null;
  if (viewMode === "live") renderLive(null);
  meterEl.hidden = true;
  reconnectButton.hidden = true;
  setMeterState(null);
  banner.clearIf(CONTEXT_KEY);
  banner.clearIf(SILENCE_KEY);
  banner.clearIf(DEVICE_HELP_KEY);
  banner.clearIf(DEVICE_KEY);
  if (silentChunks > 0) {
    banner.show({
      key: "silence-summary",
      severity: "info",
      message: `${silentChunks} chunk${silentChunks === 1 ? "" : "s"} had no speech and were not sent.`,
      detail: "Skipping them keeps Whisper's silence hallucinations out of the transcript.",
    });
  }
  setStatus(`Saved to sessions/${sessionId}`);
  recordButton.textContent = "Start recording";
  recordButton.dataset.state = "idle";
  recordButton.disabled = false;

  // The finished session picks up its duration and drops its live marker.
  refreshLibrary();
}

micSelect.addEventListener("change", () => {
  saveDeviceId(micSelect.value || null);
  if (!recording) {
    setStatus(`Microphone set to ${micSelect.selectedOptions[0]?.textContent ?? "default"}`);
    setTimeout(() => setStatus(""), 4000);
    return;
  }
  // Mid-recording the choice only means something once capture reopens on it.
  reconnectMicrophone().catch((error) => {
    console.error("[scribe] switching device failed", error);
    setStatus(`Could not switch microphone: ${error.message}`);
  });
});

// Devices appearing or vanishing (a headset unplugged, Continuity Camera
// coming and going) change what the list should contain.
navigator.mediaDevices?.addEventListener?.("devicechange", () => {
  refreshDevices().catch(() => {});
});

refreshDevices().catch(() => {});

reconnectButton.addEventListener("click", () => {
  reconnectMicrophone().catch((error) => {
    console.error("[scribe] reconnect failed", error);
    setStatus(`Reconnect failed: ${error.message}`);
  });
});

recordButton.addEventListener("click", () => {
  const wasStarting = recordButton.dataset.state !== "recording";
  const action = wasStarting ? start : stop;
  action().catch((error) => {
    console.error(error);
    setStatus(`Something went wrong: ${error.message}`);
    recordButton.disabled = false;
    // start() flips `recording` and `started` before mic permission is even
    // resolved, so a rejected start() (permission denied, session creation
    // failed, ...) must flip both back rather than leaving the export
    // controls stuck reading "recording", or later "failed", for a session
    // that never actually began.
    if (wasStarting) {
      // A start that got as far as the stream must not leave it open.
      streamer?.close();
      streamer = null;
    }
    if (wasStarting && (recording || started)) {
      recording = false;
      started = false;
      updateCourseReason();
      updateFlagReason();
      exportControls.refresh();
      transcriptControls.refresh();
    }
  });
});

flagButton.addEventListener("click", () => {
  flags.mark();
});

// The `f` key is the whole point of this feature: no typing, no modal, one
// key a listener can hit mid-sentence. createFlagKey() owns the guard logic
// (recording state, modifier keys, focus inside a form control) so it can be
// unit tested on its own -- see tests/flags.test.js.
document.addEventListener("keydown", createFlagKey({ flags, isRecording: () => recording }));

// Every 5 s while the tab is visible; a hidden tab stops asking.
createEnginePoll({ refresh: () => engineView.refresh() }).start();
