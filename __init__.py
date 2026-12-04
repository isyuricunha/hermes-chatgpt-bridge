"""Minimal Hermes chat collaboration bridge with isolated per-project collaboration routes.

Requires authenticated CDP Chromium and this plugin's own pinned playwright-core.
"""
from __future__ import annotations

import json
import logging
import re
import os
from pathlib import Path
import shutil
import subprocess
import time
import importlib.util
from typing import Any
from urllib.parse import urlparse

LOGGER = logging.getLogger(__name__)
ROOT = Path(__file__).resolve().parent
ENGINE = ROOT / "engine.mjs"
PLAYWRIGHT = ROOT / "node_modules" / "playwright-core" / "index.mjs"
def _hermes_home() -> Path:
    try:
        from hermes_constants import get_hermes_home
    except ImportError:
        return Path(os.environ.get("HERMES_HOME") or Path.home() / ".hermes")
    return Path(get_hermes_home())


def _data_dir(home: Path) -> Path:
    legacy = home / "chatgpt-bridge"
    native = home / "plugin-data" / "chatgpt-bridge"
    if legacy.exists() and native.exists():
        raise ValueError("Two bridge state directories exist; reconcile offline before starting")
    return legacy if legacy.exists() else native


HERMES_HOME = _hermes_home()
DATA_DIR = _data_dir(HERMES_HOME)
SETTINGS = DATA_DIR / "settings.json"
LEGACY_SETTINGS = ROOT / "settings.json"
_WAITER = None

TOOL_SCHEMA = {
    "name": "chatgpt_chat",
    "description": (
        "Collaborate with ChatGPT via isolated, project-aware browser conversations. "
        "ask/send can submit text, direct images, or previously attached files (use_attached=true), "
        "and ask waits up to 60s; pending session-bound asks may register a persisted reply watcher that wakes this Hermes session when done; send sends without waiting; "
        "read fetches the latest complete reply; status checks progress; watch safely resumes watching an existing pending request_id without re-sending. "
        "new_chat creates a new conversation and selects it automatically. "
        "Without an initial text/images, its ID is finalized by the next ask/send. "
        "switch_chat selects an existing chat by conversation_id in its Project. "
        "bind_project pins a Project to this Hermes session; subsequent calls reuse it until explicitly changed. "
        "When a Hermes conversation is bound, omit project and route in later calls; use new_chat to start another ChatGPT chat in that Project. For unbound legacy scripts, project plus optional route remain supported. list_projects resolves verified names and IDs. If pending, read; NEVER resend. "
        "Browser automation is not an official ChatGPT API and selectors may require maintenance. "
        "No automatic retries for send, no API billing."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "action": {"type": "string", "enum": ["ask", "send", "read", "status", "watch", "new_chat", "switch_chat", "list_projects", "bind_project", "unbind_project"]},
            "text": {"type": "string", "description": "Message text, optionally empty if images are present."},
            "images": {
                "type": "array", "items": {"type": "string"}, "maxItems": 20,
                "description": "Absolute paths to local PNG/JPEG/WebP/GIF/BMP/AVIF images. Optional."},
            "use_attached": {"type": "boolean",
                "description": "With ask/send, submit attachments ALREADY staged via browser_upload in the active chat, with optional text. Do not combine with images."},
            "request_id": {"type": "string", "description": "Optional ID returned from ask/send to read/status for the active chat."},
            "conversation_id": {"type": "string", "description": "Existing ChatGPT conversation UUID, required for switch_chat only."},
            "project": {"type": "string", "description": "Exact ChatGPT Project name, resolved against authenticated UI. Required for safe project routing unless project_id supplied."},
            "project_id": {"type": "string", "description": "Stable verified Project ID (g-p-...), optional alternative to project name."},
            "route": {"type": "string", "description": "Stable per-task lane (up to 100 chars), e.g. project/review-topic; isolates parallel work. Defaults to main within the Project."},

        },
        "required": ["action"],
        "additionalProperties": False,
    },
}


def _error(message: str) -> str:
    return json.dumps({"success": False, "status": "error", "error": message}, ensure_ascii=False)


def _config() -> tuple[str, str, list[str]]:
    try:
        try:
            from hermes_cli.config import load_config_readonly as read_config
        except ImportError:
            from hermes_cli.config import read_raw_config as read_config
        conf = read_config()
    except ImportError:
        import yaml
        conf = yaml.safe_load((HERMES_HOME / "config.yaml").read_text(encoding="utf8"))
    if not isinstance(conf, dict) or not isinstance(conf.get("browser", {}), dict):
        raise ValueError("Invalid Hermes browser configuration")
    browser = conf.get("browser", {})
    cdp = browser.get("cdp_url") or ""
    if not isinstance(cdp, str):
        raise ValueError("browser.cdp_url must be a string")
    cdp = cdp.strip()
    settings_path = SETTINGS
    if not settings_path.is_file() and HERMES_HOME == Path.home() / ".hermes":
        settings_path = LEGACY_SETTINGS
    settings = json.loads(settings_path.read_text(encoding="utf8")) if settings_path.is_file() else {}
    if not isinstance(settings, dict):
        raise ValueError("Bridge settings must be a JSON object")
    roots = settings.get("allowed_image_roots", [str(Path.home() / "Downloads")])
    if not isinstance(roots, list) or any(not isinstance(root, str) or not Path(root).is_absolute() or Path(root).resolve() == Path(Path(root).anchor) for root in roots):
        raise ValueError("allowed_image_roots must be a list of absolute non-root directories")
    url = settings.get("conversation_url", "")
    if not isinstance(url, str):
        raise ValueError("conversation_url must be a string")
    if url:
        parsed = urlparse(url)
        if parsed.scheme != "https" or parsed.netloc != "chatgpt.com" or not re.fullmatch(r"/c/[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}/?", parsed.path) or parsed.query or parsed.fragment:
            raise ValueError("Set a valid https://chatgpt.com/c/<id> in settings.json")
    return cdp, url, roots


def handle(args: dict, *, session_id: str | None = None, **_: Any) -> str:
    if _hermes_home() != HERMES_HOME:
        return _error("Bridge instance does not belong to the active Hermes profile")
    if not isinstance(args, dict):
        return _error("Arguments must be a JSON object")
    values = args
    if set(values) - set(TOOL_SCHEMA["parameters"]["properties"]):
        return _error("Unknown chatgpt_chat argument")
    if session_id is not None and (not isinstance(session_id, str) or not 0 < len(session_id) <= 512 or re.search(r"[\x00-\x1f]", session_id)):
        return _error("Invalid Hermes session context")
    action = values.get("action")
    if not isinstance(action, str) or action not in {"ask", "send", "read", "status", "watch", "new_chat", "switch_chat", "list_projects", "bind_project", "unbind_project"}:
        return _error("Invalid chatgpt_chat action")
    for key in ("project", "project_id", "route"):
        if key in values and (not isinstance(values[key], str) or not values[key].strip()):
            return _error(f"{key} must be a nonempty string")
    if len(values.get("project", "")) > 120 or len(values.get("route", "")) > 100:
        return _error("Project/route name exceeds its allowed length")
    if "project_id" in values and not re.fullmatch(r"g-p-[a-f0-9]{32}", values["project_id"]):
        return _error("Invalid project_id")
    if "request_id" in values and (not isinstance(values["request_id"], str) or not re.fullmatch(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", values["request_id"])):
        return _error("Invalid request_id")
    if action == "watch" and not session_id:
        return _error("watch requires Hermes session context")
    if action == "bind_project":
        if not session_id:
            return _error("bind_project requires Hermes session context")
        if not (values.get("project") or values.get("project_id")) or any(k in values for k in ("route","request_id","conversation_id","text","images","use_attached")):
            return _error("bind_project accepts only project and/or project_id")
    elif action == "unbind_project":
        if not session_id or set(values) != {"action"}:
            return _error("unbind_project requires Hermes session context and no extra fields")
    elif action == "list_projects":
        if set(values) != {"action"}:
            return _error("list_projects does not accept other parameters")
    elif action == "switch_chat":

        cid=values.get("conversation_id")
        if not isinstance(cid,str) or not re.fullmatch(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}",cid):
            return _error("switch_chat requires a conversation_id UUID")
        if any(k in values for k in ("text","images","request_id","use_attached")):
            return _error("switch_chat only accepts conversation_id")
    elif action in {"ask", "send", "new_chat"}:
        if "request_id" in values or "conversation_id" in values:
            return _error("Only read/status accept request_id; only switch_chat accepts conversation_id")
        text = values.get("text", "")
        images = values.get("images", [])
        if not isinstance(text, str) or len(text)>50000 or not isinstance(images,list) or len(images)>20 or any(not isinstance(x,str) for x in images):
            return _error("Invalid text or images")
        if "use_attached" in values and not isinstance(values["use_attached"],bool):
            return _error("use_attached must be a boolean")
        if values.get("use_attached") and images:
            return _error("use_attached cannot be combined with images; existing attachments are used instead")
        if action == "new_chat" and values.get("use_attached"):
            return _error("new_chat cannot use attachments from another conversation")
        if action != "new_chat" and not text.strip() and not images and not values.get("use_attached"):
            return _error("Provide text, images, or use_attached=true")
    else:
        if action == "watch" and (not isinstance(values.get("request_id"),str) or not values["request_id"].strip()):
            return _error("watch requires an existing pending request_id")
        if "text" in values or "images" in values or "conversation_id" in values or "use_attached" in values:
            return _error("read/status do not accept text or images")
        if values.get("request_id") is not None and not isinstance(values["request_id"],str):
            return _error("request_id must be a string")
    if not ENGINE.is_file() or not PLAYWRIGHT.is_file():
        return _error("Required engine or local Playwright missing; run npm ci --ignore-scripts in the plugin directory")
    try:
        cdp,url,roots=_config()
    except (OSError,ValueError,ImportError,KeyError) as e:
        return _error(f"Bridge config unavailable: {type(e).__name__}; verify browser and settings configuration")
    if not cdp:
        return _error("No Hermes browser.cdp_url configured")
    node=shutil.which("node")
    if not node:
        return _error("Node.js not found")
    env={"HOME":str(Path.home()),"PATH":os.environ.get("PATH","/usr/bin:/bin"),
         "HERMES_HOME":str(HERMES_HOME),"HERMES_CHATGPT_DATA_DIR":str(DATA_DIR),
         "BROWSER_CDP_URL":cdp,"CHATGPT_CONVERSATION_URL":url,"CHATGPT_ASK_WAIT_MS":"60000","CHATGPT_IMAGE_ROOTS":json.dumps(roots)}
    if isinstance(session_id, str) and 0 < len(session_id) <= 512:
        env["HERMES_CHATGPT_SESSION_ID"] = session_id
    for key in ("NO_PROXY", "no_proxy", "HTTP_PROXY", "HTTPS_PROXY"):
        if key in os.environ: env[key]=os.environ[key]
    started_at = time.time()
    try:
        p=subprocess.run([node,str(ENGINE),"status" if action=="watch" else action],
                         env=env,cwd=str(ROOT),input=json.dumps(values,ensure_ascii=False),
                         stdout=subprocess.PIPE,stderr=subprocess.PIPE,
                         text=True,timeout=(260 if action=="ask" else 125) if (values.get("project") or values.get("project_id") or values.get("route") or values.get("request_id") or action=="list_projects" or session_id) else (205 if action=="ask" else 80),check=False)
    except subprocess.TimeoutExpired:
        return _error("Bridge execution exceeded tool timeout; use read/status, never blindly resend")
    except (OSError,ValueError) as e:
        return _error(f"Bridge engine could not start: {type(e).__name__}")
    try:
        result=json.loads(p.stdout.strip().splitlines()[-1])
        if not isinstance(result,dict): raise ValueError("Not a result object")
        if p.returncode and result.get("success") is not False:
            return _error("Engine failed without reporting an error")
        if _WAITER and session_id and action in {"ask", "watch"} and result.get("status") == "pending":
            try: result.update(_WAITER.arm(session_id, result, started_at))
            except Exception: LOGGER.exception("chatgpt-bridge waiter activation failed")
        elif _WAITER and action == "read" and result.get("status") == "completed":
            try: _WAITER.read_consumed(result)
            except Exception: LOGGER.exception("chatgpt-bridge waiter consumption failed")
        if _WAITER and session_id and action in {"ask", "read", "status", "watch"} and result.get("request_id"):
            try:
                # Expose watcher state independently from ChatGPT's response status.
                # Never override a more meaningful wait_status returned by arm().
                for key, value in _WAITER.inspect(session_id, result).items():
                    result.setdefault(key, value)
            except Exception: LOGGER.exception("chatgpt-bridge waiter status lookup failed")
        return json.dumps(result,ensure_ascii=False)
    except (ValueError,IndexError):
        LOGGER.warning("Bridge failed, exit=%s",p.returncode)
        return _error("Bridge returned invalid result")


def register(ctx:Any)->None:
    ctx.register_skill('collaborating-with-chatgpt', Path(__file__).resolve().parent / "skills" / 'collaborating-with-chatgpt' / "SKILL.md", description='Collaborate in ChatGPT Projects and verify routed replies.')
    global _WAITER
    spec = importlib.util.spec_from_file_location("chatgpt_bridge_waiter_v09", ROOT / "waiter.py")
    if not spec or not spec.loader:
        raise RuntimeError("ChatGPT reply watcher could not be imported")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    if _hermes_home() != HERMES_HOME:
        raise RuntimeError("Bridge registration profile mismatch")
    mod.BASE = HERMES_HOME
    mod.DATA = DATA_DIR
    mod.ROOT = DATA_DIR / "waits-v09"
    _WAITER = mod
    ctx.register_hook("pre_gateway_dispatch", mod.pre_gateway_dispatch)
    ctx.register_hook("agent_loop_stopped", mod.agent_loop_stopped)
    ctx.register_hook("on_session_reset", mod.session_reset)
    ctx.register_tool(name="chatgpt_chat", toolset="browser-cdp", schema=TOOL_SCHEMA,
                      handler=handle,is_async=False,description=TOOL_SCHEMA["description"],emoji="🤝")
    mod.start(ctx)
