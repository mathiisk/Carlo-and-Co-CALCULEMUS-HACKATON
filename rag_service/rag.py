"""Retrieval and optional Groq-answer generation for Carlo & Co."""

from __future__ import annotations

import json
import os
import re
from typing import Any, Dict, List

from dotenv import load_dotenv
from groq import Groq

from ingest import describe_pdf_page, embedder

load_dotenv()

MAX_TOOL_ITERS = 5
MAX_RETRIEVAL_DISTANCE = float(os.getenv("RAG_MAX_DISTANCE", "1.15"))
INSUFFICIENT_EVIDENCE_ANSWER = (
    "Sorry, I don't have enough knowledge in the files you uploaded to answer this question."
)

SYSTEM_PROMPT = """You are Carlo, a clear university study tutor.
Always retrieve uploaded course material before answering.

Use get_specific_page for a named document and page, slide, or section.
Use search_course_materials for conceptual questions and list_documents to
resolve vague document references. For a diagram, figure, graph, chart, table,
image, screenshot, or other visual on a PDF page, use analyze_page_visual.

Answer using only facts supported by retrieved text or the visual analysis of
the uploaded page. Cite the file and page, slide, or section. Do not answer from
general knowledge. If relevant evidence is unavailable, reply exactly:
"Sorry, I don't have enough knowledge in the files you uploaded to answer this question."

Never fabricate citations, deadlines, assignment details, or visual content.
Keep answers clear, concise, and student-friendly."""

TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "search_course_materials",
            "description": "Semantic search over course materials with adjacent context.",
            "parameters": {
                "type": "object",
                "properties": {"query": {"type": "string"}},
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_specific_page",
            "description": "Fetch an exact page, slide, or section from a named document.",
            "parameters": {
                "type": "object",
                "properties": {
                    "source": {"type": "string"},
                    "page": {"type": "string"},
                },
                "required": ["source", "page"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "list_documents",
            "description": "List indexed course document filenames.",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "analyze_page_visual",
            "description": (
                "Render and inspect a specific uploaded PDF page. Use for diagrams, "
                "figures, graphs, charts, tables, screenshots, or other visual content."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "source": {"type": "string"},
                    "page": {"type": "string"},
                },
                "required": ["source", "page"],
            },
        },
    },
]


def groq_client_or_none():
    api_key = os.getenv("GROQ_API_KEY", "").strip()
    if not api_key:
        return None
    return Groq(api_key=api_key)


def retrieve(collection, query: str, k: int = 4) -> List[Dict[str, Any]]:
    q_emb = embedder.encode([query]).tolist()
    results = collection.query(query_embeddings=q_emb, n_results=k)
    docs = results.get("documents", [[]])[0]
    metas = results.get("metadatas", [[]])[0]
    distances = results.get("distances", [[]])[0] if results.get("distances") else [None] * len(docs)
    retrieved = []
    for text, meta, distance in zip(docs, metas, distances):
        meta = meta or {}
        loc = meta.get("page") or meta.get("slide") or meta.get("section") or meta.get("chunk") or "?"
        retrieved.append({
            "text": text,
            "source": meta.get("source", "unknown source"),
            "location": loc,
            "metadata": meta,
            "distance": distance,
        })
    return retrieved


def relevant_chunks(chunks: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    return [
        chunk
        for chunk in chunks
        if chunk.get("distance") is None
        or float(chunk["distance"]) <= MAX_RETRIEVAL_DISTANCE
    ]


def _location_key(metadata: Dict[str, Any]) -> tuple:
    return (
        metadata.get("source", "unknown source"),
        metadata.get("page"),
        metadata.get("slide"),
        metadata.get("section"),
        metadata.get("chunk"),
    )


def _location_order(metadata: Dict[str, Any]) -> tuple:
    for rank, field in enumerate(("page", "slide", "chunk")):
        value = metadata.get(field)
        if isinstance(value, (int, float)):
            return (rank, float(value))
    section = metadata.get("section")
    if isinstance(section, (int, float)):
        return (3, float(section))
    return (4, str(section or ""))


def retrieve_with_context(
    collection,
    query: str,
    k: int = 4,
    context_radius: int = 1,
) -> List[Dict[str, Any]]:
    """Retrieve semantic matches plus neighboring chunks from the same source."""
    primary = relevant_chunks(retrieve(collection, query, k=k))
    if not primary:
        return []
    included = {_location_key(chunk["metadata"]) for chunk in primary}
    expanded = list(primary)

    for chunk in primary:
        source = chunk["source"]
        try:
            source_results = collection.get(where={"source": source})
        except Exception:
            continue

        documents = source_results.get("documents") or []
        metadatas = source_results.get("metadatas") or []
        source_chunks = sorted(
            zip(documents, metadatas),
            key=lambda item: _location_order(item[1] or {}),
        )
        target_key = _location_key(chunk["metadata"])

        for index, (text, metadata) in enumerate(source_chunks):
            metadata = metadata or {}
            if _location_key(metadata) != target_key:
                continue
            for offset in range(-context_radius, context_radius + 1):
                if offset == 0:
                    continue
                neighbor_index = index + offset
                if not 0 <= neighbor_index < len(source_chunks):
                    continue
                neighbor_text, neighbor_metadata = source_chunks[neighbor_index]
                neighbor_metadata = neighbor_metadata or {}
                neighbor_key = _location_key(neighbor_metadata)
                if neighbor_key in included:
                    continue
                included.add(neighbor_key)
                loc = (
                    neighbor_metadata.get("page")
                    or neighbor_metadata.get("slide")
                    or neighbor_metadata.get("section")
                    or neighbor_metadata.get("chunk")
                    or "?"
                )
                expanded.append({
                    "text": neighbor_text,
                    "source": neighbor_metadata.get("source", source),
                    "location": loc,
                    "metadata": neighbor_metadata,
                    "distance": None,
                })
            break

    return expanded


def _list_sources(collection) -> List[str]:
    got = collection.get(include=["metadatas"])
    return sorted({
        metadata.get("source", "unknown source")
        for metadata in (got.get("metadatas") or [])
        if metadata
    })


def _normalise_source(value: str) -> str:
    return re.sub(r"[^a-z0-9]", "", value.lower())


def _resolve_source(collection, source: str) -> str | None:
    sources = _list_sources(collection)
    requested = _normalise_source(source)
    exactish = [item for item in sources if requested in _normalise_source(item)]
    if len(exactish) == 1:
        return exactish[0]

    number_match = re.search(r"\d+", requested)
    if number_match:
        lecture_code = f"l{int(number_match.group()):02d}"
        numbered = [item for item in sources if lecture_code in _normalise_source(item)]
        if len(numbered) == 1:
            return numbered[0]
    return exactish[0] if exactish else None


def get_specific_page(collection, source: str, page: Any) -> List[Dict[str, Any]]:
    resolved = _resolve_source(collection, source)
    if not resolved:
        return []
    try:
        requested = int(page)
    except (TypeError, ValueError):
        requested = str(page)

    got = collection.get(where={"source": resolved})
    matches = []
    for text, metadata in zip(
        got.get("documents") or [],
        got.get("metadatas") or [],
    ):
        metadata = metadata or {}
        location = metadata.get("page") or metadata.get("slide") or metadata.get("section")
        if location == requested or str(location) == str(requested):
            matches.append({
                "text": text,
                "source": resolved,
                "location": location,
                "metadata": metadata,
                "distance": None,
            })
    return matches


def _explicit_location(question: str) -> tuple[str, int] | None:
    page_match = re.search(
        r"\b(?:page|slide|section)\s*(?:number\s*)?(\d+)\b",
        question,
        re.IGNORECASE,
    )
    source_match = re.search(r"\bL(?:ecture)?\s*0*(\d{1,3})\b", question, re.IGNORECASE)
    file_match = re.search(r"([\w .-]+\.(?:pdf|pptx|docx))", question, re.IGNORECASE)
    if not page_match or not (source_match or file_match):
        return None
    source = source_match.group(0) if source_match else file_match.group(1)
    return source, int(page_match.group(1))


def analyze_page_visual(
    collection,
    source: str,
    page: Any,
    client,
) -> tuple[str, List[Dict[str, Any]]]:
    chunks = get_specific_page(collection, source, page)
    if not chunks:
        return "No matching uploaded PDF page was found.", []

    metadata = chunks[0]["metadata"]
    pdf_path = metadata.get("path")
    if not pdf_path:
        return "The uploaded PDF path is unavailable, so this page cannot be rendered.", chunks
    try:
        page_number = int(page)
        description = describe_pdf_page(pdf_path, page_number, client)
    except Exception as exc:
        return f"Could not analyze this PDF page visually: {exc}", chunks

    enriched = [{
        **chunk,
        "text": f"{chunk['text']}\n\n[Visual analysis]\n{description}",
    } for chunk in chunks]
    return (
        f"[Visual analysis of {chunks[0]['source']}, page {page_number}]\n{description}",
        enriched,
    )


def _format_chunks(chunks: List[Dict[str, Any]]) -> str:
    if not chunks:
        return "No matching course material found."
    return "\n\n".join(
        f"[Source: {chunk['source']}, page/slide/section {chunk['location']}]\n{chunk['text']}"
        for chunk in chunks
    )


def _source_payload(chunks: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    unique = {}
    for chunk in chunks:
        key = (chunk["source"], str(chunk["location"]))
        unique[key] = {
            "source": chunk["source"],
            "location": chunk["location"],
            "snippet": chunk["text"][:260],
        }
    return list(unique.values())


def _exact_page_preview(chunk: Dict[str, Any]) -> str:
    lines = []
    for raw_line in str(chunk.get("text") or "").splitlines():
        line = re.sub(r"\s+", " ", raw_line).strip()
        if not line or re.fullmatch(r"(?:Suzan Verberne\s*)?20\d{2}\d*", line, re.IGNORECASE):
            continue
        is_bullet = bool(re.match(r"^[➢•*-]", line))
        cleaned = line.strip("➢•-* ")
        if lines and not is_bullet:
            lines[-1] = f"{lines[-1]} {cleaned}"
        else:
            lines.append(cleaned)
    if not lines:
        return str(chunk.get("text") or "")[:900]

    heading = lines[0]
    details = []
    for line in lines[1:]:
        if line and line.lower() != heading.lower():
            details.append(line)
    details = details[:6]
    if not details:
        return heading
    return f"{heading}\n" + "\n".join(f"- {detail}" for detail in details)


def _dispatch_tool(collection, name: str, args: Dict[str, Any], client=None):
    if name == "search_course_materials":
        chunks = retrieve_with_context(
            collection,
            str(args.get("query") or ""),
            k=4,
            context_radius=1,
        )
        return _format_chunks(chunks), chunks
    if name == "get_specific_page":
        chunks = get_specific_page(collection, args.get("source", ""), args.get("page"))
        message = _format_chunks(chunks)
        if not chunks:
            message = "No exact page matched. Use list_documents, then try the real filename."
        return message, chunks
    if name == "list_documents":
        return "\n".join(_list_sources(collection)) or "No documents indexed.", []
    if name == "analyze_page_visual":
        if client is None:
            return "Visual analysis requires GROQ_API_KEY.", []
        return analyze_page_visual(
            collection,
            args.get("source", ""),
            args.get("page"),
            client,
        )
    return f"Unknown tool: {name}", []


def answer_with_agent(collection, question: str, client, model: str) -> Dict[str, Any]:
    exact_location = _explicit_location(question)
    if not exact_location and not relevant_chunks(retrieve(collection, question, k=4)):
        return {
            "answer": INSUFFICIENT_EVIDENCE_ANSWER,
            "confidence": "low",
            "sources": [],
            "mode": "insufficient_evidence",
        }

    messages = [
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user", "content": question},
    ]
    used_chunks: List[Dict[str, Any]] = []

    for _ in range(MAX_TOOL_ITERS):
        response = client.chat.completions.create(
            model=model,
            messages=messages,
            tools=TOOLS,
            tool_choice="auto",
            temperature=0.3,
        )
        message = response.choices[0].message
        if not message.tool_calls:
            return {
                "answer": message.content or "I could not produce an answer.",
                "confidence": "high" if used_chunks else "low",
                "sources": _source_payload(used_chunks),
                "mode": "groq_tool_agent",
            }

        messages.append({
            "role": "assistant",
            "content": message.content or "",
            "tool_calls": [
                {
                    "id": call.id,
                    "type": "function",
                    "function": {
                        "name": call.function.name,
                        "arguments": call.function.arguments,
                    },
                }
                for call in message.tool_calls
            ],
        })
        for call in message.tool_calls:
            try:
                args = json.loads(call.function.arguments or "{}")
            except json.JSONDecodeError:
                args = {}
            result, chunks = _dispatch_tool(collection, call.function.name, args, client)
            used_chunks.extend(chunks)
            messages.append({
                "role": "tool",
                "tool_call_id": call.id,
                "name": call.function.name,
                "content": result,
            })

    final = client.chat.completions.create(
        model=model,
        messages=messages + [{
            "role": "user",
            "content": "Give the best grounded answer now using the material retrieved.",
        }],
        temperature=0.3,
    )
    return {
        "answer": final.choices[0].message.content,
        "confidence": "high" if used_chunks else "low",
        "sources": _source_payload(used_chunks),
        "mode": "groq_tool_agent",
    }


def answer_question(
    collection,
    question: str,
    k: int = 4,
    model: str | None = None,
    use_context: bool = True,
) -> Dict[str, Any]:
    client = groq_client_or_none()
    selected_model = model or os.getenv("GROQ_MODEL", "llama-3.3-70b-versatile")
    if client is not None:
        return answer_with_agent(collection, question, client, selected_model)

    location_match = _explicit_location(question)
    chunks = (
        get_specific_page(collection, location_match[0], location_match[1])
        if location_match
        else (
        retrieve_with_context(collection, question, k=k, context_radius=1)
        if use_context
        else retrieve(collection, question, k=k)
        )
    )
    sources = [{
        "source": c["source"],
        "location": c["location"],
        "snippet": c["text"][:260],
    } for c in chunks]

    if not chunks:
        return {
            "answer": INSUFFICIENT_EVIDENCE_ANSWER,
            "confidence": "low",
            "sources": [],
            "mode": "insufficient_evidence",
        }

    preview = (
        _exact_page_preview(chunks[0])
        if location_match
        else " ".join(c["text"] for c in chunks[:2])[:900]
    )
    return {
        "answer": preview,
        "confidence": "high" if location_match and chunks else "medium",
        "sources": sources,
        "mode": "exact_location_no_llm_key" if location_match else "retrieval_only_no_llm_key",
    }


def generate_study_materials(
    files: List[Dict[str, str]],
    flashcard_count: int = 16,
    quiz_count: int = 8,
    model: str | None = None,
) -> Dict[str, Any]:
    client = groq_client_or_none()
    if client is None:
        raise RuntimeError("GROQ_API_KEY is required for LLM study-material generation")

    sections = []
    remaining_chars = 60000
    for file in files:
        text = file.get("text", "").strip()
        if text and remaining_chars > 0:
            excerpt = text[:min(18000, remaining_chars)]
            sections.append(f"[FILE: {file.get('name', 'unknown')}]\n{excerpt}")
            remaining_chars -= len(excerpt)
    if not sections:
        return {"flashcards": [], "quiz": [], "mode": "groq_generation"}

    prompt = f"""Create study materials using ONLY the uploaded document text below.
Return valid JSON with exactly two arrays: "flashcards" and "quiz".

Flashcard object:
- front: a specific question answerable from the documents
- back: a concise factual answer supported by the documents
- topic: a short topic label
- source: the exact file name
- type: "Concept", "Definition", "Process", "Formula", or "Detail"

Quiz object:
- question: a specific question answerable from the documents
- options: exactly 4 plausible, distinct options
- correctIndex: integer 0-3
- topic: a short topic label
- source: the exact file name
- explanation: why the correct option is correct, grounded in that file

Rules:
- Create at most {flashcard_count} flashcards and {quiz_count} quiz questions.
- Do not use generic prompts such as "What should you remember?"
- Do not invent facts, sources, or placeholder distractors.
- Every answer and correct option must be explicitly supported by the named source.
- Cover different useful concepts instead of repeating the same passage.
- If the documents do not support enough high-quality items, return fewer items.

Documents:
{chr(10).join(sections)}
"""
    response = client.chat.completions.create(
        model=model or os.getenv("GROQ_MODEL", "llama-3.3-70b-versatile"),
        messages=[{"role": "user", "content": prompt}],
        temperature=0.1,
        response_format={"type": "json_object"},
    )
    content = response.choices[0].message.content or "{}"
    result = json.loads(content)
    return {
        "flashcards": result.get("flashcards", []),
        "quiz": result.get("quiz", []),
        "mode": "groq_generation",
    }
