"""Embedding + Chroma indexing utilities for Carlo & Co.

This is adapted from the RAG scripts your friend shared, but made reusable by
both scripts and the FastAPI service. It can index raw text sent by the Node
backend and can also load a local folder directly for experiments.
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import re
from pathlib import Path
from typing import Any, Dict, Iterable, List

import chromadb
import docx
from bs4 import BeautifulSoup
from pdf2image import convert_from_path
from pypdf import PdfReader
from pptx import Presentation
from sentence_transformers import SentenceTransformer

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
CHROMA_PATH = DATA_DIR / "chroma_db"
VISION_CACHE_FILE = DATA_DIR / "vision_cache.json"
MODEL_NAME = os.getenv("EMBEDDING_MODEL", "all-MiniLM-L6-v2")
VISION_MODEL = os.getenv("GROQ_VISION_MODEL", "meta-llama/llama-4-scout-17b-16e-instruct")

DATA_DIR.mkdir(parents=True, exist_ok=True)

embedder = SentenceTransformer(MODEL_NAME)
client = chromadb.PersistentClient(path=str(CHROMA_PATH))


def _load_vision_cache() -> Dict[str, str]:
    try:
        return json.loads(VISION_CACHE_FILE.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return {}


def _save_vision_cache(cache: Dict[str, str]) -> None:
    temporary = VISION_CACHE_FILE.with_suffix(".tmp")
    temporary.write_text(json.dumps(cache, indent=2), encoding="utf-8")
    temporary.replace(VISION_CACHE_FILE)


def _vision_cache_key(path: str | Path, page_num: int) -> str:
    pdf_path = Path(path).resolve()
    stat = pdf_path.stat()
    fingerprint = hashlib.sha256(
        f"{pdf_path}:{stat.st_size}:{stat.st_mtime_ns}".encode()
    ).hexdigest()[:20]
    return f"{fingerprint}:page:{page_num}"


def describe_pdf_page(path: str | Path, page_num: int, groq_client) -> str:
    """Render and describe one PDF page, caching the grounded vision result."""
    pdf_path = Path(path).resolve()
    if not pdf_path.is_file():
        raise FileNotFoundError(f"Uploaded PDF is unavailable: {pdf_path.name}")
    if page_num < 1:
        raise ValueError("Page numbers start at 1")

    cache = _load_vision_cache()
    cache_key = _vision_cache_key(pdf_path, page_num)
    if cache_key in cache:
        return cache[cache_key]

    images = convert_from_path(
        str(pdf_path),
        dpi=150,
        first_page=page_num,
        last_page=page_num,
        fmt="png",
        thread_count=1,
    )
    if not images:
        raise ValueError(f"Could not render page {page_num}")

    buffer = io.BytesIO()
    images[0].save(buffer, format="PNG")
    encoded = base64.b64encode(buffer.getvalue()).decode("ascii")
    response = groq_client.chat.completions.create(
        model=VISION_MODEL,
        max_tokens=1024,
        temperature=0.1,
        messages=[{
            "role": "user",
            "content": [
                {
                    "type": "image_url",
                    "image_url": {"url": f"data:image/png;base64,{encoded}"},
                },
                {
                    "type": "text",
                    "text": (
                        "This is a page from an uploaded university course PDF. "
                        "Describe only what is visible on this page. Explain any diagram, "
                        "flowchart, graph, table, figure, labels, relationships, or steps. "
                        "Transcribe important readable text. Do not add outside facts."
                    ),
                },
            ],
        }],
    )
    description = (response.choices[0].message.content or "").strip()
    cache[cache_key] = description
    _save_vision_cache(cache)
    return description


def pdf_image_pages(path: str | Path) -> tuple[int, set[int]]:
    """Return PDF page count and pages containing embedded raster images."""
    reader = PdfReader(str(path))
    image_pages = set()
    for index, page in enumerate(reader.pages, start=1):
        try:
            if list(page.images):
                image_pages.add(index)
        except Exception:
            continue
    return len(reader.pages), image_pages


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
        has_location = any(key in chunk for key in ("page", "slide", "section"))
        pieces = [chunk["text"]] if has_location and len(chunk["text"]) < 1200 else split_text(chunk["text"])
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
