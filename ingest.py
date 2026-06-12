import os
import io
import json
import base64
from pypdf import PdfReader
from pptx import Presentation
import docx
from bs4 import BeautifulSoup
from sentence_transformers import SentenceTransformer
import chromadb

embedder = SentenceTransformer("all-MiniLM-L6-v2")

# Absolute path so the same DB is used no matter the working directory
# (e.g. when Streamlit runs the app from inside minihack/).
_REPO_ROOT = os.path.dirname(os.path.abspath(__file__))
_CHROMA_PATH = os.path.join(_REPO_ROOT, "data", "chroma_db")
client = chromadb.PersistentClient(path=_CHROMA_PATH)


# ---------------------------------------------------------------------------
# Vision: lazily describe image/diagram-bearing PDF pages (Groq vision model).
# We do NOT caption every page at ingest (rate limits) — at ingest we only flag
# which pages contain images; the agent renders + describes a page on demand.
# ---------------------------------------------------------------------------
VISION_MODEL = "meta-llama/llama-4-scout-17b-16e-instruct"
_VISION_CACHE_FILE = os.path.join(_REPO_ROOT, "data", "vision_cache.json")


def _page_has_images(page):
    """True if the PDF page embeds image XObjects (likely a diagram/figure)."""
    try:
        resources = page.get("/Resources")
        if not resources:
            return False
        xobjects = resources.get("/XObject")
        if not xobjects:
            return False
        for key in xobjects:
            if xobjects[key].get("/Subtype") == "/Image":
                return True
    except Exception:
        pass
    return False


def _load_vision_cache():
    if os.path.exists(_VISION_CACHE_FILE):
        try:
            with open(_VISION_CACHE_FILE, encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            return {}
    return {}


def _save_vision_cache(cache):
    os.makedirs(os.path.dirname(_VISION_CACHE_FILE), exist_ok=True)
    with open(_VISION_CACHE_FILE, "w", encoding="utf-8") as f:
        json.dump(cache, f, indent=2)


def describe_pdf_page(path, page_num):
    """
    Render one PDF page to an image and return a vision-model description of
    its diagrams/figures/tables. Cached to disk so repeats are free.
    """
    # Imported lazily so ingest works even if vision deps/keys are absent.
    from pdf2image import convert_from_path
    from groq import Groq

    source_name = os.path.basename(path)
    cache_key = f"{source_name}::page{page_num}"
    cache = _load_vision_cache()
    if cache_key in cache:
        return cache[cache_key]

    imgs = convert_from_path(path, dpi=150, first_page=page_num, last_page=page_num)
    if not imgs:
        return ""
    buf = io.BytesIO()
    imgs[0].save(buf, format="PNG")
    b64 = base64.b64encode(buf.getvalue()).decode()

    groq_client = Groq(api_key=os.environ["GROQ_API_KEY"])
    response = groq_client.chat.completions.create(
        model=VISION_MODEL,
        max_tokens=1024,
        messages=[{
            "role": "user",
            "content": [
                {"type": "image_url",
                 "image_url": {"url": f"data:image/png;base64,{b64}"}},
                {"type": "text",
                 "text": (
                     "This is a page from a university lecture PDF. Describe everything "
                     "you see in detail. If there is a diagram, flowchart, graph, table "
                     "or figure: explain its structure, the relationships or steps it "
                     "shows, and what concept or algorithm it illustrates. Include any "
                     "readable text verbatim. Be thorough and concrete.")},
            ],
        }],
    )
    desc = response.choices[0].message.content.strip()
    cache[cache_key] = desc
    _save_vision_cache(cache)
    return desc


def extract_pdf(path):
    abs_path = os.path.abspath(path)
    reader = PdfReader(abs_path)
    source = os.path.basename(abs_path)
    chunks = []
    for i, page in enumerate(reader.pages):
        text = (page.extract_text() or "").strip()
        has_images = _page_has_images(page)
        # Keep image-only pages (e.g. a full-slide diagram) so they're retrievable;
        # the agent can analyze them visually on demand.
        if not text and has_images:
            text = "[This page contains a diagram/figure with little text. " \
                   "Ask about this page to have its visual content analyzed.]"
        elif not text:
            continue
        chunks.append({
            "text": text,
            "page": i + 1,
            "source": source,
            "path": abs_path,
            "has_images": has_images,
        })
    return chunks


def extract_pptx(path):
    prs = Presentation(path)
    chunks = []
    for i, slide in enumerate(prs.slides):
        texts = [shape.text for shape in slide.shapes if shape.has_text_frame]
        text = "\n".join(texts)
        if text.strip():
            chunks.append({"text": text, "slide": i + 1, "source": os.path.basename(path)})
    return chunks


def extract_docx(path):
    doc = docx.Document(path)
    paragraphs = [p.text for p in doc.paragraphs if p.text.strip()]
    
    # Group paragraphs into chunks (similar to page/slide extraction)
    chunks = []
    chunk_size = 5  # paragraphs per chunk
    for i in range(0, len(paragraphs), chunk_size):
        group = paragraphs[i:i+chunk_size]
        text = "\n".join(group)
        if text.strip():
            section_num = (i // chunk_size) + 1
            chunks.append({"text": text, "section": section_num, "source": os.path.basename(path)})
    
    return chunks


def extract_html(path):
    with open(path, encoding="utf-8") as f:
        soup = BeautifulSoup(f.read(), "html.parser")

    for tag in soup(["script", "style", "nav", "footer"]):
        tag.decompose()

    chunks = []
    current_heading = "Introduction"
    for el in soup.find_all(["h1", "h2", "h3", "p", "li"]):
        text = el.get_text(strip=True)
        if not text:
            continue
        if el.name in ("h1", "h2", "h3"):
            current_heading = text
        else:
            chunks.append({
                "text": text,
                "section": current_heading,
                "source": os.path.basename(path),
            })
    return chunks


def load_folder(folder_path):
    all_chunks = []
    for fname in os.listdir(folder_path):
        fpath = os.path.join(folder_path, fname)
        if not os.path.isfile(fpath):
            continue
        lower = fname.lower()
        if lower.endswith(".pdf"):
            all_chunks.extend(extract_pdf(fpath))
        elif lower.endswith(".pptx"):
            all_chunks.extend(extract_pptx(fpath))
        elif lower.endswith(".docx"):
            all_chunks.extend(extract_docx(fpath))
        elif lower.endswith((".html", ".htm")):
            all_chunks.extend(extract_html(fpath))
        elif lower.endswith((".txt", ".md")):
            with open(fpath, encoding="utf-8") as f:
                text = f.read()
            if text.strip():
                all_chunks.append({"text": text, "source": fname})
    return all_chunks


def split_text(text, max_chars=900, overlap=100):
    chunks = []
    start = 0
    while start < len(text):
        end = start + max_chars
        chunks.append(text[start:end])
        start = end - overlap
    return chunks


def index_chunks(course_name, raw_chunks):
    try:
        client.delete_collection(course_name)
    except Exception:
        pass
    collection = client.get_or_create_collection(name=course_name)

    docs, metadatas, ids = [], [], []
    counter = 0
    for chunk in raw_chunks:
        # for HTML, chunks are already small (per <p>/<li>) — don't re-split
        if "section" in chunk:
            pieces = [chunk["text"]]
        else:
            pieces = split_text(chunk["text"])

        for piece in pieces:
            meta = {k: v for k, v in chunk.items() if k != "text"}
            docs.append(piece)
            metadatas.append(meta)
            ids.append(f"{course_name}_{counter}")
            counter += 1

    if not docs:
        return collection

    embeddings = embedder.encode(docs).tolist()
    collection.add(documents=docs, embeddings=embeddings, metadatas=metadatas, ids=ids)
    return collection


def get_collection(course_name):
    return client.get_collection(name=course_name)