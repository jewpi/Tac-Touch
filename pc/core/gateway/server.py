"""코어 → GUI 게이트웨이 (코어 인터페이스 4절, 데이터 형식 4.4절). 메인 asyncio 루프에서 돈다.

- msg: 키(토픽·출처·손가락)마다 최신값 하나만 두고, 송신 주기마다 바뀐 것만 보낸다. 느린 GUI는 중간 값을 건너뛴다.
- res: 요청한 GUI에 바로 보낸다. 쓰기 버퍼가 한도를 넘으면 그 연결을 끊는다(재접속 때 다시 동기화).
- publish()와 처리기가 받은 reply는 다른 스레드에서 불러도 된다. 둘 다 네트워크를 기다리지 않는다.
- 호출자 권한은 연결에 붙는다(코어 인터페이스 4.3절): client/hello 토큰으로 등록하고, kind마다 KIND_GRANTS 등급을 검사한다.
"""

from __future__ import annotations

import asyncio
import json
import inspect
import logging
import os
import re
import secrets
import socket
import stat
import struct
import sys
import threading
import time
from collections import OrderedDict, defaultdict
from collections.abc import Callable
from dataclasses import dataclass
from functools import partial
from pathlib import Path
from urllib.parse import urlsplit

from . import mcp_local, ws

log = logging.getLogger(__name__)

MSG_VER = "0.1"  # 현행 GUI는 0.1만 받는다. GUI가 0.2도 받게 바뀐 뒤 기본값을 0.2로 올린다 (데이터 형식 4.1절 버전 전환)
MSG_VERS = ("0.1", "0.2")  # 0.2는 context·run_id·link_gen을 더한다
CONTEXTS = ("live", "replay", "mock")
CLIENTS = ("gui", "cli", "mcp", "scenario")
GRANTS = ("observe", "edit", "policy", "drive", "admin")
HELLO = "client/hello"
# req.kind → 필요한 등급 (코어 인터페이스 4절 표). 표에 없는 kind는 처리기가 있어도 거절한다. 새 kind는 담당이 여기에 올린다
KIND_GRANTS = {"subscribe": "observe", "device/ports": "observe", "device/connect": "edit", "device/disconnect": "edit", "device/forget": "edit",
               "record/request": "edit", "config/request": "policy", "control/request": "drive", "core/request": "admin", "app/state": "observe", "app/workspace": "edit",
               "profile/request": "edit", "control/correction": "drive", "ros/request": "edit",
               "control/recovery": "drive",
               "firmware/options": "observe", "firmware/status": "observe", "firmware/upload": "edit", "firmware/view": "observe"}
DEFAULT_HOST, DEFAULT_PORT = "127.0.0.1", 8765
DEFAULT_RATE_HZ = 30.0  # 표시 주기 후보 (코어 인터페이스 3.2절)
JSON_SAFE_INT = 2**53 - 1  # 이보다 크면 JSON 숫자로 정확히 못 보낸다 (4.1절). 문자열로 바꾸지 않는다
# 접속·재접속 때 이 순서로 먼저 보낸다 (4.2절: 배치 → 설정 → 제어 모드 → 장치 상태 → 기록 상태)
SNAPSHOT_ORDER = ("app/state", "config/layout", "config/state", "control/mode", "sensor/link",
                  "ros/state", "robot/state", "gripper/state", "record/state", "scenario/state")
RES_STATUSES = ("accepted", "applied", "rejected", "timeout", "unknown")
FINISHED = ("applied", "rejected", "unknown")  # timeout은 나중에 같은 req_id로 갱신될 수 있어 추적을 유지한다
MSG_BUFFER_LIMIT = 256 * 1024  # 쓰기 버퍼가 이보다 많으면 이번 주기 msg를 건너뛴다
CLOSE_BUFFER_LIMIT = 1024 * 1024  # 이보다 많으면 연결을 끊는다
MAX_TRACKED = 256  # 결과를 기억하는 요청 수 (중복 req_id 확인용, 코어 인터페이스 4.1절)
EXPIRED_DETAIL = "보관 기간이 지난 req_id: 다시 실행하지 않음"
MAX_REQ_ID = 128
HANDSHAKE_TIMEOUT_S = 5.0  # 헤더를 다 보내지 않는 연결을 끊는다
CLOSE_TIMEOUT_S = 2.0  # close()가 남은 송신을 기다리는 시간. 지나면 연결을 강제로 끊는다
LOCAL_MAX_MESSAGE_BYTES = 1024 * 1024  # UTF-8 JSON body, without the LF delimiter.
PEER_CREDENTIALS = struct.Struct("iII")  # Linux ucred: pid, uid, gid.
DESKTOP_REQUEST = "desktop/request"
DESKTOP_STOP_ID = re.compile(r"[0-9a-f]{32}")
DESKTOP_TOKEN = re.compile(r"[A-Za-z0-9_-]{32,128}")
GUI_RELAY_LIMIT = 8
GUI_RELAY_SECONDS = 20
GUI_NATIVE_DIALOG_SECONDS = 45
MCP_APPROVAL_LIMIT = 64
MCP_APPROVAL_TTL_SECONDS = 45
MCP_APPROVAL_BODY_LIMIT = 16 * 1024
MCP_PREPARE = "mcp/prepare-action"
MCP_EXECUTE = "mcp/execute-action"
MCP_GUI_CALL = "mcp/gui-call"
GUI_RELAY_REGISTER = "gui/relay-register"
GUI_RELAY_REPLY = "gui/relay-reply"

@dataclass(frozen=True)
class Caller:
    """토큰 등록 정보에서 찾은 호출자 (코어 인터페이스 4.3절). 처리기에 요청 body와 따로 넘기는 신뢰된 문맥이다."""

    client: str
    caller_id: str
    grants: frozenset
    run_id: str | None = None
    targets: frozenset | None = None  # 허용 장비 source. None이면 모든 장비

    @classmethod
    def from_dict(cls, entry) -> Caller:
        if not isinstance(entry, dict):
            raise ValueError("호출자 등록 정보는 JSON 객체")
        client, caller_id, grants = entry.get("client"), entry.get("caller_id"), entry.get("grants")
        run_id, targets = entry.get("run_id"), entry.get("targets")
        if client not in CLIENTS:
            raise ValueError(f"client는 {CLIENTS} 중 하나: {client!r}")
        if not isinstance(caller_id, str) or not caller_id:
            raise ValueError("caller_id는 비어 있지 않은 문자열")
        if not isinstance(grants, list) or not set(grants) <= set(GRANTS):
            raise ValueError(f"grants는 {GRANTS} 중에서 고른 목록: {grants!r}")
        if (client == "scenario") != (isinstance(run_id, str) and bool(run_id)) or (client != "scenario" and run_id is not None):
            raise ValueError("run_id는 scenario만 갖는다(비어 있지 않은 문자열)")
        if targets is not None and not (isinstance(targets, list) and all(isinstance(t, str) and t for t in targets)):
            raise ValueError("targets는 장비 source 목록")
        return cls(client, caller_id, frozenset(grants), run_id, None if targets is None else frozenset(targets))

    def allows(self, target_source: str) -> bool:
        return self.targets is None or target_source in self.targets


DESKTOP_CALLER = Caller("gui", "desktop-gui", frozenset({"observe", "edit", "policy", "drive", "diagnostic"}))
DESKTOP_MCP_CALLER = Caller("mcp", "desktop-mcp-observe", frozenset({"observe"}))
DESKTOP_MCP_OPERATE = Caller("mcp", "desktop-mcp-operations", frozenset({"observe", "edit"}))
DESKTOP_MCP_ADVANCED = Caller("mcp", "desktop-mcp-advanced", frozenset({"observe", "edit", "drive"}))
DESKTOP_MCP_FIRMWARE = Caller("mcp", "desktop-mcp-firmware", frozenset({"edit"}))
DESKTOP_MCP_DIAGNOSTIC = Caller("mcp", "desktop-mcp-diagnostic", frozenset({"observe", "diagnostic"}))


def load_tokens(entries: dict) -> dict[str, Caller]:
    """{토큰: 등록 정보} → {토큰: Caller}. caller_id는 호출자마다 달라야 한다(재조회 소유자 구분)."""
    if not isinstance(entries, dict):
        raise ValueError("토큰 등록 정보는 {토큰: 호출자} JSON 객체")
    tokens = {}
    for token, entry in entries.items():
        if not token:
            raise ValueError("빈 토큰")
        tokens[token] = Caller.from_dict(entry)
    ids = [c.caller_id for c in tokens.values()]
    if len(ids) != len(set(ids)):
        raise ValueError("caller_id가 겹침")
    return tokens


Reply = Callable[..., None]
Handler = Callable[[dict, Reply, Caller], None]


class Stamper:
    """공통 필드를 붙인다. seq는 토픽·출처별 코어 순번이고 0부터 센다 (데이터 형식 4.1절).

    context는 이 실행의 입력 문맥(live·replay·mock). link_gen은 장치 연결 세대로, 장치 출처는 자기 세대를,
    파생 메시지(detect/result 등)는 원본 프레임의 세대를 넘긴다. 원본 장치가 없으면 None.
    """

    def __init__(self, context: str = "live") -> None:
        if context not in CONTEXTS:
            raise ValueError(f"알 수 없는 context: {context}")
        self.context = context
        self._seq: defaultdict[tuple[str, str], int] = defaultdict(int)
        self._lock = threading.Lock()

    def __call__(self, topic: str, source: str, payload: dict, t_host_us: int,
                 t_device_ms: int | None = None, link_gen: int | None = None, run_id: str | None = None) -> dict:
        with self._lock:
            seq = self._seq[topic, source]
            self._seq[topic, source] = seq + 1
        return {"topic": topic, "source": source, "seq": seq, "t_host_us": t_host_us, "t_device_ms": t_device_ms,
                "context": self.context, "run_id": run_id, "link_gen": link_gen, "payload": payload}


def local_origin(origin: str | None) -> bool:
    """브라우저가 아닌 클라이언트(Origin 없음), 파일로 연 앱(file://), localhost 페이지만 받는다.

    다른 웹 사이트가 사용자의 브라우저로 로컬 코어에 제어 요청을 보내지 못하게 한다.
    "null"은 받지 않는다: 외부 페이지의 sandbox iframe도 이 값을 보낸다.
    로컬 프로세스의 호출자 구분은 client/hello 토큰이 맡는다(Gateway._hello).
    """
    if origin in (None, "file://"):
        return True
    try:
        return urlsplit(origin).hostname in ("localhost", "127.0.0.1", "::1")
    except ValueError:
        return False


def _request_error(req) -> str | None:
    if not isinstance(req, dict) or req.get("type") != "req":
        return "type이 req인 JSON 객체가 아님"
    req_id = req.get("req_id")
    if not isinstance(req_id, str) or not 0 < len(req_id) <= MAX_REQ_ID:
        return f"req_id는 1~{MAX_REQ_ID}자 문자열"
    if not isinstance(req.get("kind"), str) or not req["kind"]:
        return "kind가 없음"
    if not isinstance(req.get("body", {}), dict):
        return "body는 JSON 객체"
    return None


class _Client:
    def __init__(self, writer: asyncio.StreamWriter, *, desktop: bool = False) -> None:
        self.writer = writer
        self.desktop = desktop
        self.subscribed = not desktop  # Keep the established WebSocket snapshot behavior.
        self.sent: dict[tuple, int] = {}  # 키 → 마지막으로 보낸 버전
        self.token: str | None = None  # client/hello로 등록한 토큰. 권한은 요청마다 등록 정보에서 다시 찾는다

    def buffered(self) -> int:
        return self.writer.transport.get_write_buffer_size()

    def send(self, text: str) -> None:
        if not self.writer.is_closing():
            if self.desktop:
                body = text.encode("utf-8")
                if len(body) > LOCAL_MAX_MESSAGE_BYTES:
                    self.close(None)
                    return
                self.writer.write(body + b"\n")
            else:
                self.writer.write(ws.text_frame(text))

    def close(self, code: int | None) -> None:
        if not self.writer.is_closing():
            if code is not None and not self.desktop:
                self.writer.write(ws.close_frame(code))
            self.writer.close()


class _Tracked:
    def __init__(self, request: tuple, client: _Client, owner: tuple, grant: str) -> None:
        self.request = request
        self.client = client
        self.owner = owner  # (caller_id, run_id). session은 Gateway 하나에 하나라 뺀다
        self.grant = grant
        self.last: dict | None = None


@dataclass(frozen=True)
class _Approval:
    kind: str
    body: dict
    expires_at_ms: int
    deadline: float
    binding: object


@dataclass
class _GuiRelay:
    gui: _Client
    requester: _Client
    reply: Callable
    timer: asyncio.TimerHandle


def _dumps(obj: dict) -> str:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _remove_local_socket(binding):
    directory_fd, name, identity = binding
    try:
        info = os.stat(name, dir_fd=directory_fd, follow_symlinks=False)
        if stat.S_ISSOCK(info.st_mode) and (info.st_dev, info.st_ino) == identity:
            os.unlink(name, dir_fd=directory_fd)
    except FileNotFoundError:
        pass
    finally:
        os.close(directory_fd)


def _bind_local_socket(path):
    if sys.platform != "linux" or not hasattr(socket, "SO_PEERCRED"):
        raise ValueError("Desktop sockets require Linux peer credentials")
    path = Path(path)
    if not path.is_absolute() or not path.name or len(os.fsencode(path)) > 107:
        raise ValueError("Desktop socket needs a short absolute path")
    directory_fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    listener = None
    binding = None
    try:
        directory = os.fstat(directory_fd)
        if directory.st_uid != os.getuid() or stat.S_IMODE(directory.st_mode) != 0o700:
            raise PermissionError("Desktop socket directory must be owned by this user with mode 0700")
        listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        # Pin the validated directory during bind. Existing paths are never
        # removed to make room, even when they are stale sockets.
        old_umask = os.umask(0o177)
        try:
            listener.bind(f"/proc/self/fd/{directory_fd}/{path.name}")
        finally:
            os.umask(old_umask)
        info = os.stat(path.name, dir_fd=directory_fd, follow_symlinks=False)
        binding = (directory_fd, path.name, (info.st_dev, info.st_ino))
        if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600:
            raise PermissionError("Desktop socket must be owned by this user with mode 0600")
        current = path.parent.stat(follow_symlinks=False)
        if (directory.st_dev, directory.st_ino) != (current.st_dev, current.st_ino):
            raise PermissionError("Desktop socket directory changed during startup")
        listener.setblocking(False)
        return listener, binding
    except BaseException:
        if listener is not None:
            listener.close()
        if binding is None:
            os.close(directory_fd)
        else:
            _remove_local_socket(binding)
        raise


async def _read_local_text(reader):
    frame = await reader.readuntil(b"\n")
    if len(frame) - 1 > LOCAL_MAX_MESSAGE_BYTES:
        raise ValueError("Desktop message exceeds the maximum size")
    return frame[:-1].decode("utf-8")


class Gateway:
    """handlers: req.kind → 처리기(body, reply, caller). 처리기는 담당 작업에 넘기기만 하고 바로 돌아온다.

    reply(status, detail="", result=None)는 몇 번이든 부를 수 있다(accepted → applied 등).
    caller는 게이트웨이가 확인한 호출자(Caller)다. 장비 서비스는 body가 아니라 이 값으로 대상 범위를 검사한다.
    client/hello·subscribe는 게이트웨이가 직접 처리한다.

    tokens: {토큰: Caller}. 참조로 둔다: 런처가 토큰을 지우면 그 연결은 다음 요청부터 권한을 잃는다.
    open_grants: 토큰 없는 연결에 줄 등급(개발용, 기본 없음). 현행 GUI가 토큰을 보내기 전까지 모의 실행에서만 쓴다.
    """

    def __init__(self, session: str, handlers: dict[str, Handler] | None = None,
                 rate_hz: float = DEFAULT_RATE_HZ, origin_ok: Callable[[str | None], bool] = local_origin, *,
                 msg_ver: str = MSG_VER, tokens: dict[str, Caller] | None = None,
                 open_grants: frozenset | None = None) -> None:
        if msg_ver not in MSG_VERS:
            raise ValueError(f"지원하지 않는 msg_ver: {msg_ver}")
        self.session = session
        self.msg_ver = msg_ver
        self._handlers = dict(handlers or {})
        for kind, handler in self._handlers.items():
            # Every handler receives the authenticated caller; diagnostic/request also gets its req_id.
            params = ("body", "reply", "caller", "req_id") if kind == "diagnostic/request" else ("body", "reply", "caller")
            try:
                signature = inspect.signature(handler)
            except (TypeError, ValueError):
                continue  # uninspectable callables are trusted as before
            try:
                signature.bind(*params)
            except TypeError:
                raise ValueError(f"{kind}: 처리기는 ({', '.join(params)})를 받아야 함") from None
        self._tokens = tokens if tokens is not None else {}
        self._open_caller = None
        if open_grants is not None:
            if not set(open_grants) <= set(GRANTS):
                raise ValueError(f"알 수 없는 등급: {sorted(set(open_grants) - set(GRANTS))}")
            self._open_caller = Caller("gui", "dev-open", frozenset(open_grants))
            if any(c.caller_id == "dev-open" for c in self._tokens.values()):  # req_id 소유자가 섞이지 않게
                raise ValueError("caller_id dev-open은 개발용 무토큰 연결이 쓴다")
        self._period = 1.0 / rate_hz
        self._origin_ok = origin_ok
        self._lock = threading.Lock()
        self._latest: dict[tuple, tuple[int, dict]] = {}
        self._version = 0
        self._clients: set[_Client] = set()
        self._writers: set[asyncio.StreamWriter] = set()
        self._closing = False
        self._requests: OrderedDict[str, _Tracked] = OrderedDict()
        # 결과를 지운 req_id. 다시 와도 실행하지 않는다.
        # shortcut: session 동안 계속 늘어난다(사람이 누르는 요청 수라 작음). 자동 요청이 많아지면 기간 제한을 둔다
        self._expired: set[str] = set()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._server: asyncio.Server | None = None
        self._desktop_server: asyncio.Server | None = None
        self._desktop_binding = None
        self._desktop_mode: str | None = None
        self._desktop_tokens: dict[str, Caller] = {}
        self._mcp_capabilities = frozenset()
        self._ros_needs_disconnect_approval = lambda: True
        self._mcp_action_binding = lambda _kind, _body: None
        self._mcp_action_guard = None
        self._approvals: dict[_Client, dict[str, _Approval]] = {}
        self._gui_peer: _Client | None = None
        self._gui_relays: dict[str, _GuiRelay] = {}
        self._desktop_stop: Callable[[str], None] | None = None
        self._desktop_ready: Callable[[], bool] = lambda: True
        self._desktop_stop_id: str | None = None
        self._desktop_stop_task: asyncio.Task | None = None
        self._flusher: asyncio.Task | None = None

    # 코어 → GUI

    def publish(self, msg: dict) -> None:
        """공통 필드(Stamper 결과)를 받아 최신값으로 둔다. 보낸 뒤에는 msg를 바꾸지 않는다."""
        for name in ("seq", "t_host_us"):
            if not isinstance(msg[name], int) or not 0 <= msg[name] <= JSON_SAFE_INT:
                raise ValueError(f"{name}가 JSON 정수 범위 밖: {msg[name]!r}")
        payload = msg["payload"]
        out = {"type": "msg", "topic": msg["topic"], "source": msg["source"], "session": self.session,
               "seq": msg["seq"], "t_host_us": msg["t_host_us"], "t_device_ms": msg.get("t_device_ms"),
               "msg_ver": self.msg_ver}
        if self.msg_ver != "0.1":
            context, link_gen = msg.get("context"), msg.get("link_gen")
            if context not in CONTEXTS:
                raise ValueError(f"알 수 없는 context: {context!r}")
            if link_gen is not None and (not isinstance(link_gen, int) or not 0 <= link_gen <= JSON_SAFE_INT):
                raise ValueError(f"link_gen이 JSON 정수 범위 밖: {link_gen!r}")
            out.update(context=context, run_id=msg.get("run_id"), link_gen=link_gen)
        out["payload"] = payload
        key = (msg["topic"], msg["source"], payload.get("tip") if isinstance(payload, dict) else None)
        with self._lock:
            self._version += 1
            self._latest[key] = (self._version, out)

    def forget(self, topic: str, source: str | None = None) -> None:
        """topic의 최신값을 지운다(source를 주면 그 출처만). 배치가 바뀌거나 장치를 해제한 뒤 옛 값이 새 GUI에 가지 않게 한다."""
        with self._lock:
            for key in [k for k in self._latest if k[0] == topic and source in (None, k[1])]:
                del self._latest[key]

    def _snapshot(self) -> list[tuple[tuple, tuple[int, dict]]]:
        with self._lock:
            return sorted(self._latest.items(), key=lambda kv: _order(kv[0][0]))

    @staticmethod
    def _visible(caller: Caller, message: dict) -> bool:
        """Apply target scope to observations as well as request handlers.

        Global snapshots contain multiple devices and configuration; callers
        with a target allowlist must use their scoped service queries instead.
        Derived detector events identify their sensor in payload.src_source.
        A scenario connection additionally sees only its own execution events.
        """
        topic = message.get("topic")
        if topic == "ros/state":
            return (caller.client == "gui" and caller.targets is None and caller.run_id is None
                    and caller.caller_id != "dev-open" and "edit" in caller.grants)
        if caller.targets is None:
            return True
        source = message.get("source")
        payload = message.get("payload", {})
        if topic in ("sensor/link", "sensor/frame", "control/state", "control/mode", "control/event",
                     "gripper/state", "gripper/command", "robot/state"):
            return caller.allows(source)
        if topic == "detect/result":
            return isinstance(payload, dict) and caller.allows(payload.get("src_source"))
        if topic == "scenario/event" and caller.run_id is not None and isinstance(payload, dict):
            targets = [payload.get("target_source"), payload.get("robot_source")]
            return (message.get("run_id") == caller.run_id
                    and all(target is None or caller.allows(target) for target in targets))
        return False

    def _send_latest(self, client: _Client, snapshot, texts: dict[tuple, str]) -> None:
        """Send unsent permitted observations; serialization is shared between clients."""
        caller = self._caller(client)
        if caller is None or "observe" not in caller.grants:
            return
        for key, (version, out) in snapshot:
            if not self._visible(caller, out):
                continue
            if client.sent.get(key) != version:
                text = texts.get((key, version))
                if text is None:
                    text = texts[key, version] = _dumps(out)
                client.send(text)
                client.sent[key] = version

    def flush(self) -> None:
        """한 주기 송신. 현재 observe 권한과 대상 범위에 맞는 스냅샷만 보낸다."""
        snapshot, texts = self._snapshot(), {}
        for client in list(self._clients):
            if self._observes(client) and client.buffered() <= MSG_BUFFER_LIMIT:
                self._send_latest(client, snapshot, texts)

    def _caller(self, client: _Client) -> Caller | None:
        """연결의 현재 호출자. 등록 전이거나 토큰이 폐기됐으면 None(개발용 open_grants가 있으면 그 호출자)."""
        if client.desktop:
            return self._desktop_tokens.get(client.token)
        if client.token is not None:
            return self._tokens.get(client.token)
        return self._open_caller

    def _observes(self, client: _Client) -> bool:
        caller = self._caller(client)
        return client.subscribed and caller is not None and "observe" in caller.grants

    async def _flush_loop(self) -> None:
        while True:
            await asyncio.sleep(self._period)
            self.flush()

    # GUI → 코어

    def _on_text(self, client: _Client, text: str) -> None:
        try:
            req = json.loads(text)
        except (ValueError, RecursionError):
            return self._send_res(client, self._res(None, "rejected", "JSON이 아님"))
        error = _request_error(req)
        req_id = req.get("req_id") if isinstance(req, dict) and isinstance(req.get("req_id"), str) else None
        if error:
            return self._send_res(client, self._res(req_id, "rejected", error))
        kind, body = req["kind"], req.get("body", {})
        if (not client.desktop and len(text.encode("utf-8")) > 64 * 1024
                and not (kind == "scenario/library" and body.get("action") in ("inspect", "save"))):
            return self._send_res(client, self._res(req_id, "rejected", "일반 요청의 최대 크기는 64 KiB입니다"))
        if kind == HELLO:  # 토큰이 body에 있으므로 req_id 결과 보관에 넣지 않는다
            return self._hello(client, req_id, body)
        reject = partial(self._reject, client, req_id)
        caller = self._caller(client)
        if caller is None:
            return reject(f"{HELLO}로 먼저 등록해야 함")
        if kind != "subscribe" and req.get("session") != self.session:
            return reject("session이 현재 코어 실행과 다름")
        if client.desktop and not client.subscribed and kind != "subscribe":
            return reject("Subscribe before sending desktop requests")
        if kind == DESKTOP_REQUEST:
            return self._desktop_request(client, req_id, body)
        if kind.startswith("firmware/") and not client.desktop:
            return reject("Firmware requests require the local desktop socket")
        if kind in (GUI_RELAY_REGISTER, GUI_RELAY_REPLY):
            return self._gui_relay_request(client, req_id, kind, body)
        if kind in (MCP_PREPARE, MCP_EXECUTE, MCP_GUI_CALL) and caller is not DESKTOP_MCP_CALLER:
            return reject("Managed MCP connection required")
        if caller is DESKTOP_MCP_CALLER and kind != "subscribe":
            if kind == MCP_PREPARE:
                return self._prepare_mcp(client, req_id, body)
            if kind == MCP_EXECUTE:
                challenge = body.get("challenge")
                prepared = self._approvals.get(client, {}).get(challenge) if isinstance(challenge, str) else None
                if prepared is not None and prepared.kind == "control/recovery":
                    return self._untracked(client, req_id, kind, body, caller=caller,
                        handler=lambda body, reply, _: self._execute_mcp(client, req_id, body, reply))
                return self._track_request(client, req_id, kind, body, caller,
                                           lambda body, reply, _: self._execute_mcp(client, req_id, body, reply))
            try:
                approval, principal = self._mcp_action(kind, body)
            except (TypeError, ValueError) as exc:
                return reject(str(exc))
            if approval:
                return self._send_res(client, self._res(req_id, "rejected", "Approval is required", {"code": "APPROVAL_REQUIRED"}))
            if kind == "diagnostic/request":
                return self._untracked(client, req_id, kind, body,
                                       lambda body, reply, _, request_id: self._invoke_mcp(
                                           client, request_id, kind, body, principal, reply), caller)
            if kind == MCP_GUI_CALL or principal is not caller:
                return self._track_request(client, req_id, kind, body, caller,
                                           lambda body, reply, _: self._invoke_mcp(
                                               client, req_id, kind, body, principal, reply),
                                           response_grant="observe")
        handler = self._handlers.get(kind)
        if kind != "subscribe" and handler is None:
            return reject(f"지원하지 않는 kind: {kind}")
        need = self.required_grant(kind, body, caller)
        if need is None:
            return reject(f"권한 등급이 정해지지 않은 kind: {kind}")
        if need not in caller.grants:  # 처리기를 부르지 않는다 (4.3절)
            return reject(f"권한 없음: {need} 필요")

        if kind in self.UNTRACKED_KINDS:  # 매 주기 요청을 보관·만료 공간에 쌓지 않고 이 연결에 바로 답한다
            return self._untracked(client, req_id, kind, body, handler, caller)
        self._track_request(client, req_id, kind, body, caller, handler)

    def _track_request(self, client, req_id, kind, body, caller, handler, *, response_grant=None):
        reject = partial(self._reject, client, req_id)
        if req_id in self._expired:
            return reject(EXPIRED_DETAIL)
        owner = (caller.caller_id, caller.run_id)
        tracked = self._requests.get(req_id)
        if tracked:  # 같은 요청을 다시 실행하지 않는다 (4.1절)
            if tracked.owner != owner:  # 다른 호출자·실행에 결과·후속 응답을 넘기지 않는다
                return reject("다른 호출자의 req_id")
            if caller is DESKTOP_MCP_CALLER and tracked.client is not client:
                return reject("Managed MCP request belongs to a different connection")
            if tracked.request != (kind, body):
                return reject("같은 req_id에 다른 내용")
            tracked.client = client
            if tracked.last:
                self._send_res(client, tracked.last)
            return
        if kind == "subscribe":
            client.subscribed = True
            client.sent.clear()
            self._send_latest(client, self._snapshot(), {})
            identity = {"client": caller.client, "caller_id": caller.caller_id,
                        "grants": sorted(caller.grants)} if client.desktop else None
            return self._send_res(client, self._res(req_id, "applied", "현재 상태를 보냄", identity))
        if not self._make_room():
            return reject("처리 중인 요청이 너무 많음")

        self._requests[req_id] = _Tracked((kind, body), client, owner, response_grant or self.required_grant(kind, body))
        reply = partial(self.reply, req_id)
        try:
            handler(body, reply, caller)
        except Exception as e:  # 처리기 오류로 연결을 끊지 않는다
            log.exception("처리기 오류: %s", kind)
            reply("rejected", f"처리기 오류: {e}")

    def _mcp_action(self, kind, body):
        """Return whether a local request needs approval and its delegated caller."""
        if kind == MCP_GUI_CALL:
            command = mcp_local.gui_command(body)
            return command["kind"] in mcp_local.GUI_APPROVAL_ACTIONS, DESKTOP_MCP_CALLER
        if kind not in self._handlers:
            raise ValueError("Unsupported managed MCP operation")
        operation = mcp_local.action_key(kind, body)
        if kind == "diagnostic/request":
            if self._desktop_mode != "live":
                raise ValueError("Managed Motion FULL requires a live desktop backend")
            if operation in mcp_local.DIAGNOSTIC_READS:
                return False, DESKTOP_MCP_DIAGNOSTIC
            if operation in mcp_local.DIAGNOSTIC_WRITES and self._mcp_action_guard is not None:
                return True, DESKTOP_MCP_DIAGNOSTIC
            raise ValueError("Motion FULL operation is outside the managed scope")
        if kind.startswith("firmware/"):
            if self._desktop_mode != "live":
                raise ValueError("Managed firmware operations require a live desktop backend")
            if operation in mcp_local.FIRMWARE_READS:
                return False, DESKTOP_MCP_CALLER
            if operation == mcp_local.FIRMWARE_UPLOAD and self._mcp_action_guard is not None:
                return True, DESKTOP_MCP_FIRMWARE
            raise ValueError("Firmware operation is outside the managed scope")
        if operation in mcp_local.CORE_READS:
            return False, DESKTOP_MCP_CALLER
        if operation in mcp_local.LOCAL_READS:
            return False, DESKTOP_MCP_OPERATE
        if operation in mcp_local.LOCAL_WRITES:
            return self._desktop_mode != "mock" and operation in mcp_local.LIVE_APPROVAL_ACTIONS, DESKTOP_MCP_OPERATE
        action = operation[1]
        if kind == "ros/request" and action in mcp_local.ROS_MANAGEMENT and "ros" in self._mcp_capabilities:
            required = action in ("save", "start") or (action == "disconnect" and self._ros_needs_disconnect_approval())
            return required, DESKTOP_MCP_ADVANCED
        if operation in mcp_local.DRIVE_ACTIONS:
            if self._desktop_mode not in ("live", "mock") or self._desktop_mode not in self._mcp_capabilities:
                raise ValueError("Managed MCP drive operations are disabled")
            if kind == "scenario/request" and action == "start" and body.get("context") != self._desktop_mode:
                raise ValueError("Scenario context must match the managed backend")
            required = self._desktop_mode == "live" and (
                action == "move" or (kind, action) in (("scenario/request", "start"), ("control/correction", "start"),
                                                      ("control/recovery", "start")))
            return required, DESKTOP_MCP_ADVANCED
        raise ValueError("MCP operation is outside the managed scope")

    def _prepare_mcp(self, client, req_id, envelope):
        kind, body = envelope.get("kind"), envelope.get("body")
        if set(envelope) != {"kind", "body"} or not isinstance(kind, str) or not isinstance(body, dict):
            return self._reject(client, req_id, "Expected kind and body for an MCP operation")
        try:
            required, _ = self._mcp_action(kind, body)
        except (TypeError, ValueError) as exc:
            return self._reject(client, req_id, str(exc))
        if not required:
            return self._send_res(client, self._res(req_id, "applied", "", {"approval_required": False}))
        now, monotonic = time.time(), time.monotonic()
        for owner, approvals in list(self._approvals.items()):
            for challenge in [key for key, value in approvals.items() if value.deadline <= monotonic]:
                approvals.pop(challenge)
            if not approvals:
                self._approvals.pop(owner)
        pending = self._approvals.get(client, {})
        if len(pending) >= GUI_RELAY_LIMIT or sum(map(len, self._approvals.values())) >= MCP_APPROVAL_LIMIT:
            return self._reject(client, req_id, "Too many pending approval requests")
        try:
            if len(_dumps(body).encode("utf-8")) > MCP_APPROVAL_BODY_LIMIT:
                return self._reject(client, req_id, "MCP approval request is too large")
            binding = self._mcp_action_binding(kind, body)
            if kind == "firmware/upload" and binding is None:
                return self._reject(client, req_id, "Firmware upload target could not be verified")
            if kind == "diagnostic/request" and binding is None:
                return self._reject(client, req_id, "Motion FULL target could not be verified")
        except (TypeError, ValueError, RecursionError) as exc:
            return self._reject(client, req_id, str(exc))
        challenge = secrets.token_urlsafe(32)
        expires_at_ms = int((now + MCP_APPROVAL_TTL_SECONDS) * 1000)
        pending[challenge] = _Approval(kind, body, expires_at_ms, monotonic + MCP_APPROVAL_TTL_SECONDS, binding)
        self._approvals[client] = pending
        result = {"approval_required": True, "challenge": challenge, "expires_at_ms": expires_at_ms}
        if kind == "firmware/upload":
            result["approval_details"] = binding
        self._send_res(client, self._res(req_id, "applied", "", result))

    def _execute_mcp(self, client, request_id, envelope, reply):
        challenge = envelope.get("challenge")
        if set(envelope) != {"challenge"} or not isinstance(challenge, str):
            return reply("rejected", "Expected only an approval challenge")
        # The adapter handles operator confirmation. This nonce binds one execution to the prepared request.
        pending = self._approvals.get(client, {})
        action = pending.pop(challenge, None)
        if action is None or action.expires_at_ms <= time.time() * 1000 or action.deadline <= time.monotonic():
            return reply("rejected", "Approval expired or was already consumed", {"code": "APPROVAL_EXPIRED"})
        _, principal = self._mcp_action(action.kind, action.body)
        self._invoke_mcp(client, request_id, action.kind, action.body, principal, reply, approval=action)

    def _invoke_mcp(self, client, request_id, kind, body, caller, reply, *, approval=None):
        if kind == MCP_GUI_CALL:
            return self._forward_gui(client, mcp_local.gui_command(body), reply)
        arguments = (body, reply, caller, request_id) if kind == "diagnostic/request" else (body, reply, caller)
        invoke = partial(self._handlers[kind], *arguments)
        if self._mcp_action_guard is None:
            return invoke()
        self._mcp_action_guard(kind, body, approval is not None, approval.binding if approval else None, invoke, reply)

    def _gui_relay_request(self, client, req_id, kind, body):
        reject = partial(self._reject, client, req_id)
        if not client.desktop or self._caller(client) is not DESKTOP_CALLER:
            return reject("GUI relay registration requires the local GUI role")
        if kind == GUI_RELAY_REGISTER:
            if body or (self._gui_peer is not None and self._gui_peer is not client
                        and not self._gui_peer.writer.is_closing()):
                return reject("Another GUI relay is registered")
            self._gui_peer = client
        else:
            relay_id = body.get("relay_id")
            pending = self._gui_relays.get(relay_id) if isinstance(relay_id, str) else None
            if pending is None or pending.gui is not client or self._gui_peer is not client:
                return reject("Unknown or expired GUI relay request")
            ok = body.get("ok")
            if ok is True and set(body) == {"relay_id", "ok", "result"}:
                try:
                    result_size = len(_dumps(body["result"]).encode("utf-8"))
                except (ValueError, TypeError, UnicodeError, RecursionError):
                    return reject("Invalid GUI relay result")
                if result_size > 512 * 1024:
                    return reject("GUI relay result is too large")
                self._finish_gui(relay_id, "applied", "", body["result"])
            elif ok is False and {"relay_id", "ok", "error"} <= set(body) <= {"relay_id", "ok", "error", "code"} and isinstance(body["error"], str):
                code = body.get("code")
                if not isinstance(code, str) or not re.fullmatch(r"[A-Z_]{1,64}", code):
                    code = "COMMAND_FAILED"
                self._finish_gui(relay_id, "rejected", body["error"][:800], {"code": code})
            else:
                return reject("Invalid GUI relay result")
        result = {"registered": True} if kind == GUI_RELAY_REGISTER else {}
        self._send_res(client, self._res(req_id, "applied", "", result))

    def _forward_gui(self, client, command, reply):
        gui = self._gui_peer
        if gui is None or gui.writer.is_closing():
            return reply("rejected", "GUI relay is not ready", {"code": "GUI_NOT_READY"})
        if len(self._gui_relays) >= GUI_RELAY_LIMIT:
            return reply("rejected", "GUI relay is busy", {"code": "GUI_BUSY"})
        relay_id = secrets.token_urlsafe(18)
        timeout = GUI_NATIVE_DIALOG_SECONDS if command["kind"] in mcp_local.GUI_NATIVE_DIALOGS else GUI_RELAY_SECONDS
        expires_at_ms = int(time.time() * 1000) + timeout * 1000
        try:
            message = _dumps({"type": "gui_req", "session": self.session, "relay_id": relay_id,
                              "command": command, "expires_at_ms": expires_at_ms})
        except (ValueError, TypeError):
            return reply("rejected", "Invalid GUI command", {"code": "INVALID_ARGUMENTS"})
        if len(message.encode("utf-8")) > 64 * 1024:
            return reply("rejected", "GUI command is too large", {"code": "INVALID_ARGUMENTS"})
        timer = self._loop.call_later(timeout, self._finish_gui, relay_id, "unknown",
                                      "GUI result expired", {"code": "OUTCOME_UNKNOWN"})
        self._gui_relays[relay_id] = _GuiRelay(gui, client, reply, timer)
        gui.send(message)

    def _finish_gui(self, relay_id, status, detail, result):
        pending = self._gui_relays.pop(relay_id, None)
        if pending is not None:
            pending.timer.cancel()
            pending.reply(status, detail, result)

    # 런처·시나리오 계약 2·6절(-290): scenario/request는 action별 등급, heartbeat는 결과 보관 없이 처리
    SCENARIO_GRANTS = {"scenario/request": "observe", "scenario/event": "drive", "scenario/heartbeat": "observe"}
    SCENARIO_DRIVE_ACTIONS = ("start", "stop", "ready")
    UNTRACKED_KINDS = ("scenario/heartbeat", "diagnostic/request", "firmware/status", "control/recovery")

    @classmethod
    def required_grant(cls, kind: str, body, caller=None) -> str | None:
        """요청에 필요한 등급. scenario/request의 start·stop·ready는 drive, list·status는 observe. 표에 없으면 None."""
        if isinstance(body, dict):
            action = body.get("action", "status")
            if kind == "scenario/library":
                return "edit" if action in ("save", "delete") else "observe" if action in ("list", "inspect") else None
            if kind in (MCP_GUI_CALL, MCP_EXECUTE):
                return "observe"
            if kind == "diagnostic/request":
                if action in ("start", "recover"):
                    return "diagnostic" if caller is DESKTOP_CALLER else "admin"
                return "observe" if action in ("inspect", "status") else None
            if kind == "ros/request" and action in ("start", "disconnect"):
                return "drive"
            if kind == "scenario/request" and action == "recover":
                return "admin"
            if kind in ("control/request", "control/correction", "control/recovery") and action == "status":
                return "observe"
            if kind == "profile/request" and action in ("list", "get"):
                return "observe"
            if kind == "record/request" and action in ("status", "list", "get", "search"):
                return "observe"
            if kind == "app/workspace" and action == "get":
                return "observe"
        if kind == "scenario/request" and isinstance(body, dict) and body.get("action") in cls.SCENARIO_DRIVE_ACTIONS:
            return "drive"
        return cls.SCENARIO_GRANTS.get(kind) or KIND_GRANTS.get(kind)

    def _untracked(self, client: _Client, req_id, kind: str, body: dict, handler, caller: Caller) -> None:
        """보관하지 않는 요청. 처리기가 마지막 교환으로 중복을 판단한다(heartbeat는 실행 관리자의 hb 기록).
        응답은 그 시점에도 같은 호출자·권한으로 연결돼 있을 때만 보낸다. 다른 스레드에서 답해도 이벤트 루프로 넘긴다."""
        owner = (caller.caller_id, caller.run_id)

        def deliver(res: dict) -> None:
            now = self._caller(client)
            if (client in self._clients and now is not None and (now.caller_id, now.run_id) == owner
                    and self.required_grant(kind, body, now) in now.grants):
                self._send_res(client, res)

        def reply(status: str, detail: str = "", result=None) -> None:
            if status not in RES_STATUSES:
                raise ValueError(f"알 수 없는 status: {status}")
            res = self._res(req_id, status, detail, result)
            try:
                same_loop = asyncio.get_running_loop() is self._loop
            except RuntimeError:
                same_loop = False
            if same_loop or self._loop is None:
                deliver(res)
            else:
                self._loop.call_soon_threadsafe(deliver, res)

        try:
            if kind == "diagnostic/request":
                handler(body, reply, caller, req_id)
            else:
                handler(body, reply, caller)
        except Exception as e:  # 처리기 오류로 연결을 끊지 않는다
            log.exception("처리기 오류: %s", kind)
            reply("rejected", f"처리기 오류: {e}")

    def _reject(self, client: _Client, req_id, detail: str) -> None:
        self._send_res(client, self._res(req_id, "rejected", detail))

    def _hello(self, client: _Client, req_id: str, body: dict) -> None:
        """호출자 등록 (4.3절). 실패하면 연결의 기존 등록을 그대로 둔다."""
        token = body.get("token")
        tokens = self._desktop_tokens if client.desktop else self._tokens
        caller = tokens.get(token) if isinstance(token, str) else None
        if client.desktop and (client.token is not None or set(body) != {"client", "token"}):
            return self._reject(client, req_id, "Desktop identity is fixed after authentication")
        if caller is None or (not client.desktop and self._desktop_mode is not None
                              and caller.caller_id == DESKTOP_CALLER.caller_id):
            return self._reject(client, req_id, "토큰이 올바르지 않음")
        if body.get("client") != caller.client or body.get("run_id") != caller.run_id:
            return self._reject(client, req_id, "client·run_id가 토큰 등록 정보와 다름")
        client.token = token
        self._send_res(client, self._res(req_id, "applied", "등록됨", {
            "client": caller.client, "caller_id": caller.caller_id, "grants": sorted(caller.grants)}))
        if not client.desktop and "observe" in caller.grants:
            client.sent.clear()
            self._send_latest(client, self._snapshot(), {})

    def _desktop_request(self, client, req_id, body):
        if not client.desktop or self._desktop_stop is None:
            return self._reject(client, req_id, "Desktop requests require the local socket")
        if not self._desktop_ready():
            return self._reject(client, req_id, "Desktop launcher is not ready")
        if body == {"action": "status"}:
            return self._send_res(client, self._res(req_id, "applied", "", {
                "service": "desktop", "mode": self._desktop_mode}))
        if self._caller(client) is not DESKTOP_CALLER:
            return self._reject(client, req_id, "Desktop lifecycle requests require the local GUI role")
        stop_id = body.get("stop_id")
        if (set(body) != {"action", "stop_id"} or body["action"] != "stop"
                or not isinstance(stop_id, str) or not DESKTOP_STOP_ID.fullmatch(stop_id)):
            return self._reject(client, req_id, "Invalid desktop shutdown request")
        if self._desktop_stop_id is not None and self._desktop_stop_id != stop_id:
            return self._reject(client, req_id, "Desktop shutdown is already in progress")
        if client.writer.is_closing():
            return
        self._send_res(client, self._res(req_id, "applied", "", {"stop_id": stop_id}))
        if self._desktop_stop_id is None:
            self._desktop_stop_id = stop_id
            if not client.writer.is_closing() and not client.buffered():
                # write() handed the response to the OS. The caller may close
                # immediately on reading it, so do not wait for another tick.
                self._notify_desktop_stop(stop_id)
            else:
                self._desktop_stop_task = asyncio.create_task(self._finish_desktop_stop(client, stop_id))

    def _notify_desktop_stop(self, stop_id):
        try:
            self._desktop_stop(stop_id)
        except OSError:
            self._desktop_stop_id = None
            log.warning("Desktop shutdown request could not be delivered")

    async def _finish_desktop_stop(self, client, stop_id):
        async def flush_reply():
            await client.writer.drain()
            while client.buffered():
                await asyncio.sleep(.005)
                await client.writer.drain()

        try:
            await asyncio.wait_for(flush_reply(), CLOSE_TIMEOUT_S)
        except (asyncio.TimeoutError, OSError):
            self._desktop_stop_id = None
            log.warning("Desktop shutdown reply could not be flushed")
        else:
            self._notify_desktop_stop(stop_id)

    def _make_room(self) -> bool:
        while len(self._requests) >= MAX_TRACKED:
            done = next((rid for rid, t in self._requests.items() if t.last and t.last["status"] in FINISHED), None)
            if done is None:
                return False
            del self._requests[done]
            self._expired.add(done)
        return True

    def reply(self, req_id: str, status: str, detail: str = "", result=None) -> None:
        """처리 결과를 요청한 GUI에 보낸다. 다른 스레드에서 불러도 된다."""
        if status not in RES_STATUSES:
            raise ValueError(f"알 수 없는 status: {status}")
        res = self._res(req_id, status, detail, result)
        try:
            same_loop = asyncio.get_running_loop() is self._loop
        except RuntimeError:
            same_loop = False
        if same_loop:
            self._deliver(res)
        elif self._loop is not None:
            self._loop.call_soon_threadsafe(self._deliver, res)

    def _deliver(self, res: dict) -> None:
        tracked = self._requests.get(res["req_id"])
        if tracked is None:
            return
        tracked.last = res
        # 끊겼거나, 같은 연결이 다른 호출자로 재등록·토큰 폐기됐으면 보관만 한다. 같은 소유자가 req_id로 다시 물으면 보낸다 (!141 리뷰)
        caller = self._caller(tracked.client)
        if (tracked.client in self._clients and caller is not None and (caller.caller_id, caller.run_id) == tracked.owner
                and tracked.grant in caller.grants):
            self._send_res(tracked.client, res)

    def _res(self, req_id, status: str, detail: str, result=None) -> dict:
        res = {"type": "res", "req_id": req_id, "session": self.session, "status": status, "detail": detail}
        if result is not None:
            res["result"] = result
        return res

    def _send_res(self, client: _Client, res: dict) -> None:
        client.send(_dumps(res))
        if client.buffered() > CLOSE_BUFFER_LIMIT:
            log.warning("GUI 쓰기 버퍼 초과로 연결 종료")
            client.close(1008)

    # 연결

    async def _serve(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter, *,
                     desktop: bool = False) -> None:
        self._writers.add(writer)  # 핸드셰이크 중인 연결도 close()가 닫을 수 있게 추적한다
        try:
            if self._closing:
                return
            if desktop:
                try:
                    peer = writer.get_extra_info("socket")
                    _, uid, _ = PEER_CREDENTIALS.unpack(
                        peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, PEER_CREDENTIALS.size))
                except (OSError, struct.error):
                    return
                if uid != os.getuid():
                    return
            else:
                try:
                    await asyncio.wait_for(ws.accept(reader, writer, self._origin_ok), HANDSHAKE_TIMEOUT_S)
                except (ws.HandshakeError, asyncio.TimeoutError) as e:
                    log.info("WebSocket 연결 거절: %r", e)
                    return
            if self._closing:  # 종료 대기 중에 끝난 핸드셰이크는 받지 않는다
                return
            await self._run_client(reader, writer, desktop=desktop)
        finally:
            if not writer.is_closing():
                writer.close()
            try:  # 송신이 남은 연결도 실제로 닫힐 때까지 추적해 close()가 강제로 끊을 수 있게 한다
                await writer.wait_closed()
            except Exception:
                pass
            self._writers.discard(writer)

    async def _run_client(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter, *,
                          desktop: bool = False) -> None:
        client = _Client(writer, desktop=desktop)
        self._clients.add(client)
        if self._observes(client):  # 토큰 연결은 client/hello 뒤에 받는다
            self._send_latest(client, self._snapshot(), {})
        code = None
        try:
            if desktop:
                text = await asyncio.wait_for(_read_local_text(reader), HANDSHAKE_TIMEOUT_S)
                self._on_text(client, text)
                if self._caller(client) is None:
                    await asyncio.wait_for(writer.drain(), CLOSE_TIMEOUT_S)
                    return
            while True:
                text = await _read_local_text(reader) if desktop else await ws.read_text(reader, writer)
                self._on_text(client, text)
        except ws.Closed as e:
            code = e.code
        except (asyncio.IncompleteReadError, asyncio.LimitOverrunError, asyncio.TimeoutError, ConnectionError, ValueError):
            pass
        finally:
            self._clients.discard(client)
            if desktop:
                self._approvals.pop(client, None)
                if self._gui_peer is client:
                    self._gui_peer = None
                for relay_id, pending in list(self._gui_relays.items()):
                    if client in (pending.gui, pending.requester):
                        self._finish_gui(relay_id, "unknown", "GUI relay connection closed", {"code": "OUTCOME_UNKNOWN"})
            client.close(code)

    async def start(self, host: str = DEFAULT_HOST, port: int = DEFAULT_PORT, *,
                    desktop_socket=None, desktop_mode=None, desktop_stop=None, desktop_ready=None,
                    desktop_tokens=None, mcp_capabilities=(),
                    ros_needs_disconnect_approval=None, mcp_action_binding=None, mcp_action_guard=None) -> int:
        """서버를 열고 실제 포트를 돌려준다(port=0이면 빈 포트)."""
        self._loop = asyncio.get_running_loop()
        if desktop_socket is not None:
            if (host != DEFAULT_HOST or port != 0 or self._open_caller is not None
                    or desktop_mode not in CONTEXTS or not callable(desktop_stop)):
                raise ValueError("Desktop mode requires private Unix access and authenticated ephemeral loopback")
            reserved_callers = (DESKTOP_MCP_CALLER, DESKTOP_MCP_OPERATE, DESKTOP_MCP_ADVANCED,
                                DESKTOP_MCP_FIRMWARE, DESKTOP_MCP_DIAGNOSTIC)
            if any(c.caller_id in {reserved.caller_id for reserved in reserved_callers} for c in self._tokens.values()):
                raise ValueError("Reserved desktop MCP caller identity")
            if (not isinstance(desktop_tokens, dict) or set(desktop_tokens) != {"gui", "mcp"}
                    or not all(isinstance(value, str) and DESKTOP_TOKEN.fullmatch(value) for value in desktop_tokens.values())
                    or desktop_tokens["gui"] == desktop_tokens["mcp"]
                    or any(value in self._tokens for value in desktop_tokens.values())):
                raise ValueError("Managed desktop needs distinct local GUI and MCP credentials")
            self._desktop_tokens = {desktop_tokens["gui"]: DESKTOP_CALLER, desktop_tokens["mcp"]: DESKTOP_MCP_CALLER}
            self._mcp_capabilities = frozenset(mcp_capabilities)
            if ros_needs_disconnect_approval is not None:
                self._ros_needs_disconnect_approval = ros_needs_disconnect_approval
            if mcp_action_binding is not None:
                self._mcp_action_binding = mcp_action_binding
            self._mcp_action_guard = mcp_action_guard
            self._desktop_mode, self._desktop_stop = desktop_mode, desktop_stop
            if desktop_ready is not None:
                self._desktop_ready = desktop_ready
            listener, self._desktop_binding = _bind_local_socket(desktop_socket)
            try:
                self._desktop_server = await asyncio.start_unix_server(
                    partial(self._serve, desktop=True), sock=listener, limit=LOCAL_MAX_MESSAGE_BYTES + 1)
            except BaseException:
                listener.close()
                await self.close()
                raise
        try:
            self._server = await asyncio.start_server(self._serve, host, port, limit=ws.MAX_HEADER_BYTES * 2)
        except BaseException:
            await self.close()
            raise
        self._flusher = asyncio.create_task(self._flush_loop())
        return self._server.sockets[0].getsockname()[1]

    async def close(self) -> None:
        self._closing = True
        self._desktop_tokens.clear()
        if self._desktop_stop_task is not None:
            self._desktop_stop_task.cancel()
        if self._flusher:
            self._flusher.cancel()
        for client in list(self._clients):
            client.close(1001)
        for writer in list(self._writers):  # 핸드셰이크 중인 연결
            writer.close()
        if self._server:
            self._server.close()
        if self._desktop_server:
            self._desktop_server.close()
        if self._desktop_binding is not None:
            binding, self._desktop_binding = self._desktop_binding, None
            _remove_local_socket(binding)
        # Server.wait_closed()는 3.11에서 연결을 기다리지 않고 바로 끝난다. 추적 중인 연결이 모두 닫혔는지 직접 본다
        try:  # 읽지 않는 GUI의 쓰기 버퍼가 남아 있으면 연결이 닫히지 않는다
            await asyncio.wait_for(self._connections_closed(), CLOSE_TIMEOUT_S)
        except asyncio.TimeoutError:
            log.warning("송신이 끝나지 않은 연결 %d개를 강제로 끊음", len(self._writers))
            for writer in list(self._writers):
                writer.transport.abort()
            try:
                await asyncio.wait_for(self._connections_closed(), CLOSE_TIMEOUT_S)
            except asyncio.TimeoutError:
                log.error("강제로 끊은 뒤에도 닫히지 않은 연결이 있음: 종료를 계속함")

    async def _connections_closed(self) -> None:
        while self._writers:  # _serve()가 연결이 실제로 닫힌 뒤에 뺀다
            await asyncio.sleep(0.01)


def _order(topic: str) -> int:
    return SNAPSHOT_ORDER.index(topic) if topic in SNAPSHOT_ORDER else len(SNAPSHOT_ORDER)
