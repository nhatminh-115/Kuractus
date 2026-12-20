"""Unit tests for Smart Log Folding (Head + Tag-Prioritized Deduplicated Signals + Tail)."""

from __future__ import annotations

from app.memory.log_folding import classify_signal_priority, fold_large_text


def test_ros2_noisy_log_folds_400_warns_keeps_8_errors_plus_head_and_tail():
    lines: list[str] = [
        "[INFO] [launch]: Starting Kuractus ROS2 navigation stack session-alpha",
        "[INFO] [lifecycle_manager]: Activating nodes",
    ]
    # Emit 200 varying WARN lines before errors
    for i in range(200):
        lines.append(
            f"[WARN] [1703012.{i:03d}] [tf2]: TF_OLD_DATA ignoring data from past for frame odom at time 1703012.{i:03d}"
        )

    distinct_errors = [
        "[ERROR] [nav2_bt]: Failed to compute path to goal pose",
        "[ERROR] [costmap_2d]: Sensor origin out of map bounds",
        "[ERROR] [controller_server]: Local trajectory generator returned NaN velocity",
        "[ERROR] [amcl]: Laser scan message dropped due to queue overflow",
        "[ERROR] [planner_server]: SmacPlanner timed out while expanding frontier",
        "[ERROR] [bt_navigator]: Recovery behavior Spin aborted by bumper trigger",
        "[ERROR] [map_server]: Failed to parse occupancy grid yaml metadata",
        "[ERROR] [slam_toolbox]: Loop closure optimization diverged",
    ]
    for idx, err in enumerate(distinct_errors):
        lines.append(err)
        # Interleave more noisy INFO lines
        lines.append(f"[INFO] [worker_{idx}]: continuing diagnostic sweep step {idx}")

    # Emit 200 more varying WARN lines after errors
    for i in range(200, 400):
        lines.append(
            f"[WARN] [1703012.{i:03d}] [tf2]: TF_OLD_DATA ignoring data from past for frame odom at time 1703012.{i:03d}"
        )

    lines.append("Traceback (most recent call last):")
    lines.append('  File "/ros_ws/nav_runner.py", line 184, in execute_goal')
    lines.append("RuntimeError: Navigation aborted with exit_code=2 after final retry")

    raw_log = "\n".join(lines)
    folded = fold_large_text(raw_log)

    assert folded.total_lines == len(lines)
    assert folded.total_chars == len(raw_log)
    assert folded.priority1_groups >= 8
    assert folded.priority2_groups == 1

    # Head and tail preserved
    assert "Starting Kuractus ROS2 navigation stack session-alpha" in folded.head
    assert "RuntimeError: Navigation aborted with exit_code=2 after final retry" in folded.tail

    # All 8 distinct [ERROR] messages preserved verbatim in signals
    for err in distinct_errors:
        assert err in folded.signals_text

    # All 400 [WARN] lines collapsed into a single deduplicated group with x400 and line range
    assert "(x400, lines " in folded.signals_text


def test_priority1_always_beats_priority2_under_tight_character_budget():
    lines = [
        "HEAD: build pipeline started cleanly",
        "[WARN] [compiler]: deprecated API call alpha",
        "[WARN] [compiler]: deprecated API call beta",
        "[WARN] [compiler]: deprecated API call gamma",
        "FATAL: database schema migration checksum mismatch",
        "FAILED tests/test_core.py::test_invariant",
        "AssertionError: expected state == READY",
        "TAIL: command finished with exit_code=1",
    ] + [f"[INFO] filler line number {i} padding content" for i in range(40)]

    raw = "\n".join(lines)
    folded = fold_large_text(raw, head_chars=60, tail_chars=80, signal_budget_chars=180)

    assert "FATAL: database schema migration checksum mismatch" in folded.signals_text
    assert "FAILED tests/test_core.py::test_invariant" in folded.signals_text
    assert "deprecated API call" not in folded.signals_text
    assert folded.priority1_groups >= 2
    assert folded.priority2_groups == 0
    assert folded.omitted_groups >= 1
    assert "(+" in folded.signals_text and "more unique signal groups)" in folded.signals_text


def test_signal_classification_distinguishes_nonzero_exit_code():
    assert classify_signal_priority("Command completed with exit_code=0") is None
    assert classify_signal_priority("Command finished with exit status 0") is None
    assert classify_signal_priority("Command failed with exit_code=1") == 1
    assert classify_signal_priority("Process terminated with exit status 137") == 1
    assert classify_signal_priority("DEPRECATED: use new endpoint") == 2
    assert classify_signal_priority("panic: runtime error: index out of range") == 1
    assert classify_signal_priority("Segmentation fault (core dumped)") == 1
    assert classify_signal_priority("normal log message") is None
