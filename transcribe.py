import argparse
import sys


def main():
    parser = argparse.ArgumentParser(description="Local Whisper transcription (stdout: transcript text only).")
    parser.add_argument("audio_path", help="Path to an audio/video file (or pre-extracted audio).")
    parser.add_argument("--model", default="base", help="Whisper model name (default: base).")
    args = parser.parse_args()

    try:
        import whisper
    except Exception as e:
        print(f"Failed to import whisper: {e}", file=sys.stderr)
        sys.exit(1)

    try:
        model = whisper.load_model(args.model)
        result = model.transcribe(args.audio_path)
        text = (result.get("text") or "").strip()
        # Output only the transcript text (no JSON).
        print(text)
    except Exception as e:
        print(str(e), file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()

