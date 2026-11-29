"""ORCA exhibition controls and read-only live telemetry."""

from bisect import bisect_right
from datetime import datetime
import time
import tkinter as tk
from tkinter import ttk

from exhibit_gui_backend import Bridge
from exhibit_gui_replay import load_latest_wrap


BACKGROUND = "#101722"
PANEL = "#182333"
TRACK = "#2a394e"
TEXT = "#f1f5fb"
MUTED = "#aebed2"
ACCENT = "#64dbd2"
AMBER = "#ffd095"
RED = "#ffb1b5"
FONT = ("맑은 고딕", 11)
MONO = ("Consolas", 12)
DIGITS = (
    ("thumb", "엄지", (9, 6, 7, 8)),
    ("index", "검지", (12, 11, 10)),
    ("middle", "중지", (13, 2, 17)),
    ("ring", "약지", (14, 15, 16)),
    ("pinky", "소지", (5, 4, 3)),
)
TOOLS = {
    "파일·설정 검사": "verify",
    "17축 연결 읽기": "check",
    "model147 실물 시연": "adaptive",
    "이전 중지 기록 복구": "recover",
}
SHOWCASE_DEMOS = (
    ("demo_main", "기본 파지"),
    ("demo_abduction", "벌림·모음"),
    ("demo_kapandji", "카판지 대립"),
    ("demo_wave", "파도타기"),
    ("demo_count", "숫자 0~5"),
    ("demo_rps", "가위바위보"),
)
PHASES = {
    "READY": ("준비 완료", "물체를 놓고 손을 뺀 뒤 잡기를 누르세요."),
    "ADAPTIVE_HOLD": ("적응 파지 중", "손가락마다 닫힘과 접촉 후보를 따로 판단합니다."),
    "LIMIT_HOLD": ("닫힘 제한", "충돌 후보를 감지했습니다. 물체를 받친 뒤 놓으세요."),
}
ACTION_NAMES = {
    "wrap": "전손 시연", "home": "기준 복귀", "grasp": "잡기", "release": "놓기",
    "finish": "복귀·종료", "stop": "정지", "check": "연결 읽기", "verify": "파일 검사",
    "adaptive": "model147 시연", "recover": "기록 복구",
    "demo_main": "기본 파지 데모", "demo_abduction": "벌림·모음 데모",
    "demo_kapandji": "카판지 대립 데모", "demo_wave": "손가락 파도타기",
    "demo_count": "숫자 세기 데모", "demo_rps": "가위바위보 데모",
}


class Exhibition:
    def __init__(self, window, bridge=None):
        self.window = window
        self.bridge = bridge if bridge is not None else Bridge()
        self.replay = None
        self.replay_started = 0.0
        self.replay_times = ()
        self.closing = False
        self.buttons = {}
        self.rows = {}
        self._style()
        self._build()
        window.protocol("WM_DELETE_WINDOW", self.close)
        self.tick()

    def _style(self):
        self.window.title("ORCA · 적응형 파지 시연")
        self.window.geometry("1120x820")
        self.window.minsize(980, 805)
        self.window.configure(bg=BACKGROUND)
        style = ttk.Style(self.window)
        style.theme_use("clam")
        style.configure("Action.TButton", font=FONT, padding=(14, 10),
                        background=TRACK, foreground=TEXT, bordercolor=TRACK,
                        lightcolor=TRACK, darkcolor=TRACK, focuscolor=ACCENT)
        style.map("Action.TButton", background=[("pressed", "#364962"), ("active", "#35465d")],
                  foreground=[("disabled", "#8795a8")])
        style.configure("Demo.TButton", font=("맑은 고딕", 10), padding=(8, 6),
                        background=TRACK, foreground=TEXT, bordercolor=TRACK,
                        lightcolor=TRACK, darkcolor=TRACK, focuscolor=ACCENT)
        style.map("Demo.TButton", background=[("pressed", "#364962"), ("active", "#35465d")],
                  foreground=[("disabled", "#8795a8")])
        for name, bg, fg, pressed in (
            ("Primary", ACCENT, "#102525", "#43b8b1"),
            ("Stop", "#772d39", "#fff0f1", "#933849"),
        ):
            style.configure(f"{name}.TButton", font=("맑은 고딕", 11, "bold"), padding=(14, 10),
                            background=bg, foreground=fg, bordercolor=bg,
                            lightcolor=bg, darkcolor=bg, focuscolor=TEXT)
            style.map(f"{name}.TButton", background=[("disabled", TRACK), ("pressed", pressed), ("active", pressed)],
                      foreground=[("disabled", "#8795a8")])
        for name, color in (("Drive", ACCENT), ("Hold", "#9de6a7"), ("Blocked", AMBER)):
            style.configure(f"{name}.Horizontal.TProgressbar", troughcolor=TRACK,
                            background=color, bordercolor=TRACK, lightcolor=color, darkcolor=color,
                            thickness=8)
        style.configure("Script.TCombobox", padding=7, font=FONT, fieldbackground=TRACK,
                        foreground=TEXT, background=TRACK, arrowcolor=TEXT)
        style.map("Script.TCombobox", fieldbackground=[("readonly", TRACK)],
                  selectbackground=[("readonly", TRACK)], selectforeground=[("readonly", TEXT)])

    def _label(self, parent, text="", *, color=TEXT, font=FONT, background=PANEL):
        return tk.Label(parent, text=text, bg=background, fg=color, font=font,
                        anchor="w", justify="left")

    def _panel(self, parent):
        return tk.Frame(parent, bg=PANEL, highlightbackground=TRACK, highlightthickness=1,
                        padx=18, pady=13)

    def _button(self, parent, action, text, style="Action"):
        button = ttk.Button(parent, text=text, command=lambda: self.launch(action), style=f"{style}.TButton")
        self.buttons[action] = button
        return button

    def _build(self):
        body = tk.Frame(self.window, bg=BACKGROUND, padx=22, pady=12)
        body.pack(fill="both", expand=True)
        body.columnconfigure(0, weight=3)
        body.columnconfigure(1, weight=2, minsize=320)
        body.rowconfigure(2, weight=1)

        title = tk.Frame(body, bg=BACKGROUND)
        title.grid(row=0, column=0, columnspan=2, sticky="ew", pady=(0, 10))
        self._label(title, "ORCA HAND   /   EXHIBITION", color=ACCENT,
                    font=("Segoe UI", 10, "bold"), background=BACKGROUND).pack(anchor="w")
        heading = tk.Frame(title, bg=BACKGROUND)
        heading.pack(fill="x", pady=(3, 0))
        self._label(heading, "적응형 파지 시연", font=("맑은 고딕", 25, "bold"),
                    background=BACKGROUND).pack(side="left")
        self._label(heading, "손가락 16축  ·  손목 1축", color=MUTED, background=BACKGROUND).pack(side="right")

        strip = self._panel(body)
        strip.grid(row=1, column=0, columnspan=2, sticky="ew", pady=(0, 10))
        strip.columnconfigure(0, weight=1)
        self.phase = self._label(strip, "대기 중", font=("맑은 고딕", 16, "bold"))
        self.phase.grid(row=0, column=0, sticky="w")
        self.detail = self._label(strip, "", color=MUTED)
        self.detail.grid(row=1, column=0, sticky="w", pady=(4, 0))
        self.replay_button = ttk.Button(strip, text="최근 기록 재생", command=self.toggle_replay, style="Action.TButton")
        self.replay_button.grid(row=0, column=1, rowspan=2, sticky="e", padx=(12, 0))
        self.detail.configure(wraplength=560)

        monitor = self._panel(body)
        monitor.grid(row=2, column=0, sticky="nsew", padx=(0, 12))
        monitor.columnconfigure(1, weight=1)
        self._label(monitor, "손가락별 닫힘", font=("맑은 고딕", 15, "bold")).grid(
            row=0, column=0, columnspan=4, sticky="w")
        self._label(monitor, "접촉 후보가 잡힌 손가락은 위치를 유지하고, 나머지는 계속 닫습니다.",
                    color=MUTED).grid(row=1, column=0, columnspan=4, sticky="w", pady=(4, 13))
        self._label(monitor, "진행률", color=MUTED).grid(row=2, column=1, sticky="w", padx=(0, 10))
        self._label(monitor, "판정", color=MUTED).grid(row=2, column=2, sticky="w", padx=(0, 12))
        self._label(monitor, "최대 입력전류", color=MUTED).grid(row=2, column=3, sticky="e")
        for row, (key, name, _) in enumerate(DIGITS, 3):
            self._label(monitor, name, font=("맑은 고딕", 12, "bold")).grid(
                row=row, column=0, sticky="w", pady=5, padx=(0, 13))
            gauge = ttk.Progressbar(monitor, mode="determinate", maximum=100,
                                    style="Drive.Horizontal.TProgressbar")
            gauge.grid(row=row, column=1, sticky="ew", padx=(0, 13))
            status = self._label(monitor, "—", color=MUTED)
            status.configure(width=12)
            status.grid(row=row, column=2, sticky="w", padx=(0, 10))
            current = self._label(monitor, "—", font=MONO)
            current.configure(width=9, anchor="e")
            current.grid(row=row, column=3, sticky="e")
            self.rows[key] = gauge, status, current
        self.summary = self._label(monitor, "파지 횟수 —    손목 Load —    충돌 차단 —", color=MUTED)
        self.summary.grid(row=8, column=0, columnspan=4, sticky="ew", pady=(13, 3))
        self._label(monitor, "접촉 후보는 위치 오차와 속도로 계산합니다. 전류는 모터 입력값입니다.",
                    color=MUTED).grid(row=9, column=0, columnspan=4, sticky="w")

        controls = self._panel(body)
        controls.grid(row=2, column=1, sticky="nsew")
        controls.columnconfigure((0, 1), weight=1, uniform="control")
        self._label(controls, "실물 조작", font=("맑은 고딕", 15, "bold")).grid(
            row=0, column=0, columnspan=2, sticky="w")
        self._label(controls, "기준 복귀와 시연 준비는 모터를 켭니다.", color=MUTED).grid(
            row=1, column=0, columnspan=2, sticky="w", pady=(4, 12))
        self._button(controls, "home", "1  기준 복귀").grid(row=2, column=0, sticky="ew", padx=(0, 5))
        self._button(controls, "wrap", "2  전손 시연 준비", "Primary").grid(row=2, column=1, sticky="ew", padx=(5, 0))
        self._button(controls, "grasp", "3  잡기", "Primary").grid(row=3, column=0, sticky="ew", pady=7, padx=(0, 5))
        self._button(controls, "release", "4  놓기").grid(row=3, column=1, sticky="ew", pady=7, padx=(5, 0))
        self._button(controls, "finish", "복귀·종료").grid(row=4, column=0, sticky="ew", padx=(0, 5))
        self._button(controls, "stop", "즉시 정지", "Stop").grid(row=4, column=1, sticky="ew", padx=(5, 0))
        self._label(controls, "추가 스크립트", color=MUTED).grid(row=5, column=0, columnspan=2, sticky="w", pady=(12, 4))
        self.script = ttk.Combobox(controls, values=list(TOOLS), state="readonly", style="Script.TCombobox", width=19)
        self.script.current(0)
        self.script.grid(row=6, column=0, sticky="ew", padx=(0, 5))
        self.script.bind("<<ComboboxSelected>>", lambda event: self.update_buttons(self.bridge.snapshot()))
        self.script_button = ttk.Button(controls, text="실행", command=self.run_script, style="Action.TButton")
        self.script_button.grid(row=6, column=1, sticky="ew", padx=(5, 0))
        self._label(controls, "모션 쇼케이스 (빈손 시연)", color=MUTED).grid(
            row=7, column=0, columnspan=2, sticky="w", pady=(12, 5))
        showcase = tk.Frame(controls, bg=PANEL)
        showcase.grid(row=8, column=0, columnspan=2, sticky="ew")
        showcase.columnconfigure((0, 1, 2), weight=1, uniform="demo")
        for idx, (action, label) in enumerate(SHOWCASE_DEMOS):
            row, col = divmod(idx, 3)
            padx = (0, 3) if col == 0 else (3, 3) if col == 1 else (3, 0)
            self._button(showcase, action, label, "Demo").grid(
                row=row, column=col, sticky="ew", padx=padx, pady=(0, 5 if row == 0 else 0))

        activity = tk.Frame(body, bg=BACKGROUND)
        activity.grid(row=3, column=0, columnspan=2, sticky="ew", pady=(10, 0))
        activity.columnconfigure(0, weight=1)
        self._label(activity, "실행 로그", font=("맑은 고딕", 11, "bold"), background=BACKGROUND).grid(
            row=0, column=0, sticky="w", pady=(0, 5))
        self.log = tk.Text(activity, height=4, width=1, wrap="word", state="disabled",
                           bg="#0e151f", fg=MUTED, insertbackground=TEXT, font=("맑은 고딕", 10),
                           highlightthickness=1, highlightbackground=TRACK, padx=10, pady=7, bd=0)
        self.log.grid(row=1, column=0, sticky="ew")
        scroll = ttk.Scrollbar(activity, command=self.log.yview)
        scroll.grid(row=1, column=1, sticky="ns")
        self.log.configure(yscrollcommand=scroll.set)
        self.log_line("실물 조작을 시작하거나 최근 기록을 재생하세요.")

    def log_line(self, message):
        self.log.configure(state="normal")
        self.log.insert("end", f"{datetime.now():%H:%M:%S}  {message.rstrip()}\n")
        if int(self.log.index("end-1c").split(".")[0]) > 300:
            self.log.delete("1.0", "40.0")
        self.log.see("end")
        self.log.configure(state="disabled")

    def run_script(self):
        self.launch(TOOLS[self.script.get()])

    def launch(self, action):
        try:
            self.bridge.launch(action)
        except (OSError, RuntimeError, ValueError) as error:
            self.log_line(str(error))
            return False
        self.log_line(f"{ACTION_NAMES[action]} 실행")
        self.update_buttons(self.bridge.snapshot())
        return True

    def toggle_replay(self):
        if self.replay:
            self.replay = None
            self.replay_button.configure(text="최근 기록 재생")
            return
        try:
            self.replay = load_latest_wrap(self.bridge.root)
        except (OSError, ValueError) as error:
            self.log_line(str(error))
            return
        if self.replay is None or not self.replay.frames:
            self.replay = None
            self.log_line("재생할 전손 시연 기록이 없습니다.")
            return
        self.replay_started = time.monotonic()
        self.replay_times = tuple(frame.time_s for frame in self.replay.frames)
        self.replay_button.configure(text="실시간으로")
        self.log_line(f"기록 재생  {self.replay.folder.name}")

    def update_buttons(self, snapshot):
        for action, button in self.buttons.items():
            enabled = action in snapshot.allowed_actions and (action == "stop" or (not self.replay and not self.closing))
            button.state(["!disabled"] if enabled else ["disabled"])
        script_action = TOOLS.get(self.script.get())
        enabled = script_action in snapshot.allowed_actions and not self.replay and not self.closing
        self.script_button.state(["!disabled"] if enabled else ["disabled"])
        self.replay_button.state(["disabled"] if snapshot.active_kind or snapshot.motion_action or self.closing else ["!disabled"])

    def render_rows(self, progress, contacts, blocked, currents):
        for key, _, ids in DIGITS:
            gauge, status, current = self.rows[key]
            value = progress.get(key)
            state, color, bar = "—", MUTED, "Drive"
            if blocked.get(key):
                state, color, bar = "충돌 제한", AMBER, "Blocked"
            elif contacts.get(key):
                state, color, bar = "접촉 후보", "#9de6a7", "Hold"
            elif value is not None:
                state, color = f"{value * 100:.0f}% 닫힘", ACCENT
            gauge.configure(value=0 if value is None else 100 * value, style=f"{bar}.Horizontal.TProgressbar")
            status.configure(text=state, fg=color)
            readings = [abs(currents[mid]) for mid in ids if mid in currents]
            current.configure(text=f"{max(readings):.0f} mA" if readings else "—")

    def render(self, snapshot):
        if self.replay and (snapshot.active_kind or snapshot.motion_action):
            self.replay = None
            self.replay_button.configure(text="최근 기록 재생")
        if self.replay:
            elapsed = min(self.replay_times[-1], time.monotonic() - self.replay_started)
            i = max(0, bisect_right(self.replay_times, elapsed) - 1)
            frame = self.replay.frames[i]
            self.phase.configure(text="실물 기록 재생", fg=ACCENT)
            gap = i + 1 < len(self.replay_times) and elapsed - frame.time_s > .3
            segment = "파지 기록 사이" if gap else "저장된 파지 구간"
            if not gap:
                if frame.global_collision_block:
                    segment = "전체 닫힘 제한"
                if not frame.progress:
                    segment += " · 손가락 진행률 미기록"
                if not frame.blocked:
                    segment += " · 손가락별 차단 미기록"
            self.detail.configure(text=f"{elapsed:.1f}초 / {self.replay_times[-1]:.1f}초   ·   {segment}")
            if gap:
                self.render_rows({}, {}, {}, {})
            else:
                self.render_rows(frame.progress, frame.contacts, frame.blocked, frame.currents_ma)
            load = "—" if gap or frame.wrist_load_percent is None else f"{frame.wrist_load_percent:.0f}%"
            self.summary.configure(text=f"기록된 손목 Load {load}")
            return

        title, detail = "대기 중", snapshot.message
        if snapshot.fresh:
            title, detail = PHASES.get(snapshot.state, (snapshot.state or "실시간", detail))
            if snapshot.message and not snapshot.global_collision_block:
                detail = snapshot.message
        elif snapshot.motion_action:
            title = f"{ACTION_NAMES.get(snapshot.motion_action, '스크립트')} 실행 중"
        elif snapshot.active_kind:
            title = "상태 갱신 대기"
        elif snapshot.all17_off_confirmed is True:
            title = "17축 토크 OFF 확인"
            detail = detail or "최근 제어 또는 읽기 결과에서 확인했습니다."
        elif snapshot.all17_off_confirmed is False:
            title = "17축 토크 OFF 미확인"
            detail = detail or "실물 상태와 실행 로그를 확인하세요."
        color = RED if snapshot.all17_off_confirmed is False else AMBER if snapshot.state == "LIMIT_HOLD" else TEXT
        self.phase.configure(text=title, fg=color)
        self.detail.configure(text=detail)
        grasp = snapshot.fresh and snapshot.state in ("ADAPTIVE_HOLD", "LIMIT_HOLD")
        self.render_rows(snapshot.progress if grasp else {}, snapshot.contacts if grasp else {},
                         snapshot.blocked if grasp else {}, snapshot.currents_ma if snapshot.fresh else {})
        cycle = snapshot.cycle if snapshot.fresh and snapshot.cycle is not None else "—"
        load = f"{snapshot.wrist_load_percent:.0f}%" if snapshot.fresh and snapshot.wrist_load_percent is not None else "—"
        blocks = snapshot.collision_blocks if snapshot.fresh and snapshot.collision_blocks is not None else "—"
        self.summary.configure(text=f"파지 횟수 {cycle}    손목 Load {load}    충돌 차단 {blocks}")

    def tick(self):
        for event in self.bridge.poll_events():
            if event.text:
                self.log_line(event.text)
            if event.returncode is not None and event.returncode != 0:
                self.log_line(f"{ACTION_NAMES.get(event.action, event.action)} 종료 코드 {event.returncode}")
        snapshot = self.bridge.snapshot()
        self.render(snapshot)
        self.update_buttons(snapshot)
        if self.closing and self.bridge.close_allowed():
            if snapshot.all17_off_confirmed is True:
                self.window.destroy()
                return
            self.closing = False
            self.log_line("제어 프로세스는 종료됐습니다. 17축 토크 OFF는 확인되지 않았습니다.")
        self.window.after(160, self.tick)

    def close(self):
        if self.bridge.close_allowed():
            self.window.destroy()
        elif not self.closing:
            self.closing = self.launch("stop")
            if self.closing:
                self.log_line("실물 제어가 끝나면 창을 닫습니다.")


def main():
    root = tk.Tk()
    Exhibition(root)
    root.mainloop()


if __name__ == "__main__":
    main()
