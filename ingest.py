import os
import base64
import json
from pypdf import PdfReader
from pdf2image import convert_from_path
from sentence_transformers import SentenceTransformer
import chromadb
from groq import Groq
from dotenv import load_dotenv

load_dotenv()

embedder = SentenceTransformer("all-MiniLM-L6-v2")
chroma_client = chromadb.PersistentClient(path="data/chroma_db")
groq_client = Groq(api_key=os.environ["GROQ_API_KEY"])

VISION_MODEL = "meta-llama/llama-4-scout-17b-16e-instruct"
VISION_TEXT_THRESHOLD = 100   # chars — pages with less text than this get vision treatment
IMAGE_CACHE_DIR = "data/page_images"
VISION_CACHE_FILE = "data/vision_cache.json"


# ---------------------------------------------------------------------------
# Vision cache — avoids re-running vision on re-index of unchanged files
# ---------------------------------------------------------------------------

def _load_vision_cache():
    if os.path.exists(VISION_CACHE_FILE):
        with open(VISION_CACHE_FILE, "r", encoding="utf-8") as f:
            return json.load(f)
    return {}


def _save_vision_cache(cache):
    os.makedirs(os.path.dirname(VISION_CACHE_FILE), exist_ok=True)
    with open(VISION_CACHE_FILE, "w", encoding="utf-8") as f:
        json.dump(cache, f, indent=2)


# ---------------------------------------------------------------------------
# Vision description
# ---------------------------------------------------------------------------

def describe_page_image(image, source: str, page_num: int) -> str:
    """Send a PIL image to the vision model and return a textual description."""
    import io
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    b64 = base64.b64encode(buf.getvalue()).decode()

    response = groq_client.chat.completions.create(
        model=VISION_MODEL,
        max_tokens=1024,
        messages=[{
            "role": "user",
            "content": [
                {
                    "type": "image_url",
                    "image_url": {"url": f"data:image/png;base64,{b64}"}
                },
                {
                    "type": "text",
                    "text": (
                        "This is a page from a university lecture PDF. "
                        "Describe everything you see in detail. "
                        "If there is a diagram, flowchart, graph, table, or figure: "
                        "explain its structure, the relationships or steps it shows, "
                        "and what concept or algorithm it likely illustrates. "
                        "If there is readable text, include it verbatim. "
                        "Be thorough — your description will be used for semantic search "
                        "so students can find this page by asking about its content."
                    )
                }
            ]
        }]
    )
    return response.choices[0].message.content.strip()


def describe_pdf_page(path: str, page_num: int) -> str:
    """Return a cached vision description for a single PDF page."""
    source_name = os.path.basename(path)
    cache_key = f"{source_name}::page{page_num}"
    vision_cache = _load_vision_cache()

    if cache_key in vision_cache:
        return vision_cache[cache_key]

    print(f"  [vision] {source_name} page {page_num}")
    imgs = convert_from_path(path, dpi=150, first_page=page_num, last_page=page_num)
    vision_desc = describe_page_image(imgs[0], source_name, page_num)
    vision_cache[cache_key] = vision_desc
    _save_vision_cache(vision_cache)
    return vision_desc


# ---------------------------------------------------------------------------
# Page-level image detection (pypdf)
# ---------------------------------------------------------------------------

def _page_has_images(page) -> bool:
    """Return True if the PDF page contains embedded image XObjects."""
    try:
        resources = page.get("/Resources")
        if not resources:
            return False
        xobjects = resources.get("/XObject")
        if not xobjects:
            return False
        for key in xobjects:
            obj = xobjects[key]
            if obj.get("/Subtype") == "/Image":
                return True
    except Exception:
        pass
    return False


# ---------------------------------------------------------------------------
# Main PDF extractor
# ---------------------------------------------------------------------------

def extract_pdf(path: str) -> list[dict]:
    """
    Extract one chunk per page from a PDF.

    Strategy per page:
      1. Try pypdf text extraction.
      2. Store whether the page contains images.
      3. Do not run vision here; vision is done lazily during question answering
         only if a retrieved page has an image.

    Returns a list of dicts with keys: text, page, source.
    """
    pdf_path = os.path.abspath(path)
    reader = PdfReader(pdf_path)
    source_name = os.path.basename(pdf_path)
    chunks = []

    for i, page in enumerate(reader.pages):
        text = (page.extract_text() or "").strip()
        has_images = _page_has_images(page)

        if not text and has_images:
            text = "[This page contains visual content. Ask about this specific page to analyze it.]"
        elif not text:
            continue

        chunks.append({
            "text": text,
            "page": i + 1,
            "source": source_name,
            "path": pdf_path,
            "has_images": has_images,
        })

    return chunks


# ---------------------------------------------------------------------------
# Folder loader — PDFs only
# ---------------------------------------------------------------------------

def load_folder(folder_path: str) -> list[dict]:
    all_chunks = []
    pdf_files = [
        f for f in os.listdir(folder_path)
        if f.lower().endswith(".pdf") and os.path.isfile(os.path.join(folder_path, f))
    ]
    print(f"Found {len(pdf_files)} PDF(s) in {folder_path}")
    for fname in pdf_files:
        fpath = os.path.join(folder_path, fname)
        print(f"Processing: {fname}")
        chunks = extract_pdf(fpath)
        print(f"  -> {len(chunks)} pages extracted")
        all_chunks.extend(chunks)
    return all_chunks


# ---------------------------------------------------------------------------
# Text splitter
# ---------------------------------------------------------------------------

def split_text(text: str, max_chars: int = 1500, overlap: int = 200) -> list[str]:
    chunks = []
    start = 0
    while start < len(text):
        end = start + max_chars
        chunks.append(text[start:end])
        if end >= len(text):
            break
        start = end - overlap
    return chunks


# ---------------------------------------------------------------------------
# ChromaDB indexing
# ---------------------------------------------------------------------------

def index_chunks(course_name: str, raw_chunks: list[dict]):
    try:
        chroma_client.delete_collection(course_name)
    except Exception:
        pass
    collection = chroma_client.get_or_create_collection(name=course_name)

    docs, metadatas, ids = [], [], []
    counter = 0

    for chunk in raw_chunks:
        for piece in split_text(chunk["text"]):
            meta = {k: v for k, v in chunk.items() if k != "text"}
            docs.append(piece)
            metadatas.append(meta)
            ids.append(f"{course_name}_{counter}")
            counter += 1

    if not docs:
        print("No documents to index.")
        return collection

    print(f"Embedding {len(docs)} chunks...")
    embeddings = embedder.encode(docs, show_progress_bar=True).tolist()
    collection.add(documents=docs, embeddings=embeddings, metadatas=metadatas, ids=ids)
    print(f"Indexed {collection.count()} chunks into collection '{course_name}'")
    return collection


def get_collection(course_name: str):
    return chroma_client.get_collection(name=course_name)
