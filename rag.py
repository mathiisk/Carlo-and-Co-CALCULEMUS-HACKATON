import os
import re
from dotenv import load_dotenv
from groq import Groq
from ingest import describe_pdf_page, embedder

load_dotenv()
groq_client = Groq(api_key=os.environ["GROQ_API_KEY"])

ANSWER_MODEL = "llama-3.1-8b-instant"


def retrieve(collection, query: str, k: int = 5) -> list[tuple[str, dict]]:
    """Return the k most relevant (text, metadata) pairs for a query."""
    q_emb = embedder.encode([query]).tolist()
    results = collection.query(query_embeddings=q_emb, n_results=k)
    return list(zip(results["documents"][0], results["metadatas"][0]))


def _explicit_page_chunks(collection, query: str) -> list[tuple[str, dict]]:
    """Return chunks for prompts like 'page 23 of L01_introduction.pdf'."""
    page_match = re.search(r"\bpage\s+(\d+)\b", query, flags=re.IGNORECASE)
    if not page_match:
        return []

    page_num = int(page_match.group(1))
    source_match = re.search(r"([\w.-]+\.pdf)", query, flags=re.IGNORECASE)
    source_name = source_match.group(1).lower() if source_match else None

    try:
        results = collection.get(
            where={"page": page_num},
            include=["documents", "metadatas"],
        )
    except Exception:
        return []

    chunks = []
    for text, meta in zip(results.get("documents", []), results.get("metadatas", [])):
        if source_name and meta.get("source", "").lower() != source_name:
            continue
        chunks.append((text, meta))
    return chunks


def _question_needs_vision(query: str) -> bool:
    """Only spend vision calls on visual or page-specific questions."""
    visual_terms = (
        "page",
        ".pdf",
        "plot",
        "graph",
        "chart",
        "figure",
        "image",
        "picture",
        "diagram",
        "flowchart",
        "visual",
        "screenshot",
    )
    query_lower = query.lower()
    return any(term in query_lower for term in visual_terms)


def _with_lazy_vision(
    chunks: list[tuple[str, dict]],
    question: str,
    allowed_pages: set[tuple[str, int]] | None = None,
) -> list[tuple[str, dict]]:
    """Add cached visual descriptions only for retrieved pages with images."""
    if not _question_needs_vision(question):
        return chunks

    enriched = []
    seen_visual_pages = set()

    for text, meta in chunks:
        page = meta.get("page")
        source = meta.get("source")
        pdf_path = meta.get("path")
        has_images = bool(meta.get("has_images"))
        visual_key = (source, page)

        if allowed_pages and visual_key not in allowed_pages:
            enriched.append((text, meta))
            continue

        if has_images and pdf_path and visual_key not in seen_visual_pages:
            if os.path.exists(pdf_path):
                vision_desc = describe_pdf_page(pdf_path, int(page))
                text = f"{text}\n\n[Visual content on this page]: {vision_desc}"
                seen_visual_pages.add(visual_key)

        enriched.append((text, meta))
    return enriched


def answer_question(
    collection,
    question: str,
    k: int = 5,
    model: str = ANSWER_MODEL,
    verbose: bool = True,
    hint_mode: bool = False,
) -> str:
    """
    Retrieve relevant chunks and answer the question using the LLM.

    hint_mode=True: the system will guide rather than directly answer
                    (used for assignment/homework questions).
    """
    chunks = retrieve(collection, question, k=k)
    explicit_chunks = _explicit_page_chunks(collection, question)
    explicit_pages = set()
    if explicit_chunks:
        explicit_pages = {
            (meta.get("source"), meta.get("page"))
            for _, meta in explicit_chunks
        }
        if _question_needs_vision(question):
            chunks = explicit_chunks
        else:
            chunks = explicit_chunks + [
                (text, meta)
                for text, meta in chunks
                if (meta.get("source"), meta.get("page")) not in explicit_pages
            ]
    chunks = _with_lazy_vision(
        chunks,
        question,
        allowed_pages=explicit_pages if explicit_pages else None,
    )

    context = ""
    for text, meta in chunks:
        page = meta.get("page", "?")
        source = meta.get("source", "unknown")
        context += f"[Source: {source}, page {page}]\n{text}\n\n"

    if hint_mode:
        instruction = (
            "You are a study assistant helping a student understand course material. "
            "The student is working on an assignment or exercise. "
            "Do NOT give the direct answer. Instead, guide them with hints: "
            "point to the relevant concept, ask a leading question, or explain "
            "a related principle that will help them figure it out themselves. "
            "Always cite the source file and page number where the relevant material can be found."
        )
    else:
        instruction = (
            "You are a study assistant. Answer the question using ONLY the context below. "
            "If the answer is not in the context, say you don't know — do not make things up. "
            "Always cite the source file and page number for any claim you make."
        )

    prompt = f"""{instruction}

Context:
{context}
Question: {question}
"""

    try:
        response = groq_client.chat.completions.create(
            model=model,
            messages=[{"role": "user", "content": prompt}],
        )
    except Exception as exc:
        status = getattr(exc, "status_code", None)
        body = getattr(exc, "body", None)
        detail = f"Groq API error"
        if status:
            detail += f" ({status})"
        if body:
            detail += f": {body}"
        else:
            detail += f": {exc}"
        return detail

    if verbose:
        usage = response.usage
        print(
            f"[tokens] prompt={usage.prompt_tokens}  "
            f"completion={usage.completion_tokens}  "
            f"total={usage.total_tokens}  model={model}"
        )

    return response.choices[0].message.content
