"""Small local smoke test for the RAG layer.

Usage:
    python test_pipeline.py ../sample_course_notes.txt
"""

import sys
from pathlib import Path

from ingest import index_chunks
from rag import answer_question

file_path = Path(sys.argv[1] if len(sys.argv) > 1 else "../sample_course_notes.txt")
text = file_path.read_text(encoding="utf-8")
collection = index_chunks("course1_test", [{"source": file_path.name, "text": text}])
print(f"Indexed {collection.count()} chunks from {file_path.name}")
print(answer_question(collection, "What should I study before the assignment?"))
