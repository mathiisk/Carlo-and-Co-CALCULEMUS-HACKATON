from ingest import load_folder, index_chunks
from rag import answer_question

folder = "course_files/course1"

chunks = load_folder(folder)
print(f"\nExtracted {len(chunks)} pages total")
if chunks:
    print("First chunk preview:")
    print(f"  source={chunks[0]['source']}  page={chunks[0]['page']}")
    print(f"  text[:200]={chunks[0]['text'][:200]!r}")

collection = index_chunks("course1_test", chunks)
print(f"\nIndexed {collection.count()} chunks\n")

questions = [
    ("What is this course about?", False),
    ("What deadlines are mentioned?", False),
    ("What is the capital of France?", False),       # should say "I don't know"
    ("Solve exercise 2 for me.", True),              # hint mode — no direct answer
    ("What kind of plot is on page 23 of L01_introduction.pdf?", False)
]

for q, hint in questions:
    mode_label = "[HINT MODE]" if hint else ""
    print(f"Q {mode_label}: {q}")
    print("A:", answer_question(collection, q, hint_mode=hint))
    print()