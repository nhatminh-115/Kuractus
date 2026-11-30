"""Download and verify the pinned resources used to build the Windows installer."""

from pathlib import Path
import shutil
from urllib.request import urlopen

from app.memory.embeddings.base import EmbeddingUnavailableError
from app.memory.embeddings.local_provider import MODEL_FILES, MODEL_REVISION, verify_model_file


def main() -> None:
    root = Path(__file__).parent / "src-tauri" / "binaries" / "embedding"
    root.mkdir(parents=True, exist_ok=True)
    base = f"https://huggingface.co/Xenova/multilingual-e5-small/resolve/{MODEL_REVISION}"
    for name, (remote_path, size, sha256) in MODEL_FILES.items():
        destination = root / name
        try:
            verify_model_file(destination, size, sha256)
            continue
        except (OSError, EmbeddingUnavailableError):
            pass
        temporary = destination.with_suffix(destination.suffix + ".tmp")
        try:
            with urlopen(f"{base}/{remote_path}?download=true", timeout=90) as source, temporary.open("wb") as stream:
                remaining = size + 1
                while remaining and (chunk := source.read(min(1024 * 1024, remaining))):
                    stream.write(chunk)
                    remaining -= len(chunk)
            verify_model_file(temporary, size, sha256)
            temporary.replace(destination)
        finally:
            temporary.unlink(missing_ok=True)
    shutil.copyfile(Path(__file__).parent / "embedding-model-notice.txt", root / "NOTICE.txt")


if __name__ == "__main__":
    main()
