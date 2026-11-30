import unittest

from app.text_cleaner import (
    PageSegment,
    clean_body_prose,
    fix_hyphenation,
    is_chapter_heading,
    strip_repeated_headers_footers,
)
from app.chunker import chunk_segments, split_sentences
from app.models import ChapterInfo


class TestTextCleaningAndChunking(unittest.TestCase):
    def test_strip_repeated_headers_footers_and_page_numbers(self):
        pages = [
            ["THE ART OF SOUND", "Chapter 1: Foundations", "First page body sentence.", "Page 1 of 4"],
            ["THE ART OF SOUND", "Second page body sentence.", "More details here.", "Page 2 of 4"],
            ["THE ART OF SOUND", "Third page body sentence.", "Still reading smoothly.", "Page 3 of 4"],
            ["THE ART OF SOUND", "Fourth page conclusion.", "- 4 -"],
        ]
        cleaned, stripped = strip_repeated_headers_footers(pages)
        self.assertGreaterEqual(stripped, 7)
        for p in cleaned:
            joined = " ".join(p)
            self.assertNotIn("THE ART OF SOUND", joined)
            self.assertNotIn("Page 1 of 4", joined)
            self.assertNotIn("- 4 -", joined)
        self.assertIn("First page body sentence.", " ".join(cleaned[0]))

    def test_fix_hyphenation_rejoins_broken_words_and_keeps_compounds(self):
        raw = (
            "The trans-\nformation of acous-\ntic waves is well-\nknown in self-\n"
            "contained audio systems with compre\u00ad\nhension."
        )
        fixed, count = fix_hyphenation(raw)
        self.assertIn("transformation", fixed)
        self.assertIn("acoustic", fixed)
        self.assertIn("comprehension", fixed)
        self.assertIn("well-known", fixed)
        self.assertIn("self-contained", fixed)
        self.assertEqual(count, 3)

    def test_clean_body_prose_strips_footnote_refs_and_unwraps_lines(self):
        raw = "Studio mastering improves clarity[12] and warmth\nacross headphones².\n\nNext paragraph starts cleanly."
        cleaned = clean_body_prose(raw)
        self.assertEqual(
            cleaned,
            "Studio mastering improves clarity and warmth across headphones.\n\nNext paragraph starts cleanly.",
        )

    def test_chapter_heading_detection(self):
        self.assertTrue(is_chapter_heading("Chapter 1: The Listening Mind"))
        self.assertTrue(is_chapter_heading("Prologue"))
        self.assertTrue(is_chapter_heading("Audio Foundations", style_name="Heading 1"))
        self.assertTrue(
            is_chapter_heading("Acoustic Warmth", font_size=18.0, median_font_size=11.0)
        )
        self.assertFalse(
            is_chapter_heading(
                "This is an ordinary sentence inside the body of a paragraph.",
                font_size=11.0,
                median_font_size=11.0,
            )
        )

    def test_split_sentences_preserves_abbreviations(self):
        text = (
            "Dr. Elena Vance met Prof. J. K. Miller at 9 a.m. in the U.S. studio. "
            "They tested e.g. low-shelf filters at 120 Hz. Does it sound warm? Yes!"
        )
        sentences = split_sentences(text)
        self.assertEqual(len(sentences), 4)
        self.assertTrue(sentences[0].startswith("Dr. Elena Vance"))
        self.assertTrue(sentences[1].startswith("They tested e.g."))

    def test_chunk_segments_respects_sentence_boundaries_and_chapters(self):
        s1 = "This is a clear opening sentence that introduces acoustic narration for readers everywhere."
        s2 = "A second carefully crafted sentence continues explaining how listeners absorb long books."
        s3 = "The third sentence adds enough length so our chunking engine reaches the three hundred character target cleanly."
        s4 = "Now a fourth sentence pushes past five hundred characters and must begin a fresh chunk cleanly without splitting mid-sentence."
        s5 = "Chapter two starts fresh with a brand new topic and must never merge with chapter one."

        chapters = [
            ChapterInfo(index=0, title="Chapter 1: Opening", pageStart=1),
            ChapterInfo(index=1, title="Chapter 2: Continuation", pageStart=2),
        ]
        segments = [
            PageSegment(page_number=1, text="Chapter 1: Opening", is_heading=True),
            PageSegment(page_number=1, text=f"{s1} {s2} {s3} {s4}"),
            PageSegment(page_number=2, text="Chapter 2: Continuation", is_heading=True),
            PageSegment(page_number=2, text=s5),
        ]

        chunks, updated_chapters = chunk_segments(segments, chapters, target_min=300, target_max=500)
        self.assertGreaterEqual(len(chunks), 3)
        # First chapter chunks have chapterIndex 0; last chunk has chapterIndex 1
        self.assertEqual(chunks[0].chapter_index, 0)
        self.assertEqual(chunks[-1].chapter_index, 1)
        self.assertEqual(updated_chapters[1].start_chunk_index, chunks[-1].index)
        # Verify sentence span offsets match chunk text accurately
        for ch in chunks:
            for sp in ch.sentences:
                self.assertEqual(ch.text[sp.start_char : sp.end_char], sp.text)


if __name__ == "__main__":
    unittest.main()
