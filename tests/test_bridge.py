import importlib.util
import json
from pathlib import Path
import tempfile
import types
import sys
import unittest
from unittest.mock import patch

BASE=Path(__file__).resolve().parents[1]
def load(name, filename):
    spec=importlib.util.spec_from_file_location(name, BASE/filename)
    mod=importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod
bridge=load("bridge_under_test","__init__.py")
waiter=load("waiter_under_test","waiter.py")
class BridgeTests(unittest.TestCase):
    def test_reject_invalid_requests_before_execution(self):
        cases=[None, [], {"action":[]}, {"action":"ask","unexpected":True}, {"action":"status","request_id":"../escape"}, {"action":"bind_project","project_id":"invalid"}, {},{"action":"ask"},{"action":"watch"},{"action":"bind_project","project":"Example"},
               {"action":"ask","text":"x","images":["a"],"use_attached":True},
               {"action":"list_projects","text":"x"},{"action":"switch_chat","conversation_id":"invalid"},
               {"action":"ask","text":"x","session_id":"forged"}]
        with patch.object(bridge.subprocess,"run") as run:
            for args in cases:
                with self.subTest(args=args):
                    self.assertFalse(json.loads(bridge.handle(args))["success"])
            self.assertFalse(json.loads(bridge.handle({"action":"status"}, session_id=""))["success"])
            self.assertFalse(json.loads(bridge.handle({"action":"status"}, session_id="bad\x00session"))["success"])
            run.assert_not_called()
    def test_config_external_precedence_and_legacy_fallback(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);external=root/"external.json";legacy=root/"legacy.json"
            url="https://chatgpt.com/c/12345678-1234-4321-8123-123456789abc"
            legacy.write_text(json.dumps({"conversation_url":url,"allowed_image_roots":[]}))
            cfg=types.ModuleType("hermes_cli.config")
            cfg.read_raw_config=lambda:{"browser":{"cdp_url":"http://127.0.0.1:9222"}}
            with patch.dict(sys.modules,{"hermes_cli.config":cfg}),patch.object(bridge,"SETTINGS",external),patch.object(bridge,"LEGACY_SETTINGS",legacy),patch.object(bridge,"HERMES_HOME",Path.home()/".hermes"):
                self.assertEqual(bridge._config()[2],[])
                external.write_text(json.dumps({"conversation_url":url,"allowed_image_roots":[str(root)]}))
                self.assertEqual(bridge._config()[2],[str(root)])
                external.write_text(json.dumps({"allowed_image_roots":[]}))
                self.assertEqual(bridge._config()[1], "")
                for bad in [[], {"conversation_url": 12}, {"conversation_url":"https://chatgpt.com:444/c/12345678-1234-4321-8123-123456789abc"}, {"conversation_url":"https://chatgpt.com/c/not-a-uuid"}]:
                    external.write_text(json.dumps(bad))
                    with self.assertRaises(ValueError): bridge._config()
                external.write_text(json.dumps({"conversation_url":url,"allowed_image_roots":["/"]}))
                with self.assertRaises(ValueError):bridge._config()
    def test_profile_storage_isolation_and_legacy_conflict(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d)
            a,b=root/"a",root/"b"
            self.assertEqual(bridge._data_dir(a),a/"plugin-data"/"chatgpt-bridge")
            self.assertNotEqual(bridge._data_dir(a),bridge._data_dir(b))
            legacy=a/"chatgpt-bridge"
            legacy.mkdir(parents=True)
            self.assertEqual(bridge._data_dir(a),legacy)
            (a/"plugin-data"/"chatgpt-bridge").mkdir(parents=True)
            with self.assertRaises(ValueError):bridge._data_dir(a)
    def test_message_is_sent_via_stdin_not_process_arguments(self):
        secret = "synthetic-private-prompt"
        with patch.object(bridge, "_config", return_value=("http://127.0.0.1:9222","",[])), patch.object(bridge.shutil,"which",return_value="node"), patch.object(bridge.subprocess,"run",return_value=types.SimpleNamespace(stdout='{"success":true,"status":"pending"}',returncode=0)) as run:
            self.assertTrue(json.loads(bridge.handle({"action":"send","text":secret,"project":"Example"}))["success"])
            args, kwargs = run.call_args
            self.assertNotIn(secret, " ".join(args[0]))
            self.assertEqual(json.loads(kwargs["input"])["text"],secret)
            bridge.handle({"action":"list_projects"})
            self.assertEqual(run.call_args.kwargs["timeout"],125)
            bridge.handle({"action":"read","request_id":"12345678-1234-4321-8123-123456789abc"})
            self.assertEqual(run.call_args.kwargs["timeout"],125)
    def test_watcher_permission_defaults_to_disabled(self):
        with patch.object(waiter,"_config_scalar",return_value=None):
            self.assertFalse(waiter.permitted())
        with patch.object(waiter,"_config_scalar",return_value=True):
            self.assertTrue(waiter.permitted())
        with patch.object(waiter,"_config_scalar",return_value="true"):
            self.assertFalse(waiter.permitted())
    def test_cancel_only_matching_session(self):
        with tempfile.TemporaryDirectory() as d,patch.object(waiter,"ROOT",Path(d)):
            a,b="12345678-1234-4321-8123-123456789abc","22345678-1234-4321-8123-123456789abc"
            for req,key in [(a,"one"),(b,"two")]:
                waiter.write(waiter.jobfile(req),{"status":"watching","key":key})
            waiter.cancel("one","stop")
            self.assertEqual(waiter.read(waiter.jobfile(a))["status"],"cancelled")
            self.assertEqual(waiter.read(waiter.jobfile(b))["status"],"watching")
    def test_watcher_rejects_non_uuid_path_components(self):
        for value in ["../"+"a"*33, "/"+"x"*35, "a"*36, None, 1]:
            with self.subTest(value=value):
                self.assertIsNone(waiter.receipt(value))
                self.assertEqual(waiter.inspect("session",{"request_id":value}),{})
                with self.assertRaises(ValueError): waiter.jobfile(value)
                waiter.read_consumed({"request_id":value,"status":"completed"})
    def test_manual_read_consumes_watch(self):
        with tempfile.TemporaryDirectory() as d,patch.object(waiter,"ROOT",Path(d)):
            req="12345678-1234-4321-8123-123456789abc"
            waiter.write(waiter.jobfile(req),{"status":"watching"})
            waiter.read_consumed({"request_id":req,"status":"completed"})
            self.assertEqual(waiter.read(waiter.jobfile(req))["status"],"consumed")
if __name__=="__main__":unittest.main()
