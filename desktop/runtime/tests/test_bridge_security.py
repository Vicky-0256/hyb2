import tempfile
import unittest
from pathlib import Path

from desktop.runtime.bridge import handle
from desktop.runtime.project import new_project
from desktop.runtime.tests.symlinks import try_symlink


def sample_pipeline_run(project, repo_root, **request):
    # A bridge operation that creates runs/<task_id> itself (task_paths.secure_run_dir),
    # before it looks the sample up.
    return handle({'operation': 'sample_pipeline_run', 'project_path': str(project), 'sample_id': 'nope', **request},
                  repo_root=repo_root)


class BridgeSecurityTests(unittest.TestCase):
    def test_invalid_task_ids_and_empty_paths_do_not_write(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp) / 'project'
            new_project(project, 'Test')
            for task_id in ('../escape', '/tmp/escape', 'a/b', 'a\\b', '.', '1bad'):
                with self.assertRaises(ValueError):
                    sample_pipeline_run(project, Path(tmp), task_id=task_id)
            with self.assertRaises(ValueError):
                handle({'operation': 'sample_pipeline_run', 'project_path': '', 'sample_id': 'nope'})
            self.assertEqual(list((project / 'runs').iterdir()), [])

    def test_runs_symlink_cannot_escape_project(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp) / 'project'
            new_project(project, 'Test')
            outside = Path(tmp) / 'outside'
            outside.mkdir()
            (project / 'runs').rmdir()
            if not try_symlink(project / 'runs', outside, target_is_directory=True):
                self.skipTest('Directory symlink privilege unavailable (WinError 1314)')
            with self.assertRaisesRegex(ValueError, 'escapes project'):
                sample_pipeline_run(project, Path(tmp))
            self.assertEqual(list(outside.iterdir()), [])

    def test_invalid_project_is_rejected_before_run_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp)
            (project / 'project.json').write_text('{}')
            with self.assertRaisesRegex(ValueError, 'invalid project'):
                sample_pipeline_run(project, Path(tmp))
            self.assertFalse((project / 'runs').exists())

    def test_task_id_cannot_be_reused(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp) / 'project'
            new_project(project, 'Test')
            with self.assertRaisesRegex(ValueError, 'sample does not exist'):
                sample_pipeline_run(project, Path(tmp), task_id='validation-test')
            self.assertTrue((project / 'runs' / 'validation-test').is_dir())
            with self.assertRaises(FileExistsError):
                sample_pipeline_run(project, Path(tmp), task_id='validation-test')

    def test_run_task_is_not_a_bridge_operation(self):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp) / 'project'
            new_project(project, 'Test')
            with self.assertRaisesRegex(ValueError, 'unsupported bridge operation'):
                handle({'operation': 'run_task', 'path': str(project)})
            self.assertEqual(list((project / 'runs').iterdir()), [])


if __name__ == '__main__':
    unittest.main()
