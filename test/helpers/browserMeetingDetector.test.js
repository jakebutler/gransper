const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const detectorPath = require.resolve("../../src/helpers/browserMeetingDetector");
const originalLoad = Module._load;

// ESM module; the app loads it through a transpiling loader (same discipline
// as the engine tests). The fake covers the vendor rules the detector arms on.
const meetingUrlVendor = (value) => {
  try {
    const { hostname } = new URL(value);
    if (hostname === "meet.google.com") return "meet";
    if (hostname.endsWith("zoom.us")) return "zoom";
    return null;
  } catch {
    return null;
  }
};

function loadDetector() {
  delete require.cache[detectorPath];
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === "./debugLogger") {
      return { info() {}, warn() {}, debug() {}, error() {} };
    }
    if (request === "./meetingJoinUrl") {
      return { meetingUrlVendor };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require(detectorPath);
  } finally {
    Module._load = originalLoad;
  }
}

const {
  BrowserMeetingDetector,
  armWindowForEvent,
  evaluateSignals,
  titleMatches,
  vendorInWindow,
  AUDIO_WITNESS_SUSTAIN_MS,
} = loadDetector();

const MEET_EVENT = {
  id: "evt-1",
  calendar_id: "google",
  summary: "Standup",
  start_time: "2026-12-04T10:00:00.000Z",
  end_time: "2026-12-04T10:30:00.000Z",
  hangout_link: "https://meet.google.com/abc-defg-hij",
};

function createDetector(overrides = {}) {
  const prompts = [];
  const detector = new BrowserMeetingDetector({
    reminderScheduler: {
      getActiveMeetingState: () => ({ activeMeeting: null, upcomingEvents: [] }),
    },
    getFrontmostAppContext: async () => null,
    now: overrides.now ?? Date.now,
    setInterval: overrides.setInterval ?? (() => 0),
    clearInterval: overrides.clearInterval ?? (() => {}),
    createMonitorTap: overrides.createMonitorTap ?? null,
    onPrompt: (prompt) => prompts.push(prompt),
  });
  // Production starts the detector from the engine; the stubbed timers keep
  // the tick inert so tests drive the clock explicitly.
  detector.start();
  return { detector, prompts };
}

// A controllable clock: tests move `now` and observe witness windows.
function createClock(startAt = Date.now()) {
  let current = startAt;
  return {
    now: () => current,
    advance: (ms) => {
      current += ms;
    },
  };
}

test("armWindowForEvent builds [start-5m, end+10m] from the join link", () => {
  const window = armWindowForEvent(MEET_EVENT, meetingUrlVendor);
  const start = Date.parse(MEET_EVENT.start_time);
  const end = Date.parse(MEET_EVENT.end_time);
  assert.equal(window.vendor, "meet");
  assert.equal(window.start, start - 5 * 60 * 1000);
  assert.equal(window.end, end + 10 * 60 * 1000);
});

test("armWindowForEvent rejects events without a recognized join link", () => {
  assert.equal(armWindowForEvent({ ...MEET_EVENT, hangout_link: null }, meetingUrlVendor), null);
  assert.equal(
    armWindowForEvent(
      { ...MEET_EVENT, hangout_link: "https://example.com/call" },
      meetingUrlVendor
    ),
    null
  );
  assert.equal(armWindowForEvent(null, meetingUrlVendor), null);
});

test("armWindowForEvent rejects events with unparseable times", () => {
  assert.equal(
    armWindowForEvent({ ...MEET_EVENT, start_time: "not-a-date" }, meetingUrlVendor),
    null
  );
});

test("vendorInWindow matches inside the window and its boundaries only", () => {
  const window = armWindowForEvent(MEET_EVENT, meetingUrlVendor);
  assert.equal(vendorInWindow([window], window.start), window);
  assert.equal(vendorInWindow([window], window.end), window);
  assert.equal(vendorInWindow([window], window.start - 1), null);
  assert.equal(vendorInWindow([window], window.end + 1), null);
});

test("titleMatches recognizes meeting titles for the armed vendor", () => {
  assert.equal(titleMatches("meet", "Meet – abc defg hij – Google Chrome"), true);
  assert.equal(titleMatches("meet", "google meet - Google Chrome"), true);
  assert.equal(titleMatches("zoom", "Zoom Meeting - Zoom"), true);
  assert.equal(titleMatches("meet", "YouTube - Google Chrome"), false);
  assert.equal(titleMatches("zoom", "Meet – abc – Google Chrome"), false);
  assert.equal(titleMatches("meet", null), false);
});

test("evaluateSignals prompts only on arm + audio; title shapes the copy", () => {
  const armed = armWindowForEvent(MEET_EVENT, meetingUrlVendor);

  // Calendar arm alone never prompts, and audio alone never prompts.
  assert.deepEqual(
    evaluateSignals({ armedWindow: armed, audioWitnessed: false, titleMatched: true }),
    {
      shouldPrompt: false,
      audioWithoutTitle: false,
    }
  );
  assert.deepEqual(
    evaluateSignals({ armedWindow: null, audioWitnessed: true, titleMatched: true }),
    {
      shouldPrompt: false,
      audioWithoutTitle: false,
    }
  );

  // The combination prompts; a matched title is the confident case.
  assert.deepEqual(
    evaluateSignals({ armedWindow: armed, audioWitnessed: true, titleMatched: true }),
    {
      shouldPrompt: true,
      audioWithoutTitle: false,
    }
  );
  // Audio without a readable title still prompts (it names the vendor), so
  // the user — not the heuristic — decides.
  assert.deepEqual(
    evaluateSignals({ armedWindow: armed, audioWitnessed: true, titleMatched: false }),
    {
      shouldPrompt: true,
      audioWithoutTitle: true,
    }
  );
});

test("the YouTube false positive prompts with the tab named, never records", async () => {
  const clock = createClock(Date.parse(MEET_EVENT.start_time));
  const { detector, prompts } = createDetector({ now: clock.now });

  detector.setArmedEvents([MEET_EVENT]);

  // The frontmost window is a browser, but the tab is YouTube: the title
  // witness fails, yet the prompt still fires — naming what was seen so the
  // user can decline. Nothing here records; the recording only ever starts
  // from the user's answer.
  detector._getFrontmostAppContext = async () => ({
    appSignature: "Google Chrome com.google.Chrome",
    windowTitle: "playlist – YouTube - Google Chrome",
  });

  await detector.handleSustainedAudio();
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].vendorLabel, "Google Meet");
  // The prompt names what was seen — the non-matching tab itself — so the
  // user can decline confidently (the spec's requirement for this case).
  assert.equal(prompts[0].tabTitle, "playlist – YouTube - Google Chrome");
  assert.equal(prompts[0].audioWithoutTitle, true);
  assert.equal(prompts[0].event.id, MEET_EVENT.id);
});

test("a matching meeting tab prompt names the tab", async () => {
  const clock = createClock(Date.parse(MEET_EVENT.start_time));
  const { detector, prompts } = createDetector({ now: clock.now });

  detector.setArmedEvents([MEET_EVENT]);
  detector._getFrontmostAppContext = async () => ({
    appSignature: "Google Chrome com.google.Chrome",
    windowTitle: "Meet – abc defg hij – Google Chrome",
  });

  await detector.handleSustainedAudio();
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].tabTitle, "Meet – abc defg hij – Google Chrome");
  assert.equal(prompts[0].audioWithoutTitle, false);
});

test("non-browser frontmost apps provide no title evidence", async () => {
  const clock = createClock(Date.parse(MEET_EVENT.start_time));
  const { detector, prompts } = createDetector({ now: clock.now });

  detector.setArmedEvents([MEET_EVENT]);
  detector._getFrontmostAppContext = async () => ({
    appSignature: "zoom.us us.zoom.xos",
    windowTitle: "Zoom Meeting",
  });

  await detector.handleSustainedAudio();
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].tabTitle, null);
  assert.equal(prompts[0].audioWithoutTitle, true);
});

test("one prompt per arming window; a second witnessed evaluation stays quiet", async () => {
  const clock = createClock(Date.parse(MEET_EVENT.start_time));
  const { detector, prompts } = createDetector({ now: clock.now });

  detector.setArmedEvents([MEET_EVENT]);
  detector._getFrontmostAppContext = async () => ({
    appSignature: "Google Chrome com.google.Chrome",
    windowTitle: "Meet – abc – Google Chrome",
  });

  await detector.handleSustainedAudio();
  await detector._evaluate();
  await detector.handleSustainedAudio();
  await detector._evaluate();
  assert.equal(prompts.length, 1);
});

test("the mic witness expires after its sustain window", async () => {
  const clock = createClock(Date.parse(MEET_EVENT.start_time));
  const { detector, prompts } = createDetector({ now: clock.now });

  detector.setArmedEvents([MEET_EVENT]);
  detector._getFrontmostAppContext = async () => null;

  detector.handleSustainedAudio();
  assert.equal(detector.micWitnessed(), true);
  clock.advance(AUDIO_WITNESS_SUSTAIN_MS + 1);
  assert.equal(detector.micWitnessed(), false);

  await detector._evaluate();
  assert.equal(prompts.length, 0);
});

test("an event without an armable link never arms or prompts", async () => {
  const clock = createClock(Date.parse(MEET_EVENT.start_time));
  const { detector, prompts } = createDetector({ now: clock.now });

  detector.setArmedEvents([{ ...MEET_EVENT, hangout_link: "https://example.com/x" }]);
  detector._getFrontmostAppContext = async () => ({
    appSignature: "Google Chrome com.google.Chrome",
    windowTitle: "Meet – abc – Google Chrome",
  });

  detector.handleSustainedAudio();
  await detector._evaluate();
  assert.equal(prompts.length, 0);
});

test("events outside their arm window do not prompt", async () => {
  const clock = createClock(Date.parse(MEET_EVENT.end_time) + 10 * 60 * 1000 + 1);
  const { detector, prompts } = createDetector({ now: clock.now });

  detector.setArmedEvents([MEET_EVENT]);
  detector._getFrontmostAppContext = async () => null;
  detector.handleSustainedAudio();
  await detector._evaluate();
  assert.equal(prompts.length, 0);
});

test("arming reads the calendar snapshot and forgets stale prompt keys", async () => {
  let state = { activeMeeting: MEET_EVENT, upcomingEvents: [] };
  const clock = createClock(Date.parse(MEET_EVENT.start_time));
  const { detector, prompts } = createDetector({ now: clock.now });
  detector._reminderScheduler = { getActiveMeetingState: () => state };
  detector._getFrontmostAppContext = async () => null;

  detector.handleSustainedAudio();
  detector._tick();
  assert.equal(detector._armed.length, 1);

  await detector.handleSustainedAudio();
  assert.equal(prompts.length, 1);

  // The meeting ends and drops out of the snapshot: its prompt key is
  // forgotten, so a rescheduled later event can prompt again.
  state = { activeMeeting: null, upcomingEvents: [] };
  detector._tick();
  assert.equal(detector._armed.length, 0);
  assert.equal(detector._promptedKeys.size, 0);
});

test("monitor tap witnesses sustained output audio", async () => {
  const clock = createClock(Date.parse(MEET_EVENT.start_time));
  let chunkHandler = null;
  const tap = {
    isAvailable: () => true,
    start: async ({ onChunk }) => {
      chunkHandler = onChunk;
    },
    stop: async () => {},
  };
  const { detector } = createDetector({ now: clock.now, createMonitorTap: () => tap });

  detector.setArmedEvents([MEET_EVENT]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(chunkHandler, "monitor tap should start while armed");

  // Amplitude above the mic-gate silence floor (peak ≥ 0.05): Int16 ±8000.
  const audible = () => Buffer.from(new Int16Array([8000, -8000, 8000, -8000]).buffer);

  // Not yet sustained.
  chunkHandler(audible());
  assert.equal(detector.outputWitnessed(), false);
  clock.advance(AUDIO_WITNESS_SUSTAIN_MS - 1);
  chunkHandler(audible());
  assert.equal(detector.outputWitnessed(), false);

  clock.advance(1);
  chunkHandler(audible());
  assert.equal(detector.outputWitnessed(), true);
});

test("a silent monitor is not a witness, and all-zero audio flags denied consent", async () => {
  const clock = createClock(Date.parse(MEET_EVENT.start_time));
  const warnings = [];
  let chunkHandler = null;
  const tap = {
    isAvailable: () => true,
    start: async ({ onChunk }) => {
      chunkHandler = onChunk;
      tap.onWarning = (warning) => warnings.push(warning);
    },
    stop: async () => {},
  };
  const { detector } = createDetector({ now: clock.now, createMonitorTap: () => tap });

  detector.setArmedEvents([MEET_EVENT]);
  await new Promise((resolve) => setImmediate(resolve));

  // Silence keeps the output witness down…
  chunkHandler(Buffer.alloc(8));
  clock.advance(60 * 1000);
  chunkHandler(Buffer.alloc(8));
  assert.equal(detector.outputWitnessed(), false);

  // …but prolonged all-zero audio while the tap runs is a denied consent, and
  // the detector says so once instead of running a deaf witness forever.
  clock.advance(10 * 1000);
  chunkHandler(Buffer.alloc(8));
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].type, "silent-capture");
  clock.advance(1000);
  chunkHandler(Buffer.alloc(8));
  assert.equal(warnings.length, 1, "flagged once per silent streak");
});

test("disarming stops the monitor tap and clears its witnesses", async () => {
  const clock = createClock(Date.parse(MEET_EVENT.start_time));
  let stopped = 0;
  const tap = {
    isAvailable: () => true,
    start: async () => {},
    stop: async () => {
      stopped += 1;
    },
  };
  const { detector } = createDetector({ now: clock.now, createMonitorTap: () => tap });

  detector.setArmedEvents([MEET_EVENT]);
  await new Promise((resolve) => setImmediate(resolve));
  clock.advance(40 * 60 * 1000 + 1); // past end+10m tail: leave the arm window
  detector.setArmedEvents([MEET_EVENT]);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(stopped, 1);
  assert.equal(detector.outputWitnessed(), false);
  assert.equal(detector._monitorTap, null);
});

test("a failed monitor tap start backs off instead of respawning every tick", async () => {
  const clock = createClock(Date.parse(MEET_EVENT.start_time));
  let attempts = 0;
  const { detector } = createDetector({
    now: clock.now,
    createMonitorTap: () => ({
      isAvailable: () => true,
      start: async () => {
        attempts += 1;
        throw new Error("consent denied");
      },
      stop: async () => {},
    }),
  });

  detector.setArmedEvents([MEET_EVENT]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 1);

  // The one-second tick inside the armed window retries; the backoff holds it
  // off until its 30 seconds have elapsed.
  clock.advance(1000);
  await detector._monitorPump();
  clock.advance(28 * 1000);
  await detector._monitorPump();
  assert.equal(attempts, 1);
  clock.advance(2000); // past the 30s backoff
  await detector._monitorPump();
  assert.equal(attempts, 2);
});

test("suspendMonitoring drops witnesses when a real recording starts", async () => {
  const clock = createClock(Date.parse(MEET_EVENT.start_time));
  let stopped = 0;
  const { detector, prompts } = createDetector({
    now: clock.now,
    createMonitorTap: () => ({
      isAvailable: () => true,
      start: async () => {},
      stop: async () => {
        stopped += 1;
      },
    }),
  });

  detector.setArmedEvents([MEET_EVENT]);
  await new Promise((resolve) => setImmediate(resolve));
  detector.handleSustainedAudio();
  assert.equal(detector.micWitnessed(), true);

  detector.suspendMonitoring();
  assert.equal(detector.micWitnessed(), false);
  assert.equal(stopped, 1);

  await detector._evaluate();
  assert.equal(prompts.length, 0);
});

test("stop clears armed windows, witnesses and the monitor tap", async () => {
  const clock = createClock(Date.parse(MEET_EVENT.start_time));
  let stopped = 0;
  const { detector } = createDetector({
    now: clock.now,
    createMonitorTap: () => ({
      isAvailable: () => true,
      start: async () => {},
      stop: async () => {
        stopped += 1;
      },
    }),
  });

  detector.setArmedEvents([MEET_EVENT]);
  await new Promise((resolve) => setImmediate(resolve));
  detector.handleSustainedAudio();
  detector.stop();

  assert.equal(detector._armed.length, 0);
  assert.equal(detector.micWitnessed(), false);
  assert.equal(detector.outputWitnessed(), false);
  assert.equal(stopped, 1);
});

test("claimsAudioEvent routes armed-window audio to the detector", async () => {
  const clock = createClock(Date.parse(MEET_EVENT.start_time));
  const { detector } = createDetector({ now: clock.now });

  detector.setArmedEvents([MEET_EVENT]);

  // A browser capturing the mic is claimed while armed.
  assert.equal(
    detector.claimsAudioEvent({
      attributed: true,
      apps: [{ id: "com.google.chrome", name: "Google Chrome" }],
    }),
    true
  );
  // Unattributed audio while armed is claimed too — the combination gate,
  // not the audio alone, decides what happens next.
  assert.equal(detector.claimsAudioEvent({ attributed: false, apps: [] }), true);
  // A meeting app capturing the mic (Zoom desktop) is never claimed.
  assert.equal(
    detector.claimsAudioEvent({ attributed: true, apps: [{ id: "us.zoom.xos", name: "Zoom" }] }),
    false
  );
  // Attributed non-browser audio is not claimed.
  assert.equal(
    detector.claimsAudioEvent({
      attributed: true,
      apps: [{ id: "com.apple.logic", name: "Logic" }],
    }),
    false
  );
});

test("claimsAudioEvent is false with no armed window or when stopped", async () => {
  const clock = createClock(Date.parse(MEET_EVENT.start_time));
  const { detector } = createDetector({ now: clock.now });

  // Nothing armed: even a browser capture is not claimed — the engine's
  // generic path handles it.
  assert.equal(
    detector.claimsAudioEvent({
      attributed: true,
      apps: [{ id: "com.google.chrome", name: "Google Chrome" }],
    }),
    false
  );

  detector.setArmedEvents([MEET_EVENT]);
  detector.stop();
  assert.equal(
    detector.claimsAudioEvent({
      attributed: true,
      apps: [{ id: "com.google.chrome", name: "Google Chrome" }],
    }),
    false
  );
});

// Dictation arbitration: a sticky suspension must hold the monitor tap down
// and the witnesses dead even while the tick re-arms windows, until an
// explicit resume lifts it (the engine's setUserRecording path).
test("suspension holds the monitor tap down across re-arming until resume", async () => {
  const clock = createClock(Date.parse(MEET_EVENT.start_time));
  let started = 0;
  let stopped = 0;
  const { detector } = createDetector({
    now: clock.now,
    createMonitorTap: () => ({
      isAvailable: () => true,
      start: async () => {
        started += 1;
      },
      stop: async () => {
        stopped += 1;
      },
    }),
  });

  detector.setArmedEvents([MEET_EVENT]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(started, 1, "armed window starts the tap");

  detector.suspendMonitoring();
  assert.equal(stopped, 1, "suspension stops the tap");

  // The production tick re-arms every second; the suspension must hold.
  detector.setArmedEvents([MEET_EVENT]);
  await new Promise((resolve) => setImmediate(resolve));
  await detector._monitorPump();
  assert.equal(started, 1, "the tick must not restart a suspended tap");
  assert.equal(detector._monitorTap, null);

  detector.resumeMonitoring();
  await new Promise((resolve) => setImmediate(resolve));
  await detector._monitorPump();
  assert.equal(started, 2, "resume restarts the tap in the still-armed window");
});

test("a suspended detector never prompts from armed-window audio", async () => {
  const clock = createClock(Date.parse(MEET_EVENT.start_time));
  const { detector, prompts } = createDetector({ now: clock.now });

  detector.setArmedEvents([MEET_EVENT]);
  detector.suspendMonitoring();

  // The dictation's own mic audio, routed while suspended: the witness must
  // not arm and the combination gate must not fire (findings doc 1d item 3).
  await detector.handleSustainedAudio();
  assert.equal(detector.micWitnessed(), false);
  assert.equal(prompts.length, 0);

  // A late tick cannot resurrect a prompt either.
  await detector._evaluate();
  assert.equal(prompts.length, 0);

  // Resuming without a witness still prompts nothing.
  detector.resumeMonitoring();
  await detector._evaluate();
  assert.equal(prompts.length, 0);
});

test("resume after suspension lets a fresh witness prompt again", async () => {
  const clock = createClock(Date.parse(MEET_EVENT.start_time));
  const { detector, prompts } = createDetector({
    now: clock.now,
    createMonitorTap: () => ({
      isAvailable: () => true,
      start: async () => {},
      stop: async () => {},
    }),
  });

  detector.setArmedEvents([MEET_EVENT]);
  detector.suspendMonitoring();
  await detector.handleSustainedAudio();
  assert.equal(prompts.length, 0, "suspended audio never arms the witness");

  detector.resumeMonitoring();
  await detector.handleSustainedAudio();
  await detector._evaluate();
  assert.equal(prompts.length, 1, "post-resume audio is a real witness again");
});

test("stop clears a suspension so a fresh start begins unsuspended", async () => {
  const clock = createClock(Date.parse(MEET_EVENT.start_time));
  const { detector } = createDetector({ now: clock.now });

  detector.suspendMonitoring();
  detector.stop();
  detector.start();
  assert.equal(detector._suspended, false);
  // And the tap follows the armed window again.
  detector.setArmedEvents([MEET_EVENT]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.notEqual(detector._monitorTimer, null);
});
