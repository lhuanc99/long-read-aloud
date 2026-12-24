import asyncio
import json
import sys
import tempfile
from pathlib import Path

import edge_tts


async def main() -> None:
    payload = json.load(sys.stdin)
    text = str(payload.get("input", "")).strip()
    voice = str(payload.get("voice", "zh-CN-XiaoxiaoNeural"))
    rate = max(-50, min(100, int(payload.get("rate", 0))))
    if not text:
        raise ValueError("没有可朗读的文字")

    allowed_voices = {
        "zh-CN-XiaoxiaoNeural", "zh-CN-YunxiNeural", "zh-CN-XiaoyiNeural",
        "zh-CN-YunjianNeural", "zh-CN-YunyangNeural", "en-US-AriaNeural",
        "en-US-JennyNeural", "en-US-GuyNeural",
    }
    if voice not in allowed_voices:
        voice = "zh-CN-XiaoxiaoNeural"

    with tempfile.TemporaryDirectory(prefix="edge-tts-") as temp_dir:
        output = Path(temp_dir) / "speech.mp3"
        communicate = edge_tts.Communicate(
            text, voice, rate=f"{rate:+d}%", volume="+0%", pitch="+0Hz"
        )
        await communicate.save(str(output))
        sys.stdout.buffer.write(output.read_bytes())


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except Exception as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
