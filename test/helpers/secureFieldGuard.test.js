const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

// debugLogger pulls in electron, which cannot load under plain node; the
// detector and engine tests mock it the same way.
const guardPath = require.resolve("../../src/helpers/secureFieldGuard");
const originalLoad = Module._load;
Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === "./debugLogger") {
    return { info() {}, warn() {}, debug() {}, error() {} };
  }
  return originalLoad.call(this, request, parent, isMain);
};
const { evaluatePasteTarget } = require(guardPath);
Module._load = originalLoad;

function monitorWithVerdict(verdict) {
  return { isFocusedSecure: async () => verdict };
}

// The darwin gate is the guard's first check; the tests pin it explicitly so
// they exercise the probe on any host (CI is Linux).
const DARWIN = { platform: "darwin" };

test("a secure verdict suppresses the paste", async () => {
  const result = await evaluatePasteTarget({
    textEditMonitor: monitorWithVerdict("secure"),
    targetPid: 4321,
    ...DARWIN,
  });
  assert.deepEqual(result, { allowed: false, reason: "secure-field" });
});

test("a normal field never suppresses the paste", async () => {
  for (const verdict of ["normal", "unknown"]) {
    const result = await evaluatePasteTarget({
      textEditMonitor: monitorWithVerdict(verdict),
      targetPid: 4321,
      ...DARWIN,
    });
    assert.deepEqual(result, { allowed: true }, `verdict ${verdict} must keep the paste`);
  }
});

test("an inconclusive probe keeps the paste (fail-open on an unreadable tree)", async () => {
  // isFocusedSecure itself resolves "unknown" for a missing binary, a stale
  // binary or a timeout; none of those is evidence of a secure field.
  const result = await evaluatePasteTarget({
    textEditMonitor: monitorWithVerdict("unknown"),
    targetPid: 4321,
    ...DARWIN,
  });
  assert.deepEqual(result, { allowed: true });
});

test("the suppression path is decided before any paste primitive runs", async () => {
  // The guard's contract with the paste-text handler: a suppressed paste
  // returns before clipboardManager.pasteText is ever reached. The guard can
  // only promise its verdict; this pins that the verdict shape carries no
  // transcript and no clipboard fallback.
  const result = await evaluatePasteTarget({
    textEditMonitor: monitorWithVerdict("secure"),
    targetPid: 4321,
    ...DARWIN,
  });
  assert.equal(result.allowed, false);
  assert.equal("transcript" in result, false);
  assert.equal("clipboardFallback" in result, false);
});

test("non-darwin platforms never suppress", async () => {
  const probeCalls = [];
  const result = await evaluatePasteTarget({
    textEditMonitor: {
      isFocusedSecure: async (target) => {
        probeCalls.push(target);
        return "secure";
      },
    },
    targetPid: 4321,
    platform: "linux",
  });
  assert.deepEqual(result, { allowed: true });
  assert.equal(probeCalls.length, 0, "the darwin-only probe must not run");
});

test("a missing monitor or target PID keeps the paste", async () => {
  assert.deepEqual(
    await evaluatePasteTarget({ textEditMonitor: null, targetPid: 4321, ...DARWIN }),
    { allowed: true }
  );
  assert.deepEqual(
    await evaluatePasteTarget({
      textEditMonitor: monitorWithVerdict("secure"),
      targetPid: null,
      ...DARWIN,
    }),
    { allowed: true }
  );
});
