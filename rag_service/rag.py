"""Retrieval and optional Groq-answer generation for Carlo & Co."""

from __future__ import annotations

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


def answer_question(collection, question: str, k: int = 4, model: str | None = None) -> Dict[str, Any]:
    chunks = retrieve(collection, question, k=k)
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
        model=model or os.getenv("GROQ_MODEL", "llama-3.1-8b-instant"),
        messages=[{"role": "user", "content": prompt}],
        temperature=0.2,
    )

    return {
        "answer": response.choices[0].message.content,
        "confidence": "high" if len(chunks) >= 3 else "medium",
        "sources": sources,
        "mode": "groq_rag",
    }
