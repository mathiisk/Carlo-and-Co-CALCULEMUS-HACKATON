"""Retrieval and optional Groq-answer generation for Carlo & Co."""

from __future__ import annotations

import json
import os
from typing import Any, Dict, List

from dotenv import load_dotenv
from groq import Groq

from ingest import embedder

load_dotenv()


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
    primary = retrieve(collection, query, k=k)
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


def answer_question(
    collection,
    question: str,
    k: int = 4,
    model: str | None = None,
    use_context: bool = True,
) -> Dict[str, Any]:
    chunks = (
        retrieve_with_context(collection, question, k=k, context_radius=1)
        if use_context
        else retrieve(collection, question, k=k)
    )
    sources = [{
        "source": c["source"],
        "location": c["location"],
        "snippet": c["text"][:260],
    } for c in chunks]

    if not chunks:
        return {
            "answer": "I could not find enough evidence in the uploaded files to answer this confidently.",
            "confidence": "low",
            "sources": [],
            "mode": "retrieval",
        }

    client = groq_client_or_none()
    if client is None:
        # Works without API keys: return the most relevant chunks as a grounded answer.
        preview = " ".join(c["text"] for c in chunks[:2])[:900]
        return {
            "answer": preview,
            "confidence": "medium",
            "sources": sources,
            "mode": "retrieval_only_no_llm_key",
        }

    context = ""
    for c in chunks:
        context += f"[Source: {c['source']}, location: {c['location']}]\n{c['text']}\n\n"

    prompt = f"""You are Carlo, a study assistant. Answer the question using ONLY the context below.
If the answer is not in the context, say you do not know and suggest what file the student should upload.
Always cite the source file and page/slide/section/chunk for every factual claim.
Use a clear, student-friendly explanation.

Context:
{context}

Question: {question}
"""

    response = client.chat.completions.create(
        model=model or os.getenv("GROQ_MODEL", "llama-3.3-70b-versatile"),
        messages=[{"role": "user", "content": prompt}],
        temperature=0.2,
    )

    return {
        "answer": response.choices[0].message.content,
        "confidence": "high" if len(chunks) >= 3 else "medium",
        "sources": sources,
        "mode": "groq_rag",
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
