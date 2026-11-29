"""메인 런처·시나리오 실행 관리 (런처·시나리오 계약, S15P31C105-290). 모의 장비로만 검증했다."""

from .launcher import Launcher, LaunchError
from .liveness import ManagementWatch, Timing
from .registry import ScenarioSpec, load_registry, new_run_id
from .runs import RunManager

__all__ = ["Launcher", "LaunchError", "ManagementWatch", "RunManager", "ScenarioSpec", "Timing", "load_registry",
           "new_run_id"]
