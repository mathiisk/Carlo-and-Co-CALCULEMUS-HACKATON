import os, json, re
from collections import Counter, defaultdict
from dotenv import load_dotenv
from groq import Groq

load_dotenv()
groq_client = Groq(api_key=os.environ["GROQ_API_KEY"])

DATE_PATTERN = re.compile(
    r"""
    (January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2}
    | \d{1,2}\s+(January|February|March|April|May|June|July|August|September|October|November|December)
    | \d{1,2}[/-]\d{1,2}([/-]\d{2,4})?
    | \d{4}-\d{2}-\d{2}
    | week\s+\d{1,2}
    """,
    re.IGNORECASE | re.VERBOSE
)

KEYWORDS = ["deadline", "due", "submit", "hand in", "hand-in", "expires", "closes", "due date"]

MONTHS = {
    "january": 1, "february": 2, "march": 3, "april": 4, "may": 5, "june": 6,
    "july": 7, "august": 8, "september": 9, "october": 10, "november": 11, "december": 12
}

MONTH_ABBR = ["", "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

YEAR = 2025


def identify_long_documents(raw_chunks, threshold=50):
    """Identify likely textbooks/reference docs by chunk count per source."""
    counts = Counter(c["source"] for c in raw_chunks)
    return [source for source, count in counts.items() if count > threshold]


def find_candidate_chunks(raw_chunks, skip_sources=None):
    skip_sources = skip_sources or []
    candidates = []
    for chunk in raw_chunks:
        if chunk["source"] in skip_sources:
            continue
        text = chunk["text"]
        text_lower = text.lower()
        if DATE_PATTERN.search(text) or any(kw in text_lower for kw in KEYWORDS):
            candidates.append(chunk)
    return candidates


def extract_deadlines(raw_chunks, skip_sources=None, model="llama-3.1-8b-instant", auto_skip_threshold=50):
    if skip_sources is None:
        skip_sources = identify_long_documents(raw_chunks, threshold=auto_skip_threshold)
        if skip_sources:
            print(f"[deadlines] auto-skipping likely reference docs: {skip_sources}")

    candidates = find_candidate_chunks(raw_chunks, skip_sources=skip_sources)
    print(f"[deadlines] {len(candidates)} candidate chunks to check (out of {len(raw_chunks)} total)")

    all_deadlines = []

    for i, chunk in enumerate(candidates):
        loc = chunk.get("page") or chunk.get("slide") or chunk.get("section") or "?"
        prompt = f"""Extract any deadlines mentioned in this text. Return a JSON list of objects with keys:
"date" (e.g. "October 7"), "task" (short description), "topic" (subject area, e.g. "text categorization").
If no deadlines are present, return an empty list [].
Only output valid JSON, nothing else.

Text:
{chunk['text']}
"""
        try:
            response = groq_client.chat.completions.create(
                model=model,
                messages=[{"role": "user", "content": prompt}],
            )
            raw = response.choices[0].message.content.strip()

            if raw.startswith("```"):
                raw = re.sub(r"^```(json)?", "", raw).rstrip("`").strip()

            parsed = json.loads(raw)
            for item in parsed:
                item["source"] = chunk["source"]
                item["location"] = loc
                all_deadlines.append(item)

        except json.JSONDecodeError:
            print(f"[warn] chunk {i}: could not parse JSON from {chunk['source']}: {raw[:100]}")
        except Exception as e:
            print(f"[error] chunk {i}: {e}")

    return all_deadlines


def parse_date(date_str):
    """Try to normalize a date string to (month, day), or None if unparseable/junk."""
    if not date_str or len(date_str) > 30:
        return None

    date_str = date_str.lower().strip()

    m = re.search(r"(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{1,2})", date_str)
    if m:
        return (MONTHS[m.group(1)], int(m.group(2)))

    m = re.search(r"(\d{1,2})\s*(?:st|nd|rd|th)?\s+(january|february|march|april|may|june|july|august|september|october|november|december)", date_str)
    if m:
        return (MONTHS[m.group(2)], int(m.group(1)))

    return None


def clean_deadlines(deadlines):
    """Deduplicate, filter junk, normalize dates, sort chronologically."""
    candidates_by_date = defaultdict(list)

    for d in deadlines:
        task = (d.get("task") or "").strip()
        topic = (d.get("topic") or "").strip()
        date_str = (d.get("date") or "").strip()
        location = str(d.get("location", "")).lower()

        if task.lower() == "link to course page" or "earlier edition" in location:
            continue
        if len(date_str) > 30:
            continue
        if "lego" in task.lower() or "lego" in topic.lower():
            continue
        if not task:
            continue

        parsed = parse_date(date_str)
        week_match = re.search(r"week\s*(\d{1,2})", date_str.lower())

        if parsed:
            sort_key = (0, parsed[0], parsed[1])
            display_date = f"{MONTH_ABBR[parsed[0]]} {parsed[1]}"
        elif week_match:
            sort_key = (1, int(week_match.group(1)), 0)
            display_date = f"Week {week_match.group(1)}"
        else:
            continue

        topic_clean = topic if topic.lower() not in ("none", "null", "n/a", "not specified", "") else ""

        candidates_by_date[sort_key].append({
            "date": display_date,
            "task": task,
            "topic": topic_clean,
        })

    cleaned = []
    for sort_key in sorted(candidates_by_date.keys()):
        group = candidates_by_date[sort_key]
        best = min(group, key=lambda x: len(x["task"]))
        if not best["topic"]:
            for g in group:
                if g["topic"]:
                    best = {**best, "topic": g["topic"]}
                    break
        cleaned.append(best)

    return cleaned


def save_deadlines(deadlines, course_name, path_dir="data"):
    os.makedirs(path_dir, exist_ok=True)
    path = os.path.join(path_dir, f"deadlines_{course_name}.json")
    with open(path, "w") as f:
        json.dump(deadlines, f, indent=2)


def load_deadlines(course_name, path_dir="data"):
    path = os.path.join(path_dir, f"deadlines_{course_name}.json")
    if not os.path.exists(path):
        return []
    with open(path) as f:
        return json.load(f)


def get_or_extract_deadlines(chunks, course_name, force=False):
    """Use cached deadlines if available, otherwise extract via LLM and cache."""
    if not force:
        cached = load_deadlines(course_name)
        if cached:
            print(f"[deadlines] using cached deadlines for {course_name}")
            return cached

    raw = extract_deadlines(chunks)
    cleaned = clean_deadlines(raw)
    save_deadlines(cleaned, course_name)
    return cleaned