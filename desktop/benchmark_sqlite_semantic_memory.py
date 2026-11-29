"""Measure the packaged SQLite semantic search with realistic dense vectors.

This benchmark uses the production SqliteSemanticStore and an isolated temporary
SQLite database. It deliberately reports timings without asserting a machine-
specific latency threshold.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import random
import sqlite3
import statistics
import tempfile
import time
from pathlib import Path

from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.db.models import MemoryModel
from app.memory.stores.sqlite_store import SqliteSemanticStore
from desktop.sqlite_migrations import run_desktop_migrations


REPOSITORY_ROOT = Path(__file__).resolve().parents[1]


def _sqlite_url(path: Path) -> str:
    return f"sqlite+aiosqlite:///{path.resolve().as_posix()}"


def _seed_database(path: Path, count: int, dimension: int) -> float:
    started = time.perf_counter()
    insert = f"""INSERT INTO {MemoryModel.__tablename__} (
        id, session_id, memory_type, key, content, embedding, embedding_model,
        embedding_dim, project_name, confidence, is_active, supersedes_id,
        superseded_by_id, metadata_json, created_at, updated_at
    ) VALUES (?, NULL, 'semantic', NULL, ?, ?, ?, ?, ?, 1.0, 1, NULL, NULL, '{{}}', ?, ?)"""
    stamp = "2026-01-01T00:00:00+00:00"
    with sqlite3.connect(path, timeout=5) as connection:
        connection.execute("PRAGMA busy_timeout=5000")
        for start in range(0, count, 100):
            batch = []
            for index in range(start, min(start + 100, count)):
                # A seeded dense vector approximates stored embedding payload size
                # and keeps the benchmark reproducible without a model API call.
                generator = random.Random(index)
                vector = [round(generator.uniform(-1, 1), 6) for _ in range(dimension)]
                batch.append((
                    f"benchmark-memory-{index}",
                    f"Synthetic workspace memory item {index} for isolated local retrieval benchmark.",
                    json.dumps(vector, separators=(",", ":")),
                    f"benchmark-{dimension}",
                    dimension,
                    f"project-{index % 20:02d}",
                    stamp,
                    stamp,
                ))
            connection.executemany(insert, batch)
    return time.perf_counter() - started


async def _measure_searches(path: Path, dimension: int, repeats: int) -> dict[str, float | int]:
    engine = create_async_engine(_sqlite_url(path), connect_args={"timeout": 5})
    session_factory = async_sessionmaker(engine, expire_on_commit=False)
    query_generator = random.Random(8675309)
    query_vector = [query_generator.uniform(-1, 1) for _ in range(dimension)]
    results: dict[str, float | int] = {}
    try:
        async with session_factory() as session:
            store = SqliteSemanticStore(session)
            for label, project_name, allow_any_project in (
                ("all_projects", None, True),
                ("one_project", "project-00", False),
            ):
                kwargs = {
                    "query_vector": query_vector,
                    "limit": 10,
                    "min_similarity": -1.0,
                    "project_name": project_name,
                    "embedding_model": f"benchmark-{dimension}",
                    "embedding_dim": dimension,
                    "allow_any_project": allow_any_project,
                }
                await store.search(**kwargs)  # warm the SQLite page cache
                samples = []
                for _ in range(repeats):
                    started = time.perf_counter()
                    matches = await store.search(**kwargs)
                    samples.append(time.perf_counter() - started)
                    if not matches:
                        raise RuntimeError(f"Semantic search returned no rows for {label}.")
                results[f"{label}_median_ms"] = round(statistics.median(samples) * 1000, 2)
    finally:
        await engine.dispose()
    return results


async def _benchmark(counts: list[int], dimension: int, repeats: int) -> list[dict[str, object]]:
    rows = []
    for count in counts:
        with tempfile.TemporaryDirectory(prefix="kuractus-sqlite-semantic-benchmark-") as directory:
            database = Path(directory) / "benchmark.sqlite3"
            await asyncio.to_thread(
                run_desktop_migrations,
                _sqlite_url(database),
                REPOSITORY_ROOT,
                Path(directory) / "migration-safety",
            )
            seed_seconds = _seed_database(database, count, dimension)
            size_bytes = database.stat().st_size
            search = await _measure_searches(database, dimension, repeats)
            rows.append({
                "memories": count,
                "embedding_dimensions": dimension,
                "sqlite_database_mib": round(size_bytes / (1024 * 1024), 2),
                "seed_seconds": round(seed_seconds, 2),
                **search,
            })
    return rows


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--counts", type=int, nargs="+", default=[1000, 5000])
    parser.add_argument("--dimension", type=int, default=1536)
    parser.add_argument("--repeats", type=int, default=3)
    args = parser.parse_args()
    if any(count <= 0 for count in args.counts) or args.dimension <= 0 or args.repeats <= 0:
        parser.error("counts, dimension and repeats must be positive integers")
    print(json.dumps(asyncio.run(_benchmark(args.counts, args.dimension, args.repeats)), indent=2))


if __name__ == "__main__":
    main()
