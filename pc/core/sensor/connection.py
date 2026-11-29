"""센서 장치 연결 관리: 포트 열기·닫기·상태 (S15P31C105-113).

포트를 열어 수신기(-115)와 파서(-116)를 묶고 `sensor/link`·`sensor/frame`을 내보낸다. 센서·판단 스레드에서만 부른다.
무수신 타임아웃(`no_data`)은 -77, 자동 재연결은 -119가 맡는다.
"""

from __future__ import annotations

from collections.abc import Callable

from .csv_parser import CsvParser
from .line_reader import SerialLineReader, now_us, open_serial

# emit(topic, source, payload, t_host_us, t_device_ms) — 게이트웨이 Stamper와 같은 인자 순서
Emit = Callable[..., None]


class SensorConnection:
    """한 장치의 포트를 소유한다. 상태는 `disconnected` / `connecting` / `connected` (데이터 형식 4.2절 sensor/link)."""

    def __init__(self, emit: Emit, source: str = "sensor:mcu0", opener=open_serial, max_lines: int = 200, parser_factory=CsvParser) -> None:
        self.emit = emit
        self.source = source
        self.opener = opener
        self.max_lines = max_lines  # 한 번에 처리할 줄 수 상한 (코어 인터페이스 2절)
        self.state = "disconnected"
        self.port: str | None = None
        self.detail: str | None = None  # 열기 실패·USB 분리 이유. 정상 해제면 None. GUI가 이 이름으로 읽는다
        self._dropped = 0  # 닫은 수신기의 깨진·너무 긴 줄 수. 다시 열면 0부터
        # config/layout에서 이 장치 채널의 channel_id → (x_sign, y_sign). 축 변환과 빠진 채널 알림에 쓴다 (데이터 형식 3절)
        self.signs: dict[int, tuple[int, int]] = {}
        self._conn = None
        self._reader: SerialLineReader | None = None
        self._parser_factory = parser_factory
        self._parser = parser_factory()
        self._verify_header = None
        self._sent: dict | None = None  # 마지막으로 내보낸 sensor/link payload

    def open(self, port: str, *, aliases=None, verify_header=None, accept_alias_header=None) -> bool:
        """포트를 연다. 실패하면 이유를 남기고 False. 이미 열려 있으면 먼저 닫는다."""
        if self._conn is not None:
            # shortcut: 닫자마자 다시 열면 -181 v2 스케치가 끊김(DTR 꺼짐)을 못 보고 헤더를 다시 안 보낼 수 있다. 실물 확인 뒤 간격을 둘지 정한다
            self.close()
        parser_options = {"aliases": aliases} if aliases else {}
        if aliases and accept_alias_header is not None:
            parser_options["accept_alias_header"] = accept_alias_header
        self._parser = self._parser_factory(**parser_options)
        self._verify_header = verify_header
        self.port, self.detail, self.state, self._dropped = port, None, "connecting", 0
        self._link()
        try:
            self._conn = self.opener(port)
        except Exception as exc:  # 다른 프로그램이 사용 중, 포트 없음, pyserial 없음
            self.state, self.detail = "disconnected", f"{type(exc).__name__}: {exc}"
            self._link()
            return False
        self._reader = SerialLineReader(self._conn)
        self._reader.start()
        self.state = "connected"
        self._link()
        return True

    def close(self) -> None:
        """사용자 해제·종료 때 부른다. 수신 스레드를 멈추고 포트를 놓는다."""
        self._release()
        self.detail = None
        self.state = "disconnected"
        self._link()

    def poll(self) -> int:
        """쌓인 줄을 파싱해 `sensor/frame`을 내보낸다. 내보낸 프레임 수를 돌려준다."""
        if self._reader is None:
            return 0
        frames = 0
        for t_host_us, line in self._reader.drain(self.max_lines):
            if self._verify_header is None:
                parsed = self._parser.feed(line)
            else:
                before = self._parser.header_columns
                parsed = self._parser.feed(line)
                foreign_identity = line == "#MOTION" or line.startswith("#MOTION ")
                if self._parser.header_columns != before or foreign_identity:
                    try:
                        self._verify_header(None if foreign_identity else self._parser.header)
                    except ValueError as exc:
                        self._release()
                        self.state, self.detail = "disconnected", str(exc)
                        self._link()
                        return frames
            if parsed and parsed[0] == "frame":
                for ch in parsed[1]["channels"]:  # 축 변환은 센서 어댑터에서 한 번만. 배치에 없는 채널은 null
                    x, y = self.signs.get(ch["channel_id"], (None, None))
                    ch["tip_dx"], ch["tip_dy"] = (ch["dx"] * x, ch["dy"] * y) if x is not None else (None, None)
                self.emit("sensor/frame", self.source, parsed[1], t_host_us, parsed[1]["time_ms"])
                frames += 1
        if self._reader.error:  # USB 분리 등으로 수신 스레드가 멈춤 (-77). 다시 열기는 -119
            error = self._reader.error
            self._release()
            self.state, self.detail = "disconnected", error
            self._link()
        elif self.link() != self._sent:  # 프로필이 같아도 채널·무효 행·배치가 바뀌면 알린다
            self._link()
        return frames

    def link(self) -> dict:
        """현재 `sensor/link` payload (데이터 형식 4.2절)."""
        ids = self._parser.channel_ids
        known = self._parser.profile is not None
        return {"state": self.state, "port": self.port, "lost": 0,  # csv·csv_v2에는 sequence가 없어 셀 수 없다
                "invalid_lines": self._parser.invalid_lines + self._dropped_lines(), "profile_unknown": not known, "channels": ids,
                "missing_channels": sorted(set(self.signs) - set(ids)) if known else [],
                "detail": self.detail}

    def _link(self) -> None:
        self._sent = self.link()
        self.emit("sensor/link", self.source, dict(self._sent), now_us(), None)

    @property
    def sensor_header(self):
        return self._parser.header if self.state != "disconnected" else None

    @property
    def input_format(self) -> str | None:
        """Header-confirmed input format; display geometry cannot change it."""
        return self._parser.profile

    def _dropped_lines(self) -> int:
        # 줄 분리기에서 버린 줄(1024바이트 초과·ASCII 아님)도 무효 행으로 센다
        return self._dropped + (self._reader.splitter.dropped if self._reader else 0)

    def _release(self) -> None:
        if self._reader:
            self._dropped = self._dropped_lines()
            self._reader.stop()
            self._reader = None
        if self._conn is not None:
            try:
                self._conn.close()
            except Exception:
                pass  # 이미 뽑힌 포트는 닫기도 실패한다. 놓은 것으로 본다
            self._conn = None
