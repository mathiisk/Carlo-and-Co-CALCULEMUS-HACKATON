"""Grounded deadline extraction adapted from the working course scripts."""

from __future__ import annotations

import json
import re
from collections import Counter
from datetime import date
from typing import Any, Dict, Iterable, List

DATE_PATTERN = re.compile(
    r"""
    (?:January|February|March|April|May|June|July|August|September|October|
       November|December)\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?
    |\d{1,2}(?:st|nd|rd|th)?\s+(?:January|February|March|April|May|June|July|
       August|September|October|November|December)(?:\s+\d{4})?
    |\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?
    |\d{4}-\d{2}-\d{2}
    |\bweek\s+\d{1,2}\b
    """,
    re.IGNORECASE | re.VERBOSE,
)

KEYWORDS = (
    "deadline",
    "due",
    "submit",
    "submission",
    "hand in",
    "hand-in",
    "expires",
    "closes",
    "self-enrolment",
    "exam",
)


def identify_long_documents(
    chunks: Iterable[Dict[str, Any]],
    threshold: int = 100,
) -> set[str]:
    """Flag very large reference documents, while retaining course schedules."""
    counts = Counter(str(chunk.get("source") or "") for chunk in chunks)
    schedule_words = ("assignment", "syllabus", "schedule", "course", "exam")
    return {
        source
        for source, count in counts.items()
        if count > threshold
        and not any(word in source.lower() for word in schedule_words)
    }


def find_candidate_chunks(
    chunks: Iterable[Dict[str, Any]],
    skip_sources: set[str] | None = None,
) -> List[Dict[str, Any]]:
    skipped = skip_sources or set()
    candidates = []
    for chunk in chunks:
        source = str(chunk.get("source") or "uploaded file")
        text = str(chunk.get("text") or "").strip()
        lower = text.lower()
        if not text or source in skipped:
            continue
        if DATE_PATTERN.search(text) and any(keyword in lower for keyword in KEYWORDS):
            candidates.append(chunk)
    return candidates


def _parse_json_list(content: str) -> List[Dict[str, Any]]:
    cleaned = content.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?", "", cleaned, flags=re.IGNORECASE)
        cleaned = cleaned.rstrip("`").strip()
    parsed = json.loads(cleaned)
    if isinstance(parsed, dict):
        parsed = parsed.get("deadlines", [])
    return parsed if isinstance(parsed, list) else []


def _valid_iso_date(value: Any) -> str | None:
    text = str(value or "").strip()
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
        return None
    try:
        return date.fromisoformat(text).isoformat()
    except ValueError:
        return None


def clean_deadlines(items: Iterable[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Validate, deduplicate, and retain the strongest description per date/task."""
    cleaned: List[Dict[str, Any]] = []
    seen = set()
    for item in items:
        due_date = _valid_iso_date(item.get("date"))
        task = re.sub(r"\s+", " ", str(item.get("task") or "")).strip(" -*:")
        source = str(item.get("source") or "uploaded file")
        if not due_date or len(task) < 4:
            continue
        task_key = re.sub(r"[^a-z0-9]+", " ", task.lower()).strip()
        key = (due_date, task_key)
        if key in seen:
            continue
        seen.add(key)
        cleaned.append({
            "date": due_date,
            "task": task[:180],
            "topic": re.sub(r"\s+", " ", str(item.get("topic") or "")).strip()[:80],
            "source": source,
            "location": item.get("location"),
        })
    return sorted(cleaned, key=lambda item: (item["date"], item["task"]))


def extract_deadlines(
    chunks: List[Dict[str, Any]],
    groq_client,
    model: str = "llama-3.1-8b-instant",
    max_candidates: int = 36,
) -> List[Dict[str, Any]]:
    """Extract deadlines from likely passages in a few grounded LLM calls."""
    skipped = identify_long_documents(chunks)
    candidates = find_candidate_chunks(chunks, skip_sources=skipped)[:max_candidates]
    extracted: List[Dict[str, Any]] = []

    for start in range(0, len(candidates), 6):
        batch = candidates[start:start + 6]
        context_parts = []
        source_map = {}
        for index, chunk in enumerate(batch, start=1):
            location = (
                chunk.get("page")
                or chunk.get("slide")
                or chunk.get("section")
                or chunk.get("chunk")
                or "?"
            )
            source_map[index] = {
                "source": str(chunk.get("source") or "uploaded file"),
                "location": location,
            }
            context_parts.append(
                f"[PASSAGE {index} | {source_map[index]['source']} | location {location}]\n"
                f"{str(chunk.get('text') or '')[:2400]}"
            )

        prompt = f"""Extract real course deadlines from the passages below.
Return JSON only as {{"deadlines": [...]}}. Each deadline must contain:
- "passage": the integer passage number
- "date": an ISO date YYYY-MM-DD
- "task": a short, specific action the student must complete
- "topic": a short course topic, or an empty string

Rules:
- Include only actual student deadlines, submission dates, exam dates, or enrolment cutoffs.
- Ignore dates used in examples, citations, publication history, and sample datasets.
- Never invent a year. If the year cannot be established from the passage, omit the item.
- Deduplicate repeated wording.

Passages:
{chr(10).join(context_parts)}
"""
        response = groq_client.chat.completions.create(
            model=model,
            messages=[{"role": "user", "content": prompt}],
            temperature=0.0,
            response_format={"type": "json_object"},
        )
        for item in _parse_json_list(response.choices[0].message.content or "{}"):
            try:
                passage = int(item.get("passage"))
            except (TypeError, ValueError):
                continue
            origin = source_map.get(passage)
            if not origin:
                continue
            extracted.append({**item, **origin})

    return clean_deadlines(extracted)
