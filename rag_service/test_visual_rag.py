import os
import unittest
from unittest.mock import ANY, patch

os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")

from rag import _explicit_location, analyze_page_visual


class FakeCollection:
    metadata = {
        "source": "L03_vector_semantics.pdf",
        "page": 57,
        "path": "/tmp/L03_vector_semantics.pdf",
        "has_images": True,
    }

    def get(self, include=None, where=None):
        if include == ["metadatas"]:
            return {"metadatas": [self.metadata]}
        if where == {"source": self.metadata["source"]}:
            return {
                "documents": ["LIMITATIONS OF WORD2VEC"],
                "metadatas": [self.metadata],
            }
        return {"documents": [], "metadatas": []}


class VisualRagTests(unittest.TestCase):
    def test_parses_page_reference_in_either_order(self):
        self.assertEqual(
            _explicit_location("show the diagram on page 57 of L03"),
            ("L03", 57),
        )
        self.assertEqual(
            _explicit_location("L03_vector_semantics.pdf page 57"),
            ("L03_vector_semantics.pdf", 57),
        )

    @patch("rag.describe_pdf_page", return_value="A diagram showing static embeddings.")
    def test_visual_analysis_enriches_the_exact_page(self, describe):
        message, chunks = analyze_page_visual(
            FakeCollection(),
            "L03",
            57,
            client=object(),
        )
        self.assertIn("A diagram showing static embeddings.", message)
        self.assertIn("[Visual analysis]", chunks[0]["text"])
        describe.assert_called_once_with(
            "/tmp/L03_vector_semantics.pdf",
            57,
            ANY,
        )


if __name__ == "__main__":
    unittest.main()
