from ingest import load_folder, index_chunks
from rag import answer_question

folder = "course_files/course1"

chunks = load_folder(folder)
print(f"Extracted {len(chunks)} raw chunks")
if chunks:
    print(chunks[0])

collection = index_chunks("course1_test", chunks)
print(f"Indexed {collection.count()} pieces")

questions = [
    "What is this course about?",
    "What deadlines are mentioned?",
    "What is the capital of France?",  # should say "I don't know"
]

for q in questions:
    print("\nQ:", q)
    print("A:", answer_question(collection, q))