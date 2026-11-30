from __future__ import annotations

import hashlib
import os
import subprocess
import tempfile
from abc import ABC, abstractmethod
from pathlib import Path
from typing import Literal

VoiceOption = Literal["female", "male"]
BassLevel = Literal["off", "low", "medium", "high"]

PREVIEW_TEXT: dict[VoiceOption, str] = {
    "female": (
        "Welcome to ListenBook. Your documents are narrated with clear diction, "
        "warm studio bass, and effortless lock-screen playback."
    ),
    "male": (
        "Welcome to ListenBook. Sit back and listen to any document with resonant "
        "warmth, balanced dynamics, and instant resume."
    ),
}

# FFmpeg audio mastering chains: warm low-shelf bass (100-200 Hz), gentle compression, -16 LUFS
BASS_FILTER_CHAINS: dict[BassLevel, str] = {
    "off": (
        "highpass=f=70,"
        "acompressor=threshold=-20dB:ratio=2.2:attack=12:release=140:makeup=1.5,"
        "loudnorm=I=-16:TP=-1.5:LRA=11"
    ),
    "low": (
        "highpass=f=65,"
        "bass=g=2.0:f=150:w=0.6,"
        "acompressor=threshold=-20dB:ratio=2.2:attack=12:release=140:makeup=1.5,"
        "loudnorm=I=-16:TP=-1.5:LRA=11"
    ),
    "medium": (
        "highpass=f=60,"
        "bass=g=4.0:f=150:w=0.6,"
        "acompressor=threshold=-20dB:ratio=2.2:attack=12:release=140:makeup=1.5,"
        "loudnorm=I=-16:TP=-1.5:LRA=11"
    ),
    "high": (
        "highpass=f=55,"
        "bass=g=6.5:f=150:w=0.6,"
        "acompressor=threshold=-20dB:ratio=2.2:attack=12:release=140:makeup=1.5,"
        "loudnorm=I=-16:TP=-1.5:LRA=11"
    ),
}


class TTSEngine(ABC):
    """Swappable TTS engine interface (Kokoro, Piper, Google, Azure)."""

    name: str

    @abstractmethod
    def synthesize_wav(self, text: str, voice: VoiceOption) -> bytes:
        """Synthesize text at 1x speed and return raw WAV bytes."""


class KokoroTTSEngine(TTSEngine):
    """Kokoro-82M neural TTS engine adapter."""

    name = "kokoro"

    def __init__(self) -> None:
        self.voice_map: dict[VoiceOption, str] = {
            "female": os.environ.get("KOKORO_VOICE_FEMALE", "af_heart"),
            "male": os.environ.get("KOKORO_VOICE_MALE", "am_adam"),
        }

    def synthesize_wav(self, text: str, voice: VoiceOption) -> bytes:
        try:
            import io
            import soundfile as sf  # type: ignore
            from kokoro import KPipeline  # type: ignore
        except ImportError as exc:
            raise RuntimeError(
                "Kokoro TTS dependencies (kokoro, soundfile) are not installed."
            ) from exc

        pipeline = KPipeline(lang_code="a")
        selected = self.voice_map[voice]
        chunks = [audio for _gs, _ps, audio in pipeline(text, voice=selected, speed=1.0)]
        if not chunks:
            raise RuntimeError("Kokoro produced empty audio.")

        import numpy as np  # type: ignore

        combined = np.concatenate(chunks)
        buf = io.BytesIO()
        sf.write(buf, combined, 24000, format="WAV")
        return buf.getvalue()


class PiperTTSEngine(TTSEngine):
    """Piper local ONNX TTS engine adapter."""

    name = "piper"

    def __init__(self) -> None:
        self.model_map: dict[VoiceOption, str] = {
            "female": os.environ.get(
                "PIPER_MODEL_FEMALE", "/models/en_US-amy-medium.onnx"
            ),
            "male": os.environ.get(
                "PIPER_MODEL_MALE", "/models/en_US-ryan-medium.onnx"
            ),
        }

    def synthesize_wav(self, text: str, voice: VoiceOption) -> bytes:
        model_path = self.model_map[voice]
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
            out_path = tmp.name
        try:
            proc = subprocess.run(
                ["piper", "--model", model_path, "--output_file", out_path],
                input=text.encode("utf-8"),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                check=False,
                timeout=45,
            )
            if proc.returncode != 0:
                raise RuntimeError(
                    f"Piper TTS failed: {proc.stderr.decode('utf-8', errors='ignore')}"
                )
            return Path(out_path).read_bytes()
        finally:
            Path(out_path).unlink(missing_ok=True)


def build_tts_engine() -> TTSEngine:
    engine_name = os.environ.get("LISTENBOOK_TTS_ENGINE", "kokoro").strip().lower()
    if engine_name == "piper":
        return PiperTTSEngine()
    return KokoroTTSEngine()


def master_audio_with_ffmpeg(wav_bytes: bytes, bass: BassLevel) -> bytes:
    """
    Master raw 1x WAV audio via ffmpeg into a seekable MP3 with Xing headers:
    - Low-shelf warm bass boost (~+4 dB at 150 Hz for medium)
    - Gentle compression
    - EBU R128 loudness normalization (-16 LUFS)
    - MP3 128 kbps output for universal Android Chrome + iOS Safari lock-screen support
    """
    filter_chain = f"apad=pad_dur=0.1,{BASS_FILTER_CHAINS[bass]}"
    with tempfile.NamedTemporaryFile(suffix=".mp3", delete=False) as tmp:
        out_path = Path(tmp.name)
    try:
        proc = subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "wav",
                "-i",
                "pipe:0",
                "-af",
                filter_chain,
                "-ar",
                "44100",
                "-ac",
                "1",
                "-c:a",
                "libmp3lame",
                "-b:a",
                "128k",
                "-write_xing",
                "1",
                "-id3v2_version",
                "3",
                str(out_path),
            ],
            input=wav_bytes,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
            timeout=45,
        )
        if proc.returncode != 0 or not out_path.exists() or out_path.stat().st_size < 256:
            raise RuntimeError(
                f"ffmpeg mastering failed: {proc.stderr.decode('utf-8', errors='ignore')}"
            )
        return out_path.read_bytes()
    finally:
        out_path.unlink(missing_ok=True)


class CachedTTSService:
    """Caches mastered MP3 chunks by SHA-256 hash of (engine + text + voice + bass)."""

    def __init__(self, cache_dir: Path, engine: TTSEngine | None = None) -> None:
        self.cache_dir = cache_dir.resolve()
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self.engine = engine or build_tts_engine()

    def cache_key(self, text: str, voice: VoiceOption, bass: BassLevel) -> str:
        payload = f"{self.engine.name}|{voice}|{bass}|{text}".encode("utf-8")
        return hashlib.sha256(payload).hexdigest()

    def get_or_generate_mp3(
        self, text: str, voice: VoiceOption, bass: BassLevel
    ) -> Path:
        digest = self.cache_key(text, voice, bass)
        target = (self.cache_dir / f"{digest}.mp3").resolve()
        if not str(target).startswith(str(self.cache_dir) + os.sep):
            raise ValueError("Invalid cache target path.")

        if target.exists() and target.stat().st_size > 0:
            return target

        wav_bytes = self.engine.synthesize_wav(text, voice)
        mp3_bytes = master_audio_with_ffmpeg(wav_bytes, bass)

        tmp_path = target.with_suffix(".mp3.tmp")
        tmp_path.write_bytes(mp3_bytes)
        tmp_path.replace(target)
        return target
