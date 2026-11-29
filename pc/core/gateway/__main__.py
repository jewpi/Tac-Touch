"""Compatibility entry point; application composition now lives in core.application.

python -m core.gateway keeps its CSV/--hz/--port options. New application options
include --data-dir and --demo. No request is answered with a fake applied result.
"""

from core.application.__main__ import live, replay, main
from core.application.sources import CsvPort, mock_ports

__all__ = ["live", "replay", "main", "CsvPort", "mock_ports"]

if __name__ == "__main__":
    main()
