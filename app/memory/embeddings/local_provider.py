"""Offline multilingual E5 inference for the installed Windows sidecar."""

import asyncio
import hashlib
from pathlib import Path
from threading import Lock
from typing import Any

from app.memory.embeddings.base import EmbeddingProvider, EmbeddingRequest, EmbeddingResult, EmbeddingUnavailableError

MODEL_REVISION = "761b726dd34fb83930e26aab4e9ac3899aa1fa78"
MODEL_IDENTITY = "multilingual-e5-small:int8:761b726dd34fb839:pool1"
MODEL_DIMENSION = 384
MODEL_FILES = {
    "model_quantized.onnx": (
        "onnx/model_quantized.onnx", 118_308_185,
        "f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193",
    ),
    "tokenizer.json": (
        "tokenizer.json", 17_082_730,
        "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39",
    ),
}


def verify_model_file(path: Path, size: int, sha256: str) -> None:
    if path.stat().st_size != size:
        raise EmbeddingUnavailableError("A local embedding model file has an unexpected size.")
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != sha256:
            raise EmbeddingUnavailableError("A local embedding model file failed verification.")


class LocalEmbeddingProvider(EmbeddingProvider):
    name = "local"
    model_name = MODEL_IDENTITY
    dimension = MODEL_DIMENSION
    privacy_status = "local"

    def __init__(self, directory: Path | None) -> None:
        self.directory = directory
        self._load_lock = Lock()
        self._runner: tuple[Any, Any] | None = None

    def _load(self) -> tuple[Any, Any]:
        with self._load_lock:
            if self._runner is None:
                if self.directory is None:
                    raise EmbeddingUnavailableError("The local embedding model directory is not configured.")
                import onnxruntime
                from tokenizers import Tokenizer

                for name, (_, size, sha256) in MODEL_FILES.items():
                    verify_model_file(self.directory / name, size, sha256)
                tokenizer = Tokenizer.from_file(str(self.directory / "tokenizer.json"))
                tokenizer.enable_truncation(max_length=512)
                tokenizer.enable_padding(pad_id=tokenizer.token_to_id("<pad>"), pad_token="<pad>")
                options = onnxruntime.SessionOptions()
                options.intra_op_num_threads = 2
                session = onnxruntime.InferenceSession(
                    str(self.directory / "model_quantized.onnx"),
                    sess_options=options,
                    providers=["CPUExecutionProvider"],
                )
                self._runner = tokenizer, session
            return self._runner

    def _encode(self, texts: list[str], prefix: str) -> list[list[float]]:
        import numpy as np

        tokenizer, session = self._load()
        batch = tokenizer.encode_batch([prefix + text[:32_768] for text in texts])
        mask = np.array([item.attention_mask for item in batch], dtype=np.int64)
        tensors = {
            "input_ids": np.array([item.ids for item in batch], dtype=np.int64),
            "attention_mask": mask,
            "token_type_ids": np.array([item.type_ids for item in batch], dtype=np.int64),
        }
        hidden = session.run(["last_hidden_state"], {item.name: tensors[item.name] for item in session.get_inputs()})[0]
        pooled = (hidden * mask[:, :, None]).sum(axis=1) / mask.sum(axis=1, keepdims=True)
        norms = np.linalg.norm(pooled, axis=1, keepdims=True)
        if pooled.shape != (len(texts), self.dimension) or np.any(norms == 0) or not np.all(np.isfinite(pooled)):
            raise EmbeddingUnavailableError("The local model returned invalid embeddings.")
        return (pooled / norms).tolist()

    async def _run(self, texts: list[str], prefix: str) -> list[list[float]]:
        try:
            return await asyncio.to_thread(self._encode, texts, prefix)
        except EmbeddingUnavailableError:
            raise
        except Exception:
            raise EmbeddingUnavailableError("The bundled local embedding model is unavailable.") from None

    async def embed(self, request: EmbeddingRequest) -> EmbeddingResult:
        if request.model not in {None, self.model_name}:
            raise EmbeddingUnavailableError("The requested local embedding model is unavailable.")
        return EmbeddingResult(
            model=self.model_name,
            dimension=self.dimension,
            embeddings=await self._run(request.texts, "passage: ") if request.texts else [],
        )

    async def embed_query(self, text: str) -> list[float]:
        return (await self._run([text], "query: "))[0]
