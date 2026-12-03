import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("release_notes", Path(__file__).resolve().parents[1] / "scripts/release_notes.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

class ReleaseNotesTests(unittest.TestCase):
    def test_extract_only_matching_version(self):
        text = "# Changelog\n\n## v1.2.3 (2026-12-03)\n\n### Fixes\n- Fixed issue\n\n## v1.2.2\n- Old\n"
        self.assertEqual(module.notes(text, "v1.2.3"), "### Fixes\n- Fixed issue\n")
    def test_missing_empty_or_duplicate_section_fails(self):
        for text in ["## v1.2.2\n- Old", "## v1.2.3\n\n## v1.2.2\n- Old", "## v1.2.3\n- A\n## v1.2.3\n- B"]:
            with self.subTest(text=text), self.assertRaises(ValueError):
                module.notes(text, "v1.2.3")
