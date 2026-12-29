r"""从 magpie 二进制提取内嵌的插件契约源码。

magpie 是 Go 编译的单文件二进制，插件契约源码被嵌进去当文档。
共 21 章、约 200 KB，比 usemagpie.ai/docs/plugins 更全
（官方文档漏了 auth.checkin）。

用法：
    python extract-contract.py <magpie 可执行文件路径>
    python extract-contract.py                       # 读 MAGPIE_EXE 环境变量

本机路径不写死在脚本里：优先命令行参数，其次 MAGPIE_EXE（兼容 MAGPIE_BINARY）环境变量。
缺少时打印用法并以非 0 退出，避免误读不存在的默认路径。
"""
import os
import re
import sys
from pathlib import Path

# 章节标题的形状："// ---- <name> ----...----"
SECTION_RE = re.compile(rb"// ---- [a-zA-Z][a-zA-Z0-9 ,'\-]{3,60}-{3,}")
# 连续 64 个以上非文本字节 = 进入二进制数据段（仅用于最后一章的收尾，不按 30KB 硬截断）
BINARY_GARBAGE_RE = re.compile(rb"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\xff]{64,}")
DST_NAME = "magpie-plugin-contract-full.txt"

USAGE = (
    "用法：python extract-contract.py <magpie 可执行文件路径>\n"
    "  或：设 MAGPIE_EXE=<magpie 可执行文件路径> 后直接运行\n"
    "生成：" + DST_NAME
)


def main():
    exe = sys.argv[1] if len(sys.argv) > 1 else (
        os.environ.get("MAGPIE_EXE") or os.environ.get("MAGPIE_BINARY") or ""
    )
    if not exe:
        print("错误：没有指定 magpie 可执行文件路径（参数或 MAGPIE_EXE 环境变量）\n" + USAGE, file=sys.stderr)
        return 2
    src = Path(exe)
    if not src.is_file():
        print(f"错误：找不到 magpie 可执行文件：{src}\n" + USAGE, file=sys.stderr)
        return 2
    data = src.read_bytes()
    print(f"read {exe} ({len(data):,} bytes)")

    # 找所有章节标题的位置
    marks = [(m.start(), m.group().decode("ascii", "ignore").strip())
             for m in SECTION_RE.finditer(data)]

    # 过滤：只保留连续的、位置合理的（去掉噪声）
    if not marks:
        print("no sections found")
        return 1

    print(f"found {len(marks)} section titles")

    out = []
    for i, (pos, title) in enumerate(marks):
        end = marks[i + 1][0] if i + 1 < len(marks) else len(data)
        chunk = data[pos:end]
        if i + 1 == len(marks):
            garbage = BINARY_GARBAGE_RE.search(chunk)
            if garbage:
                chunk = chunk[:garbage.start()]
        s = re.sub(rb"[^\x20-\x7e\n]", b" ", chunk).decode("ascii", "ignore")
        s = re.sub(r"[ \t]+", " ", s)
        s = re.sub(r"\n{3,}", "\n\n", s)
        out.append(s)
        print(f"  {pos:>10}  {title}")

    text = "\n\n".join(out)
    dst = Path(__file__).with_name(DST_NAME)
    dst.write_text(text, encoding="utf-8")
    print(f"\nwrote {len(text):,} chars, {len(out)} sections -> {dst}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
