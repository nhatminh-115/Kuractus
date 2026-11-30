"""Shared rules for the desktop Library's app-owned blob directory."""

from pathlib import Path
from uuid import UUID

LIBRARY_BLOBS_DIRECTORY = "library-blobs"
MAX_LIBRARY_BLOB_BYTES = 512 * 1024 * 1024


def library_blob_path(local_data: Path, file_id: UUID) -> Path:
    directory = local_data / LIBRARY_BLOBS_DIRECTORY
    path = directory / str(file_id)
    if directory.is_symlink() or directory.is_junction() or path.is_symlink() or path.is_junction():
        raise ValueError("The Desktop Library storage path is not a regular local path.")
    return path
