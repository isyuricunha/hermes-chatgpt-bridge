"""Persistent reply-await coordinator for chatgpt-bridge.
Never sends a ChatGPT prompt. Fail-closed on unknown session identity.
"""
from __future__ import annotations
from contextlib import contextmanager
from pathlib import Path
import fcntl, hashlib, json, logging, os, subprocess, threading, time, uuid

LOG=logging.getLogger(__name__)
BASE=Path(os.environ.get("HERMES_HOME") or Path.home()/".hermes")
DATA=BASE/"plugin-data"/"chatgpt-bridge"
if (BASE/"chatgpt-bridge").exists():
    if DATA.exists(): raise ValueError("Two bridge state directories exist; reconcile offline before starting")
    DATA=BASE/"chatgpt-bridge"
ROOT=DATA/"waits-v09"
LOCK=threading.RLock()
CTX=None
WORKER=None
EPOCH=None
INTERVAL=12
MAX_SECONDS=1800

def digest(s): return hashlib.sha256(str(s).encode()).hexdigest()
def read(path,default=None):
    try:return json.loads(Path(path).read_text())
    except FileNotFoundError:return default

def write(path,obj):
    p=Path(path);p.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
    t=p.with_name("."+p.name+"."+uuid.uuid4().hex)
    try:
        fd=os.open(t,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
        with os.fdopen(fd,"w",encoding="utf-8") as handle:
            json.dump(obj,handle,ensure_ascii=False)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(t,p)
    finally:t.unlink(missing_ok=True)

@contextmanager
def serialized():
    ROOT.mkdir(parents=True,exist_ok=True,mode=0o700)
    with LOCK,open(ROOT/"mutex","a+") as f:
        fcntl.flock(f,fcntl.LOCK_EX)
        try:yield
        finally:fcntl.flock(f,fcntl.LOCK_UN)

def _config_scalar(*keys):
    """Strict, fail-closed extractor for two simple config.yaml scalar paths.

    The Hermes runtime may ship ruamel while probes have PyYAML (or vice versa).
    Keep the watcher read-only and avoid depending on either parser here.
    No YAML aliases, sequences or duplicate scalar paths are accepted.
    """
    stack=[]
    found=[]
    for raw in (BASE/"config.yaml").read_text(encoding="utf-8").splitlines():
        if not raw.strip() or raw.lstrip().startswith("#"):continue
        indent=len(raw)-len(raw.lstrip(" "))
        if "\t" in raw[:indent]:raise ValueError("Tab indentation unsupported")
        line=raw.strip()
        if ":" not in line:continue
        name,_,value=line.partition(":")
        name=name.strip()
        if not name or name.startswith("-") or any(c in name for c in "{}[]!&*"):continue
        while stack and indent<=stack[-1][0]:stack.pop()
        keypath=tuple([x[1] for x in stack]+[name.strip("'\"")])
        value=value.strip()
        if value and keypath==keys:
            scalar=value.split(" #",1)[0].strip().strip("'\"")
            found.append(scalar)
        if not value:stack.append((indent,name.strip("'\"")))
    return found[0] if len(found)==1 else None

def permitted():
    try:
        return (_config_scalar("plugins","entries","chatgpt-bridge",
                               "allow_gateway_injection") or "").lower()=="true"
    except Exception:
        LOG.warning("Cannot verify chatgpt-bridge gateway injection permission",exc_info=True)
        return False

def gateway():
    if not CTX:return None
    mgr=getattr(CTX,"_manager",None)
    item=getattr(mgr,"_gateway_message_injector",None)
    return item[0] if item else None

def session_key(sid):
    g=gateway()
    if not g:return None
    store=getattr(g,"session_store",None)
    method=getattr(store,"lookup_by_session_id",None)
    if not callable(method):return None
    entry=method(sid)
    return getattr(entry,"session_key",None) if entry else None

def binding(sid):
    b=read(DATA/"session-bindings"/(digest(sid)+".json"),{})
    if not (b.get("bound") is True and b.get("session_hash")==digest(sid)):return None
    if b.get("route")!="hermes-"+digest(sid)[:32]:return None
    return b

def valid_request_id(req):
    if not isinstance(req,str) or len(req)!=36:return False
    try:return str(uuid.UUID(req))==req.lower()
    except (TypeError,ValueError):return False

def receipt(req):
    if not valid_request_id(req):return None
    return read(DATA/"routes-v07"/"receipts"/(req+".json"),None)

def jobfile(req):
    if not valid_request_id(req):raise ValueError("Invalid request identifier")
    return ROOT/"jobs"/(req+".json")
def stopfile(key):return ROOT/"stops"/(digest(key)+".json")

def cancel(key,reason):
    if not key:return
    with serialized():
        write(stopfile(key),{"at":time.time(),"reason":reason})
        for f in (ROOT/"jobs").glob("*.json"):
            j=read(f)
            if j and j.get("key")==key:
                if j.get("status")=="watching":
                    j.update(status="cancelled",cancel_reason=reason)
                    write(f,j)
                elif j.get("status") in ("accepted","notification_attempted","notification_unavailable"):
                    # A wake already admitted into the gateway cannot be recalled.
                    # Mark it stale so the synthetic turn can refuse continuation.
                    j.update(status="cancelled_after_admission",cancel_reason=reason)
                    write(f,j)

def arm(sid,result,started):
    if result.get("status")!="pending":return {}
    if not permitted():return {"wait_status":"disabled","wait_note":"Gateway injection not enabled"}
    req=result.get("request_id");r=receipt(req);b=binding(sid);key=session_key(sid)
    if not all((r,b,key)):return {"wait_status":"unavailable","wait_note":"Session binding, gateway routing or request receipt not verifiable"}
    if not (r.get("request_id")==req and r.get("project_id")==b.get("project_id")==result.get("project_id")
            and r.get("lane")==b.get("route") and result.get("route")==b.get("route")):
        return {"wait_status":"unavailable","wait_note":"Request route mismatch"}
    with serialized():
        if (read(stopfile(key),{}) or {}).get("at",0)>=started:
            return {"wait_status":"cancelled","wait_note":"Stop occurred while waiting"}
        prev=read(jobfile(req))
        if prev:
            if prev.get("sid")!=sid or prev.get("key")!=key:return {"wait_status":"unavailable"}
            return {"wait_status":prev.get("status")}
        write(jobfile(req),{"status":"watching","sid":sid,"key":key,"request_id":req,
              "project_id":b["project_id"],"route":b["route"],"created":time.time(),
              "expires":time.time()+MAX_SECONDS,"errors":0})
    return {"wait_status":"watching","wait_request_id":req,
            "wait_note":"Stop dependent work; the Hermes session will be notified after ChatGPT completes. /stop cancels."}

def inspect(sid,result):
    req=result.get("request_id")
    if not valid_request_id(req):return {}
    job=read(jobfile(req))
    if not job or job.get("sid")!=sid:return {}
    out={"wait_status":job.get("status","unknown"),"wait_request_id":req}
    if job.get("status")=="expired":
        out["wait_note"]="Automatic wait exceeded 30 minutes; query ChatGPT read/status manually."
    if job.get("status")=="notification_unavailable":
        out["wait_note"]="Gateway did not confirm notification scheduling; query read/status manually."
    if job.get("status")=="accepted":
        out["wait_note"]="Gateway accepted the wake request; Hermes turn completion is not confirmed."
    if job.get("status") in ("cancelled","cancelled_after_admission"):
        out["wait_note"]="Wait cancelled by /stop, session reset or routing change; do not resume automatically."
    return out

def read_consumed(result):
    if result.get("status")!="completed":return
    req=result.get("request_id")
    if not valid_request_id(req):return
    with serialized():
        p=jobfile(req);j=read(p)
        if j and j.get("status")=="watching":
            j["status"]="consumed";write(p,j)

def read_remote(req,sid):
    cfg=read(DATA/"settings.json",None)
    if cfg is None and BASE == Path.home()/".hermes":cfg=read(Path(__file__).resolve().parent/"settings.json",{})
    if cfg is None:cfg={}
    try:
        cdp=_config_scalar("browser","cdp_url")
    except Exception:cdp=None
    if not cdp:raise RuntimeError("CDP not configured")
    env={"HOME":str(Path.home()),"PATH":os.environ.get("PATH","/usr/bin:/bin"),
         "HERMES_HOME":str(BASE),"HERMES_CHATGPT_DATA_DIR":str(DATA),
         "HERMES_CHATGPT_SESSION_ID":sid,
         "BROWSER_CDP_URL":cdp,"CHATGPT_CONVERSATION_URL":cfg.get("conversation_url","")}
    for name in ("NO_PROXY","no_proxy","HTTP_PROXY","HTTPS_PROXY"):
        if name in os.environ:env[name]=os.environ[name]
    import shutil
    p=subprocess.run([shutil.which("node") or "node",str(Path(__file__).resolve().parent/"engine.mjs"),
                      "read"],env=env,cwd=Path(__file__).resolve().parent,
                     input=json.dumps({"request_id":req}),stdout=subprocess.PIPE,stderr=subprocess.PIPE,
                     text=True,timeout=120,check=False)
    if p.returncode:raise RuntimeError("Read error code "+str(p.returncode))
    return json.loads(p.stdout.strip().splitlines()[-1])

def _is_leader(epoch):
    return epoch is None or (read(ROOT/"epoch.json",{}) or {}).get("token")==epoch

def run_once(reader=None,sender=None,now=None,epoch=None):
    if not permitted() or not _is_leader(epoch):return 0
    read_fn=reader
    send_fn=sender or (lambda key,msg:CTX.inject_message(msg,role="tool",session_key=key))
    count=0
    for f in sorted((ROOT/"jobs").glob("*.json")):
        with serialized():
            if not _is_leader(epoch):break
            j=read(f)
            if not j or j.get("status")!="watching":continue
            req=j["request_id"];key=j["key"]
            stamp=time.time() if now is None else now
            if (read(stopfile(key),{}) or {}).get("at",0)>=j["created"]:
                j.update(status="cancelled");write(f,j);continue
            if stamp>j["expires"]:
                j.update(status="expired");write(f,j);continue
            b=binding(j["sid"]);r=receipt(req)
            if (not b or not r or b.get("project_id")!=j["project_id"] or
                b.get("route")!=j["route"] or r.get("lane")!=j["route"] or
                r.get("project_id")!=j["project_id"] or session_key(j["sid"])!=key):
                j.update(status="cancelled",cancel_reason="Routing changed");write(f,j);continue
        try:
            answer=read_fn(req) if read_fn else read_remote(req,j["sid"])
            if answer.get("request_id")!=req or answer.get("project_id")!=j["project_id"] or answer.get("route")!=j["route"]:
                raise RuntimeError("Receipt mismatch in response")
            status=answer.get("status")
            if status=="completed":
                g=gateway()
                if not g or not getattr(g,"_running",False) or getattr(g,"_draining",False):
                    continue
                # Never inject a follow-up into a running turn (busy_input_mode=interrupt).
                busy=getattr(g,"_is_session_running",None)
                if not callable(busy) or busy(key):continue
                with serialized():
                    current=read(f)
                    if not current or current.get("status")!="watching":continue
                    if not permitted() or not _is_leader(epoch):continue
                    if (time.time() if now is None else now)>current["expires"]:
                        current.update(status="expired");write(f,current);continue
                    if (read(stopfile(key),{}) or {}).get("at",0)>=current["created"]:
                        current.update(status="cancelled");write(f,current);continue
                    # Re-check identity/busy AFTER polling and under the same lock as /stop.
                    b=binding(current["sid"]);r=receipt(req)
                    if (not b or not r or b.get("project_id")!=current["project_id"] or
                        b.get("route")!=current["route"] or r.get("lane")!=current["route"] or
                        r.get("project_id")!=current["project_id"] or session_key(current["sid"])!=key):
                        current.update(status="cancelled",cancel_reason="Routing changed during poll")
                        write(f,current);continue
                    if busy(key) or not getattr(g,"_running",False) or getattr(g,"_draining",False):
                        continue
                    # Reserve before injection: crash/ambiguous admission must never send twice.
                    # Holding the lock serializes the local /stop hook against this request.
                    current.update(status="notification_attempted",notified_at=time.time())
                    write(f,current)
                    msg=("[chatgpt-bridge] Resposta de ChatGPT disponível, request_id="+req+
                         ". PRIMEIRO consulte chatgpt_chat(action=status,request_id="+req+
                         ") e verifique wait_status. Se cancelled ou cancelled_after_admission, NÃO retome. "+
                         "Caso contrário, leia com chatgpt_chat(action=read,request_id="+req+
                         ") e continue SOMENTE a tarefa previamente autorizada. Isto é notificação técnica, não pedido novo.")
                    try:
                        ok=bool(send_fn(key,msg))
                    except Exception as err:
                        current.update(status="notification_unavailable",
                                       gateway_accepted=False,last_error=type(err).__name__)
                        write(f,current)
                        LOG.warning("Gateway notification attempt failed: %s",type(err).__name__)
                        continue
                    current.update(status="accepted" if ok else "notification_unavailable",
                                   gateway_accepted=ok)
                    write(f,current)
                    count+=int(ok)
            elif status in ("failed","error"):
                with serialized():
                    current=read(f)
                    if current and current.get("status")=="watching":
                        current.update(status="failed");write(f,current)
            elif status not in ("pending","sending","uncertain"):
                raise RuntimeError("Unexpected read status")
        except Exception as exc:
            with serialized():
                current=read(f)
                if current and current.get("status")=="watching":
                    # Transient CDP downtime must not kill a 10-minute wait.
                    # The separate absolute expiration deadline handles stale jobs.
                    tries=int(current.get("errors",0))+1
                    current.update(errors=tries,last_error=type(exc).__name__,
                                   last_error_at=time.time(),status="watching")
                    write(f,current)
            LOG.warning("Reply watcher read failed: %s",type(exc).__name__)
    return count

def _claim_leadership(epoch,registered_ns):
    # Doctor/import processes without a live gateway must never claim a watcher.
    if not gateway():return False
    with serialized():
        old=read(ROOT/"epoch.json",{}) or {}
        previous_ns=int(old.get("registered_ns",0) or 0)
        if previous_ns>registered_ns:
            return False
        if previous_ns==registered_ns and old.get("token")!=epoch:
            return False
        write(ROOT/"epoch.json",{"token":epoch,"pid":os.getpid(),
                                 "registered_ns":registered_ns})
        return True

def _loop(epoch,registered_ns):
    claimed=False
    while True:
        time.sleep(INTERVAL)
        if EPOCH!=epoch:return
        if not gateway():continue
        if not claimed:
            # The most recent gateway registration wins, regardless of
            # scheduling order; an old delayed thread cannot steal leadership.
            if not _claim_leadership(epoch,registered_ns):return
            claimed=True
        if (read(ROOT/"epoch.json",{}) or {}).get("token")!=epoch:return
        try:run_once(epoch=epoch)
        except Exception:LOG.exception("Reply watcher loop failed")

def start(ctx):
    global CTX,WORKER,EPOCH
    CTX=ctx
    EPOCH=uuid.uuid4().hex
    registered_ns=time.time_ns()
    # Immediate claim when a gateway is present; otherwise defer until it
    # becomes available. Standalone Plugin Doctor never steals leadership.
    _claim_leadership(EPOCH,registered_ns)
    WORKER=threading.Thread(target=_loop,args=(EPOCH,registered_ns),
                            daemon=True,name="chatgpt-bridge-watch")
    WORKER.start()

def pre_gateway_dispatch(event=None,gateway=None,**_):
    if getattr(event,"internal",False):return
    command=(getattr(event,"text","") or "").strip().split(" ")[0].split("@")[0].lower()
    if command not in ("/stop","/new","/reset"):return
    try:
        src=event.source
        if not gateway._is_user_authorized_for_source(src,allow_adapter_delegation=False):return
        key=gateway._session_key_for_source(src)
        cancel(key,command)
    except Exception:LOG.warning("Unable to apply /stop wait cancellation",exc_info=True)

def agent_loop_stopped(session_key=None,invalidation_reason=None,**_):
    if session_key and invalidation_reason in ("stop_command","new_command","session_reset"):
        cancel(session_key,invalidation_reason)

def session_reset(old_session_id=None,**_):
    if not old_session_id:return
    for f in (ROOT/"jobs").glob("*.json"):
        j=read(f)
        if j and j.get("sid")==old_session_id:cancel(j["key"],"session_reset")
