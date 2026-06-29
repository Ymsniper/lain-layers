#!/usr/bin/env python3
"""
Lain Layers — local journal with title-card speech synthesis.

Run:
    python3 server.py

Then open:
    http://localhost:8765

Speech requires espeak-ng:
    Arch / CachyOS:   sudo pacman -S espeak-ng
    Debian / Ubuntu:  sudo apt install espeak-ng

Entries are stored locally in entries.json. Nothing leaves your machine.
"""
import json
import os
import re
import subprocess
import time
import urllib.parse
import io
import wave
import array
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
DATA_FILE = os.path.join(ROOT, "entries.json")
PORT = 8765

# Overlapping reverb layers — measured from autocorrelation of the source audio.
# Summed together (not one flat tap set) to produce a denser, more realistic wash.
REVERB_TIGHT = [  # short early reflections
    (0.029, 0.30),
    (0.042, 0.22),
    (0.067, 0.34),
    (0.095, 0.18),
]
REVERB_WASH = [  # diffuse wash — 13 taps (120ms–850ms), dense overlapping decay
    (0.120, 0.20),
    (0.150, 0.17),
    (0.186, 0.22),
    (0.215, 0.16),
    (0.250, 0.19),
    (0.290, 0.14),
    (0.340, 0.15),
    (0.400, 0.11),
    (0.470, 0.10),
    (0.550, 0.08),
    (0.640, 0.065),
    (0.740, 0.05),
    (0.850, 0.035),
]

# Discrete slap-back echo: 323ms delay measured via envelope cross-correlation
# of the loudest voice burst against the audio immediately following it.
ECHO_DELAY_S = 0.323
ECHO_GAIN = 0.45


def synth_effect(wav_bytes, taps, dry_lo, dry_hi, wet_lo, wet_hi, tail_s):
    """Apply reverb/echo DSP to a 16-bit PCM WAV. Pure stdlib (wave + array).

    taps: list of (delay_seconds, gain) — all reflections and echoes combined,
    pre-scaled by the caller.

    dry_lo/dry_hi and wet_lo/wet_hi are linearly interpolated across the clip
    duration (0 = start, 1 = end). This produces the arc from distorted/quiet
    at the start to clearer/louder by the end, evaluated per-sample.

    tail_s: extra silence at the end so reverb tails and animations have room
    to ring out rather than being cut off abruptly.

    Always rebuilds the WAV header from actually-decoded samples. espeak-ng
    sometimes writes a bogus placeholder frame count when streaming to stdout
    (a non-seekable pipe) — observed as 1073739776 frames on a real ~38000-frame
    clip. Python's wave.readframes() truncates gracefully to actual available
    bytes, so this doesn't hang, but the header count must be corrected before
    returning.

    Returns (wav_bytes, duration_seconds).
    """
    taps = [(d, g) for d, g in taps if g > 0]
    buf = io.BytesIO(wav_bytes)
    try:
        with wave.open(buf, "rb") as w:
            n_channels = w.getnchannels()
            sampwidth = w.getsampwidth()
            framerate = w.getframerate()
            raw = w.readframes(w.getnframes())
    except Exception:
        return wav_bytes, 0.0
    if sampwidth != 2:
        return wav_bytes, len(raw) / 2 / max(n_channels, 1) / float(framerate or 1)

    samples = array.array("h")
    samples.frombytes(raw[: len(raw) - (len(raw) % 2)])  # guard odd trailing byte
    n = len(samples)
    if n == 0:
        return wav_bytes, 0.0

    max_delay = max((int(d * framerate) * n_channels for d, g in taps), default=0)
    tail_samples = int(max(0.0, tail_s) * framerate) * n_channels
    pad = max(max_delay, tail_samples) + n_channels
    padded_n = n + pad
    out = [0.0] * padded_n

    for i in range(n):
        frac = i / n
        out[i] += samples[i] * (dry_lo + (dry_hi - dry_lo) * frac)

    if taps:
        for i in range(n):
            frac = i / n
            wet_env = wet_lo + (wet_hi - wet_lo) * frac
            if wet_env <= 0:
                continue
            s = samples[i] * wet_env
            for delay_s, gain in taps:
                d = int(delay_s * framerate) * n_channels
                if d <= 0:
                    continue
                out[i + d] += s * gain

    peak = max(1.0, max(abs(v) for v in out))
    scale = (32000.0 / peak) if peak > 32000 else 1.0
    result = array.array("h", (max(-32768, min(32767, int(v * scale))) for v in out))

    out_buf = io.BytesIO()
    with wave.open(out_buf, "wb") as w2:
        w2.setnchannels(n_channels)
        w2.setsampwidth(sampwidth)
        w2.setframerate(framerate)
        w2.writeframes(result.tobytes())
    duration = len(result) / n_channels / float(framerate)
    return out_buf.getvalue(), duration


def load_entries():
    if not os.path.exists(DATA_FILE):
        return []
    try:
        with open(DATA_FILE, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return []


def save_entries(entries):
    with open(DATA_FILE, "w", encoding="utf-8") as f:
        json.dump(entries, f, indent=2, ensure_ascii=False)


CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css",
    ".js": "application/javascript",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
}


class Handler(BaseHTTPRequestHandler):
    def _send_json(self, obj, status=200):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _send_file(self, rel_path):
        path = os.path.join(ROOT, rel_path.lstrip("/"))
        ext = os.path.splitext(path)[1]
        ctype = CONTENT_TYPES.get(ext, "application/octet-stream")
        try:
            with open(path, "rb") as f:
                body = f.read()
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except FileNotFoundError:
            self.send_response(404)
            self.end_headers()

    def _read_json_body(self):
        length = int(self.headers.get("Content-Length", 0))
        raw = self.rfile.read(length) if length else b"{}"
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception:
            return {}

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path in ("/", "/index.html"):
            self._send_file("index.html")
        elif path in ("/style.css", "/app.js"):
            self._send_file(path)
        elif path.startswith("/assets/"):
            self._send_file(path)
        elif path == "/api/entries":
            self._send_json(load_entries())
        elif path == "/api/voices":
            try:
                result = subprocess.run(
                    ["espeak-ng", "--voices=variant"], capture_output=True, timeout=5
                )
                lines = result.stdout.decode("utf-8", "ignore").splitlines()[1:]
                variants = []
                for line in lines:
                    parts = line.split()
                    if len(parts) >= 5:
                        variants.append(parts[4].replace("!v/", ""))
                self._send_json({"variants": variants})
            except FileNotFoundError:
                self._send_json({"variants": [], "error": "espeak-ng not found"}, status=500)
        elif path == "/api/speak":
            qs = urllib.parse.parse_qs(parsed.query)
            text = qs.get("text", [""])[0][:300]
            variant = qs.get("variant", ["whisper"])[0]
            variant = re.sub(r"[^a-zA-Z_]", "", variant) or "whisper"
            rate = qs.get("rate", ["130"])[0]
            pitch = qs.get("pitch", ["50"])[0]
            amp = qs.get("amp", ["100"])[0]
            try:
                rate = str(max(80, min(260, int(rate))))
            except ValueError:
                rate = "130"
            try:
                pitch = str(max(0, min(99, int(pitch))))
            except ValueError:
                pitch = "50"
            try:
                amp = str(max(0, min(200, int(amp))))
            except ValueError:
                amp = "100"

            def f_param(name, default):
                try:
                    return float(qs.get(name, [str(default)])[0])
                except ValueError:
                    return default

            wet = max(0.0, min(2.0, f_param("reverb", 0.8)))
            echo_amt = max(0.0, min(1.5, f_param("echo", ECHO_GAIN)))
            echo_delay_s = max(0.05, min(0.7, f_param("echo_delay", ECHO_DELAY_S * 1000) / 1000.0))
            dry_lo = max(0.0, min(3.0, f_param("dry_lo", 1.0)))
            dry_hi = max(0.0, min(3.0, f_param("dry_hi", 1.0)))
            wet_lo = max(0.0, min(3.0, f_param("wet_lo", 1.0)))
            wet_hi = max(0.0, min(3.0, f_param("wet_hi", 1.0)))
            tail_s = max(0.0, min(2.0, f_param("tail", 0.0)))

            try:
                result = subprocess.run(
                    [
                        "espeak-ng",
                        "-v", f"en+{variant}",
                        "-s", rate,
                        "-p", pitch,
                        "-a", amp,
                        "--stdout",
                        text,
                    ],
                    capture_output=True,
                    timeout=10,
                )
                if result.returncode != 0 or not result.stdout:
                    raise RuntimeError(
                        result.stderr.decode("utf-8", "ignore") or "espeak-ng produced no audio"
                    )
                taps = (
                    [(d, g * wet) for d, g in REVERB_TIGHT]
                    + [(d, g * wet) for d, g in REVERB_WASH]
                    + [(echo_delay_s, echo_amt)]
                )
                audio, duration = synth_effect(
                    result.stdout, taps, dry_lo, dry_hi, wet_lo, wet_hi, tail_s
                )
                self.send_response(200)
                self.send_header("Content-Type", "audio/wav")
                self.send_header("Content-Length", str(len(audio)))
                self.send_header("X-Audio-Duration", f"{duration:.4f}")
                self.send_header("Access-Control-Expose-Headers", "X-Audio-Duration")
                self.end_headers()
                self.wfile.write(audio)
            except FileNotFoundError:
                self._send_json(
                    {"error": "espeak-ng not found — install it for your distro, see README"},
                    status=500,
                )
            except Exception as e:
                self._send_json({"error": str(e)}, status=500)
        else:
            self.send_response(404)
            self.end_headers()

    def do_POST(self):
        if self.path == "/api/entries":
            data = self._read_json_body()
            title = (data.get("title") or "").strip() or "Untitled"
            body = data.get("body") or ""
            entries = load_entries()
            number = len(entries) + 1
            entry = {
                "id": str(int(time.time() * 1000)),
                "number": number,
                "title": title,
                "body": body,
                "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S"),
            }
            entries.append(entry)
            save_entries(entries)
            self._send_json(entry, status=201)
        else:
            self.send_response(404)
            self.end_headers()

    def do_PUT(self):
        m = re.match(r"^/api/entries/([^/]+)$", self.path)
        if m:
            entry_id = m.group(1)
            data = self._read_json_body()
            entries = load_entries()
            for e in entries:
                if e["id"] == entry_id:
                    if "title" in data:
                        e["title"] = data["title"]
                    if "body" in data:
                        e["body"] = data["body"]
                    save_entries(entries)
                    self._send_json(e)
                    return
            self._send_json({"error": "not found"}, status=404)
        else:
            self.send_response(404)
            self.end_headers()

    def do_DELETE(self):
        m = re.match(r"^/api/entries/([^/]+)$", self.path)
        if m:
            entry_id = m.group(1)
            entries = load_entries()
            entries = [e for e in entries if e["id"] != entry_id]
            save_entries(entries)
            self._send_json({"deleted": entry_id})
        else:
            self.send_response(404)
            self.end_headers()

    def log_message(self, format, *args):
        pass  # suppress request logging


if __name__ == "__main__":
    print(f"Lain Layers running at http://localhost:{PORT}")
    print("No sound? Install espeak-ng — see README for your distro's command.")
    ThreadingHTTPServer(("localhost", PORT), Handler).serve_forever()
