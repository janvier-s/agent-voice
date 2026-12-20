"""ElevenLabs REST requests. Never propagate response bodies or request exceptions."""
import http.client
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request

PREFIX = "elevenlabs:"
BASE = "https://api.elevenlabs.io"
MODEL = "eleven_multilingual_v2"
FORMAT = "mp3_44100_128"
MAX_CHARS = 10_000
TIMEOUT = 15
MAX_RESPONSE = 32 * 1024 * 1024


class Error(RuntimeError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def key():
    return os.environ.get("ELEVENLABS_API_KEY", "").strip()


def valid_id(value):
    return isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value) is not None


def require_key():
    if not key():
        raise Error("missing_key", "Set ELEVENLABS_API_KEY in the Python launcher environment. See the ElevenLabs setup instructions.")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _http_error(error, path, synthesis):
    detail = {}
    try:
        detail = json.loads(error.read(4096)).get("detail", {})
    except (ValueError, AttributeError, OSError, http.client.HTTPException):
        pass
    status = detail.get("status", detail.get("code")) if isinstance(detail, dict) else None
    if status in ("quota_exceeded", "insufficient_credits", "character_limit_exceeded"):
        return Error("quota", "ElevenLabs credits are exhausted. Check your account quota.")
    if synthesis and status in ("model_not_found", "unsupported_model", "model_access_denied", "invalid_model_id"):
        return Error("model", "This ElevenLabs model is unavailable. Choose another TTS model in Settings.")
    if synthesis and (error.code == 404 or status in ("voice_not_found", "voice_access_denied")):
        return Error("voice", "This ElevenLabs voice is unavailable. Select another voice.")
    if status in ("missing_permissions", "insufficient_permissions") or error.code == 403:
        if path == "/v1/models":
            return Error("permission", "Could not load models with this ElevenLabs API key.")
        permission = "Text to Speech" if synthesis else "Voices read"
        return Error("permission", f"Give the ElevenLabs API key {permission} permission and retry.")
    if error.code == 401:
        return Error("invalid_key", "ElevenLabs rejected the API key. Check ELEVENLABS_API_KEY and restart.")
    if error.code == 429:
        return Error("rate_limit", "ElevenLabs is limiting requests. Wait and try again.")
    if error.code >= 500:
        return Error("service", "ElevenLabs is temporarily unavailable. Try again later.")
    return Error("request", "ElevenLabs rejected the request. Check the selected voice and account.")


def _request(path, payload=None):
    require_key()
    headers = {"xi-api-key": key(), "Accept": "application/json" if payload is None else "audio/mpeg"}
    body = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(BASE + path, data=body, headers=headers)
    opener = urllib.request.build_opener(_NoRedirect())
    try:
        with opener.open(request, timeout=TIMEOUT) as response:
            data = response.read(MAX_RESPONSE + 1)
            length = response.headers.get("Content-Length")
            if len(data) > MAX_RESPONSE or (length is not None and length != str(len(data))):
                raise Error("incomplete", "ElevenLabs returned an incomplete or oversized response.")
            return data
    except urllib.error.HTTPError as error:
        with error:
            raise _http_error(error, path, payload is not None) from None
    except (TimeoutError, urllib.error.URLError) as error:
        if isinstance(error, TimeoutError) or isinstance(getattr(error, "reason", None), TimeoutError):
            raise Error("timeout", "ElevenLabs timed out. Check your connection before retrying.") from None
        raise Error("network", "Could not reach ElevenLabs. Check your connection.") from None
    except (OSError, http.client.HTTPException):
        raise Error("incomplete", "The connection to ElevenLabs ended before the response was complete.") from None
    except ValueError:
        raise Error("invalid_key", "ELEVENLABS_API_KEY contains an invalid header value. Check the key and restart.") from None


def voices():
    found = {}
    tokens = set()
    token = ""
    while True:
        params = {"page_size": 100}
        if token:
            params["next_page_token"] = token
        try:
            page = json.loads(_request("/v2/voices?" + urllib.parse.urlencode(params)))
            rows = page["voices"]
            if not isinstance(rows, list) or type(page["has_more"]) is not bool:
                raise ValueError
        except (ValueError, KeyError, TypeError):
            raise Error("catalog", "ElevenLabs returned an invalid voice catalog.") from None
        for row in rows:
            if not isinstance(row, dict):
                continue
            voice, name = row.get("voice_id"), row.get("name")
            if valid_id(voice) and isinstance(name, str) and name.strip():
                found.setdefault(voice, _voice_metadata(row, voice, name))
        if not page["has_more"]:
            return list(found.values())
        token = page.get("next_page_token")
        if not isinstance(token, str) or not token or token in tokens:
            raise Error("catalog", "ElevenLabs returned an invalid catalog page. Select Refresh settings to retry.")
        tokens.add(token)


def _voice_metadata(row, voice, name):
    metadata = {"id": PREFIX + voice, "label": name.strip()}
    labels = row.get("labels")
    if isinstance(labels, dict) and isinstance(labels.get("language"), str):
        metadata["language"] = labels["language"]
    verified = row.get("verified_languages")
    if isinstance(verified, list):
        metadata["verifiedLanguages"] = [
            {"language": item["language"], "model": item["model_id"]}
            for item in verified if isinstance(item, dict)
            and isinstance(item.get("language"), str) and valid_id(item.get("model_id"))
        ]
    if row.get("category") == "professional":
        fine_tuning = row.get("fine_tuning")
        states = fine_tuning.get("state") if isinstance(fine_tuning, dict) else None
        if isinstance(states, dict):
            metadata["unreadyModels"] = [
                model for model, state in states.items() if valid_id(model)
                and state in ("draft", "not_verified", "not_started", "queued", "fine_tuning", "failed", "delayed")
            ]
    return metadata


def models():
    try:
        rows = json.loads(_request("/v1/models"))
        if not isinstance(rows, list):
            raise ValueError
    except ValueError:
        raise Error("catalog", "ElevenLabs returned an invalid model catalog.") from None
    found = {}
    for row in rows:
        if not isinstance(row, dict) or row.get("can_do_text_to_speech") is not True:
            continue
        model_id, name = row.get("model_id"), row.get("name")
        if valid_id(model_id):
            model = {"id": model_id, "label": name.strip() if isinstance(name, str) and name.strip() else model_id}
            languages = row.get("languages")
            if isinstance(languages, list):
                model["languages"] = [
                    {"id": language["language_id"], "label": language["name"]}
                    for language in languages if isinstance(language, dict)
                    and isinstance(language.get("language_id"), str) and isinstance(language.get("name"), str)
                ]
            found[model_id] = model
    return list(found.values())


def synthesize(voice_id, text, model=None):
    if not valid_id(voice_id):
        raise Error("voice", "Select a valid ElevenLabs voice.")
    path = "/v1/text-to-speech/" + urllib.parse.quote(voice_id, safe="")
    model = model if valid_id(model) else MODEL
    payload = {
        "text": text,
        "model_id": model,
    }
    if model not in ("eleven_v3", "eleven_v4"):
        # Keep the account's other voice settings and let the player apply its own speed.
        payload["voice_settings"] = {"speed": 1.0}
    return _request(path + "?" + urllib.parse.urlencode({"output_format": FORMAT}), payload)


def chunks(line, model=None):
    """Split overlong sentences into requests, preserving the original transcript row."""
    limit = min(MAX_CHARS, 5_000) if model and model not in (MODEL, "eleven_flash_v2_5", "eleven_flash_v2") else MAX_CHARS
    while len(line) > limit:
        end = next((i for i in range(limit, 0, -1) if line[i].isspace()), limit)
        yield line[:end]
        line = line[end:].lstrip()
    if line:
        yield line
