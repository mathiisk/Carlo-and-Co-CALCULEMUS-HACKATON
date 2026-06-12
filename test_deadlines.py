# from ingest import load_folder
# from deadlines import get_or_extract_deadlines

# chunks = load_folder("course_files/course1")
# deadlines = get_or_extract_deadlines(chunks, course_name="course1", force=False)  # force=True to rerun with new cleaning

# print(f"\n{len(deadlines)} deadlines:\n")
# for d in deadlines:
#     print(f"{d['date']:>8} | {d['task']:<55} | {d['topic']}")


# deadline_test.py
from deadlines import load_deadlines

deadlines = load_deadlines("course1")

print(f"\n{len(deadlines)} deadlines:\n")
for d in deadlines:
    print(f"{d['date']:>8} | {d['task']:<55} | {d['topic']}")