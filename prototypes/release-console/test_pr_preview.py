import re
import unittest

import pr_preview as preview


class ReleaseDraftTest(unittest.TestCase):
    def test_verified_work_is_inside_changes_for_all_three_stages(self):
        for stage, ref in preview.REFERENCES.items():
            with self.subTest(stage=stage):
                original = ref["body"].replace("Refs #910", "Closes #910")
                draft = preview.validate_draft(ref["title"] + "\n" + original)
                body = draft.partition("\n")[2]
                self.assertEqual(re.findall(r"^## .+$", body, re.M),
                                 re.findall(r"^## .+$", original, re.M))
                changes = body.split("## 변경 사항\n")[1].split("\n## 테스트")[0]
                self.assertEqual(changes.count(preview.CHANGES.read_text().strip()), 1)
                self.assertIn("/issues/881)", changes)
                self.assertIn("/pull/883)", changes)
                self.assertEqual(body.split("\n## 테스트")[1], original.split("\n## 테스트")[1])
                prompt = preview.draft_prompt(stage)
                self.assertIn(preview.CHANGES.read_text().strip(), prompt)
                self.assertEqual(preview.instructions(stage)[0], preview.STAGES[stage])

    def test_incomplete_draft_is_rejected(self):
        with self.assertRaises(ValueError):
            preview.validate_draft("제목\n## 변경 사항\nCloses #910")
