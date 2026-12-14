"""Contact row parsing and compare-only input checks."""
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from hyb2analysis import differential


class ContactInput(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "sample.contact.txt"

    def test_bom_whitespace_and_legacy_header(self):
        self.path.write_bytes(b"\xef\xbb\xbf0 10 3\r\n  20\t30 0\r\n")
        legacy = self.path.with_name("legacy.txt")
        legacy.write_bytes(b"  # hybrids between G and G\n\n x\ty\tcount\n 0 10 1\n # note\n0 10 4")
        keys, table = differential.count_table([self.path, legacy], for_compare=True)
        self.assertEqual(keys.tolist(), [10, (20 << 32) | 30])
        self.assertEqual(table.tolist(), [[3, 5], [0, 0]])

    def test_cell_totals_must_fit_before_filtering(self):
        limit = 2**63 - 1
        other = self.path.with_name('second.contact.txt')
        other.write_text('10 20 1\n')
        self.path.write_text(f'10 20 {limit}\n30 40 {limit}\n')
        _, table = differential.count_table([self.path], for_compare=True)
        self.assertEqual(table.tolist(), [[limit], [limit]])
        with self.assertRaisesRegex(ValueError, '64-bit'):
            differential.count_table([self.path, other], for_compare=True)
        for extra in ('1', f'{limit}\n10 20 4'):
            self.path.write_text(f'10 20 {limit}\n10 20 {extra}\n')
            with self.assertRaisesRegex(ValueError, '64-bit'):
                differential.count_table([self.path])

    def test_invalid_rows_are_not_skipped_or_combined(self):
        for row in ("0 10\n2 20 30 4", "-1 0 1", "0 -1 1", "0 10 -1", "oops 0 1",
                    "0 10 1.5", "0 10 1_0", f"0 10 {2 ** 63}", "x y count"):
            with self.subTest(row=row):
                self.path.write_text(f"# note\n0 10 2\n{row}\n", encoding="utf-8")
                with self.assertRaisesRegex(ValueError, r"sample\.contact\.txt:3:"):
                    differential.read_contact(self.path)

    def test_compare_accepts_declared_record_grid(self):
        self.path.write_bytes(b"# hyb2-contact bin_size=10 measure=records\nx y count\n0 20 5\n")
        keys, table = differential.count_table([self.path], for_compare=True)
        self.assertEqual(keys.tolist(), [20])
        self.assertEqual(table.tolist(), [[5]])

    def test_only_compare_requires_record_grid(self):
        for metadata, row, error in (
            ("bin_size=20 measure=records", "0 20 5", "bin_size=20"),
            ("bin_size=10 measure=reads", "0 20 5", "measure=reads"),
            ("bin_size=10 measure=records", "0 21 5", "10-nt grid"),
            ("", "5 20 5", "10-nt grid"),
            ("", "0 25 5", "10-nt grid"),
        ):
            with self.subTest(metadata=metadata, row=row):
                prefix = f"  # hyb2-contact {metadata}\n" if metadata else ""
                self.path.write_text(prefix + row, encoding="utf-8-sig")
                _, table = differential.count_table([self.path])
                self.assertEqual(table.tolist(), [[5]])
                with self.assertRaisesRegex(ValueError, error):
                    differential.compare([self.path] * 3, ["a", "b", "c"], [True, False, False],
                                         self.path.parent / "out")
