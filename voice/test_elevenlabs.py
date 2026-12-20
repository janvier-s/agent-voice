"""ElevenLabs contracts and playback with a local HTTP server and generated MP3."""
from contextlib import ExitStack
import http.server
import json
import os
import pathlib
import shutil
import subprocess
import tempfile
import threading
import time
import unittest
from unittest import mock

import elevenlabs
import engines
import player
import store

FAKE_KEY = "fixture-key"
VOICE = "elevenlabs:voceA"
TEXT = "Ciao a tutti. Questa è la seconda frase."


class ElevenLabsTests(unittest.TestCase):
    def setUp(self):
        context = ExitStack()
        self.addCleanup(context.close)
        self.requests = []
        self.replies = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def respond(handler):
                body = handler.rfile.read(int(handler.headers.get("Content-Length", 0)))
                self.requests.append((handler.command, handler.path, handler.headers.get("xi-api-key"), body))
                status, content, length = self.replies.pop(0)
                if callable(content):
                    content = content()
                if isinstance(content, (dict, list)):
                    content = json.dumps(content).encode()
                handler.send_response(status)
                handler.send_header("Content-Length", length if length is not None else len(content))
                if status == 302:
                    handler.send_header("Location", "/redirected")
                handler.end_headers()
                try:
                    handler.wfile.write(content)
                except (BrokenPipeError, ConnectionResetError):
                    pass

            do_GET = do_POST = respond

            def log_message(self, *_):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True).start()
        context.enter_context(mock.patch.object(elevenlabs, "BASE", f"http://127.0.0.1:{server.server_port}"))
        context.enter_context(mock.patch.dict(os.environ, {"ELEVENLABS_API_KEY": FAKE_KEY, "NO_PROXY": "127.0.0.1"}))
        self.clip = mock.Mock()
        self.clip.live.return_value = True
        self.clip.current.return_value = True
        directory = pathlib.Path(context.enter_context(tempfile.TemporaryDirectory()))
        context.enter_context(mock.patch.object(store, "HERE", directory))
        context.enter_context(mock.patch.object(store, "STATE_LOCK", directory / ".voice-state.lock"))
        context.enter_context(mock.patch.object(store, "load_state", return_value={"record_history": True}))
        context.enter_context(mock.patch.object(store, "log_event"))
        self.log_error = context.enter_context(mock.patch.object(store, "log_error"))

    def reply(self, body, status=200, length=None):
        self.replies.append((status, body, length))

    def test_models_include_only_tts_and_preserve_ids(self):
        self.reply([
            {"model_id": "eleven_v3", "name": " Eleven v3 ", "can_do_text_to_speech": True, "serves_pro_voices": False,
             "languages": [{"language_id": "it", "name": "Italian"}, {"language_id": "en", "name": "English"}, None]},
            {"model_id": "eleven_voice_changer", "can_do_text_to_speech": False},
            {"model_id": "invalid/model", "can_do_text_to_speech": True},
            {"model_id": "new-tts", "can_do_text_to_speech": True},
        ])
        self.assertEqual(elevenlabs.models(), [
            {"id": "eleven_v3", "label": "Eleven v3",
             "languages": [{"id": "it", "label": "Italian"}, {"id": "en", "label": "English"}]},
            {"id": "new-tts", "label": "new-tts"},
        ])
        self.assertEqual(self.requests, [("GET", "/v1/models", FAKE_KEY, b"")])

    def test_paginated_catalog_deduplicates_and_keeps_metadata(self):
        self.reply({"voices": [{
            "voice_id": "voceA", "name": "Voce", "category": "professional", "labels": {"language": "it"},
            "fine_tuning": {"state": {"eleven_v3": "fine_tuned", "eleven_flash_v2_5": "queued"}},
            "verified_languages": [{"language": "it", "model_id": "eleven_v3", "preview_url": "private"}, {"language": "en"}],
        }],
                    "has_more": True, "next_page_token": "a+/="})
        self.reply({"voices": [{"voice_id": "voceA", "name": "Voce"}, {"voice_id": "voceB", "name": "Voce"}],
                    "has_more": False})
        self.assertEqual(elevenlabs.voices(), [
            {"id": VOICE, "label": "Voce", "language": "it",
             "unreadyModels": ["eleven_flash_v2_5"], "verifiedLanguages": [{"language": "it", "model": "eleven_v3"}]},
            {"id": "elevenlabs:voceB", "label": "Voce"}
        ])
        self.assertEqual(self.requests, [
            ("GET", "/v2/voices?page_size=100", FAKE_KEY, b""),
            ("GET", "/v2/voices?page_size=100&next_page_token=a%2B%2F%3D", FAKE_KEY, b""),
        ])

    def test_empty_and_invalid_pagination(self):
        self.reply({"voices": [], "has_more": False})
        self.assertEqual(elevenlabs.voices(), [])
        for tokens in ((None,), ("same", "same")):
            with self.subTest(tokens=tokens):
                for token in tokens:
                    self.reply({"voices": [], "has_more": True, "next_page_token": token})
                with self.assertRaisesRegex(elevenlabs.Error, "invalid catalog page"):
                    elevenlabs.voices()

    def test_actionable_errors_without_remote_detail_or_automatic_retries(self):
        cases = ((401, "bad_key", "invalid_key"), (401, "missing_permissions", "permission"),
                 (403, "unknown", "permission"), (404, "unknown", "voice"),
                 (429, "quota_exceeded", "quota"), (429, "too_many_requests", "rate_limit"),
                 (503, "internal_error", "service"), (302, "redirect", "request"))
        for status, detail, code in cases:
            with self.subTest(code=code):
                self.reply({"detail": {"status": detail, "message": FAKE_KEY}}, status)
                with self.assertRaises(elevenlabs.Error) as caught:
                    elevenlabs.synthesize("voceA", "Un testo.")
                self.assertEqual(caught.exception.code, code)
                self.assertNotIn(FAKE_KEY, str(caught.exception))
        self.assertEqual(len(self.requests), len(cases))
        for method, path, key, body in self.requests:
            self.assertEqual((method, path, key), ("POST", "/v1/text-to-speech/voceA?output_format=mp3_44100_128", FAKE_KEY))
            self.assertEqual(json.loads(body), {"text": "Un testo.", "model_id": elevenlabs.MODEL,
                                                "voice_settings": {"speed": 1.0}})

    def test_missing_credential_does_not_send_request(self):
        with mock.patch.dict(os.environ, {"ELEVENLABS_API_KEY": ""}):
            self.assertFalse(engines.available(VOICE))
            with self.assertRaisesRegex(elevenlabs.Error, "ELEVENLABS_API_KEY"):
                elevenlabs.voices()
        self.assertEqual(self.requests, [])

    def test_network_timeout_and_truncated_body(self):
        def slow_response():
            time.sleep(0.1)
            return b"mp3"

        self.reply(slow_response)
        with mock.patch.object(elevenlabs, "TIMEOUT", 0.02), self.assertRaises(elevenlabs.Error) as caught:
            elevenlabs.synthesize("voceA", "Ciao.")
        self.assertEqual(caught.exception.code, "timeout")
        self.reply(b"short", length=20)
        with self.assertRaises(elevenlabs.Error) as caught:
            elevenlabs.synthesize("voceA", "Ciao.")
        self.assertEqual(caught.exception.code, "incomplete")

    def test_chunks_use_word_boundaries_and_split_a_long_word(self):
        with mock.patch.object(elevenlabs, "MAX_CHARS", 8):
            self.assertEqual(list(elevenlabs.chunks("Uno due tre. Altro")), ["Uno due", "tre.", "Altro"])
            self.assertEqual(list(elevenlabs.chunks("abcdefghij.")), ["abcdefgh", "ij."])
        self.assertEqual([len(part) for part in elevenlabs.chunks("a" * 5_001, "eleven_v3")], [5_000, 1])

    def speech(self, text=TEXT, voice=VOICE, rate="+0%", fallback=""):
        speech = engines.Speech()
        engines._produce(speech, text, voice, rate, self.clip, "ffmpeg", fallback)
        return speech

    @unittest.skipUnless(shutil.which("ffmpeg"), "FFmpeg needed for the MP3 fixture")
    def test_audio_order_duration_speed_and_cache(self):
        def tone(seconds):
            return subprocess.check_output([
                "ffmpeg", "-v", "error", "-f", "lavfi", "-i", f"sine=frequency=440:duration={seconds}",
                "-f", "mp3", "-b:a", "128k", "pipe:1"
            ])

        first, second = tone(0.30), tone(0.60)
        self.reply(first)
        self.reply(second)
        speech = self.speech(rate="+50%")
        self.assertEqual(speech.lines, ["Ciao a tutti.", "Questa è la seconda frase."])
        self.assertEqual((speech.expected, speech.count, speech.sample_rate), (2, 2, 24_000))
        self.assertEqual(speech.timings, [None, None])
        pcm = [speech.get(0), speech.get(0)]
        self.assertIsNone(speech.get(0))
        for clip, length in zip(pcm, (0.30, 0.60)):
            self.assertAlmostEqual(len(clip) / 48_000, length, delta=0.07)
            tempo, volume = player._tempo_and_volume({"rate": "+50%"}, "+0%")
            rendered = player._render("ffmpeg", clip, speech.sample_rate, tempo, volume)
            self.assertAlmostEqual(len(rendered) / len(clip), 2 / 3, delta=0.12)
        self.assertEqual([json.loads(r[3])["text"] for r in self.requests], speech.lines)
        replay = self.speech(rate="+50%")
        self.assertEqual([replay.get(0), replay.get(0)], pcm)
        self.assertEqual(len(self.requests), 2)
        for override in ({"voice": "elevenlabs:other", "rate": "+50%"}, {"rate": "+0%"}):
            self.reply(first)
            self.assertEqual(self.speech(text=speech.lines[0], **override).count, 1)
        with mock.patch.object(store, "load_state", return_value={"record_history": True, "elevenlabs_model": "eleven_v3"}):
            self.reply(first)
            self.assertEqual(self.speech(text=speech.lines[0], rate="+50%").count, 1)
        self.assertEqual(len(self.requests), 5)
        self.assertEqual(json.loads(self.requests[-1][3]), {"text": speech.lines[0], "model_id": "eleven_v3"})

    def test_stop_during_request_discards_result_and_sends_no_second_request(self):
        requested, release = threading.Event(), threading.Event()

        def audio():
            requested.set()
            release.wait(2)
            return b"late audio"

        self.reply(audio)
        speech = engines.start(TEXT, VOICE, "+0%", self.clip, "ffmpeg")
        try:
            self.assertTrue(requested.wait(2))
            self.clip.live.return_value = self.clip.current.return_value = False
        finally:
            release.set()
        self.assertIsNone(speech.get(2))
        self.assertEqual(speech.count, 0)
        self.assertEqual(len(self.requests), 1)
        self.assertFalse(list(engines._cache_dir().glob("*.pcm")))

    @unittest.skipUnless(shutil.which("ffmpeg"), "FFmpeg needed to reject malformed MP3")
    def test_invalid_audio_never_falls_back_to_edge_or_populates_cache(self):
        self.reply(b"not an mp3")
        with mock.patch.object(engines, "_edge") as edge:
            speech = self.speech(fallback="en-US-AvaNeural")
        edge.assert_not_called()
        self.assertIsNone(speech.get(0))
        self.assertEqual(store.read_status("setup")["message"], "ElevenLabs returned invalid audio. Try again.")
        self.assertFalse(list(engines._cache_dir().glob("*.pcm")))

    def test_existing_edge_failure_does_not_submit_to_elevenlabs_as_workspace_fallback(self):
        with mock.patch.object(engines, "_edge", side_effect=RuntimeError("offline")):
            speech = self.speech(voice="en-US-AvaNeural", fallback=VOICE)
        self.assertEqual(speech.count, 0)
        self.assertEqual(self.requests, [])

    def test_partial_read_ends_without_retry_or_fallback(self):
        self.reply(b"first")
        self.reply({"detail": {"status": "quota_exceeded"}}, 429)
        with mock.patch.object(engines, "_decode_elevenlabs", return_value=b"\0\0"), \
                mock.patch.object(engines, "_edge") as edge:
            speech = self.speech(fallback="en-US-AvaNeural")
        edge.assert_not_called()
        self.assertEqual(speech.get(0), b"\0\0")
        self.assertIsNone(speech.get(0))
        self.assertEqual(len(self.requests), 2)
        self.assertEqual(len(list(engines._cache_dir().glob("*.pcm"))), 1)
        self.assertIn("credits", store.read_status("setup")["message"])

    def test_private_read_does_not_persist_audio(self):
        store.load_state.return_value = {"record_history": False}
        self.reply(b"fixture")
        with mock.patch.object(engines, "_decode_elevenlabs", return_value=b"\0\0"):
            self.assertEqual(self.speech(text="Ciao.").count, 1)
        self.assertFalse(list(engines._cache_dir().glob("*.pcm")))
