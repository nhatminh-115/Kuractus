import asyncio

import pytest

from app.orchestrator.graph import close_checkpointer, init_checkpointer


@pytest.mark.asyncio
async def test_ready_does_not_wait_for_the_graph_saver_lock(async_client, tmp_path):
    saver = await init_checkpointer(tmp_path / "checkpoint db.sqlite")
    try:
        async with saver.lock:
            with pytest.raises(asyncio.TimeoutError):
                # The lookup used by the old readiness probe waits behind
                # graph writes on this lock, even for a nonexistent run.
                await asyncio.wait_for(
                    saver.aget_tuple({"configurable": {"thread_id": "old-probe"}}), timeout=0.05
                )
            ready = await asyncio.wait_for(async_client.get("/ready"), timeout=0.8)
            assert ready.status_code == 200
            assert ready.json()["checks"]["checkpointer"] == "healthy"

        await saver.conn.execute("DROP TABLE checkpoints")
        await saver.conn.commit()
        degraded = await async_client.get("/ready")
        assert degraded.status_code == 503
        assert degraded.json()["checks"]["checkpointer"] == "unavailable"
    finally:
        await close_checkpointer()
