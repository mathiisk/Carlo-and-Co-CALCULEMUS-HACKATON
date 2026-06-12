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
    "Which page in the book introduces Regular Expressions?",
    "What is on the course website's schedule?",
]

for q in questions:
    print("\nQ:", q)
    print("A:", answer_question(collection, q))