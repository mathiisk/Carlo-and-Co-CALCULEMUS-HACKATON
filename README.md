# 🎓 Calculemus — Personalized Study Agent

A study chatbot that answers questions from your course PDFs **without
hallucinating**, always citing the source file and page. It uses a RAG pipeline
(embeddings + ChromaDB) and a tool-calling agent that can also **visually analyze
diagrams/figures** on a page.

## Quick start (3 steps)

```bash
# 1. Install Python deps  (needs the poppler system package for diagram analysis;
#    on Ubuntu: sudo apt-get install poppler-utils)
pip install -r requirements.txt

# 2. Add your Groq API key
cp .env.example .env        # then edit .env and paste your key

# 3. Run the app
streamlit run minihack/app.py
```

Then in the browser:
1. Sidebar → **upload your PDFs** → **Process & Index** (or click **📚 Load
   sample course** to try the bundled example instantly).
2. Ask questions in the chat, e.g.
   - *"What concepts does lecture 2 cover?"*
   - *"What is on slide 1 of lecture 3?"*
   - *"Explain the diagram on page 3 of the transformers lecture."*

## How it works

| File | Role |
|------|------|
| `ingest.py` | Parses PDFs page-by-page (keeps page numbers), embeds chunks into ChromaDB, flags pages containing images, and renders+describes pages on demand via a Groq vision model. |
| `rag.py` | Retrieval: semantic search plus adjacent-page context. |
| `minihack/agent.py` | The agent: a tool-calling loop that chooses between semantic search, exact page lookup, document listing, and visual page analysis — then answers with citations. |
| `minihack/app.py` | Streamlit chat UI. |

The agent only uses the **free Groq API** and grounds every course-specific claim
in retrieved material.
