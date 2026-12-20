"""Smart Log Folding: Head + Tag-Prioritized Deduplicated Signals + Tail."""

from __future__ import annotations

from dataclasses import dataclass
import re

DEFAULT_HEAD_CHARS = 220
DEFAULT_TAIL_CHARS = 450
DEFAULT_SIGNAL_BUDGET_CHARS = 1_800
DEFAULT_MAX_SIGNAL_GROUPS = 25
MAX_REPRESENTATIVE_LINE_CHARS = 200
JACCARD_SIMILARITY_THRESHOLD = 0.85
MAX_JACCARD_CANDIDATES_PER_TIER = 40

_PRIORITY_1_RE = re.compile(
    r"(?:"
    r"\[(?:ERROR|FATAL|CRITICAL)\]"
    r"|\b(?:FATAL|CRITICAL|ERROR|FAILED|AssertionError|Segmentation fault|SyntaxError|TypeError|ValueError|RuntimeError|Exception)\b"
    r"|Traceback \(most recent call last\)"
    r"|\bpanic:"
    r"|\bexit[_ ]code\s*[:=]\s*-?[1-9]\d*"
    r"|\bexit\s+status\s*[:=]?\s*-?[1-9]\d*"
    r")",
    re.IGNORECASE,
)

_PRIORITY_2_RE = re.compile(
    r"(?:\[(?:WARN|WARNING)\]|\b(?:WARN|WARNING|DEPRECATED)\b)",
    re.IGNORECASE,
)

# Order matters: timestamps & UUIDs & hex before generic standalone numbers.
_ISO_TIMESTAMP_RE = re.compile(
    r"\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b"
)
_EPOCH_BRACKET_RE = re.compile(r"\[\d{6,}(?:\.\d+)?\]")
_TIME_RE = re.compile(r"\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b")
_UUID_RE = re.compile(
    r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b"
)
_HEX_RE = re.compile(r"\b0x[0-9a-fA-F]+\b")
_NUMBER_RE = re.compile(r"(?<![A-Za-z0-9_])[-+]?\d+(?:\.\d+)?(?![A-Za-z0-9_])")
_WHITESPACE_RE = re.compile(r"\s+")
_TOKEN_RE = re.compile(r"[A-Za-z0-9_<>:./-]+")


@dataclass
class _SignalGroup:
    priority: int
    template: str
    tokens: frozenset[str]
    representative: str
    count: int
    first_line: int
    last_line: int

    def format_line(self) -> str:
        rep = self.representative
        if len(rep) > MAX_REPRESENTATIVE_LINE_CHARS:
            rep = rep[: MAX_REPRESENTATIVE_LINE_CHARS - 3].rstrip() + "..."
        if self.count == 1:
            return f"L{self.first_line}: {rep}"
        return f"{rep} (x{self.count}, lines {self.first_line}–{self.last_line})"


@dataclass(frozen=True)
class FoldedTextResult:
    text: str
    total_lines: int
    total_chars: int
    head: str
    tail: str
    signals_text: str
    priority1_groups: int
    priority2_groups: int
    omitted_groups: int


def classify_signal_priority(line: str) -> int | None:
    """Return 1 for critical/failure lines, 2 for warnings, or None otherwise."""
    if not line or not line.strip():
        return None
    if _PRIORITY_1_RE.search(line):
        return 1
    if _PRIORITY_2_RE.search(line):
        return 2
    return None


def normalize_log_template(line: str) -> str:
    """Replace volatile timestamps, UUIDs, hex addresses, and standalone numbers for grouping."""
    text = _ISO_TIMESTAMP_RE.sub("<TS>", line)
    text = _EPOCH_BRACKET_RE.sub("[<TS>]", text)
    text = _TIME_RE.sub("<TS>", text)
    text = _UUID_RE.sub("<UUID>", text)
    text = _HEX_RE.sub("<HEX>", text)
    text = _NUMBER_RE.sub("<N>", text)
    return _WHITESPACE_RE.sub(" ", text).strip()


def _tokenize_template(template: str) -> frozenset[str]:
    return frozenset(tok for tok in _TOKEN_RE.findall(template.casefold()) if tok)


def _jaccard_similarity(a: frozenset[str], b: frozenset[str]) -> float:
    if not a or not b:
        return 0.0
    union = len(a | b)
    if union == 0:
        return 0.0
    return len(a & b) / union


def _trim_representative(line: str) -> str:
    cleaned = _WHITESPACE_RE.sub(" ", line).strip()
    if len(cleaned) > MAX_REPRESENTATIVE_LINE_CHARS:
        return cleaned[: MAX_REPRESENTATIVE_LINE_CHARS - 3].rstrip() + "..."
    return cleaned


def _format_bounded_head(text: str, head_chars: int) -> str:
    if head_chars <= 0:
        return ""
    head = text[:head_chars].rstrip()
    return head


def _format_bounded_tail(text: str, tail_chars: int) -> str:
    if tail_chars <= 0:
        return ""
    tail = text[-tail_chars:].lstrip()
    return tail


def _collect_signal_groups(lines: list[str]) -> tuple[list[_SignalGroup], list[_SignalGroup]]:
    tiers: dict[int, list[_SignalGroup]] = {1: [], 2: []}
    exact_index: dict[tuple[int, str], _SignalGroup] = {}

    for line_no, raw_line in enumerate(lines, start=1):
        priority = classify_signal_priority(raw_line)
        if priority is None:
            continue
        template = normalize_log_template(raw_line)
        key = (priority, template)
        existing = exact_index.get(key)
        if existing is not None:
            existing.count += 1
            existing.last_line = line_no
            continue

        tokens = _tokenize_template(template)
        tier_groups = tiers[priority]
        merged: _SignalGroup | None = None

        # Merge near-duplicate templates within the same priority tier once multiple groups exist.
        if len(tier_groups) >= 2 and len(tokens) >= 4:
            # Scan bounded recent/prior window so worst-case large logs stay fast.
            start_idx = max(0, len(tier_groups) - MAX_JACCARD_CANDIDATES_PER_TIER)
            for candidate in tier_groups[start_idx:]:
                if _jaccard_similarity(tokens, candidate.tokens) >= JACCARD_SIMILARITY_THRESHOLD:
                    merged = candidate
                    break

        if merged is not None:
            merged.count += 1
            merged.last_line = line_no
            exact_index[key] = merged
            continue

        group = _SignalGroup(
            priority=priority,
            template=template,
            tokens=tokens,
            representative=_trim_representative(raw_line),
            count=1,
            first_line=line_no,
            last_line=line_no,
        )
        tier_groups.append(group)
        exact_index[key] = group

    return tiers[1], tiers[2]


def fold_large_text(
    text: str,
    *,
    head_chars: int = DEFAULT_HEAD_CHARS,
    tail_chars: int = DEFAULT_TAIL_CHARS,
    signal_budget_chars: int = DEFAULT_SIGNAL_BUDGET_CHARS,
    max_signal_groups: int = DEFAULT_MAX_SIGNAL_GROUPS,
) -> FoldedTextResult:
    """Fold large text/logs into Head + Tag-Prioritized Deduplicated Signals + Tail."""
    raw = text if isinstance(text, str) else str(text)
    total_chars = len(raw)
    lines = raw.splitlines()
    total_lines = len(lines) if raw else 0

    if not raw:
        return FoldedTextResult(
            text="",
            total_lines=0,
            total_chars=0,
            head="",
            tail="",
            signals_text="",
            priority1_groups=0,
            priority2_groups=0,
            omitted_groups=0,
        )

    if total_chars <= max(0, head_chars) + max(0, tail_chars):
        return FoldedTextResult(
            text=raw,
            total_lines=total_lines,
            total_chars=total_chars,
            head=raw,
            tail="",
            signals_text="",
            priority1_groups=0,
            priority2_groups=0,
            omitted_groups=0,
        )

    p1_groups, p2_groups = _collect_signal_groups(lines)
    ordered_groups = [*p1_groups, *p2_groups]

    signal_lines: list[str] = []
    used_chars = 0
    emitted_p1 = 0
    emitted_p2 = 0
    emitted_total = 0

    for group in ordered_groups:
        if emitted_total >= max_signal_groups:
            break
        formatted = group.format_line()
        projected = used_chars + len(formatted) + (1 if signal_lines else 0)
        if signal_lines and projected > signal_budget_chars:
            break
        if not signal_lines and len(formatted) > signal_budget_chars and signal_budget_chars > 0:
            # Always keep at least a trimmed leading Priority 1/2 line if budget is tiny.
            if signal_budget_chars > 3:
                formatted = formatted[: signal_budget_chars - 3].rstrip() + "..."
            else:
                formatted = formatted[:signal_budget_chars]
            projected = len(formatted)
        signal_lines.append(formatted)
        used_chars = projected
        emitted_total += 1
        if group.priority == 1:
            emitted_p1 += 1
        else:
            emitted_p2 += 1

    omitted_groups = len(ordered_groups) - emitted_total
    if omitted_groups > 0:
        signal_lines.append(f"... (+{omitted_groups} more unique signal groups)")

    signals_text = "\n".join(signal_lines)
    head = _format_bounded_head(raw, head_chars)
    tail = _format_bounded_tail(raw, tail_chars)

    sections: list[str] = []
    if head:
        sections.append(f"head: {head}")
    if signals_text:
        sections.append(f"signals:\n{signals_text}")
    if tail:
        sections.append(f"tail: {tail}")

    return FoldedTextResult(
        text="\n".join(sections),
        total_lines=total_lines,
        total_chars=total_chars,
        head=head,
        tail=tail,
        signals_text=signals_text,
        priority1_groups=emitted_p1,
        priority2_groups=emitted_p2,
        omitted_groups=omitted_groups,
    )
