# -*- coding: utf-8 -*-
"""表格文本层重建的定位精度评估。

从 snapshots/ 里的解析快照取 middle_json + 对应原 PDF，分别用「估算定位」（旧）和
「框线网格定位」（新）重建文本层，再从表格单元格批量抽词做搜索，用命中框内的墨迹
密度衡量定位准不准——框压在真实文字上时密度约 15%~35%，落在空白/框线上则 <5%。

用法:
    python eval_table_textlayer.py                 # 自动取最新快照
    python eval_table_textlayer.py <snapshot.json> # 指定快照
    python eval_table_textlayer.py --dump 3 市发改委  # 额外导出某页命中框的 PNG

匹配按 pdf.js getTextContent 的内容流顺序拼接（前端 engineTextLayer 也走这一路），
而非 PyMuPDF search_for——后者不跨 text item，会低估按真实排版断行的方案。
"""
from __future__ import annotations

import glob
import json
import os
import random
import sys

import fitz
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from app import text_layer as TL          # noqa: E402
from app.table_grid import (PageInk, collect_table_groups,   # noqa: E402
                            parse_table_cells)

SAMPLE = 400
random.seed(20260804)


def load_snapshot(path: str | None):
    """返回 (pdf_path, middle_json)。"""
    here = os.path.dirname(os.path.abspath(__file__))
    if not path:
        snaps = sorted(glob.glob(os.path.join(here, "snapshots", "*-run-single.json")),
                       key=os.path.getmtime)
        if not snaps:
            raise SystemExit("snapshots/ 下没有 run-single 快照")
        path = snaps[-1]
    snap = json.load(open(path, encoding="utf-8"))
    f = snap["files"][0]
    result = list(f["results"]["mineru"]["data"]["results"].values())[0]
    # 快照里的 source_path 可能有编码问题，用标题名在 tests/ 下匹配
    title = os.path.splitext(snap.get("title") or f.get("file_name") or "")[0]
    cands = [p for p in glob.glob(os.path.join(here, "tests", "*.pdf"))
             if os.path.splitext(os.path.basename(p))[0] == title]
    if not cands:
        raise SystemExit(f"tests/ 下找不到原 PDF: {title}")
    print(f"快照: {os.path.basename(path)}\n原文: {os.path.basename(cands[0])}")
    return cands[0], result["middle_json"]


def sample_queries(mj):
    """从各页表格单元格文本抽 3~5 字的查询词。"""
    out = []
    for g in collect_table_groups(mj["pdf_info"]):
        cells, _, _ = parse_table_cells(g["html"])
        page0 = g["pages"][0][0]
        for c in cells:
            t = c.text.strip()
            if len(t) < 3:
                continue
            n = min(len(t), random.choice([3, 4, 5]))
            s = random.randint(0, max(0, len(t) - n))
            w = t[s:s + n]
            if w.strip() and not w.isdigit():
                out.append((page0, w))
    random.shuffle(out)
    return out[:SAMPLE]


def page_index(page):
    """按内容流顺序拼接整页文本 + 每字符 bbox（复刻 pdf.js getTextContent）。"""
    text, cmap = [], []
    for blk in page.get_text("dict")["blocks"]:
        for line in blk.get("lines", []):
            for sp in line.get("spans", []):
                s = sp.get("text") or ""
                if not s:
                    continue
                x0, y0, x1, y1 = sp["bbox"]
                w = (x1 - x0) / len(s)
                for i, ch in enumerate(s):
                    text.append(ch)
                    cmap.append((x0 + i * w, y0, x0 + (i + 1) * w, y1))
    return "".join(text), cmap


def measure(pdf_bytes, queries, inks, tag):
    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    cache, found, dens, hs = {}, 0, [], []
    for pi, w in queries:
        if pi not in cache:
            cache[pi] = page_index(doc[pi])
        text, cmap = cache[pi]
        pos = text.find(w)
        if pos < 0:
            continue
        found += 1
        rows = {}
        for b in cmap[pos:pos + len(w)]:
            rows.setdefault(round(b[1] / 4), []).append(b)
        for grp in rows.values():
            r = [min(b[0] for b in grp), min(b[1] for b in grp),
                 max(b[2] for b in grp), max(b[3] for b in grp)]
            sub = inks[pi].sub(r)
            dens.append(float(sub.mean()) if sub.size else 0.0)
            hs.append(r[3] - r[1])
    doc.close()
    d, h = np.array(dens or [0.0]), np.array(hs or [0.0])
    print(f"  {tag:<12} 命中 {found}/{len(queries)} ({found/len(queries)*100:.0f}%) | "
          f"墨迹密度 {d.mean()*100:.1f}% | 错位框(<5%) {(d<0.05).mean()*100:.1f}% | "
          f"框高中位 {np.median(h):.1f}pt")
    return d


def dump_hits(pdf_bytes, page_idx, word, out_png):
    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    page = doc[page_idx]
    for r in page.search_for(word):
        page.draw_rect(r, color=(1, 0, 0), width=1.2)
    page.get_pixmap(matrix=fitz.Matrix(1.6, 1.6)).save(out_png)
    doc.close()
    print(f"  已导出 {out_png}")


def main():
    args = [a for a in sys.argv[1:]]
    dump = None
    if "--dump" in args:
        i = args.index("--dump")
        dump = (int(args[i + 1]), args[i + 2])
        args = args[:i]
    pdf_path, mj = load_snapshot(args[0] if args else None)
    raw = open(pdf_path, "rb").read()
    queries = sample_queries(mj)
    if not queries:
        raise SystemExit("该文档没有表格，无需评估")

    src = fitz.open(pdf_path)
    inks = {i: PageInk(src[i]) for i in range(src.page_count)}
    print(f"\n=== 定位精度 ({src.page_count} 页, {len(queries)} 个查询词) ===")

    real = TL._apply_table_grid
    TL._apply_table_grid = lambda *a, **k: None      # 屏蔽网格重建 = 旧的估算定位
    old_pdf = TL.rebuild_text_layer(raw, mj)
    TL._apply_table_grid = real
    new_pdf = TL.rebuild_text_layer(raw, mj)

    old = measure(old_pdf, queries, inks, "旧(估算)")
    new = measure(new_pdf, queries, inks, "新(框线网格)")
    print(f"  → 墨迹密度 {old.mean()*100:.1f}% → {new.mean()*100:.1f}% "
          f"({new.mean()/max(old.mean(),1e-6):.1f}×)，"
          f"错位框 {(old<0.05).mean()*100:.1f}% → {(new<0.05).mean()*100:.1f}%")

    if dump:
        pi, word = dump
        dump_hits(old_pdf, pi, word, f"hit_old_p{pi}.png")
        dump_hits(new_pdf, pi, word, f"hit_new_p{pi}.png")


if __name__ == "__main__":
    main()
