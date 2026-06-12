"""FastAPI RAG microservice for Carlo & Co.

Run with:
    uvicorn rag_service:app --reload --port 8000

The Node backend can use this service automatically when it is running.
"""

from __future__ import annotations

import os
from typing import List, Optional

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from ingest import CHROMA_PATH, clean_collection_name, index_chunks, list_collections, get_collection
from rag import answer_question, generate_study_materials, groq_client_or_none

app = FastAPI(title="Carlo & Co RAG Service", version="0.1.0")


class TextFile(BaseModel):
    id: str
    name: str
    text: str
    mimeType: Optional[str] = None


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
        if file.text.strip():
            records.append({
                "file_id": file.id,
                "source": file.name,
                "mimeType": file.mimeType,
                "text": file.text,
            })
    collection = index_chunks(payload.courseId, records)
    return {
        "ok": True,
        "courseId": payload.courseId,
        "collection": clean_collection_name(payload.courseId),
        "fileCount": len(payload.files),
        "indexedFileCount": len(records),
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
