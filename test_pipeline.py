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
    print("\n" + "="*80)
    print("Q:", q)
    print("="*80)
    
    # Answer without context
    print("\n[WITHOUT CONTEXT]")
    answer_without = answer_question(collection, q, use_context=False, verbose=False)
    print(answer_without)
    
    # Answer with context
    print("\n[WITH ADJACENT CONTEXT]")
    answer_with = answer_question(collection, q, use_context=True, verbose=False)
    print(answer_with)
    
    print()