#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""零焦点发送通道的命令行入口。

真正的实现在 `bridge/bg_sender.py`。

    python -m bridge.bg_cli --probe
    python -m bridge.bg_cli --send "测试" --to 文件传输助手
"""

import sys

from bridge import bg_sender


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)

    def emit(*args):
        print(*args, flush=True)

    if "--send" in argv or "--bg-send" in argv:
        flag = "--send" if "--send" in argv else "--bg-send"
        i = argv.index(flag)
        text = argv[i + 1] if len(argv) > i + 1 else ""
        to = None
        if "--to" in argv:
            j = argv.index("--to")
            to = argv[j + 1] if len(argv) > j + 1 else None
        ok, why = bg_sender.send(text, chat=to, log=emit)
        emit("发送 = %s（%s）" % (ok, why))
        return 0 if ok else 1

    if "--probe" in argv:
        res = bg_sender.probe(log=emit)
        return 0 if res.get("edit") else 1

    print(__doc__.strip())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
