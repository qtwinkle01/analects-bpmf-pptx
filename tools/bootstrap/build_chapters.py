#!/usr/bin/env python3
"""
build_chapters.py — 把一篇的「精簡稿」（原文＋英譯＋生詞）轉成每章一個 YAML（status: draft）
========================================================================================
    pip install pyyaml fonttools freetype-py numpy pillow pypinyin
    python tools/bootstrap/build_chapters.py 2 tools/bootstrap/drafts/為政.txt                 # 只檢查
    python tools/bootstrap/build_chapters.py 2 tools/bootstrap/drafts/為政.txt --out examples/v2

精簡稿格式（一行一項，「|」後面是英文；空行＝換頁）：
    @1                              第 1 章
    S 子曰：|Confucius said,         說話者（每頁最多一個，放在該頁最前面）
    L 「為政以德，|“If one governs…   課文一句
    V 德|virtue                      生詞（最多 3 個）
    C 共：讀 ㄍㄨㄥˇ，通「拱」         請校對者確認的事（寫進 YAML 的 check:）

  - 破音字標記與 YAML 相同：[好:1]、[道|ㄉㄠˇ]
  - 字前加 ^ 表示拼音首字母大寫（人名只加在第一個字，例如 ^子貢 → Zǐ gòng）；說話者的第一個字自動大寫
  - 拼音一律由字型的注音轉出；「不」在第四聲前自動標成 [不:1] ㄅㄨˊ

自動檢查：章號連續、原文與 source/ 的底本逐字相同（不比標點；繁簡轉換用 Windows 內建功能，
其他系統會略過這一項）、字型有字、讀音是合法音節。有錯就不寫檔；已存在的檔案不覆蓋（除非 --force）。
"""
import argparse
import json
import os
import re
import sys

import yaml

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, HERE)
from zhuyin_font import FontZhuyin  # noqa: E402

RE_UNIT = re.compile(r"(\^?)(?:\[(.)(?::(\d)|\|([^\]]+))\]|(.))")
han = lambda c: "㐀" <= c <= "鿿"
q = lambda s: json.dumps(s, ensure_ascii=False)
# 比對底本時視為相同的字：Windows 繁轉簡不會轉的（於、後），以及刻意採用通行本的字（踰、女）
SAME = str.maketrans({"於": "于", "後": "后", "踰": "逾", "女": "汝"})


def to_simplified(s):
    if sys.platform != "win32":
        return None
    import ctypes
    k32 = ctypes.windll.kernel32
    buf = ctypes.create_unicode_buffer(len(s) * 2 + 2)
    n = k32.LCMapStringEx("zh-CN", 0x02000000, s, len(s), buf, len(s) * 2 + 2, None, None, 0)
    return buf[:n]


def parse(path):
    chapters, cur = {}, None
    for no, raw in enumerate(open(path, encoding="utf-8"), 1):
        line = raw.strip()
        if line.startswith("@"):
            cur = {"pages": [[]], "words": [], "check": []}
            chapters[int(line[1:])] = cur
        elif not line:
            if cur and cur["pages"][-1]:
                cur["pages"].append([])
        elif line[0] == "C":
            cur["check"].append(line[2:].strip())
        elif line[0] in "SLV":
            # 讀音標記 [字|注音] 裡也有「|」：分隔點要在中括號外
            m = re.match(r"((?:\[[^\]]*\]|[^|\[])*)\|(.*)$", line[2:])
            if not m:
                sys.exit(f"{path}:{no} 缺少「|英文」：{line}")
            item = (line[0], m.group(1).strip(), m.group(2).strip())
            (cur["words"] if line[0] == "V" else cur["pages"][-1]).append(item)
        else:
            sys.exit(f"{path}:{no} 看不懂：{line}")
    for c in chapters.values():
        c["pages"] = [p for p in c["pages"] if p]
    return chapters


class Reader:
    def __init__(self, font, errors):
        self.fz, self.errors = font, errors

    def read(self, text, where, cap_first=False):
        units = [(bool(m[1]), m[2] or m[5], int(m[3]) if m[3] else None, m[4]) for m in RE_UNIT.finditer(text)]
        zy = [(man or (self.fz.zhuyin(c, v) if self.fz.has(c) else None)) if han(c) else "" for _, c, v, man in units]
        zh, py = "", []
        for i, (cap, c, v, man) in enumerate(units):
            if not han(c):
                zh += c
                continue
            if c == "不" and v is None and not man and i + 1 < len(units) and "ˋ" in (zy[i + 1] or ""):
                v, zy[i] = 1, self.fz.zhuyin(c, 1)
            zh += f"[{c}|{man}]" if man else f"[{c}:{v}]" if v else c
            p = self.fz.to_pinyin(zy[i]) if zy[i] else None
            if not p:
                self.errors.append(f"{where}「{c}」：字型沒有這個字或讀不出讀音（{zy[i]}）")
                p = "?"
            py.append(p[0].upper() + p[1:] if cap or (cap_first and not py) else p)
        return zh, " ".join(py)


def main():
    ap = argparse.ArgumentParser(description="精簡稿 → 每章一個 YAML")
    ap.add_argument("book", type=int, help="篇號")
    ap.add_argument("text", help="精簡稿")
    ap.add_argument("--out", help="輸出資料夾；不給就只檢查")
    ap.add_argument("--force", action="store_true", help="覆蓋已存在的檔案（小心：會蓋掉人工校對）")
    args = ap.parse_args()

    books = yaml.safe_load(open(os.path.join(ROOT, "examples", "v2", "books.yaml"), encoding="utf-8"))["books"]
    book = next(b for b in books if b["num"] == args.book)
    src = json.load(open(os.path.join(HERE, "source", "lunyu.chinese-poetry.json"), encoding="utf-8"))[args.book - 1]["paragraphs"]
    chapters, errors = parse(args.text), []
    if sorted(chapters) != list(range(1, len(src) + 1)):
        errors.append(f"章號應為 1–{len(src)}，實際是 {sorted(chapters)}")
    reader = Reader(FontZhuyin(os.path.join(ROOT, "fonts", "BpmfZihiKaiStd-Regular.ttf")), errors)
    only_han = lambda s: "".join(c for c in s if han(c))
    files = {}
    for n, ch in sorted(chapters.items()):
        cid = f"{book['zh']}{args.book}.{n}"
        tag = f"{book['zh']} {args.book}.{n} · Analects {args.book}.{n}"
        out = [f"# 論語．{book['zh']} {args.book}.{n}（教學簡報 v2 格式）",
               "# 破音字語法：[字:1]=第2讀音、[字:2]=第3讀音、[字|ㄩㄝˋ]=手動合成注音",
               "",
               f"footer: {q('論語 · ' + book['zh'] + '篇 | The Analects · ' + book['en'])}",
               "status: draft"]
        if ch["check"]:
            out += ["check:"] + [f"  - {q(c)}" for c in ch["check"]]
        out += ["", "slides:"]
        plain = ""
        for pi, page in enumerate(ch["pages"], 1):
            if len(page) > 3 or any(k == "S" for k, _, _ in page[1:]) or not any(k == "L" for k, _, _ in page):
                errors.append(f"{cid} 第{pi}頁：每頁最多 3 個區塊、說話者只能在最前面、至少要有一句課文")
            out += ([""] if pi > 1 else []) + ["  - type: content", f"    tag: {q(tag)}"]
            if page[0][0] != "S":
                out.append("    lines:")
            for k, text, en in page:
                zh, py = reader.read(text, f"{cid} 第{pi}頁", k == "S")
                plain += "".join(m[2] or m[5] for m in RE_UNIT.finditer(text))
                if not en:
                    errors.append(f"{cid} 第{pi}頁：缺英文 {text}")
                if k == "S":
                    out += [f"    speaker: {{ zh: {q(zh)}, py: {q(py)}, en: {q(en)} }}", "    lines:"]
                else:
                    out += [f"      - zh: {q(zh)}", f"        py: {q(py)}", f"        en: {q(en)}"]
        if not 1 <= len(ch["words"]) <= 3:
            errors.append(f"{cid}：生詞要 1–3 個")
        out += ["", "  - type: vocab", f"    tag: {q(tag)}", "    words:"]
        for _, text, en in ch["words"]:
            zh, py = reader.read(text, f"{cid} 生詞")
            out.append(f"      - {{ zh: {q(zh)}, py: {q(py)}, en: {q(en)} }}")
            if only_han("".join(m[2] or m[5] for m in RE_UNIT.finditer(text))) not in only_han(plain):
                errors.append(f"{cid}：生詞「{text}」不在課文裡")
        mine = to_simplified(only_han(plain))
        if mine is not None and n <= len(src):
            a, b = mine.translate(SAME), to_simplified(only_han(src[n - 1])).translate(SAME)
            if a != b:
                errors.append(f"{cid} 原文與底本不同：\n    稿 {a}\n    底 {b}")
        files[cid + ".yaml"] = "\n".join(out) + "\n"
    for e in errors:
        print("❌", e)
    if errors:
        sys.exit(1)
    print(f"✅ {book['zh']}篇 {len(files)} 章，原文與底本一致" + ("" if sys.platform == "win32" else "（未比對：非 Windows）"))
    if args.out:
        for name, text in files.items():
            path = os.path.join(args.out, name)
            if os.path.exists(path) and not args.force:
                print("  略過已存在：", name)
                continue
            with open(path, "w", encoding="utf-8", newline="\n") as fh:
                fh.write(text)
        print("→", args.out)


if __name__ == "__main__":
    main()
