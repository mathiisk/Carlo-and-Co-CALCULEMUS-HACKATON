import os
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


def extract_pdf(path):
    reader = PdfReader(path)
    chunks = []
    for i, page in enumerate(reader.pages):
        text = page.extract_text() or ""
        if text.strip():
            chunks.append({"text": text, "page": i + 1, "source": os.path.basename(path)})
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