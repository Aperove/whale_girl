"""UIA 诊断入口：运行 python scripts\\tools\\uia-check.py（只读，不改任何东西）。

目的：把「UIA 用不了 → 发送掉进很慢的 OCR」这个常见问题，变成一句人话结论
＋下一步该干什么，而不是让用户对着一屏英文/警告发懵。
"""
import os
import subprocess
import sys

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
PY = os.path.join(ROOT, "runtime", "python", "python.exe")
DIAG = os.path.join(ROOT, "scripts", "tools", "uia-diag.py")


def main():
    if not os.path.isfile(PY):
        print("[错误] 找不到内置 Python：runtime\\python\\python.exe。请重新安装或修复鲸鲸运行时。")
        return 2
    if not os.path.isfile(DIAG):
        print("[错误] 缺少诊断脚本：scripts\\tools\\uia-diag.py。")
        return 2
    env = dict(os.environ)
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    for key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
        env.pop(key, None)
    env["NO_PROXY"] = "*"
    print("正在检查微信的 UIA 控件树（大约 3~15 秒）…\n")
    try:
        code = subprocess.call([PY, DIAG, "--probe"], cwd=ROOT, env=env)
    except Exception as exc:
        print("[错误] UIA 检查没有启动：" + str(exc))
        return 2
    print("\n" + "=" * 60)
    if code == 0:
        print("结论：这次能读到微信 UIA 控件树。")
        print("这只说明 UIA 诊断本身通过，不代表消息一定能发送或送达。")
        print("如果发送仍然失败，请看「微信桥接」窗口里的报错。")
    else:
        print("结论：UIA 这次没起来。按顺序试：")
        print("  1) 完全退出微信（托盘图标右键 → 退出），重新登录")
        print("  2) 用管理员身份运行 WhaleLauncher.exe（它会拉起内核与桥接）")
        print("  3) 微信不要最小化到托盘，保持窗口在桌面上")
        print("  4) 再跑一次本诊断")
        print("注：UIA 不可用时会自动改用键盘通道发送，比 UIA 慢但通常还能用；")
        print("    只有键盘通道也失败时，才会掉进很慢的 OCR。")
    print("=" * 60)
    return 0 if code == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
