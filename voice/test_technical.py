"""Technical output is a short mention; secrets and markdown clutter are never read."""
import json
import pathlib
import tempfile
import time
import unittest
from unittest import mock

import speak_response as sr
import store
import transcripts


def lines(md, **kw):
    kw.setdefault("read_technical", False)
    return transcripts.to_prose(md, **kw).split("\n")


OUTPUT, DIFF = "Some command output.", "A diff."

FENCED_TESTS = """All green:

```
$ python3 -m unittest
...............
----------------------------------------------------------------------
Ran 135 tests in 3.650s

OK
```

I pushed the branch."""

BARE_TESTS = """The suite passes now.

ℹ tests 107
ℹ pass 107
ℹ fail 0
ℹ duration_ms 9887.678375

Next I will update the README."""

JEST = """Result:
PASS src/worker.test.ts
PASS src/state.test.ts
Test Suites: 2 passed, 2 total
Tests:       31 passed, 31 total
Snapshots:   0 total
Nothing else changed."""

PY_TRACE = """It crashed:

Traceback (most recent call last):
  File "/x/voice/player.py", line 42, in play
    run(cmd)
FileNotFoundError: [Errno 2] No such file or directory: 'ffplay'

ffplay is not installed."""

JS_TRACE = """The panel fails with this.

TypeError: Cannot read properties of undefined (reading 'id')
    at render (/x/panel/main.js:120:14)
    at async update (/x/panel/main.js:88:3)
    at node:internal/main:12:1

The fix is a null check."""

UNIFIED = """Here is the change.

diff --git a/src/state.ts b/src/state.ts
index 1a2b3c4..5d6e7f8 100644
--- a/src/state.ts
+++ b/src/state.ts
@@ -10,3 +10,4 @@ export type State = {
   enabled: boolean
-  old: string
+  fresh: string
+  other: string

- First point stays.
- Second point stays."""

STAT = """Committed.
 README.md              |   2 +
 src/state.ts           |   6 ++-
 images/cover.png       | Bin 1200 -> 1300 bytes
 voice/transcripts.py   | 140 +++++++++++++++-
 4 files changed, 148 insertions(+), 2 deletions(-)
Pushed too."""

TREE = """The layout:

src/
├── panel/
│   ├── main.ts
│   └── style.css
└── worker.ts

2 directories, 3 files

That is all."""

YAML = """The workflow becomes:

name: ci
on:
  push:
    branches: main
jobs:
  build:
    runs-on: ubuntu-latest

It runs on every push."""


class BlockTests(unittest.TestCase):
    def test_command_output(self):
        self.assertEqual(lines(FENCED_TESTS), ["All green:", OUTPUT, "I pushed the branch."])
        self.assertEqual(lines(BARE_TESTS), ["The suite passes now.", OUTPUT, "Next I will update the README."])
        self.assertEqual(lines(JEST), ["Result:", OUTPUT, "Nothing else changed."])
        self.assertEqual(lines("Built.\n✓ 34 modules transformed.\ndist/app.js  12.4 kB │ gzip: 4.1 kB\n✓ built in 1.2s"), ["Built.", OUTPUT])
        self.assertEqual(lines("Type check:\nsrc/a.ts(3,5): error TS2322: Type 'x' is not assignable.\nOne left."),
                         ["Type check:", OUTPUT, "One left."])
        self.assertEqual(lines("```bash\n$ git push\nTo git@github.com:o/r.git\n   0b37d5b..a21b88f  main -> main\n```"), [OUTPUT])

    def test_stack_traces(self):
        self.assertEqual(lines(PY_TRACE), ["It crashed:", OUTPUT, "ffplay is not installed."])
        self.assertEqual(lines(JS_TRACE), ["The panel fails with this.", OUTPUT, "The fix is a null check."])

    def test_diffs_and_stat_lines(self):
        self.assertEqual(lines(UNIFIED), ["Here is the change.", DIFF, "First point stays.", "Second point stays."])
        self.assertEqual(lines(STAT), ["Committed.", DIFF, "Pushed too."])
        self.assertEqual(lines("```diff\n- a\n+ b\n```"), [DIFF])
        self.assertEqual(lines("```\n" + UNIFIED.split("\n\n")[1] + "\n```"), [DIFF])

    def test_file_lists_and_trees(self):
        self.assertEqual(lines("Files changed:\n- `src/worker.ts`\n- src/state.ts (new)\n- [player](voice/player.py)\n\nDone."),
                         ["Files changed:", "A list of 3 files.", "Done."])
        self.assertEqual(lines("Left over:\n M docs/a.png\n?? docs/b.svg\nD  docs/c.svg"), ["Left over:", "A list of 3 files."])
        self.assertEqual(lines("Changed: worker.ts, state.ts, store.py"), ["Changed: a list of 3 files."])
        self.assertEqual(lines(TREE), ["The layout:", "A list of 3 files.", "That is all."])
        self.assertEqual(lines("```\n" + TREE.split("\n\n")[1] + "\n```"), ["A list of 3 files."])

    def test_json_yaml_and_config(self):
        blob = json.dumps({"name": "agent-voice", "settings": [{"key": "volume", "default": 100}]}, indent=2)
        self.assertEqual(lines(f"The manifest:\n{blob}\nIt is valid."), ["The manifest:", "Some JSON.", "It is valid."])
        self.assertEqual(lines(f"```json\n{blob}\n```"), ["Some JSON."])
        self.assertEqual(lines(f"```\n{blob}\n```"), ["Some JSON."])
        self.assertEqual(lines(YAML), ["The workflow becomes:", "Some YAML.", "It runs on every push."])
        self.assertEqual(lines("Set these:\nPORT=3000\nNODE_ENV=production"), ["Set these:", "Some config."])
        self.assertEqual(lines("[tool.ruff]\nline-length = 120\n\nDone."), ["Some config.", "Done."])

    def test_consecutive_blocks_collapse(self):
        self.assertEqual(lines("```\n$ ls\n```\n\n```diff\n+ a\n```\n\n```js\nx()\n```\nDone."), [OUTPUT, "Done."])
        self.assertEqual(lines("- a/b.ts\n- a/c.ts\n\n```\nd/e.py\nd/f.py\nd/g.py\n```"), ["A list of 5 files."])

    def test_source_code_is_still_a_code_block(self):
        self.assertEqual(lines("```py\nprint('hi')\n```"), [transcripts.CODE_MENTION])
        self.assertEqual(lines("```sh\nnpm install\nnpm test\n```"), [transcripts.CODE_MENTION])

    def test_inline_commands(self):
        self.assertEqual(lines("Run `git init` first."), ["Run git init first."])
        self.assertEqual(lines("Then run `git push --force-with-lease origin piper-voices-panel-redesign` once."),
                         ["Then run a command once."])
        self.assertEqual(lines("Run `NODE_ENV=test npx vitest run --reporter=dot src` again."), ["Run a command again."])

    def test_setting_on(self):
        self.assertEqual(lines("```diff\n+ a\n```", read_technical=True), [transcripts.CODE_MENTION])
        self.assertEqual(lines("Run `git push --force-with-lease origin some-long-branch-name` now.", read_technical=True),
                         ["Run code now."])
        self.assertIn("ℹ tests 107".split()[1] + " 107", transcripts.to_prose(BARE_TESTS))

    def test_tables_still_count_rows(self):
        self.assertEqual(lines("| File | Lines |\n|---|---|\n| a.ts | 3 |\n| b.ts | 4 |"), ["A table with 2 rows."])
        self.assertEqual(lines("┌─────┬─────┐\n│ a   │ b   │\n├─────┼─────┤\n│ x   │ 1   │\n└─────┴─────┘"), ["A table with 1 row."])

    def test_prose_is_kept(self):
        for text in (
            "All 135 Python tests pass and 3 files changed, so I pushed.",
            "Tests: 135 passed, 0 failed",
            "Error: the port was taken, so I used another one.",
            "The diff is small. It adds 12 lines and removes 3.",
            "WARNING: do not run this twice.",
            "Status: done\nBranch: main\nTests: pass",
            "status: done\nbranch: main\ntests: pass",
            "Node.js\nVue.js",
            "/clear\n/compact",
            "worker.ts now saves the setting, and store.py reads it.",
            "ok 3 of them failed earlier, at 10:30 today.".replace("ok 3", "OK, 3"),
            "The JSON parser returns a list of 4 items.",
            "✓ Fixed the login page",
        ):
            expected = transcripts.to_prose(text)
            self.assertEqual("\n".join(lines(text)), expected, text)
            self.assertNotIn(OUTPUT, expected)
        self.assertEqual(lines("- worker.ts: saves the setting\n- store.py: reads it"),
                         ["worker.ts: saves the setting", "store.py: reads it"])

    def test_long_replies_stay_fast(self):
        start = time.monotonic()
        for text in ("{ \n" * 2000, "a" * 50000, "key: v\n" * 3000, "-----BEGIN X-----\n" * 500, "x | " * 5000, "word " * 10000,
                     "src/" * 10000, "a-" * 3000, "a.b" * 10000, "1 passed, " * 3000):
            lines(text)
        self.assertLess(time.monotonic() - start, 10)


class AlwaysTests(unittest.TestCase):
    def both(self, md, expected):
        for on in (True, False):
            for links in (True, False):
                self.assertEqual(lines(md, read_technical=on, read_links=links), expected, (on, links))

    def test_secrets_and_random_strings(self):
        self.both("The key sk-proj-Ab3dEf6hIj9kLm2nOp5q is set.", ["The key is set."])
        self.both("Use ghp_16C7e42F292c6912E7710c838347Ae178B4a for it.", ["Use for it."])
        self.both("The password: hunter2hunter2.", ["The password."])
        self.both("Set `OPENAI_API_KEY=abc123def456` first.", ["Set OPENAI_API_KEY first."])
        self.both("The checksum is 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08 now.", ["The checksum is now."])
        self.both("It returns dGhpc0lzQTFMb25nMkJhc2U2NFN0cmluZzQ1Njc4OQ== here.", ["It returns here."])
        self.both("The new key block:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA75xyz\nqL3abc+/12345678901234\n-----END RSA PRIVATE KEY-----\nKeep it safe.",
                  ["The new key block:", "Keep it safe."])
        self.assertNotIn("hunter2", transcripts.to_prose("```\npassword=hunter2\n```", keep_code=True))

    def test_words_about_secrets_are_kept(self):
        self.both("The token: a short string you paste once.", ["The token: a short string you paste once."])
        self.both("It used 120000 tokens, with max_tokens=100000.", ["It used 120000 tokens, with max_tokens=100000."])

    def test_markdown_clutter(self):
        self.both("- [x] Add the setting\n- [ ] Update the docs", ["Add the setting", "Update the docs"])
        self.both("One.\n\n---\n\nTwo.\n\n***\n\nThree.\n\n===\n<!-- hidden\nnote -->\nFour.", ["One.", "Two.", "Three.", "Four."])
        self.both("Add a switch\n\nCo-Authored-By: Claude <noreply@anthropic.com>\nSigned-off-by: A B <a@b.co>", ["Add a switch"])
        self.both(
            '::orca-visual{file="pane-icons-c27a.html" title="Your three icons, with Oleafly\'s"}\n\n'
            "Oleafly uses its own icon for the PDF pane.",
            ["Oleafly uses its own icon for the PDF pane."],
        )
        self.both(
            'Here is the chart ::orca-visual{file="chart.html" title="Latency"} and the summary.',
            ["Here is the chart and the summary."],
        )
        self.both(
            ":::note[Heads up]\nKeep the inner prose.\n:::\nUse std::vector{1, 2} in C++.",
            ["Keep the inner prose.", "Use std:vector{1, 2} in C++."],
        )


class SettingTests(unittest.TestCase):
    def test_setting_reaches_speech_and_transcript(self):
        with tempfile.TemporaryDirectory() as dir, \
                mock.patch.object(store, "STATE", pathlib.Path(dir) / ".voice-state"), \
                mock.patch.object(store, "STATE_LOCK", pathlib.Path(dir) / ".voice-state.lock"), \
                mock.patch.object(store, "load_history", return_value=[{"id": "a", "text": UNIFIED}]):
            self.assertFalse(store.load_state()["read_technical_output"])
            self.assertEqual(sr._cleaned(UNIFIED).split("\n")[1], DIFF)
            self.assertEqual(sr.entry_transcript("a")["lines"], ["Here is the change.", DIFF, "First point stays.", "Second point stays."])
            store.update_state({"read_technical_output": True})
            self.assertNotIn(DIFF, sr._cleaned(UNIFIED))

    def test_old_skip_setting_is_carried_over(self):
        with tempfile.TemporaryDirectory() as dir, \
                mock.patch.object(store, "STATE", pathlib.Path(dir) / ".voice-state"), \
                mock.patch.object(store, "STATE_LOCK", pathlib.Path(dir) / ".voice-state.lock"):
            for saved, expected in (({"skip_technical_output": False}, True), ({"skip_technical_output": True}, False),
                                    ({"skip_technical_output": False, "read_technical_output": False}, False)):
                store.STATE.write_text(json.dumps(saved), encoding="utf-8")
                state = store.load_state()
                self.assertIs(state["read_technical_output"], expected, saved)
                self.assertNotIn("skip_technical_output", state)
            store.STATE.write_text('{"skip_technical_output": false}', encoding="utf-8")
            store.update_state({"read_technical_output": False})
            self.assertEqual(json.loads(store.STATE.read_text(encoding="utf-8")).get("skip_technical_output"), None)
            self.assertFalse(store.load_state()["read_technical_output"], "turning it off sticks after the migration")


if __name__ == "__main__":
    unittest.main()
