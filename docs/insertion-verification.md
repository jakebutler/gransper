# Insertion verification matrix — live M1 session

Manual checklist for verifying dictation insertion across the apps Gransper v1
commits to (Build Spec, Pillar 3). Everything here needs the real target
machine — CI sandboxes cannot exercise the macOS paste paths.

Run order matters: do the password field **last**, after everything else
passes, so a guard bug can't mask insertion bugs.

## Setup (once, before the matrix)

1. Build and launch the app from this branch on the M1.
2. Enable debug logging (Settings → enable debug logs), then note the log
   file: `~/Library/Logs/<app>/debug-<timestamp>.log` (the path is printed as
   "Debug logging enabled" at startup).
3. Grant Accessibility permission when prompted. If the permission card
   appears, verify the clipboard-only fallback copy reads as intended — that
   flow is part of this verification too.
4. Put a known string on the clipboard before each row (e.g. copy
   `clipboard-canary`). Every row ends by checking it is still there.

## How to read the log line

Every paste logs one line (from `src/helpers/clipboard.js`):

```
Fast paste finished { method, verdict }
```

- `method: "typed"` — the transcript went out as synthetic keyboard unicode
  events (Chromium-family browsers only).
- `method: "cgevent"` — the transcript went out as a synthetic ⌘V paste.
- `verdict` — `PASTE_READ <ms>` (the target read the pasteboard; the user's
  clipboard was restored right after), `PASTE_TYPED` (typed path; the
  pasteboard was never touched), `PASTE_REPLACED` (something else was copied
  over the transcript before the target read it — a problem), `PASTE_NOT_READ`
  (the target never read it — a problem), or `none` (no session verdict —
  check the fallback paths fired correctly).

## The matrix

For every row: dictate a short sentence, confirm the text landed correctly
and exactly once, then check the clipboard canary survived.

### 1. Chrome — short text

|                    |                                                                                                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Expected method    | `typed` — Chrome is in the fast-paste binary's `typedBrowsers` set (`resources/macos-fast-paste.swift`), because synthetic ⌘V drops inserts there "at random, in waves". |
| Log line           | `Fast paste finished { method: "typed", verdict: "PASTE_TYPED" }`                                                                                                        |
| Correct looks like | The sentence appears at the cursor, no missing words, no duplicated words, focus stays in the field.                                                                     |
| Clipboard check    | Canary intact (the typed path never touches the pasteboard).                                                                                                             |

### 2. Chrome — multiline text (⚠ watch item)

|                    |                                                                                                                                                                                                                                                                                                    |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Expected method    | `cgevent` — the typed path deliberately refuses newlines (a typed Return submits forms), so multiline dictation falls back to the ⌘V paste the binary itself documents as flaky in Chromium.                                                                                                       |
| Log line           | `Fast paste finished { method: "cgevent", verdict: "PASTE_READ <ms>" }`                                                                                                                                                                                                                            |
| Correct looks like | All lines appear, in order, once.                                                                                                                                                                                                                                                                  |
| Watch item         | **Known-flaky path.** Inserts can drop "in waves" — lines missing, focus lost. If a drop happens, retry the same dictation twice and record each attempt's verdict. Do not fix here; this needs live observation first (candidate fixes: retry ladder, per-line typing with explicit shift-Enter). |
| Clipboard check    | Canary intact after the restore.                                                                                                                                                                                                                                                                   |

### 3. Safari

|                    |                                                                                                                                                                                                                                                                        |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Expected method    | `cgevent` — Safari is **not** in `typedBrowsers`, so it always gets the synthetic ⌘V paste.                                                                                                                                                                            |
| Log line           | `Fast paste finished { method: "cgevent", verdict: "PASTE_READ <ms>" }`                                                                                                                                                                                                |
| Correct looks like | Text lands at the cursor in the focused field, once.                                                                                                                                                                                                                   |
| Watch item         | **Unknown as-shipped.** Safari may share Chromium's drop behavior (it is WebKit, not Chromium, but the flakiness was never tested there). If drops appear, the fix shape is adding `com.apple.Safari` to `typedBrowsers` — decide only after seeing the live behavior. |
| Clipboard check    | Canary intact.                                                                                                                                                                                                                                                         |

### 4. VS Code

|                    |                                                                                                                                                                                                                               |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Expected method    | `cgevent` (plain dictation). VS Code is a line-copy editor: with text **selected** before dictating, the selection-replace path runs instead (`selectionManager.js` — synthetic ⌘C capture, then replace).                    |
| Log line           | Plain: `Fast paste finished { method: "cgevent", ... }`. Selection replace: the replace-selection logs, then the same fast-paste line.                                                                                        |
| Correct looks like | Plain dictation inserts at the cursor; selected-text dictation **replaces the selection** without pasting over unrelated text. On an empty selection in VS Code, replace must fail closed (no blind paste of the whole line). |
| Clipboard check    | Canary intact — including after a selection replace (the user's clipboard is restored after the target reads).                                                                                                                |

### 5. Mail (Apple Mail)

|                    |                                                                                               |
| ------------------ | --------------------------------------------------------------------------------------------- |
| Expected method    | `cgevent`.                                                                                    |
| Log line           | `Fast paste finished { method: "cgevent", verdict: "PASTE_READ <ms>" }`                       |
| Correct looks like | Text lands in the compose field (or search field), once, with the cleanup formatting applied. |
| Clipboard check    | Canary intact.                                                                                |

### 6. Obsidian-class editor

|                    |                                                                                                                                                                               |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Expected method    | `cgevent`.                                                                                                                                                                    |
| Log line           | `Fast paste finished { method: "cgevent", verdict: "PASTE_READ <ms>" }`                                                                                                       |
| Correct looks like | Text lands in the note editor at the cursor. Markdown syntax in the dictated text (e.g. a heading) must survive as literal characters — no editor shortcut should swallow it. |
| Clipboard check    | Canary intact.                                                                                                                                                                |

### 7. One Electron chat app (e.g. Slack or Claude Desktop)

|                    |                                                                                                                                                                             |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Expected method    | `cgevent`. First dictation in a cold Electron app may pay the dormant-AX retry ladder (~1.2 s) before the paste — that latency is itself an acceptance item ("feels fine"). |
| Log line           | `Fast paste finished { method: "cgevent", verdict: "PASTE_READ <ms>" }`                                                                                                     |
| Correct looks like | Text lands in the message composer, once. A second dictation in the same app should feel no slower than the first (the AX tree is awake).                                   |
| Clipboard check    | Canary intact.                                                                                                                                                              |

### 8. Password field (run last)

|                    |                                                                                                                                                                                                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Expected behavior  | **Suppressed.** The secure-field guard probes the focused element (`--secure-target`: `AXSecureTextField` subrole, plus the session-global secure-input flag for dormant-tree apps) and the paste never runs.                                                      |
| Log line           | `Dictation suppressed: the focused field is a secure text field` — and **no** `Fast paste finished` line for this dictation.                                                                                                                                       |
| Correct looks like | Nothing is inserted into the field, nothing is typed, and the transcript is **not** left on the clipboard (the manual-paste fallback would defeat the guard). A one-per-launch card explains: "Dictation not inserted — the field you were in is a secure field…". |
| Clipboard check    | The canary must still be on the clipboard — not the transcript.                                                                                                                                                                                                    |
| Watch item         | Chromium password fields hide behind a dormant AX tree; the guard's secure-input flag should still catch them. Verify a Chrome password field explicitly and record which signal fired (add a debug read if ambiguous).                                            |

## After the matrix

Record per row: app + field, method logged, verdict, insert correct (Y/N),
clipboard restored (Y/N), latency feel, and any drop/duplicate observation.
Rows 2 (Chrome multiline) and 3 (Safari) are the two watch items this matrix
exists to observe — their outcomes decide whether follow-up fix work is
warranted, and neither should be "fixed" speculatively before the session.
