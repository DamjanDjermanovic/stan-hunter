"""Tests for scripts/sanitize_workflows.py. Run: python3 -m unittest discover tests"""
import contextlib
import importlib.util
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("sanitize_workflows", ROOT / "scripts" / "sanitize_workflows.py")
sanitize = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sanitize)

CHAT_ID = "9876543210"


def raw_workflow(name="Source - Demo", tags=("stan-hunter", "source"), archived=False, text="hello"):
    """A workflow the way n8n exports it: runtime state, local ids and keys in no particular order."""
    return {
        "updatedAt": "2026-12-10T08:00:00.000Z",
        "createdAt": "2026-11-15T08:00:00.000Z",
        "name": name,
        "active": True,
        "isArchived": archived,
        "nodes": [{
            "parameters": {"chatId": CHAT_ID, "text": text, "other": f"1{CHAT_ID}5"},
            "type": "n8n-nodes-base.telegram",
            "typeVersion": 1.2,
            "position": [0, 0],
            "id": "node-1",
            "name": "Send",
            "credentials": {"telegramApi": {"id": "localCredId", "name": "Telegram - Stan Hunter"}},
            "onError": "continueRegularOutput",
        }],
        "connections": {},
        "settings": {"executionOrder": "v1"},
        "staticData": {"sentFingerprints": {"500|45|2|o:vracar": [{"id": "4zida_1"}]}},
        "pinData": {"Send": [{"json": {"secret": "pinned"}}]},
        "meta": {"instanceId": "abc123", "aiBuilderAssisted": True},
        "versionId": "v-1",
        "activeVersionId": "v-1",
        "versionMetadata": {"name": "internal note", "description": "not for the repo"},
        "sourceWorkflowId": None,
        "triggerCount": 1,
        "shared": [{"role": "workflow:owner"}],
        "tags": [{"id": "t1", "name": t} for t in tags],
        "id": "wfDemo1",
        "description": "demo",
    }


class SanitizeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.src = Path(self.tmp.name) / "export"
        self.dst = Path(self.tmp.name) / "workflows"
        self.src.mkdir()

    def export(self, wf):
        (self.src / f"{wf['id']}-{len(list(self.src.iterdir()))}.json").write_text(json.dumps(wf), encoding="utf-8")

    def run_main(self, *extra, chat_id=CHAT_ID):
        env = {k: v for k, v in os.environ.items() if k != "TELEGRAM_CHAT_ID"}
        if chat_id is not None:
            env["TELEGRAM_CHAT_ID"] = chat_id
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.dict(os.environ, env, clear=True), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = sanitize.main([str(self.src), str(self.dst), *extra])
        return code, out.getvalue(), err.getvalue()

    def test_drops_runtime_state_and_local_ids(self):
        self.export(raw_workflow())
        code, out, _ = self.run_main()
        self.assertEqual(code, 0, out)
        wf = json.loads((self.dst / "source-demo.json").read_text(encoding="utf-8"))
        for key in ("pinData", "staticData", "versionId", "activeVersionId", "versionMetadata", "sourceWorkflowId",
                    "createdAt", "updatedAt", "shared", "triggerCount"):
            self.assertNotIn(key, wf)
        self.assertEqual(wf["meta"], {"aiBuilderAssisted": True})
        self.assertEqual(wf["tags"], ["source", "stan-hunter"])
        self.assertEqual(wf["nodes"][0]["credentials"], {"telegramApi": {"name": "Telegram - Stan Hunter"}})

    def test_key_order_is_stable(self):
        self.export(raw_workflow())
        self.run_main()
        wf = json.loads((self.dst / "source-demo.json").read_text(encoding="utf-8"))
        self.assertEqual(list(wf)[:5], ["id", "name", "description", "active", "isArchived"])
        self.assertEqual(list(wf["nodes"][0])[:6], ["id", "name", "type", "typeVersion", "position", "parameters"])

    def test_chat_id_is_replaced_as_a_whole_number_only(self):
        self.export(raw_workflow())
        self.run_main()
        params = json.loads((self.dst / "source-demo.json").read_text(encoding="utf-8"))["nodes"][0]["parameters"]
        self.assertEqual(params["chatId"], sanitize.CHAT_ID_PLACEHOLDER)
        self.assertEqual(params["other"], f"1{CHAT_ID}5")  # part of a longer number: left alone

    def test_stops_without_chat_id_unless_asked_to_keep_it(self):
        self.export(raw_workflow())
        code, _, err = self.run_main(chat_id=None)
        self.assertEqual(code, 2)
        self.assertIn("TELEGRAM_CHAT_ID", err)
        self.assertFalse(self.dst.exists() and list(self.dst.glob("*.json")))
        code, _, _ = self.run_main("--keep-chat-id", chat_id=None)
        self.assertEqual(code, 0)
        self.assertIn(CHAT_ID, (self.dst / "source-demo.json").read_text(encoding="utf-8"))

    def test_skips_archived_and_untagged_workflows(self):
        self.export(raw_workflow())
        self.export(raw_workflow(name="Old one", archived=True) | {"id": "wfOld"})
        self.export(raw_workflow(name="Other project", tags=("stan-kupac",)) | {"id": "wfOther"})
        code, _, _ = self.run_main()
        self.assertEqual(code, 0)
        self.assertEqual(sorted(p.name for p in self.dst.glob("*.json")), ["source-demo.json"])

    def test_a_workflow_with_a_secret_is_reported_and_not_written(self):
        token = "1234567890:" + "A" * 35  # shaped like a Telegram bot token
        self.export(raw_workflow())
        self.export(raw_workflow(name="Leaky", text=f"https://api.telegram.org/bot{token}/getUpdates") | {"id": "wfLeaky"})
        code, _, err = self.run_main()
        self.assertEqual(code, 1)
        self.assertIn("Leaky: looks like a Telegram bot token", err)
        self.assertEqual(sorted(p.name for p in self.dst.glob("*.json")), ["source-demo.json"])

    def test_reports_files_the_export_did_not_produce(self):
        self.dst.mkdir()
        (self.dst / "renamed-long-ago.json").write_text("{}", encoding="utf-8")
        self.export(raw_workflow())
        code, _, err = self.run_main()
        self.assertEqual(code, 0)
        self.assertIn("renamed-long-ago.json", err)

    def test_committed_workflows_are_already_sanitized(self):
        """Running the sanitizer over workflows/ must reproduce every file byte for byte and find no secret."""
        for path in sorted((ROOT / "workflows").glob("*.json")):
            text = path.read_text(encoding="utf-8")
            self.assertEqual(sanitize.render(json.loads(text)), text, path.name)
            self.assertEqual(sanitize.find_secrets(text), [], path.name)


if __name__ == "__main__":
    unittest.main()
