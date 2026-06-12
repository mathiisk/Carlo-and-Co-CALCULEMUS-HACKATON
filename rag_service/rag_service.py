"""FastAPI RAG microservice for Carlo & Co.

Run with:
    uvicorn rag_service:app --reload --port 8000

The Node backend can use this service automatically when it is running.
"""

from __future__ import annotations

import os
from typing import Any, Dict, List, Optional

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from deadlines import extract_deadlines
from ingest import (
    CHROMA_PATH,
    clean_collection_name,
    get_collection,
    index_chunks,
    list_collections,
    pdf_image_pages,
)
from rag import answer_question, generate_study_materials, groq_client_or_none

app = FastAPI(title="Carlo & Co RAG Service", version="0.1.0")


class TextFile(BaseModel):
    id: str
    name: str
    text: str
    mimeType: Optional[str] = None
    chunks: List[Dict[str, Any]] = Field(default_factory=list)
    path: Optional[str] = None


class IndexTextsPayload(BaseModel):
    courseId: str = "default_course"
    files: List[TextFile] = Field(default_factory=list)


class AnswerPayload(BaseModel):
    courseId: str = "default_course"
    question: str
    k: int = 4
    useContext: bool = True


class GeneratePayload(BaseModel):
    courseId: str = "default_course"
    files: List[TextFile] = Field(default_factory=list)
    flashcardCount: int = Field(default=16, ge=1, le=40)
    quizCount: int = Field(default=8, ge=1, le=20)


class DeadlinePayload(BaseModel):
    courseId: str = "default_course"
    files: List[TextFile] = Field(default_factory=list)


@app.get("/health")
def health():
    return {
        "ok": True,
        "service": "carlo-rag-service",
        "embeddingModel": os.getenv("EMBEDDING_MODEL", "all-MiniLM-L6-v2"),
        "hasGroqKey": groq_client_or_none() is not None,
        "chromaPath": str(CHROMA_PATH),
        "collections": list_collections(),
    }


@app.post("/index-texts")
def index_texts(payload: IndexTextsPayload):
    records = []
    for file in payload.files:
        page_count = 0
        image_pages = set()
        if file.path and file.mimeType == "application/pdf" and os.path.isfile(file.path):
            try:
                page_count, image_pages = pdf_image_pages(file.path)
            except Exception:
                page_count, image_pages = 0, set()

        indexed_pages = set()
        if file.chunks:
            for chunk in file.chunks:
                text = str(chunk.get("text") or "").strip()
                if text:
                    page = chunk.get("page")
                    if isinstance(page, int):
                        indexed_pages.add(page)
                    records.append({
                        **chunk,
                        "file_id": file.id,
                        "source": file.name,
                        "mimeType": file.mimeType,
                        "path": file.path,
                        "has_images": page in image_pages if isinstance(page, int) else False,
                        "text": text,
                    })
            for page in sorted(image_pages - indexed_pages):
                if page <= page_count:
                    records.append({
                        "file_id": file.id,
                        "source": file.name,
                        "mimeType": file.mimeType,
                        "path": file.path,
                        "page": page,
                        "has_images": True,
                        "text": "[This page contains visual content. Ask about this page to analyze it.]",
                    })
        elif file.text.strip():
            records.append({
                "file_id": file.id,
                "source": file.name,
                "mimeType": file.mimeType,
                "path": file.path,
                "text": file.text,
            })
    collection = index_chunks(payload.courseId, records)
    return {
        "ok": True,
        "courseId": payload.courseId,
        "collection": clean_collection_name(payload.courseId),
        "fileCount": len(payload.files),
        "indexedFileCount": len([file for file in payload.files if file.text.strip()]),
        "indexedChunkCount": collection.count(),
    }


@app.post("/answer")
def answer(payload: AnswerPayload):
    if not payload.question.strip():
        raise HTTPException(status_code=400, detail="question is required")
    try:
        collection = get_collection(payload.courseId)
    except Exception as exc:
        raise HTTPException(status_code=404, detail=f"No indexed collection found for {payload.courseId}. Upload files first or start the RAG service before uploading.") from exc
    return answer_question(
        collection,
        payload.question,
        k=payload.k,
        use_context=payload.useContext,
    )


@app.post("/generate-study-materials")
def generate(payload: GeneratePayload):
    files = [
        {"id": file.id, "name": file.name, "text": file.text}
        for file in payload.files
        if file.text.strip()
    ]
    if not files:
        raise HTTPException(status_code=400, detail="At least one file with extracted text is required")
    try:
        return generate_study_materials(
            files,
            flashcard_count=payload.flashcardCount,
            quiz_count=payload.quizCount,
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@app.post("/extract-deadlines")
def deadlines(payload: DeadlinePayload):
    client = groq_client_or_none()
    if client is None:
        raise HTTPException(status_code=503, detail="GROQ_API_KEY is required for AI deadline extraction")

    chunks = []
    for file in payload.files:
        if file.chunks:
            for chunk in file.chunks:
                text = str(chunk.get("text") or "").strip()
                if text:
                    chunks.append({**chunk, "text": text, "source": file.name})
        elif file.text.strip():
            chunks.append({"text": file.text, "source": file.name})

    return {
        "deadlines": extract_deadlines(
            chunks,
            client,
            model=os.getenv("GROQ_DEADLINE_MODEL", "llama-3.1-8b-instant"),
        ),
    }
