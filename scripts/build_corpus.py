#!/usr/bin/env python3
"""
build_corpus.py
---------------
把 Reuters-21578 的 CSV 版本（ModApte / ModHayes / ModLewis 三種切法共 8 個 CSV）
合併成網站與實驗使用的 web/data/corpus.json。

三種切法是同一批新聞的不同分法，彼此重複；以原始編號 NEWID 去重後
剛好是全部 21,578 篇（CSV 中有 4 組不同新聞共用同一個 NEWID，以 a／b 區分）。文件依 NEWID 由小到大排列，網頁與實驗中的 docID
就是這個順序的 1 … N。

用法：python3 scripts/build_corpus.py <CSV 資料夾>
"""
import re
import html
import csv
import glob
import json
import os
import sys
from collections import Counter
from datetime import datetime, timezone

csv.field_size_limit(10 ** 9)


def unq(s):
    """CSV 中部分欄位多包了一層引號，例如 '"NORM"'。"""
    return (s or "").strip().strip('"').strip()


def as_list(s):
    """主題欄位的格式是 "['acq' 'ship']"（中間沒有逗號），直接取出引號內的字串。"""
    return re.findall(r"'([^']*)'", s or "")


def main():
    if len(sys.argv) < 2:
        sys.exit("用法：python3 scripts/build_corpus.py <CSV 資料夾>")
    files = sorted(glob.glob(os.path.join(sys.argv[1], "*.csv")))
    if not files:
        sys.exit("找不到 CSV 檔")
    docs = {}
    for f in files:
        with open(f, encoding="utf-8", errors="replace", newline="") as fh:
            for r in csv.DictReader(fh):
                raw = (r["new_id"] or "").strip()
                if raw in docs:
                    continue
                docs[raw] = {
                    "id": unq(raw),
                    "date": (r.get("date") or "").strip(),
                    "title": html.unescape((r.get("title") or "").strip()),
                    "body": html.unescape((r.get("text") or "").strip()),
                    "topics": as_list(r.get("topics")),
                    "type": unq(r.get("text_type")),
                }
    out = sorted(docs.values(), key=lambda d: int(d["id"]))
    # CSV 有 4 組不同的新聞共用同一個 NEWID（其中一篇的編號少了右引號），以 a／b 區分
    cnt = Counter(d["id"] for d in out)
    seen = Counter()
    for d in out:
        if cnt[d["id"]] > 1:
            seen[d["id"]] += 1
            d["id"] += "ab"[seen[d["id"]] - 1]
    types = Counter(d["type"] for d in out)
    corpus = {
        "source": "Reuters-21578, Distribution 1.0 — 全部 21,578 篇（CSV 版本，依 NEWID 合併去重）",
        "built_at": datetime.now(timezone.utc).isoformat(),
        "stats": {"docs": len(out), "types": dict(types), "no_body": sum(1 for d in out if not d["body"])},
        "documents": out,
    }
    dst = os.path.join(os.path.dirname(__file__), "..", "web", "data", "corpus.json")
    with open(dst, "w", encoding="utf-8") as fh:
        json.dump(corpus, fh, ensure_ascii=False, separators=(",", ":"))
    print(f"{len(out)} 篇 → web/data/corpus.json（{os.path.getsize(dst) / 1e6:.1f} MB）", dict(types))


if __name__ == "__main__":
    main()
