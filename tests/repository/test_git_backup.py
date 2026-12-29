"""Exercise the backup plan and real atomic pushes without contacting GitHub."""

from __future__ import annotations

import importlib.util
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[2] / "scripts/backup_git.py"
spec = importlib.util.spec_from_file_location("backup_git", SCRIPT)
backup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backup)
HEAD = backup.INTEGRATION


class PolicyTests(unittest.TestCase):
    def test_long_task_names_are_not_provider_keys(self):
        self.assertIsNone(backup.REVIEW.search(b'record("real-task-projection-with-a-long-descriptive-name")'))

    def test_standalone_provider_key_prefixes_still_require_review(self):
        for lead in (b"", b"key=", b"Bearer ", b'"', b"\n"):
            with self.subTest(lead=lead):
                self.assertIsNotNone(backup.REVIEW.search(lead + b"sk-" + b"a" * 40))

    def test_only_exact_quoted_samples_in_blobs_are_exempt(self):
        sample = b"sk-" + b"SYNTHETIC_STANDARD_KEY_123456789"
        quoted = b'"' + sample + b'"'
        self.assertFalse(backup.needs_review(b"blob", quoted))
        self.assertTrue(backup.needs_review(b"blob", sample))
        for kind in (b"tag", b"commit"):
            self.assertTrue(backup.needs_review(kind, quoted))
        for other in (sample[:-1] + b"0", sample + b"a", b"ghp_" + b"a" * 36):
            with self.subTest(length=len(other)):
                self.assertTrue(backup.needs_review(b"blob", quoted + b', "' + other + b'"'))

    def test_only_expected_namespaces(self):
        refs = {
            HEAD: "a",
            "refs/heads/topic": "b",
            "refs/tags/v1.2.3": "c",
            "refs/archive/merged/codex/task": "d",
            "refs/stash": "x",
            "refs/tags/rescue/stash-123": "x",
            "refs/remotes/origin/main": "x",
            "refs/codex/local": "x",
            "refs/devspace/local": "x",
        }
        self.assertEqual(
            backup.select(refs),
            {
                HEAD: "a",
                "refs/heads/topic": "b",
                "refs/tags/v1.2.3": "c",
                "refs/tags/archive/merged/codex/task": "d",
            },
        )

    def test_unknown_tag_or_missing_base_stops_backup(self):
        with self.assertRaises(ValueError):
            backup.select({HEAD: "a", "refs/tags/manual": "b"})
        with self.assertRaises(ValueError):
            backup.select({})
        with self.assertRaises(ValueError):
            backup.changes({HEAD: "a"}, {}, None)

    def test_target_must_be_the_same_private_owner_only_repository(self):
        repo = {
            "id": 42,
            "full_name": "demo/minicode-backup",
            "private": True,
            "visibility": "private",
            "archived": False,
            "default_branch": "desktop-updates",
            "clone_url": "https://github.com/demo/minicode-backup.git",
            "permissions": {"admin": True, "push": True},
        }
        responses = {
            "": repo,
            "/actions/permissions": {"enabled": False},
            "/collaborators?per_page=100": [{"login": "demo"}],
        }
        self.assertEqual(backup.check_target(responses.__getitem__, "demo", 42), repo["clone_url"])
        for patch in (
            {"id": 43},
            {"private": False},
            {"archived": True},
            {"visibility": "public"},
            {"clone_url": "https://github.com/demo/minicode.git"},
        ):
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                backup.check_target({**responses, "": {**repo, **patch}}.__getitem__, "demo", 42)
        for path, value in [
            ("/actions/permissions", {"enabled": True}),
            ("/collaborators?per_page=100", [{"login": "other"}]),
        ]:
            with self.subTest(path=path), self.assertRaises(ValueError):
                backup.check_target({**responses, path: value}.__getitem__, "demo", 42)


class TransferTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.remote = str(self.root / "remote.git")
        self.git("init", "-q", "--template=", "-b", "desktop-updates")
        self.git("init", "-q", "--bare", "--template=", self.remote)
        self.git("commit", "-qm", "initial", "--allow-empty")
        self.base = self.git("rev-parse", "HEAD").strip()
        self.git("push", "-q", self.remote, HEAD, "HEAD:refs/heads/kept")

    def git(self, *args, data=b""):
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        env.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1", GIT_ALLOW_PROTOCOL="file")
        return subprocess.check_output(
            ["git", "-c", "user.name=Backup test", "-c", "user.email=test@example.invalid", *args],
            input=data,
            env=env,
            cwd=self.root,
            timeout=30,
        )

    def sync(self, apply=True, transfer=None):
        return backup.sync(self.git, transfer or self.git, lambda: self.remote, apply)

    def remote_head(self):
        return self.git("--git-dir", self.remote, "rev-parse", HEAD).strip()

    def test_preview_push_and_repeat_with_annotated_tag_and_archive(self):
        self.git("commit", "-qm", "change", "--allow-empty")
        self.git("tag", "-a", "v1.0.0", "-m", "version")
        self.git("update-ref", "refs/archive/merged/codex/old", "HEAD")
        (self.root / "draft").write_text("untracked", encoding="utf-8")
        planned = self.sync(False)
        self.assertEqual(self.remote_head(), self.base)
        self.assertEqual(len(planned["updates"]), 3)
        self.assertEqual(planned["new_objects"], 2)
        self.assertEqual(self.sync()["updates"], planned["updates"])
        self.assertEqual(self.remote_head(), self.git("rev-parse", "HEAD").strip())
        again = self.sync()
        self.assertEqual(again["remote_only"], ["refs/heads/kept"])
        self.assertEqual(again["updates"], [])
        self.assertEqual(again["new_objects"], 0)

    def test_divergence_blocks_entire_push(self):
        self.git("commit", "-qm", "remote change", "--allow-empty")
        self.git("push", "-q", self.remote, HEAD)
        self.git("switch", "-q", "-c", "topic", "HEAD~1")
        self.git("commit", "-qm", "local change", "--allow-empty")
        self.git("update-ref", HEAD, "HEAD")
        with self.assertRaisesRegex(ValueError, "fast-forward"):
            self.sync()
        self.assertFalse(self.git("ls-remote", self.remote, "refs/heads/topic"))

    def test_changed_tag_blocks_even_a_valid_branch_update(self):
        self.git("push", "-q", self.remote, "HEAD:refs/tags/v1.0.0")
        self.git("commit", "-qm", "next", "--allow-empty")
        self.git("tag", "v1.0.0")
        with self.assertRaisesRegex(ValueError, "replace"):
            self.sync()
        self.assertEqual(self.remote_head(), self.base)

    def test_moved_redaction_fixtures_can_be_backed_up(self):
        fixture = SCRIPT.parents[1] / "backend/tests/runtime/test_secret_redaction.py"
        (self.root / "redaction.py").write_bytes(fixture.read_bytes())
        self.git("add", "redaction.py")
        self.git("commit", "-qm", "move test samples")
        self.sync()
        self.assertEqual(self.remote_head(), self.git("rev-parse", "HEAD").strip())

    def test_flagged_blob_never_reaches_the_backup(self):
        (self.root / "sample").write_text("ghp_" + "a" * 36, encoding="utf-8")
        self.git("add", "sample")
        self.git("commit", "-qm", "review me")
        with self.assertRaisesRegex(ValueError, "Review object"):
            self.sync()
        self.assertEqual(self.remote_head(), self.base)

    def test_rescue_tip_cannot_be_smuggled_in_by_another_branch(self):
        self.git("commit", "-qm", "draft", "--allow-empty")
        self.git("tag", "rescue/stash-1")
        with self.assertRaisesRegex(ValueError, "stash"):
            self.sync()
        self.assertEqual(self.remote_head(), self.base)

    def test_concurrent_edit_before_push_aborts(self):
        self.git("commit", "-qm", "one", "--allow-empty")

        def transfer(*args):
            result = self.git(*args)
            self.git("commit", "-qm", "two", "--allow-empty")
            return result

        with self.assertRaisesRegex(ValueError, "inputs changed"):
            self.sync(transfer=transfer)
        self.assertEqual(self.remote_head(), self.base)

    def test_post_push_verification_detects_missing_update(self):
        self.git("commit", "-qm", "one", "--allow-empty")

        def transfer(*args):
            return b"" if args[0] == "push" else self.git(*args)

        with self.assertRaisesRegex(ValueError, "verification failed"):
            self.sync(transfer=transfer)

    def test_commit_after_review_does_not_enter_the_push(self):
        self.git("commit", "-qm", "reviewed", "--allow-empty")
        approved = self.git("rev-parse", "HEAD").strip()

        def transfer(*args):
            if args[0] == "push":
                self.assertIn("--atomic", args)
                self.assertIn(approved.decode() + ":" + HEAD, args)
                self.git("commit", "-qm", "later", "--allow-empty")
            return self.git(*args)

        self.assertTrue(self.sync(transfer=transfer)["changed_during_run"])
        self.assertEqual(self.remote_head(), approved)
        self.assertNotEqual(self.git("rev-parse", "HEAD").strip(), approved)


if __name__ == "__main__":
    unittest.main()
