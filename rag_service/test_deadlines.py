import json
import unittest
from types import SimpleNamespace

from deadlines import clean_deadlines, extract_deadlines, find_candidate_chunks


class FakeCompletions:
    def create(self, **_kwargs):
        content = json.dumps({
            "deadlines": [{
                "passage": 1,
                "date": "2026-06-30",
                "task": "Submit assignment 2",
                "topic": "sequence labelling",
            }],
        })
        return SimpleNamespace(
            choices=[SimpleNamespace(message=SimpleNamespace(content=content))],
        )


class DeadlineTests(unittest.TestCase):
    def test_candidate_filter_requires_a_date_and_deadline_language(self):
        chunks = [
            {"source": "course.pdf", "page": 1, "text": "Submit assignment 2 by June 30, 2026."},
            {"source": "paper.pdf", "page": 2, "text": "Published in June 2020."},
        ]
        self.assertEqual(len(find_candidate_chunks(chunks)), 1)

    def test_extracts_source_location_and_iso_date(self):
        chunks = [{
            "source": "assignment.pdf",
            "page": 4,
            "text": "The deadline is June 30, 2026. Submit assignment 2.",
        }]
        client = SimpleNamespace(chat=SimpleNamespace(completions=FakeCompletions()))
        self.assertEqual(extract_deadlines(chunks, client), [{
            "date": "2026-06-30",
            "task": "Submit assignment 2",
            "topic": "sequence labelling",
            "source": "assignment.pdf",
            "location": 4,
        }])

    def test_clean_deadlines_rejects_invalid_dates(self):
        self.assertEqual(clean_deadlines([{
            "date": "June 30",
            "task": "Submit assignment",
            "source": "assignment.pdf",
        }]), [])


if __name__ == "__main__":
    unittest.main()
