"""NeuTTS: setup, sentence splitting, word timing and the "Keep NeuTTS warm" helper. The helper tests
run the real neutts_synth.py in its own process, with stand-ins for the numpy and neutts packages."""
import hashlib
import importlib
import io
import json
import os
import pathlib
import shutil
import sys
import tempfile
import time
import types
import unittest
import zipfile
from unittest.mock import Mock, patch

import engines
import local_voices
import samples
import store
from test_local_voices import serve

VOICE_DIR = pathlib.Path(__file__).resolve().parent

FAKE_NUMPY = """
import struct
float32 = "f"
class Array(list):
    def __mul__(self, n): return Array(v * n for v in self)
    def astype(self, kind): return Array(int(v) for v in self)
    def tobytes(self): return struct.pack(f"<{len(self)}h", *self)
def asarray(values, dtype=None): return Array(values)
def zeros(n, dtype=None): return Array([0.0] * n)
def concatenate(parts): return Array(v for part in parts for v in part)
def clip(values, low, high): return Array(min(high, max(low, v)) for v in values)
"""
FAKE_NEUTTS = """
import collections, os, sys, threading, time
Word = collections.namedtuple("Word", "text start end")
class NeuTTSMini:
    def __init__(self, **options):
        if os.path.exists(os.path.join(options["backbone_repo"], "broken")): sys.exit(3)
        assert options["telemetry"] is False
        print("Loading")
        self.sample_rate = 1000
        self.lock = threading.Lock()
    def infer_with_words(self, text, speaker=None, language=None):
        print("Using seed 1")
        if "crash" in text: raise RuntimeError("engine error")
        with self.lock:
            time.sleep(0.05 if "slow" in text else 0)
        return [0.5] * 100, [Word(w, i / 100, i / 100) for i, w in enumerate(text.split())]
    def close(self): pass
"""


def load_synth():
    """neutts_synth.py, without needing its packages in this Python."""
    fakes = {"numpy": types.SimpleNamespace(), "neutts": types.SimpleNamespace(NeuTTSMini=object)}
    with patch.dict(sys.modules, fakes):
        return importlib.reload(importlib.import_module("neutts_synth"))


def spoken(line, step=0.2):
    return [types.SimpleNamespace(text=text, start=round(i * step, 2)) for i, text in enumerate(line.split())]


class NeuttsCase(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = pathlib.Path(folder.name).resolve()
        files = patch.multiple(store, HERE=self.root, STATE=self.root / "state", STATE_LOCK=self.root / "lock")
        files.start()
        self.addCleanup(files.stop)


class SynthTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.synth = load_synth()

    def test_long_text_is_split_on_clauses_and_never_inside_a_number(self):
        text = ", ".join(["This is a fairly long clause with several words"] * 8) + "."
        pieces = self.synth._split_long(text, 220)
        self.assertGreater(len(pieces), 1)
        self.assertTrue(all(len(p) <= 220 for p in pieces))
        self.assertEqual(" ".join(pieces), text)
        self.assertEqual(self.synth._split_long("It moved about 1,000,000 rows at 10:30", 20),
                         ["It moved about", "1,000,000 rows at", "10:30"])
        self.assertEqual(self.synth._split_long("\u4e00" * 8 + "\uff0c" + "\u4e8c" * 5, 10),
                         ["\u4e00" * 8 + "\uff0c", "\u4e8c" * 5])
        self.assertEqual(self.synth._split_long("  ", 10), [])

    def test_text_the_engine_refuses_is_split_again_or_skipped(self):
        """The 30 s cap is on speech, so digits are refused far below MAX_CHARS."""
        asked = []

        def infer(text, speaker, language):
            asked.append(text)
            if not any(ch.isalnum() for ch in text):
                raise ValueError("nothing to say in the text")
            if len(text) > 60:
                raise ValueError("the text is too long")
            return text, []

        tts = Mock(infer_with_words=infer)
        line = " ".join(["9876543210"] * 19)
        self.assertEqual(" ".join(t for t, _ in self.synth._infer(tts, line, "amelia", "en", 220)), line)
        self.assertEqual(list(self.synth._infer(tts, "\U0001f389", "amelia", "en", 220)), [])
        with self.assertRaises(ValueError):  # a real error is not hidden
            list(self.synth._infer(Mock(infer_with_words=Mock(side_effect=ValueError("bad speaker"))), "Hello.", "x", "en", 220))

    def test_word_starts(self):
        def starts(line, engine):
            return self.synth._word_starts(line, spoken(engine))

        self.assertEqual(starts("All 42 tests pass.", "All forty two tests pass."), [0.0, 0.2, 0.6, 0.8])
        # Acronyms split into letters stay on the acronym and do not skip ahead.
        self.assertEqual(starts("NeuTTS parle sans compte.", "Neu T T S parle sans compte."), [0.0, 0.8, 1.0, 1.2])
        # The "two" of "2 cats" is not the later word "two".
        self.assertEqual(starts("I have 2 cats and two dogs.", "I have two cats and two dogs."),
                         [0.0, 0.2, 0.4, 0.6, 0.8, 1.0, 1.2])
        # What follows a spelled out word starts after its last letter.
        self.assertEqual(starts("See PR #42 now.", "See P R number forty two now."), [0.0, 0.2, 0.6, 1.2])
        # Pinyin matches nothing: the engine words are spread over the transcript words.
        self.assertEqual(starts("\u4f60\u597d \u4e16\u754c", "ni3 hao3 shi4 jie4"), [0.0, 0.4])
        self.assertIsNone(self.synth._word_starts("Hello.", []))


class SetupTests(NeuttsCase):
    def setUp(self):
        super().setUp()
        python = local_voices._neutts_python()
        python.parent.mkdir(parents=True)
        python.touch()
        (self.root / "neutts" / local_voices.NEUTTS_PACKAGE).touch()
        self.model = self.root / "neutts" / "model"
        self.files = {name: name.encode() for name in local_voices.NEUTTS_CORE_FILES}
        self.files[local_voices.NEUTTS_JAPANESE_ARCHIVE] = self.archive("japanese/sys.dic")
        self.files[local_voices.NEUTTS_COREML_ARCHIVE] = self.archive("decoder.mlmodelc/model.mil")
        self.files[local_voices.NEUTTS_EN_VOICES_ARCHIVE] = self.archive_many({
            "voices/oliver.mtv": b"mtv",
            "voices/voices.json": json.dumps({"oliver": {"transcript": "Hello.", "language": "en"}}).encode(),
        })
        digests = {name: hashlib.sha256(data).hexdigest() for name, data in self.files.items()}
        for patcher in (patch.object(local_voices, "neutts_supported", return_value=True),
                        patch.object(local_voices, "neutts_wants_coreml", return_value=False),
                        patch.dict(local_voices.NEUTTS_ASSETS, digests)):
            patcher.start()
            self.addCleanup(patcher.stop)

    @staticmethod
    def archive(name):
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w") as zf:
            zf.writestr(name, "x")
        return data.getvalue()

    @staticmethod
    def archive_many(entries):
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w") as zf:
            for name, content in entries.items():
                zf.writestr(name, content)
        return data.getvalue()

    def serve(self):
        def lookup(url):
            if url == local_voices.NEUTTS_EN_VOICES_URL:
                return self.files[local_voices.NEUTTS_EN_VOICES_ARCHIVE]
            return self.files[url.removeprefix(local_voices.NEUTTS_BASE)]
        return serve(lookup)

    def test_catalogue_and_platform_gate(self):
        for machine, macos, count in [("arm64", "15.1", 33), ("arm64", "12.7", 0), ("x86_64", "15.1", 0)]:
            patch.stopall()
            with patch.object(local_voices.sys, "platform", "darwin"), \
                    patch.object(local_voices.platform, "machine", return_value=machine), \
                    patch.object(local_voices.platform, "mac_ver", return_value=(macos, ("", "", ""), machine)), \
                    patch.object(local_voices, "system_voices", return_value=[]):
                voices = [v for v in local_voices.catalogue() if v["engine"] == "neutts"]
            self.assertEqual(len(voices), count)
        self.assertEqual(samples.language("neutts:camille"), "fr")
        self.assertEqual(samples.language("neutts:oliver"), "en")
        self.assertTrue(samples.test_line("neutts:camille").startswith("Ceci est un test"))

    def test_setup_downloads_only_what_the_voice_needs(self):
        with self.serve() as urlopen:
            command = local_voices.ensure_neutts("neutts:amelia")
            self.assertEqual(command[2:], [str(self.model), "amelia", "en"])
            self.assertEqual(urlopen.call_count, len(local_voices.NEUTTS_CORE_FILES))
            self.assertTrue(engines.installed("neutts:amelia"))
            self.assertFalse(engines.installed("neutts:haruka"))
            self.assertFalse(engines.installed("neutts:oliver"))
            local_voices.ensure_neutts("neutts:amelia")
            self.assertEqual(urlopen.call_count, len(local_voices.NEUTTS_CORE_FILES))
            local_voices.ensure_neutts("neutts:haruka")
            local_voices.ensure_neutts("neutts:oliver")
            self.assertTrue(engines.installed("neutts:oliver"))
        self.assertEqual((self.model / "japanese" / "sys.dic").read_text(), "x")
        self.assertTrue((self.model / "voices" / "oliver.mtv").is_file())
        self.assertEqual(list(self.model.parent.glob(".unpack-*")), [])

    def test_a_corrupt_file_is_refused(self):
        self.files["neutts-backbone-q8_0.gguf"] = b"corrupt"
        with self.serve(), self.assertRaisesRegex(RuntimeError, "Checksum"):
            local_voices.ensure_neutts("neutts:amelia")
        self.assertEqual(store.read_status("setup")["phase"], "error")
        self.assertFalse((self.model / "neutts-backbone-q8_0.gguf").exists())

    def test_a_corrupt_archive_leaves_nothing_behind(self):
        self.files[local_voices.NEUTTS_JAPANESE_ARCHIVE] = b"corrupt"
        with self.serve(), self.assertRaisesRegex(RuntimeError, "Checksum"):
            local_voices.ensure_neutts("neutts:haruka")
        self.assertFalse((self.model / "japanese").exists())
        self.assertFalse(engines.installed("neutts:haruka"))

    def test_core_ml_is_optional(self):
        self.files[local_voices.NEUTTS_COREML_ARCHIVE] = b"corrupt"
        with self.serve(), patch.object(local_voices, "neutts_wants_coreml", return_value=True), \
                patch.object(store, "log_error") as log:
            local_voices.ensure_neutts("neutts:amelia")
        log.assert_called_once()
        self.assertEqual(store.read_status("setup")["phase"], "ready")

    def test_an_archive_cannot_write_outside_its_folder(self):
        path = self.root / "bad.zip"
        path.write_bytes(self.archive("../outside.txt"))
        with self.assertRaisesRegex(RuntimeError, "Unsafe path"):
            local_voices._safe_extract_zip(path, self.root / "files")
        self.assertFalse((self.root / "outside.txt").exists())


class WarmHelperTests(NeuttsCase):
    def setUp(self):
        super().setUp()
        self.code = self.root / "code"
        self.code.mkdir()
        for name in ("neutts_synth.py", "timing.py"):
            shutil.copy(VOICE_DIR / name, self.code)
        (self.code / "numpy.py").write_text(FAKE_NUMPY)
        (self.code / "neutts.py").write_text(FAKE_NEUTTS)
        self.model = self.root / "neutts" / "model"
        self.model.mkdir(parents=True)
        self.info = local_voices._neutts_daemon_info_path()
        store.update_state({"keep_neutts_warm": True})
        self.addCleanup(local_voices.stop_neutts_daemon)

    def connect(self, **options):
        return local_voices.connect_neutts_daemon(sys.executable, self.code / "neutts_synth.py", self.model, **options)

    def read(self, text, clip=None):
        speech = engines.Speech()
        command = [sys.executable, str(self.code / "neutts_synth.py"), str(self.model), "amelia", "en"]
        done = engines._neutts_warm(speech, text, command, clip or Mock())
        return speech, done

    def until(self, check, seconds=8):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline and not check():
            time.sleep(0.02)
        self.assertTrue(check())

    def address(self):
        return json.loads(self.info.read_text())["addr"]

    def gone(self, address):
        """The helper that listened there has ended or is ending: nothing accepts connections."""
        try:
            kind = "tcp" if isinstance(address, int) else "unix"
            local_voices._open_daemon_socket({"kind": kind, "addr": address}).close()
            return False
        except OSError:
            return True

    def test_it_reads_and_is_reused_until_stopped(self):
        speech, done = self.read("Hello there. Bye.")
        self.assertTrue(done)
        self.assertEqual((speech.count, speech.sample_rate, speech.timings), (2, 1000, [[0.0, 0.01], [0.0]]))
        if os.name != "nt":
            self.assertEqual(self.info.stat().st_mode & 0o777, 0o600)
        first = self.address()
        self.read("Again.")
        self.assertEqual(self.address(), first)
        self.assertTrue(local_voices.stop_neutts_daemon())
        self.assertFalse(self.info.exists())
        self.until(lambda: self.gone(first))
        self.assertFalse(local_voices.stop_neutts_daemon())

    def test_a_short_read_does_not_wait_for_a_long_one(self):
        """The workspace intro is asked for while the helper is busy with the reply itself."""
        import threading
        self.connect()[0].close()
        long = threading.Thread(target=self.read, args=(" ".join(["Slow slow."] * 60),))
        long.start()
        time.sleep(0.2)
        started = time.monotonic()
        self.read("Intro.")
        took = time.monotonic() - started
        self.assertTrue(long.is_alive())
        self.assertLess(took, 1.5)
        long.join()

    def test_an_engine_error_does_not_end_the_helper(self):
        with self.assertRaisesRegex(RuntimeError, "incomplete"):
            self.read("Fine. This will crash. Never read.")
        address = self.address()
        self.assertEqual(self.read("Still here.")[0].count, 1)
        self.assertEqual(self.address(), address)

    def test_a_wrong_token_gets_nothing(self):
        sock, _ = self.connect()
        with sock:
            sock.sendall(b'{"token": "guess", "cmd": "synth", "speaker": "amelia", "lang": "en", "lines": ["Hi."]}\n')
            self.assertEqual(sock.recv(64), b"")

    def test_it_ends_when_idle_updated_or_no_longer_named(self):
        def touch_code():
            os.utime(self.code / "timing.py", ns=(1, 1))

        for end, idle in [(lambda: None, 0.3), (touch_code, 600), (lambda: self.info.unlink(), 600)]:
            self.connect(idle=idle)[0].close()
            address = self.address()
            end()
            self.until(lambda: not self.info.exists())  # first: connecting would count as activity
            self.until(lambda: self.gone(address))

    def test_a_crashed_helper_is_replaced_without_touching_other_processes(self):
        # After a crash the file stays, and its process id could be anyone's by now.
        self.info.write_text(json.dumps({"pid": os.getpid(), "kind": "unix", "addr": str(self.root / "keep.txt"), "token": "x",
                                         "model_dir": str(self.model)}))
        (self.root / "keep.txt").write_text("not a socket")
        with patch.object(os, "kill") as kill:
            self.connect()[0].close()
            kill.assert_not_called()
        self.assertTrue((self.root / "keep.txt").exists())

    def test_a_helper_that_cannot_start_is_reported_at_once(self):
        (self.model / "broken").touch()
        started = time.monotonic()
        with self.assertRaisesRegex(RuntimeError, "did not start"):
            self.connect()
        self.assertLess(time.monotonic() - started, 5)
        self.assertFalse(self.info.exists())

    def test_turned_off_meanwhile_means_no_helper(self):
        store.update_state({"keep_neutts_warm": False})
        with self.assertRaisesRegex(RuntimeError, "turned off"):
            self.connect()
        self.assertFalse(self.info.exists())

    def test_off_by_default_and_a_failure_falls_back_to_one_shot(self):
        command = ["py", "neutts_synth.py", "/m", "amelia", "en"]
        with patch.object(local_voices, "ensure_neutts", return_value=command), \
                patch.object(engines, "_neutts_warm", return_value=True) as warm, \
                patch.object(engines, "_framed", return_value=True) as framed:
            store.update_state({"keep_neutts_warm": False})
            self.assertTrue(engines._neutts(engines.Speech(), "Hello.", "neutts:amelia", Mock()))
            self.assertEqual((warm.call_count, framed.call_count), (0, 1))
            store.update_state({"keep_neutts_warm": True})
            self.assertTrue(engines._neutts(engines.Speech(), "Hello.", "neutts:amelia", Mock()))
            self.assertEqual((warm.call_count, framed.call_count), (1, 1))
            warm.side_effect = RuntimeError("socket closed")
            self.assertTrue(engines._neutts(engines.Speech(), "Hello.", "neutts:amelia", Mock()))
            self.assertEqual((warm.call_count, framed.call_count), (2, 2))

    def test_one_shot_keeps_engine_prints_out_of_the_audio(self):
        speech = engines.Speech()
        speech.engine = "neutts:amelia"
        command = [sys.executable, str(self.code / "neutts_synth.py"), str(self.model), "amelia", "en"]
        self.assertTrue(engines._framed(speech, "One two. Three.", command, Mock()))
        self.assertEqual((speech.count, speech.timings), (2, [[0.0, 0.01], [0.0]]))


if __name__ == "__main__":
    unittest.main()
