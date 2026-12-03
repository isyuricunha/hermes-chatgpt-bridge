import importlib.util
from pathlib import Path
import tempfile
import time
import types
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("isolated_watcher", Path(__file__).resolve().parents[1]/"waiter.py")
w = importlib.util.module_from_spec(spec)
spec.loader.exec_module(w)

class WatcherLifecycleTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.sid = "synthetic-session"
        self.key = "synthetic-key"
        self.req = "12345678-1234-4321-8123-123456789abc"
        self.pid = "g-p-"+"a"*32
        self.route = "hermes-"+w.digest(self.sid)[:32]
        self.allowed = True
        self.notifications = []
        self.gate = types.SimpleNamespace(_running=True, _draining=False, _is_session_running=lambda key:False)
        mocks = [
            patch.object(w,"BASE",self.base),
            patch.object(w,"DATA",self.base/"data"),
            patch.object(w,"ROOT",self.base/"data"/"waits-v09"),
            patch.object(w,"permitted",side_effect=lambda:self.allowed),
            patch.object(w,"session_key",return_value=self.key),
            patch.object(w,"gateway",return_value=self.gate),
        ]
        for mock in mocks:
            mock.start()
            self.addCleanup(mock.stop)
        w.write(w.DATA/"session-bindings"/(w.digest(self.sid)+".json"),{
            "bound":True,"session_hash":w.digest(self.sid),"route":self.route,"project_id":self.pid})
        w.write(w.DATA/"routes-v07"/"receipts"/(self.req+".json"),{
            "request_id":self.req,"project_id":self.pid,"lane":self.route,"status":"pending"})
        self.assertEqual(w.arm(self.sid,self.result("pending"),time.time())["wait_status"],"watching")

    def result(self,status):
        return {"request_id":self.req,"project_id":self.pid,"route":self.route,"status":status}

    def sender(self,key,message):
        self.notifications.append((key,message))
        return True

    def test_revoked_permission_during_poll_does_not_notify(self):
        def reader(req):
            self.allowed=False
            return self.result("completed")
        self.assertEqual(w.run_once(reader=reader,sender=self.sender),0)
        self.assertFalse(self.notifications)
        self.assertEqual(w.read(w.jobfile(self.req))["status"],"watching")

    def test_expiration_during_poll_does_not_notify(self):
        def reader(req):
            job=w.read(w.jobfile(req))
            job["expires"]=time.time()-1
            w.write(w.jobfile(req),job)
            return self.result("completed")
        self.assertEqual(w.run_once(reader=reader,sender=self.sender),0)
        self.assertFalse(self.notifications)
        self.assertEqual(w.read(w.jobfile(self.req))["status"],"expired")

    def test_mismatched_response_lane_does_not_notify(self):
        self.assertEqual(w.run_once(reader=lambda req:{**self.result("completed"),"route":"other"},sender=self.sender),0)
        self.assertFalse(self.notifications)
        self.assertEqual(w.read(w.jobfile(self.req))["errors"],1)

    def test_valid_completion_notifies_once(self):
        reader=lambda req:self.result("completed")
        self.assertEqual(w.run_once(reader=reader,sender=self.sender),1)
        self.assertEqual(w.run_once(reader=reader,sender=self.sender),0)
        self.assertEqual(len(self.notifications),1)
        self.assertEqual(w.read(w.jobfile(self.req))["status"],"accepted")

    def test_retired_leader_cannot_notify_after_poll(self):
        w.write(w.ROOT/"epoch.json",{"token":"old"})
        def reader(req):
            w.write(w.ROOT/"epoch.json",{"token":"new"})
            return self.result("completed")
        self.assertEqual(w.run_once(reader=reader,sender=self.sender,epoch="old"),0)
        self.assertFalse(self.notifications)
        self.assertEqual(w.read(w.jobfile(self.req))["status"],"watching")
        self.assertEqual(w.run_once(reader=lambda req:self.result("completed"),sender=self.sender,epoch="new"),1)

    def test_stop_during_poll_cancels_pending_wake(self):
        def reader(req):
            w.cancel(self.key,"/stop")
            return self.result("completed")
        self.assertEqual(w.run_once(reader=reader,sender=self.sender),0)
        self.assertFalse(self.notifications)
        self.assertEqual(w.read(w.jobfile(self.req))["status"],"cancelled")

    def test_private_atomic_write_preserves_previous_value_on_failure(self):
        import stat
        target=w.ROOT/"atomic.json"
        w.write(target,{"old":True})
        self.assertEqual(stat.S_IMODE(target.stat().st_mode),0o600)
        with self.assertRaises(TypeError):
            w.write(target,{"bad":object()})
        self.assertEqual(w.read(target),{"old":True})
        self.assertEqual(list(target.parent.glob(".atomic.json.*")),[])

    def test_native_config_requires_the_correct_profile(self):
        import sys
        constants=types.ModuleType("hermes_constants")
        constants.get_hermes_home=lambda:self.base
        config=types.ModuleType("hermes_cli.config")
        config.load_config_readonly=lambda:{"browser":{"cdp_url":"http://localhost:9222"}}
        with patch.dict(sys.modules,{"hermes_constants":constants,"hermes_cli.config":config}):
            self.assertEqual(w._config_scalar("browser","cdp_url"),"http://localhost:9222")
            self.assertIsNone(w._config_scalar("plugins","entries"))
            constants.get_hermes_home=lambda:self.base/"other"
            with self.assertRaisesRegex(RuntimeError,"profile mismatch"):
                w._config_scalar("browser","cdp_url")
