#!/usr/bin/env python3
"""
build_audio.py — 產生各章的中英朗讀音檔與每句的時間點
=====================================================
每章一個音檔（試用版是 WAV）：前半是整章中文，後半是整章英文，句與句之間留一小段空白。
時間點寫在 web/audio/index.json，網頁靠它做點句播放、標示目前唸到哪一句、哪一個字：
  zh、en   每句的 [開始, 結束] 秒數
  chars    中文每句裡每個漢字的開始秒數（引擎以詞為單位回報，詞內平分）
內容沒有變的章不會重做（用文字與聲音的雜湊值判斷）。

目前只有 sapi 引擎（Windows 內建語音），是試用操作用的暫代聲音：
它不會照 YAML 指定的破音字讀音唸，所以一般訪客看不到，網址帶 ?audio=trial 才會出現。

    python web/tools/build_audio.py 學而1.1 學而1.2 學而1.3

需要：Windows、numpy
"""
import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import wave

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(HERE, "..")
RATE = 16000                  # 內建語音的原生取樣率；用別的值時，SpeakProgress 回報的時間會等比例偏掉
GAP = 0.6                     # 句間空白（秒）；網頁在背景時約 0.25 秒才檢查一次，要留足夠餘裕
VOICES = {"zh": "Microsoft Hanhan Desktop", "en": "Microsoft Zira Desktop"}

PS_SAPI = r"""
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$jobs = Get-Content -Raw -Encoding UTF8 -LiteralPath $env:JOBS_FILE | ConvertFrom-Json
$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, 'Sixteen', 'Mono')
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
Register-ObjectEvent $s SpeakProgress -SourceIdentifier words | Out-Null
$all = foreach ($j in $jobs) {
  $s.SelectVoice($j.voice); $s.Rate = $j.rate
  $s.SetOutputToWaveFile($j.path, $fmt); $s.Speak($j.text); $s.SetOutputToNull()
  $words = @(Get-Event -SourceIdentifier words -ErrorAction SilentlyContinue | ForEach-Object {
    $e = $_.SourceEventArgs; ,@($e.CharacterPosition, $e.CharacterCount, $e.AudioPosition.TotalSeconds) })
  Remove-Event -SourceIdentifier words -ErrorAction SilentlyContinue
  @{ words = $words }
}
[IO.File]::WriteAllText($env:JOBS_FILE + '.out', (ConvertTo-Json @($all) -Depth 5 -Compress))
Unregister-Event -SourceIdentifier words      # 事件還掛著時 Dispose 會讓 PowerShell 以錯誤碼結束
$s.Dispose()
"""


def segments(chapter):
    """朗讀的句子，順序與網頁一致：每頁課文先說話者、再各句；生詞卡不唸"""
    for slide in chapter["slides"]:
        if slide.get("type", "content") != "content":
            continue
        for seg in ([slide["speaker"]] if slide.get("speaker") else []) + (slide.get("lines") or []):
            zh = re.sub(r"\[(.)(?::\d|\|[^\]]+)\]", r"\1", seg["zh"])
            yield {"zh": re.sub(r"[「」『』]", "", zh),
                   "en": re.sub(r"\s*—\s*$", ",", re.sub(r"[“”]", "", seg.get("en") or ""))}


def synth_sapi(texts, tmp):
    """texts：[(lang, 文字)…] → 每句 (numpy 陣列, 每個漢字的開始秒數)"""
    jobs = [{"voice": VOICES[lang], "rate": -2 if lang == "zh" else -1, "text": text,
             "path": os.path.join(tmp, f"{i}.wav")} for i, (lang, text) in enumerate(texts)]
    jobs_file = os.path.join(tmp, "jobs.json")
    with open(jobs_file, "w", encoding="utf-8") as fh:
        json.dump(jobs, fh, ensure_ascii=False)
    subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", PS_SAPI],
                   check=True, env={**os.environ, "JOBS_FILE": jobs_file})
    with open(jobs_file + ".out", encoding="utf-8") as fh:
        progress = json.load(fh)
    out = []
    for (lang, text), j, p in zip(texts, jobs, progress, strict=True):
        with wave.open(j["path"]) as w:
            pcm, cut = trim(np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16))
        out.append((pcm, char_times(text, p["words"], cut, len(pcm) / RATE) if lang == "zh" else None))
    return out


def char_times(text, words, cut, length):
    """詞的時間 → 每個漢字的開始秒數；words：[[起始字, 字數, 秒]…]，cut：開頭剪掉的秒數"""
    han = [i for i, c in enumerate(text) if is_han(c)]      # 事件偶爾不照順序到，所以要先排序
    marks = [(pos, max(0.0, sec - cut)) for pos, n, sec in sorted(words) if any(is_han(c) for c in text[pos:pos + n])]
    if not marks or marks[0][0] > han[0] or [m[1] for m in marks] != sorted(m[1] for m in marks):
        sys.exit(f"「{text}」的逐字時間不完整：{words}")
    out = []
    for k, (pos, sec) in enumerate(marks):
        nxt, end = marks[k + 1] if k + 1 < len(marks) else (len(text), length)
        chars = [i for i in han if pos <= i < nxt]
        out += [sec + (end - sec) * n / len(chars) for n in range(len(chars))]
    if out[-1] >= length:
        sys.exit(f"「{text}」的逐字時間超過聲音長度，時間沒有對上")
    return out


def is_han(c):
    """與 web/js/render.js 的 isHan 相同"""
    return "\u3400" <= c <= "\u9fff" or "\uf900" <= c <= "\ufaff"


def trim(pcm):
    """去掉頭尾的靜音，句間空白才會一致；回傳 (聲音, 開頭剪掉的秒數)"""
    loud = np.flatnonzero(np.abs(pcm.astype(np.int32)) > 200)
    if not len(loud):
        sys.exit("有一句沒有合成出聲音")
    pad = int(RATE * 0.03)
    start = max(0, loud[0] - pad)
    return pcm[start:loud[-1] + pad], start / RATE


def main():
    ap = argparse.ArgumentParser(description="產生各章的中英朗讀音檔與時間點")
    ap.add_argument("chapters", nargs="+", help="章，例如 學而1.1")
    ap.add_argument("--force", action="store_true", help="內容沒變也重做")
    args = ap.parse_args()

    with open(os.path.join(WEB, "data", "chapters.json"), encoding="utf-8") as fh:
        chapters = json.load(fh)
    out_dir = os.path.join(WEB, "audio")
    os.makedirs(out_dir, exist_ok=True)
    index_path = os.path.join(out_dir, "index.json")
    index = {}
    if os.path.exists(index_path):
        with open(index_path, encoding="utf-8") as fh:
            index = json.load(fh)

    for cid in args.chapters:
        if cid not in chapters:
            sys.exit(f"找不到這一章：{cid}")
        segs = list(segments(chapters[cid]))
        if not all(s["zh"] and s["en"] for s in segs):
            sys.exit(f"{cid}：有句子缺中文或英文")
        texts = [(lang, s[lang]) for lang in ("zh", "en") for s in segs]
        digest = hashlib.sha1(json.dumps(["sapi+chars", RATE, VOICES, GAP, texts], ensure_ascii=False).encode()).hexdigest()[:12]
        name = re.sub(r"^\D+", "", cid) + ".wav"
        path = os.path.join(out_dir, name)
        if not args.force and index.get(cid, {}).get("hash") == digest and os.path.exists(path):
            print(f"－ {cid}：內容沒變，略過")
            continue
        silence = np.zeros(int(RATE * GAP), dtype=np.int16)
        parts, times, chars, pos = [], [], [], 0
        with tempfile.TemporaryDirectory() as tmp:
            for pcm, starts in synth_sapi(texts, tmp):
                if starts:
                    chars.append([round(pos / RATE + x, 3) for x in starts])
                times.append([round(pos / RATE, 3), round((pos + len(pcm)) / RATE, 3)])
                parts += [pcm, silence]
                pos += len(pcm) + len(silence)
        with wave.open(path, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(RATE)
            w.writeframes(np.concatenate(parts).tobytes())
        index[cid] = {"file": name, "hash": digest, "trial": True, "zh": times[:len(segs)], "en": times[len(segs):], "chars": chars}
        with open(index_path, "w", encoding="utf-8", newline="\n") as fh:
            json.dump(index, fh, ensure_ascii=False, separators=(",", ":"))
        print(f"✅ {cid}：{len(segs)} 句，{pos / RATE:.1f} 秒，{os.path.getsize(path) / 1024:.0f} KB")


if __name__ == "__main__":
    main()
