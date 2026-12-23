"""Unit tests for the centralized schema migration layer (desktop.runtime.migrate)."""
import unittest

from desktop.runtime.migrate import (
    SCHEMA_VERSION,
    migrate_comparison_summary,
    migrate_energy_summary,
    migrate_manifest,
)
from desktop.runtime.project import migrate_manifest as project_migrate_manifest


class MigrateTests(unittest.TestCase):
    def test_project_reexports_migrate_manifest(self):
        self.assertIs(project_migrate_manifest, migrate_manifest)

    def test_manifest_v1_upgrades_to_v2(self):
        manifest = {"format": "hyb2-project", "schema_version": "1.0", "inputs": [], "runs": []}
        upgraded = migrate_manifest(manifest)
        self.assertEqual(upgraded["schema_version"], SCHEMA_VERSION)
        self.assertEqual(upgraded["references"], [])
        self.assertEqual(upgraded["samples"], [])
        self.assertEqual(upgraded["structures"], [])
        self.assertEqual(upgraded["comparisons"], [])

    def test_manifest_future_major_untouched(self):
        manifest = {"format": "hyb2-project", "schema_version": "3.0"}
        upgraded = migrate_manifest(manifest)
        self.assertEqual(upgraded["schema_version"], "3.0")
        self.assertNotIn("references", upgraded)

    def test_comparison_summary_legacy_normalization_and_floor(self):
        legacy = {
            "normalization": {"method": "median_of_ratios", "library_sizes": {"a": 100}},
            "similarity_floor": float("nan"),
        }
        migrated = migrate_comparison_summary(legacy)
        self.assertEqual(migrated["normalization"], "median-of-ratios")
        self.assertEqual(migrated["library_sizes"], {"a": 100})
        self.assertNotIn("similarity_floor", migrated)

        modern = {"normalization": "median-of-ratios", "similarity_floor": 4.0}
        self.assertEqual(migrate_comparison_summary(modern)["similarity_floor"], 4.0)

    def test_energy_summary_defaults_legacy_engine(self):
        legacy = {"sides": {}}
        migrated = migrate_energy_summary(legacy, inferred_engine="rnacofold")
        self.assertEqual(migrated["parameters"]["engine"], "rnacofold")
        # Does not overwrite explicit engine
        explicit = {"parameters": {"engine": "rnaduplex", "length": 40}}
        migrated2 = migrate_energy_summary(explicit, inferred_engine="rnacofold")
        self.assertEqual(migrated2["parameters"]["engine"], "rnaduplex")


if __name__ == "__main__":
    unittest.main()
