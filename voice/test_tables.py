"""Tables are a short mention by default, or read row by row with "Read tables aloud"."""
import unittest

import transcripts

STATUS = """Here is where each check stands.

| Check | Result | Time |
|-------|:------:|-----:|
| Plugin tests | **pass** (107) | 12 s |
| Python tests | pass | 4 s |
| tsc | `ok` | 3 s |

Everything is pushed."""

VERSIONS = """Versions:

| Package | Before | After |
| --- | --- | --- |
| orca | 1.2.0 | 1.3.0 |
"""

BOX = """Disk usage:
┌──────────┬───────┐
│ Folder   │ Size  │
├──────────┼───────┤
│ images   │ 4 MB  │
│ voice    │ 1 MB  │
└──────────┴───────┘
Done."""

ASCII = """+--------+-------+
| Name   | State |
+--------+-------+
| alpha  | up    |
| beta   | down  |
+--------+-------+"""

TABS = "Files changed:\nfile\tadded\tremoved\nworker.ts\t120\t30\nstate.ts\t20\t4\n"

ALIGNED = """Workers:
NAME        STATUS     AGE
panel       running    5m
backend     idle       12m
Back to work."""

HTML = "<table><tr><th>Name</th><th>Size</th></tr><tr><td>a.png</td><td>2 KB</td></tr><tr><td>b.png</td><td>3 KB</td></tr></table>"

CODE = """The output was:

```
| col | val |
|-----|-----|
| x   | 1   |
```
"""


def prose(md, **kw):
    return transcripts.to_prose(md, **kw)


class TableTests(unittest.TestCase):
    def test_pipe_tables_become_a_mention(self):
        self.assertEqual(prose(STATUS).split("\n"),
                         ["Here is where each check stands.", "A table with 3 rows.", "Everything is pushed."])
        self.assertIn("A table with 1 row.", prose(VERSIONS))

    def test_read_tables_reads_rows_without_header_or_pipes(self):
        lines = prose(STATUS, read_tables=True).split("\n")
        self.assertEqual(lines[1:4], ["Plugin tests, pass (107), 12 s.", "Python tests, pass, 4 s.", "tsc, ok, 3 s."])
        self.assertFalse(any("Check" in line or "|" in line or "--" in line for line in lines))
        self.assertIn("orca, 1.2.0, 1.3.0.", prose(VERSIONS, read_tables=True))

    def test_box_and_ascii_tables(self):
        self.assertEqual(prose(BOX).split("\n"), ["Disk usage:", "A table with 2 rows.", "Done."])
        self.assertEqual(prose(BOX, read_tables=True).split("\n")[1:3], ["images, 4 MB.", "voice, 1 MB."])
        self.assertEqual(prose(ASCII), "A table with 2 rows.")  # only a table: the mention alone
        spoken = prose(ASCII, read_tables=True)
        self.assertEqual(spoken.split("\n"), ["alpha, up.", "beta, down."])
        for text in (prose(BOX, read_tables=True), spoken):
            self.assertFalse(any(ch in text for ch in "|+─│┌┼"))

    def test_tab_and_space_aligned_columns(self):
        self.assertEqual(prose(TABS).split("\n"), ["Files changed:", "A table with 2 rows."])
        self.assertIn("worker.ts, 120, 30.", prose(TABS, read_tables=True))
        self.assertEqual(prose(ALIGNED).split("\n"), ["Workers:", "A table with 2 rows.", "Back to work."])

    def test_html_tables(self):
        self.assertEqual(prose(HTML), "A table with 2 rows.")
        self.assertEqual(prose(HTML, read_tables=True).split("\n"), ["a.png, 2 KB.", "b.png, 3 KB."])

    def test_tables_inside_code_blocks_stay_code(self):
        self.assertEqual(prose(CODE).split("\n"), ["The output was:", transcripts.CODE_MENTION])
        self.assertNotIn("table", prose(CODE).lower())

    def test_prose_with_pipes_or_spacing_is_not_a_table(self):
        text = "Use a | b to pipe.  Then check the result.\nIt works."
        self.assertEqual(prose(text).split("\n"), ["Use a, b to pipe. Then check the result.", "It works."])
        self.assertEqual(prose("- one\n- two\n- three"), "one\ntwo\nthree")


if __name__ == "__main__":
    unittest.main()
