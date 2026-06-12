"""Embedding + Chroma indexing utilities for Carlo & Co.

This is adapted from the RAG scripts your friend shared, but made reusable by
both scripts and the FastAPI service. It can index raw text sent by the Node
backend and can also load a local folder directly for experiments.
"""

from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any, Dict, Iterable, List

import chromadb
import docx
from bs4 import BeautifulSoup
from pypdf import PdfReader
from pptx import Presentation
from sentence_transformers import SentenceTransformer

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
CHROMA_PATH = DATA_DIR / "chroma_db"
MODEL_NAME = os.getenv("EMBEDDING_MODEL", "all-MiniLM-L6-v2")

DATA_DIR.mkdir(parents=True, exist_ok=True)

embedder = SentenceTransformer(MODEL_NAME)
client = chromadb.PersistentClient(path=str(CHROMA_PATH))


def clean_collection_name(name: str) -> str:
    """Chroma collection names need to be simple and 3+ characters."""
    cleaned = re.sub(r"[^a-zA-Z0-9_-]+", "_", name or "default_course").strip("_")
    if len(cleaned) < 3:
        cleaned = f"course_{cleaned or 'default'}"
    return cleaned[:63]


def extract_pdf(path: str | Path) -> List[Dict[str, Any]]:
    reader = PdfReader(str(path))
    chunks = []
    for i, page in enumerate(reader.pages):
        text = page.extract_text() or ""
        if text.strip():
            chunks.append({"text": text, "page": i + 1, "source": Path(path).name})
    return chunks


def extract_pptx(path: str | Path) -> List[Dict[str, Any]]:
    prs = Presentation(str(path))
    chunks = []
    for i, slide in enumerate(prs.slides):
        texts = [shape.text for shape in slide.shapes if getattr(shape, "has_text_frame", False)]
        text = "\n".join(t for t in texts if t.strip())
        if text.strip():
            chunks.append({"text": text, "slide": i + 1, "source": Path(path).name})
    return chunks


def extract_docx(path: str | Path) -> List[Dict[str, Any]]:
    document = docx.Document(str(path))
    paragraphs = [p.text for p in document.paragraphs if p.text.strip()]
    chunks = []
    paragraphs_per_chunk = 5
    for index in range(0, len(paragraphs), paragraphs_per_chunk):
        text = "\n".join(paragraphs[index:index + paragraphs_per_chunk])
        if text.strip():
            chunks.append({
                "text": text,
                "section": (index // paragraphs_per_chunk) + 1,
                "source": Path(path).name,
            })
    return chunks


def extract_html(path: str | Path) -> List[Dict[str, Any]]:
    with open(path, encoding="utf-8", errors="ignore") as f:
        soup = BeautifulSoup(f.read(), "html.parser")

    for tag in soup(["script", "style", "nav", "footer"]):
        tag.decompose()

    chunks = []
    current_heading = "Introduction"
    for el in soup.find_all(["h1", "h2", "h3", "p", "li"]):
        text = el.get_text(" ", strip=True)
        if not text:
            continue
        if el.name in ("h1", "h2", "h3"):
            current_heading = text
        else:
            chunks.append({"text": text, "section": current_heading, "source": Path(path).name})
    return chunks


def load_folder(folder_path: str | Path) -> List[Dict[str, Any]]:
    all_chunks = []
    folder = Path(folder_path)
    for fpath in folder.iterdir():
        if not fpath.is_file():
            continue
        lower = fpath.name.lower()
        if lower.endswith(".pdf"):
            all_chunks.extend(extract_pdf(fpath))
        elif lower.endswith(".pptx"):
            all_chunks.extend(extract_pptx(fpath))
        elif lower.endswith(".docx"):
            all_chunks.extend(extract_docx(fpath))
        elif lower.endswith((".html", ".htm")):
            all_chunks.extend(extract_html(fpath))
        elif lower.endswith((".txt", ".md")):
            text = fpath.read_text(encoding="utf-8", errors="ignore")
            if text.strip():
                all_chunks.append({"text": text, "source": fpath.name})
    return all_chunks


def split_text(text: str, max_chars: int = 900, overlap: int = 120) -> List[str]:
    text = re.sub(r"\s+", " ", text or " ").strip()
    if not text:
        return []

    chunks = []
    start = 0
    while start < len(text):
        end = min(start + max_chars, len(text))
        # Prefer breaking on sentence-ish boundaries near the target length.
        if end < len(text):
            boundary = max(text.rfind(". ", start, end), text.rfind("\n", start, end))
            if boundary > start + max_chars * 0.55:
                end = boundary + 1
        piece = text[start:end].strip()
        if piece:
            chunks.append(piece)
        if end >= len(text):
            break
        start = max(0, end - overlap)
    return chunks


def normalise_raw_chunks(records: Iterable[Dict[str, Any]]) -> List[Dict[str, Any]]:
    chunks: List[Dict[str, Any]] = []
    for record in records:
        text = str(record.get("text") or "").strip()
        if not text:
            continue
        source = record.get("source") or record.get("name") or record.get("originalName") or "uploaded file"
        meta = {k: v for k, v in record.items() if k != "text" and v is not None}
        meta["source"] = source
        chunks.append({"text": text, **meta})
    return chunks


def index_chunks(course_name: str, raw_chunks: List[Dict[str, Any]]):
    collection_name = clean_collection_name(course_name)
    try:
        client.delete_collection(collection_name)
    except Exception:
        pass
    collection = client.get_or_create_collection(name=collection_name)

    docs, metadatas, ids = [], [], []
    counter = 0
    for chunk in normalise_raw_chunks(raw_chunks):
        pieces = [chunk["text"]] if "section" in chunk and len(chunk["text"]) < 1200 else split_text(chunk["text"])
        for piece_index, piece in enumerate(pieces):
            meta = {k: v for k, v in chunk.items() if k != "text"}
            meta["chunk"] = piece_index + 1
            docs.append(piece)
            metadatas.append(meta)
            ids.append(f"{collection_name}_{counter}")
            counter += 1

    if docs:
        embeddings = embedder.encode(docs).tolist()
        collection.add(documents=docs, embeddings=embeddings, metadatas=metadatas, ids=ids)
    return collection


def get_collection(course_name: str):
    return client.get_collection(name=clean_collection_name(course_name))


def list_collections() -> List[str]:
    return [c.name for c in client.list_collections()]
