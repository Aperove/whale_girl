# -*- coding: utf-8 -*-
"""`python -m bridge` 入口。

把 bridge/ 和 bridge/compat/ 放进 sys.path：
  - bridge/         -> engine 本体
  - bridge/compat/  -> uia_compat / media_fallback
"""

import os
import sys

_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
for _p in (os.path.join(_ROOT, "bridge"), os.path.join(_ROOT, "bridge", "compat")):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from engine import main  # noqa: E402


if __name__ == "__main__":
    raise SystemExit(main() or 0)
