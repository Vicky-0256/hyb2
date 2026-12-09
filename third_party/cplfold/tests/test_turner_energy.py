"""Turner 2004 ranking of pseudoknot-free CPLfold runs."""

import os
import sys
import unittest

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import cplfold  # noqa: E402
from cplfold._internal.hotknots_energy import HotKnotsEnergy  # noqa: E402
from cplfold._internal.turner_energy import turner_energy  # noqa: E402

# ViennaRNA 2.7.2 eval_structure (Turner 2004, dangles=2), rounded to 0.01 kcal/mol.
VIENNA = [
    ('CUUGUCUCCAAG', '((((....))))', -0.5),
    ('UACCCAUUUAGUAGACAAAUCGUUC', '.............(((.....))).', 0.5),
    ('CAUCACCAAUUCGCUGGUUGUUGAACUAUACGACCGGGGC', '...........(.((((((((........)))))))).).', -12.0),
    ('CAUCACCAAUUCGCUGGUUGUUGAACUAUACGACCGGGGC', '.............((((((((........))))))))...', -10.7),
    ('ACACUGCACUCAGUUCCCAUUUAGAGGAUCCUAGCCUAGCUACGCGUUUGCGCAUCAGGC',
     '..((((....))))(((........))).....((((.(...(((....)))...)))))', -9.9),
    ('UGUCCCAUACAUCAAGCGGUUCCCCUCAAAUUAUCCGGACUCGGUAAGGGCAGCGAGUAAAUAUUUUACAAUACGUUUCUUGUCAAUCUG',
     '........(((..((((((((.((((.....((.(((....))))))))).)))..(((((...)))))....)))))..))).......', -13.4),
    ('CUGCUUUGUACGCGUCACAGUUACUCGGCGAAGGCCCGUCUUUUUGCUGACCAGGAAAUUUCACAGCUGAGCCUAGCUUCCUAAAUCCAUUUGCG'
     'CGGGAAACACGGGACAUGUCAACGGUCCUAGCCAG',
     '.....(((.(((.(((...(((.(((((((((((...(((........))).((((........(((((....)))))))))....)).)))))'
     '.)))).)))....))).)))))).(((....)))..', -27.6),
    ('GGGGAAACCCC', '((((...))))', -4.5),
    ('GCGCUUCGGCGCAAAAGGGAAACCC', '((((....))))....(((...)))', -8.6),
    ('GGGCGCAAGCCU', '((((....))))', -5.0),
]


class TurnerEnergyTests(unittest.TestCase):
    def test_matches_viennarna(self):
        for sequence, structure, expected in VIENNA:
            with self.subTest(structure=structure):
                self.assertAlmostEqual(turner_energy(sequence, structure), expected, places=2)

    def test_special_hairpins_affect_the_selected_structure(self):
        # ViennaRNA 2.7.2 MFE: a special triloop makes the apparent stem
        # unfavourable, while a special hexaloop makes its stem favourable.
        for sequence, structure, energy in (
            ('GGCAACGCC', '.........', 0.0),
            ('GACAGUGUUC', '((......))', -0.6),
        ):
            with self.subTest(sequence=sequence):
                best = cplfold.fold(sequence, pseudoknots=False, beam_size=0,
                                    max_phase1=1, alpha=0)[0]
                self.assertEqual(best.structure, structure)
                self.assertAlmostEqual(best.energy, energy, places=2)

    def test_guided_suboptimal_threshold_includes_outer_pair_bonus(self):
        sequence = 'AGGGUCAUGAUUGCUGUC'
        target = '......(((.....))).'
        bonus = np.zeros((len(sequence), len(sequence)))
        bonus[7, 15] = bonus[15, 7] = 1.0
        # The target has Turner energy 4.0 and one supported pair:
        # 4.0 - 0.5 * 1.0 = 3.5, relative to the unpaired MFE (0.0).
        for alpha, delta, included in ((0.5, 3.6, True), (0.5, 3.4, False), (0.0, 3.6, False)):
            with self.subTest(alpha=alpha, delta=delta):
                results = cplfold.fold(sequence, bonus=bonus, alpha=alpha, beam_size=0,
                                       max_phase1=100, energy_delta=delta, pseudoknots=False)
                by_structure = {r.structure: r for r in results}
                self.assertEqual(target in by_structure, included)
                if included:
                    self.assertAlmostEqual(by_structure[target].energy, 4.0, places=6)
                    self.assertAlmostEqual(by_structure[target].score, 3.5, places=6)

    def test_single_loop_limit_counts_unpaired_bases_on_both_sides(self):
        # ViennaRNA 2.7.2 MFE with -1.75 kcal/mol on each of the five
        # designated pairs. The single-loop limit is 30 unpaired bases.
        for side in ('left', 'right'):
            for length in (29, 30, 31):
                with self.subTest(side=side, length=length):
                    left = 'A' * length if side == 'left' else ''
                    right = 'A' * length if side == 'right' else ''
                    sequence = 'GGG' + left + 'GGAAACC' + right + 'CCC'
                    n = len(sequence)
                    inner = 3 + len(left)
                    bonus = np.zeros((n, n))
                    for i, j in [(k, n - 1 - k) for k in range(3)] + [(inner, inner + 6), (inner + 1, inner + 5)]:
                        bonus[i, j] = bonus[j, i] = 3.5
                    if length <= 30:
                        structure = '(((' + '.' * len(left) + '((...))' + '.' * len(right) + ')))'
                        energy = 1.5 if length == 29 else 1.6
                        score = energy - 8.75
                    else:
                        structure = '(((' + '.' * (n - 6) + ')))'
                        energy = -0.15 if side == 'left' else -1.15
                        score = energy - 5.25
                    best = cplfold.fold(sequence, bonus=bonus, alpha=0.5, beam_size=0,
                                        max_phase1=1, pseudoknots=False)[0]
                    self.assertEqual(best.structure, structure)
                    self.assertAlmostEqual(best.energy, energy, places=6)
                    self.assertAlmostEqual(best.score, score, places=6)

    def test_rejects_crossing_pairs(self):
        with self.assertRaises(ValueError):
            turner_energy('GGGAAACCCAGGGAAACCCU', '(((..[[[)))....]]]..')

    def test_pseudoknot_free_run_ranks_with_turner(self):
        sequence = VIENNA[4][0]
        results = cplfold.fold(sequence, beam_size=20, max_phase1=5, energy_delta=5.0, pseudoknots=False)
        energies = [r.energy for r in results]
        for r in results:
            self.assertAlmostEqual(r.energy, turner_energy(sequence, r.structure), places=6)
            self.assertEqual(r.energy_model, "Turner 2004")
        self.assertEqual(energies, sorted(energies))

    def test_pseudoknot_run_ranks_with_the_requested_model(self):
        sequence = VIENNA[4][0]
        results = cplfold.fold(sequence, beam_size=20, max_phase1=3, pseudoknots=True, energy_model="DP09")
        hk = HotKnotsEnergy()
        for r in results:
            self.assertAlmostEqual(r.energy, hk.compute_energy(sequence, r.structure, 'DP09')['energy'], places=6)
            self.assertEqual(r.energy_model, "DP09")


if __name__ == '__main__':
    unittest.main()
