const debugLogger = require("./debugLogger");
const { isBrowserSignature } = require("./toneAppCategories");
const { meetingUrlVendor } = require("./meetingJoinUrl");
const {
  computeChunkStats,
  MEETING_MIC_SILENCE_RMS,
  MEETING_MIC_SILENCE_PEAK,
} = require("./meetingMicGate");

// Google Meet and Zoom (web) are the v1-required surfaces the process detector
// cannot see: a browser has no meeting process to detect. Three signals, per
// the build spec: the calendar arms a likely-meeting window, sustained audio
// witnesses that a call is live, and the browser tab's title names the tab for
// the prompt. Recording is gated on the combination — an armed window alone
// never records, and audio alone never records; their combination prompts.
const ARM_LEAD_MS = 5 * 60 * 1000;
const ARM_TAIL_MS = 10 * 60 * 1000;
// A video blip must not reach the prompt; the mic detector's own sustain
// threshold already covers captures, so this bounds the output witness.
const AUDIO_WITNESS_SUSTAIN_MS = 8000;
// A denied system-audio consent presents as silence, not an error — all-zero
// buffers for this long while nothing else captures marks the tap unusable
// (the crystal-audio/hark finding) rather than a quietly deaf witness.
const SILENT_CONSENT_TIMEOUT_MS = 10 * 1000;
const MONITOR_TICK_MS = 1000;
const MONITOR_BACKOFF_MS = 30 * 1000;

const VENDOR_TITLE_PATTERNS = {
  meet: /\b(?:google\s+)?meet\b/i,
  zoom: /\bzoom\b/i,
};

// The prompt names the tab so the user can decline confidently: the spec's
// false-positive case (an armed Meet tab playing YouTube) must produce a
// prompt naming what was seen — never a recording.
const VENDOR_LABELS = { meet: "Google Meet", zoom: "Zoom", teams: "Teams", webex: "Webex" };

function vendorLabel(vendor) {
  return VENDOR_LABELS[vendor] ?? vendor;
}

// Calendar arming window: [start-5m, end+10m], from the spec's design. An
// event without a known join link never arms.
function armWindowForEvent(event, parseVendor = meetingUrlVendor) {
  if (!event) return null;
  const joinUrl = event.hangout_link?.trim() || null;
  const vendor = joinUrl ? parseVendor(joinUrl) : null;
  if (!vendor) return null;
  const start = Date.parse(event.start_time);
  const end = Date.parse(event.end_time);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return { vendor, start: start - ARM_LEAD_MS, end: end + ARM_TAIL_MS, event };
}

// The armed window a timestamp falls inside, if any.
function vendorInWindow(armed, atMs) {
  return armed.find((window) => atMs >= window.start && atMs <= window.end) ?? null;
}

// The confirmation signal: the active browser tab's title matching the armed
// vendor's pattern. Borrowed from toneAppCategories' "a browser is judged by
// its page" discipline — the title's words identify the tab; the app identity
// only says it is a browser.
function titleMatches(vendor, windowTitle) {
  const pattern = VENDOR_TITLE_PATTERNS[vendor];
  if (!pattern || !windowTitle) return false;
  return pattern.test(String(windowTitle));
}

function isBrowserApp(appId) {
  return isBrowserSignature(appId);
}

// The combination gate. The armed window says a meeting is likely; the audio
// witness says a call is live. An armed window with audio but no readable
// meeting title still prompts (audioWithoutTitle) — it names the tab so the
// user can decline — but nothing here ever starts a recording.
function evaluateSignals({ armedWindow, audioWitnessed, titleMatched }) {
  if (!armedWindow || !audioWitnessed) {
    return { shouldPrompt: false, audioWithoutTitle: false };
  }
  return { shouldPrompt: true, audioWithoutTitle: !titleMatched };
}

class BrowserMeetingDetector {
  constructor({
    reminderScheduler,
    getFrontmostAppContext,
    createMonitorTap = null,
    now = Date.now,
    setInterval = global.setInterval,
    clearInterval = global.clearInterval,
    onPrompt,
  }) {
    this._reminderScheduler = reminderScheduler;
    this._getFrontmostAppContext = getFrontmostAppContext;
    // A dedicated tap instance: the shared AudioTapManager rebinds its onChunk
    // on start, so a monitor that borrowed it would steal a live recording's
    // chunks — and stopping the monitor would kill that recording's capture.
    this._createMonitorTap = createMonitorTap;
    this._now = now;
    this._setInterval = setInterval;
    this._clearInterval = clearInterval;
    this._onPrompt = onPrompt ?? (() => {});
    this._armed = [];
    this._timer = null;
    this._monitorTimer = null;
    this._monitorTap = null;
    this._promptedKeys = new Set();
    this._running = false;
    // Sticky suspension: while set, the monitor tap stays down and the
    // witnesses stay dead even as the tick re-arms windows. Without it the
    // tick's setArmedEvents -> _syncMonitor would restart the tap within a
    // second of any suspension (including the recording-start one).
    this._suspended = false;
    this._micWitnessUntil = 0;
    this._monitorStarting = false;
    this._monitorBackoffUntil = 0;
    // Output-witness state, fed by the monitor tap's chunks.
    this._outputAudibleSince = null;
    this._monitorFirstChunkAt = null;
    this._monitorSilentConsentFlagged = false;
  }

  start() {
    if (this._running) return;
    this._running = true;
    // Re-read the calendar snapshot each tick: events appear, shift, and end
    // without a push notification of their own.
    this._timer = this._setInterval(() => this._tick(), 1000);
    this._timer?.unref?.();
  }

  stop() {
    this._running = false;
    if (this._timer) {
      this._clearInterval(this._timer);
      this._timer = null;
    }
    this._stopMonitorTick();
    this._armed = [];
    this._promptedKeys.clear();
    this._micWitnessUntil = 0;
    // A fresh start() must begin unsuspended: the suspension belongs to the
    // recording or dictation that asked for it, not to the detector's lifetime.
    this._suspended = false;
  }

  // A real recording (or user dictation) owns capture from here on: drop the
  // monitor tap and the witnesses so the detector stays quiet behind the live
  // session. Sticky until resumeMonitoring — the tick must not restart the tap
  // while the suspension holds.
  suspendMonitoring() {
    this._suspended = true;
    this._stopMonitorTick();
    this._micWitnessUntil = 0;
  }

  // Lifts the suspension; the tick's next _syncMonitor restarts the tap if an
  // armed window is open. Resume is explicit so a dictation ending cannot be
  // confused with one starting.
  resumeMonitoring() {
    if (!this._suspended) return;
    this._suspended = false;
    this._syncMonitor();
  }

  // The mic witness, routed by the detection engine: sustained audio the
  // engine classified as browser-attributed (or unattributed while armed).
  // Returns the evaluation promise so callers that care can await the prompt.
  handleSustainedAudio() {
    // A suspended detector is behind a live recording or dictation; its own
    // mic audio must never arm the witness (the dictation false-prompt case).
    if (!this._running || this._suspended) return Promise.resolve();
    // Already sustained by the mic detector's own threshold and attributed
    // per process — a browser capturing the microphone.
    this._micWitnessUntil = this._now() + AUDIO_WITNESS_SUSTAIN_MS;
    return this._evaluate();
  }

  // True while an armed window is open and the sustained audio could belong
  // to a browser call: a browser capturing the mic, or audio nothing could
  // attribute (the capture PIDs named no app). The engine routes claimed
  // events here so the combination gate — never the audio alone — decides.
  claimsAudioEvent(data) {
    // Deliberately NOT gated on suspension: a claimed event routes to
    // handleSustainedAudio, which a suspension no-ops — the event is
    // swallowed. Returning false here would drop it to the engine's generic
    // audio path, prompting exactly the false prompt a suspension prevents.
    if (!this._running) return false;
    if (!vendorInWindow(this._armed, this._now())) return false;
    const apps = data?.apps ?? [];
    if (apps.length === 0) return !data?.attributed;
    return apps.some((app) => isBrowserApp(app.id));
  }

  micWitnessed() {
    return (this._micWitnessUntil ?? 0) > this._now();
  }

  // The output witness: while armed, run the existing system-audio tap in
  // monitor mode (capture, measure, persist nothing) so an output-only call —
  // or the spec's false-positive case, a YouTube tab — is still witnessed.
  setArmedEvents(events) {
    this._armed = (events ?? []).map((event) => armWindowForEvent(event)).filter(Boolean);
    this._syncMonitor();
  }

  _syncMonitor() {
    const wanted =
      this._running && !this._suspended && vendorInWindow(this._armed, this._now()) != null;
    if (wanted) this._startMonitorTick();
    else this._stopMonitorTick();
  }

  _startMonitorTick() {
    if (this._monitorTimer) return;
    this._monitorTimer = this._setInterval(() => void this._monitorPump(), MONITOR_TICK_MS);
    this._monitorTimer?.unref?.();
    void this._monitorPump();
  }

  _stopMonitorTick() {
    if (this._monitorTimer) {
      this._clearInterval(this._monitorTimer);
      this._monitorTimer = null;
    }
    if (this._monitorTap) {
      const tap = this._monitorTap;
      this._monitorTap = null;
      void tap.stop().catch(() => {});
    }
    this._resetOutputWitness();
  }

  _resetOutputWitness() {
    this._outputAudibleSince = null;
    this._monitorFirstChunkAt = null;
  }

  async _monitorPump() {
    if (!this._running || this._suspended || !vendorInWindow(this._armed, this._now())) {
      this._stopMonitorTick();
      return;
    }
    if (this._monitorTap || this._monitorStarting || !this._createMonitorTap) return;
    // A denied consent (or a missing binary) must not spawn a probe every
    // second; back off before trying again.
    if (this._monitorBackoffUntil && this._now() < this._monitorBackoffUntil) return;
    const tap = this._createMonitorTap();
    if (!tap?.isAvailable?.()) return;
    this._monitorStarting = true;
    try {
      await tap.start({ onChunk: (buffer) => this._noteMonitorChunk(buffer) });
    } catch (error) {
      this._monitorBackoffUntil = this._now() + MONITOR_BACKOFF_MS;
      debugLogger.warn("Browser-meeting monitor tap failed to start", { error: error?.message });
      return;
    } finally {
      this._monitorStarting = false;
    }
    this._monitorTap = tap;
  }

  _noteMonitorChunk(buffer) {
    if (!this._monitorTap) return;
    const now = this._now();
    this._monitorFirstChunkAt ??= now;
    const { rms, peak } = computeChunkStats(buffer);
    const audible = rms >= MEETING_MIC_SILENCE_RMS || peak >= MEETING_MIC_SILENCE_PEAK;
    if (audible) {
      this._outputAudibleSince ??= now;
      this._monitorSilentConsentFlagged = false;
    } else {
      this._outputAudibleSince = null;
      // All-zero audio since the tap opened, for longer than the consent
      // timeout, is a denied consent presenting as silence — say so instead of
      // running a witness that can never hear anything.
      if (
        !this._monitorSilentConsentFlagged &&
        this._isAllZero(buffer) &&
        now - this._monitorFirstChunkAt >= SILENT_CONSENT_TIMEOUT_MS
      ) {
        this._monitorSilentConsentFlagged = true;
        debugLogger.warn(
          "System-audio consent appears denied — monitor tap receives silence",
          {},
          "meeting"
        );
        this._monitorTap?.onWarning?.({
          type: "silent-capture",
          message: "System audio capture consent appears to be denied.",
        });
      }
    }
  }

  _isAllZero(buffer) {
    for (let i = 0; i < buffer.length; i += 1) {
      if (buffer[i] !== 0) return false;
    }
    return buffer.length > 0;
  }

  outputWitnessed() {
    if (this._outputAudibleSince == null) return false;
    return this._now() - this._outputAudibleSince >= AUDIO_WITNESS_SUSTAIN_MS;
  }

  _tick() {
    if (!this._running) return;
    const state = this._reminderScheduler?.getActiveMeetingState?.();
    const now = this._now();
    const candidates = [
      ...(state?.activeMeeting ? [state.activeMeeting] : []),
      ...(state?.upcomingEvents ?? []),
    ].filter((event) => {
      const window = armWindowForEvent(event);
      return window && now <= window.end;
    });
    this.setArmedEvents(candidates);

    for (const key of this._promptedKeys) {
      if (!candidates.some((event) => this._eventKey(event) === key))
        this._promptedKeys.delete(key);
    }
    void this._evaluate();
  }

  _eventKey(event) {
    return `${event.calendar_id ?? "google"}:${event.id}`;
  }

  async _readTitleEvidence(armedWindow) {
    const context = await this._getFrontmostAppContext?.();
    if (!context || !isBrowserApp(context.appSignature)) return null;
    // The title is evidence either way: a match confirms the vendor, and a
    // non-match names the tab for the prompt (the spec's false-positive case
    // — an armed Meet tab playing YouTube — must be declinable by name).
    return context.windowTitle || null;
  }

  async _evaluate() {
    if (!this._running || this._suspended) return;
    const now = this._now();
    const armedWindow = vendorInWindow(this._armed, now);
    if (!armedWindow) return;

    const audioWitnessed = this.micWitnessed() || this.outputWitnessed();
    if (!audioWitnessed) return;

    const key = this._eventKey(armedWindow.event);
    if (this._promptedKeys.has(key)) return;

    // The only await in here is the title read; the prompt-key check below it
    // runs synchronously on resume, so two concurrent evaluations (the tick
    // and an audio event) cannot both pass it and double-prompt.
    const title = await this._readTitleEvidence(armedWindow);
    const verdict = evaluateSignals({
      armedWindow,
      audioWitnessed,
      // Matching is judged on the title's words, not its presence: any
      // browser tab supplies evidence, only a meeting title confirms it.
      titleMatched: title !== null && titleMatches(armedWindow.vendor, title),
    });
    if (!verdict.shouldPrompt) return;
    // One prompt per arming window; the engine's queue and the user's answer
    // take it from there.
    if (this._promptedKeys.has(key)) return;
    this._promptedKeys.add(key);

    debugLogger.info(
      `Browser meeting witnessed (${armedWindow.vendor}${title ? ", title matched" : ""})`,
      { tabTitle: title ?? null },
      "meeting"
    );
    this._onPrompt({
      vendor: armedWindow.vendor,
      vendorLabel: vendorLabel(armedWindow.vendor),
      tabTitle: title,
      audioWithoutTitle: verdict.audioWithoutTitle,
      event: armedWindow.event,
    });
  }
}

module.exports = {
  ARM_LEAD_MS,
  ARM_TAIL_MS,
  AUDIO_WITNESS_SUSTAIN_MS,
  SILENT_CONSENT_TIMEOUT_MS,
  VENDOR_TITLE_PATTERNS,
  BrowserMeetingDetector,
  armWindowForEvent,
  evaluateSignals,
  isBrowserApp,
  titleMatches,
  vendorInWindow,
  vendorLabel,
};
