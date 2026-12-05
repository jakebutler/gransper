const debugLogger = require("./debugLogger");

// Secure-field guard for the dictation paste path: a password field must
// never receive the transcript, typed or pasted. The probe consults the
// focused element's AXSecureTextField subrole and the session-global secure
// input flag (which covers dormant-tree apps like Chromium, where the field
// itself is unreadable). Every inconclusive verdict keeps the paste — an
// unreadable AX tree is the normal state in many apps and is not evidence of
// a secure field, so failing closed here would break dictation everywhere.
async function evaluatePasteTarget({ textEditMonitor, targetPid, platform = process.platform }) {
  if (platform !== "darwin") return { allowed: true };
  if (!textEditMonitor?.isFocusedSecure || !targetPid) return { allowed: true };

  const verdict = await textEditMonitor.isFocusedSecure({ pid: targetPid });
  if (verdict === "secure") {
    debugLogger.info("Dictation suppressed: the focused field is a secure text field", {
      targetPid,
    });
    return { allowed: false, reason: "secure-field" };
  }
  return { allowed: true };
}

module.exports = { evaluatePasteTarget };
