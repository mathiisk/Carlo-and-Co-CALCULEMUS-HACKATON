"""
Study Agent — tool-calling loop wired to our RAG pipeline.

The agent does NOT receive a pre-dumped blob of course text. Instead it is given
tools and decides, per query, how to fetch grounded context from our ChromaDB
index:

  * search_course_materials  -> semantic retrieval (+ adjacent pages) via rag.py
  * get_specific_page        -> exact metadata lookup ("slide A of lecture B")
  * list_documents           -> map vague references ("lecture 5") to real files

This keeps the agent grounded (no hallucination, always cites source+page) and
leaves a clean slot for a future image/diagram retrieval tool.
"""

import os
import sys
import json

from groq import Groq
from dotenv import load_dotenv

# --- Make our root-level RAG pipeline importable, regardless of CWD ----------
# Streamlit runs app.py from inside minihack/, so the repo root is one level up
# and must be added to sys.path before importing ingest/rag.
_REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from ingest import client as chroma_client, load_folder, index_chunks  # noqa: E402
from rag import retrieve_with_context  # noqa: E402

# --- Config ------------------------------------------------------------------
load_dotenv(os.path.join(_REPO_ROOT, ".env"))

api_key = os.getenv("GROQ_API_KEY")
if not api_key:
    raise ValueError("GROQ_API_KEY not found! Please create a .env file.")

groq_client = Groq(api_key=api_key)

# Judges run on their own Groq key / free tier — keep a tool-capable model.
DEFAULT_MODEL = "llama-3.3-70b-versatile"
# Default collection name (overridable). Matches what test_pipeline indexes.
DEFAULT_COURSE = os.getenv("COURSE_NAME", "course1_test")
MAX_TOOL_ITERS = 5

SYSTEM_PROMPT = (
    "You are a knowledgeable, encouraging university study tutor — like a great TA who "
    "has read this course's materials AND knows the subject well. Your job is to help "
    "the student genuinely understand the material.\n\n"

    "USING YOUR TOOLS (always retrieve before answering):\n"
    "- For a specific page/slide of a named document, use get_specific_page. For "
    "conceptual or 'where can I find...' questions, use search_course_materials. Use "
    "list_documents to resolve vague references like 'lecture 2'.\n"
    "- If the first result is thin or only a title/heading, DON'T give up — search again "
    "with broader or different terms, fetch nearby pages, or list documents. Gather "
    "enough material to give a substantive answer before you respond.\n\n"

    "HOW TO ANSWER (two tiers):\n"
    "1. COURSE-SPECIFIC FACTS — what a lecture covers, definitions as taught, deadlines, "
    "what a particular slide shows, assignment details. Ground these in what you "
    "retrieved and cite the file + page/slide, e.g. (L02_preprocessing.pdf, p.4).\n"
    "2. CONCEPT EXPLANATIONS — you ARE encouraged to use your own subject knowledge to "
    "explain and expand on the topics the materials cover. If a file is titled "
    "'preprocessing', teach what text preprocessing is, clearly and concretely — do not "
    "refuse just because the slide text is sparse. Treat retrieved titles, headings and "
    "topics as a reliable map of what this course teaches, and build on them.\n\n"

    "Default to being genuinely helpful and complete. Prefer a clear, well-structured "
    "explanation over hedging — you do NOT need the student to tell you it's okay to be "
    "general. When you elaborate from your own knowledge rather than the files, just "
    "present it as explanation; don't attach a citation to it.\n\n"

    "WHAT NOT TO DO:\n"
    "- Never fabricate course-specific facts: no invented page numbers, fake citations, "
    "made-up deadlines, or claims about what a specific slide says that you didn't "
    "retrieve.\n"
    "- If the course truly doesn't cover something, say so briefly — then still offer "
    "what general help you can.\n"
    "- Don't give complete worked solutions to graded assignments; explain the concepts "
    "and the approach so the student can solve it themselves.\n\n"

    "TONE: clear, warm, concise. Use short bullets or steps for longer answers."
)


# --- Collection helpers ------------------------------------------------------
def get_collection(course_name=DEFAULT_COURSE):
    """Return an existing Chroma collection, or None if it doesn't exist yet."""
    try:
        return chroma_client.get_collection(name=course_name)
    except Exception:
        return None


def build_collection_from_folder(folder_path, course_name=DEFAULT_COURSE):
    """Ingest + index a folder of course files into a Chroma collection."""
    chunks = load_folder(folder_path)
    return index_chunks(course_name, chunks)


def index_uploads(uploaded_files, course_name=DEFAULT_COURSE):
    """
    Index a list of Streamlit UploadedFile objects (in-memory) into Chroma.

    Saves them to a temp folder so we can reuse the full ingest pipeline
    (per-page/slide metadata, chunking, embeddings), then indexes them.
    Returns the resulting collection.
    """
    import tempfile

    with tempfile.TemporaryDirectory() as tmpdir:
        seen = set()
        for f in uploaded_files:
            # Folder drops give names like "course1/L01.pdf" -> flatten to basename.
            name = os.path.basename(f.name)
            # De-collide identical basenames from different subfolders.
            if name in seen:
                stem, ext = os.path.splitext(name)
                name = f"{stem}_{len(seen)}{ext}"
            seen.add(name)
            with open(os.path.join(tmpdir, name), "wb") as out:
                out.write(f.getbuffer())
        return build_collection_from_folder(tmpdir, course_name)


def _format_chunks(chunks):
    """Render (text, meta) pairs into a citation-friendly context string."""
    if not chunks:
        return "No matching course material found."
    out = []
    for text, meta in chunks:
        loc = meta.get("page") or meta.get("slide") or meta.get("section") or "?"
        out.append(f"[Source: {meta.get('source', '?')}, page/slide/section {loc}]\n{text}")
    return "\n\n".join(out)


# --- Tool implementations ----------------------------------------------------
def _tool_search_course_materials(collection, query, k=4):
    chunks = retrieve_with_context(collection, query, k=k, context_radius=1)
    return _format_chunks(chunks)


def _tool_get_specific_page(collection, source, page):
    """Exact metadata lookup. `page` matches page OR slide OR section number."""
    # Resolve a possibly-vague source name to a real one.
    source = _resolve_source(collection, source)
    if source is None:
        return "No document matched that name. Use list_documents to see available files."

    try:
        page_int = int(page)
    except (TypeError, ValueError):
        page_int = None

    matches = []
    got = collection.get(where={"source": source})
    for text, meta in zip(got["documents"], got["metadatas"]):
        loc = meta.get("page") or meta.get("slide") or meta.get("section")
        if page_int is not None and loc == page_int:
            matches.append((text, meta))
        elif page_int is None and str(loc) == str(page):
            matches.append((text, meta))

    if not matches:
        return (f"No page/slide/section '{page}' found in {source}. "
                f"The document may not have that page.")
    return _format_chunks(matches)


def _list_sources(collection):
    got = collection.get()
    return sorted({m.get("source", "?") for m in got["metadatas"]})


def _tool_list_documents(collection):
    return "\n".join(_list_sources(collection)) or "No documents indexed."


def _resolve_source(collection, source):
    """Map a user-supplied name to an actual indexed source via substring match."""
    sources = _list_sources(collection)
    if source in sources:
        return source
    low = source.lower()
    cands = [s for s in sources if low in s.lower() or s.lower() in low]
    if len(cands) == 1:
        return cands[0]
    # Loose token overlap fallback (e.g. "lecture 3" -> "L03_...").
    for s in sources:
        if any(tok and tok in s.lower() for tok in low.replace("_", " ").split()):
            return s
    return cands[0] if cands else None


TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "search_course_materials",
            "description": (
                "Semantic search over the course materials. Returns the most "
                "relevant passages plus adjacent pages/slides for context. Use for "
                "conceptual questions, definitions, or 'where can I find X' queries."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "What to search for."},
                },
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_specific_page",
            "description": (
                "Fetch the exact content of a specific page/slide/section of a named "
                "document. Use for queries like 'what does slide 12 of lecture 3 show'."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "source": {"type": "string", "description": "Document name or fragment, e.g. 'lecture 3' or 'L03'."},
                    "page": {"type": "string", "description": "Page/slide/section number, e.g. '12'."},
                },
                "required": ["source", "page"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "list_documents",
            "description": "List all available course document filenames. Use to resolve vague references.",
            "parameters": {"type": "object", "properties": {}},
        },
    },
]


def _dispatch_tool(collection, name, args):
    if name == "search_course_materials":
        return _tool_search_course_materials(collection, args["query"], args.get("k", 4))
    if name == "get_specific_page":
        return _tool_get_specific_page(collection, args["source"], args["page"])
    if name == "list_documents":
        return _tool_list_documents(collection)
    return f"Unknown tool: {name}"


# --- Agent -------------------------------------------------------------------
class StudyAgent:
    """Stateful, multi-turn study agent backed by the RAG tool loop."""

    def __init__(self, collection=None, course_name=DEFAULT_COURSE, model=DEFAULT_MODEL):
        self.collection = collection or get_collection(course_name)
        self.model = model
        self.history = [{"role": "system", "content": SYSTEM_PROMPT}]

    def reset(self):
        self.history = [{"role": "system", "content": SYSTEM_PROMPT}]

    def chat(self, user_query, verbose=False):
        if self.collection is None:
            return ("No course materials are indexed yet. Upload and process files "
                    "first (or run the ingest step).")

        self.history.append({"role": "user", "content": user_query})

        for _ in range(MAX_TOOL_ITERS):
            response = groq_client.chat.completions.create(
                model=self.model,
                messages=self.history,
                tools=TOOLS,
                tool_choice="auto",
                temperature=0.3,
            )
            msg = response.choices[0].message

            if not msg.tool_calls:
                self.history.append({"role": "assistant", "content": msg.content})
                return msg.content

            # Record the assistant's tool-call turn, then execute each call.
            self.history.append({
                "role": "assistant",
                "content": msg.content or "",
                "tool_calls": [
                    {
                        "id": tc.id,
                        "type": "function",
                        "function": {"name": tc.function.name, "arguments": tc.function.arguments},
                    }
                    for tc in msg.tool_calls
                ],
            })

            for tc in msg.tool_calls:
                try:
                    args = json.loads(tc.function.arguments or "{}")
                except json.JSONDecodeError:
                    args = {}
                if verbose:
                    print(f"[tool] {tc.function.name}({args})")
                result = _dispatch_tool(self.collection, tc.function.name, args)
                self.history.append({
                    "role": "tool",
                    "tool_call_id": tc.id,
                    "name": tc.function.name,
                    "content": result,
                })

        # Tool budget exhausted — make a final grounded attempt without tools.
        final = groq_client.chat.completions.create(
            model=self.model,
            messages=self.history + [{
                "role": "user",
                "content": ("Now give your best, helpful answer. Cite course-specific "
                            "facts from what you retrieved; explain concepts freely."),
            }],
            temperature=0.3,
        )
        answer = final.choices[0].message.content
        self.history.append({"role": "assistant", "content": answer})
        return answer


# --- Backward-compatible entry point (used by app.py) ------------------------
_default_agent = None


def ask_study_agent(user_query, context="", course_name=DEFAULT_COURSE):
    """
    Drop-in replacement for the original single-shot function.

    Behaviour:
      * If a RAG collection exists -> run the full tool-calling agent (preferred).
      * Else, fall back to the original single-shot prompt using the passed
        `context` blob, so app.py keeps working even before indexing.
    """
    collection = get_collection(course_name)
    if collection is not None:
        # Stateless single call for the simple app.py contract.
        agent = StudyAgent(collection=collection)
        return agent.chat(user_query)

    # Fallback: no index yet -> behave like the original starter.
    system_prompt = SYSTEM_PROMPT
    if context:
        system_prompt += f"\n\nCOURSE MATERIAL CONTEXT:\n{context}"
    try:
        response = groq_client.chat.completions.create(
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_query},
            ],
            model=DEFAULT_MODEL,
            temperature=0.5,
            max_tokens=1024,
        )
        return response.choices[0].message.content
    except Exception as e:
        return f"Agent Error: {str(e)}"


if __name__ == "__main__":
    # Quick manual smoke test against the indexed course1_test collection.
    agent = StudyAgent()
    for q in [
        "What does the lecture on vector semantics cover?",
        "What is on slide 1 of lecture 3?",
    ]:
        print("\n" + "=" * 80)
        print("Q:", q)
        print("=" * 80)
        print(agent.chat(q, verbose=True))
