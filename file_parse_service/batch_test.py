# -*- coding: utf-8 -*-
"""
批量对比测试脚本：完全对齐前端默认批量解析策略
  - 文件间串行
  - 单文件内先 UOCR，成功后再 MinerU（UOCR 失败则跳过 MinerU）
  - MinerU 走 backend=pipeline + parse_method=auto
直接调用 Node 代理层 /api/parse（与网页一致），不经浏览器。

解析完成后会像前端一样：
  1. POST /api/tests/<name> 归档原文到 tests/（同名复用，不覆盖）
  2. POST /api/snapshots 保存 batch run 快照（与网页历史快照同构，可点击对比）

用法:
    python batch_test.py            # 解析 test_files/ 下所有 PDF（排除 sample.pdf）
    python batch_test.py --all      # 含 sample.pdf
    python batch_test.py --only Zaremba2015_RNN_Regularization.pdf
    python batch_test.py --no-snapshot  # 只解析统计，不写历史快照
"""
import argparse
import json
import os
import sys
import time

import requests

NODE = "http://127.0.0.1:9009"
TESTFILES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "test_files")

MIME = {".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg", ".webp": "image/webp", ".bmp": "image/bmp",
        ".gif": "image/gif", ".tif": "image/tiff", ".tiff": "image/tiff"}
SUPPORTED = tuple(MIME.keys())


def post_parse(backend, file_path):
    name = os.path.basename(file_path)
    with open(file_path, "rb") as f:
        data = f.read()
    fields = [("start_page_id", "0"),
              ("return_md", "true"),
              ("return_content_list", "true"),
              ("return_images", "true"),
              ("return_model_output", "true")]
    if backend == "mineru":
        fields.append(("backend", "pipeline"))
        fields.append(("parse_method", "auto"))
    files = {"files": (name, data, MIME.get(os.path.splitext(name)[1].lower(),
                                            "application/octet-stream"))}
    url = f"{NODE}/api/parse?backend={backend}"
    t0 = time.time()
    try:
        r = requests.post(url, data=fields, files=files, timeout=1800)
        elapsed = time.time() - t0
        if r.status_code != 200:
            return None, elapsed, f"HTTP {r.status_code}: {r.text[:300]}"
        return r.json(), elapsed, None
    except Exception as e:
        elapsed = time.time() - t0
        return None, elapsed, f"{type(e).__name__}: {e}"


def archive_source(file_path):
    """归档原文到 tests/，与前端 saveSourceBlobToTests + server.js saveSourceFile 等价。

    优先走 Node 接口 POST /api/tests/<name>；若该接口不可用（如运行中的 server.js
    为旧版本返回 405），则直接落盘到 tests/ 目录，效果等价（同名不覆盖）。
    返回 {path,url,name,reused} 或 {error}。
    """
    name = os.path.basename(file_path)
    ctype = MIME.get(os.path.splitext(name)[1].lower(), "application/octet-stream")
    with open(file_path, "rb") as f:
        data = f.read()
    # 先尝试 Node 接口（与前端完全一致）
    try:
        r = requests.post(f"{NODE}/api/tests/{requests.utils.quote(name)}",
                          data=data, headers={"Content-Type": ctype}, timeout=120)
        j = r.json() if r.text else {}
        if r.status_code == 200 and j.get("ok"):
            return {"path": j.get("path"), "url": j.get("url"),
                    "name": j.get("name"), "reused": j.get("reused")}
        api_err = f"HTTP {r.status_code}: {j.get('error', r.text[:120])}"
    except Exception as e:
        api_err = f"{type(e).__name__}: {e}"
    # 兜底：直接落盘（等价于 server.js saveSourceFile 的核心逻辑）
    tests_dir = os.path.join(os.path.dirname(TESTFILES), "tests")
    os.makedirs(tests_dir, exist_ok=True)
    safe = name.replace('/', '_').replace('\\', '_').replace(':', '_')
    dest = os.path.join(tests_dir, safe)
    reused = os.path.exists(dest)
    if not reused:
        with open(dest, "wb") as f:
            f.write(data)
    return {"path": f"tests/{safe}", "url": f"/api/tests/{safe}",
            "name": safe, "reused": reused, "fallback": True, "api_err": api_err}


def save_batch_snapshot(files_payload):
    """与前端 saveBatchRunSnapshot 完全同构。files_payload: list of file run dict。"""
    payload = {
        "schema": "run_snapshot_v2",
        "kind": "batch",
        "title": f"批量解析 {len(files_payload)} 个文件",
        "files": files_payload,
    }
    try:
        r = requests.post(f"{NODE}/api/snapshots", json=payload, timeout=60)
        return r.json()
    except Exception as e:
        return {"ok": False, "error": str(e)}


def count_blocks(payload):
    if not payload:
        return 0, 0, 0, 0, 0
    res = (payload.get("results") or {})
    if not res:
        return 0, 0, 0, 0, 0
    blocks = next(iter(res.values())).get("content_list") or []
    total = len(blocks)
    title = sum(1 for b in blocks if b.get("type") == "title")
    text = sum(1 for b in blocks if b.get("type") == "text")
    image = sum(1 for b in blocks if b.get("type") == "image")
    table = sum(1 for b in blocks if b.get("type") == "table")
    return total, title, text, image, table


def infer_pages(payload):
    if not payload:
        return 0
    res = (payload.get("results") or {})
    if not res:
        return 0
    blocks = next(iter(res.values())).get("content_list") or []
    pages = [b.get("page_idx") for b in blocks if isinstance(b.get("page_idx"), int)]
    if not pages:
        return 0
    return max(pages) - min(pages) + 1


def md_chars(payload):
    if not payload:
        return 0
    res = payload.get("results") or {}
    if not res:
        return 0
    return len(next(iter(res.values())).get("md_content") or "")


def get_file_kind(name):
    ext = os.path.splitext(name)[1].lower().lstrip(".")
    if ext in ("jpg", "jpeg", "png", "webp", "bmp", "gif", "tif", "tiff"):
        return "image"
    return "pdf"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true", help="包含 sample.pdf")
    ap.add_argument("--only", help="只测试指定文件名")
    ap.add_argument("--skip-mineru", action="store_true", help="跳过 MinerU（仅 UOCR）")
    ap.add_argument("--no-snapshot", action="store_true", help="不写历史快照，仅统计")
    args = ap.parse_args()

    files = [f for f in sorted(os.listdir(TESTFILES))
             if f.lower().endswith(SUPPORTED)]
    if not args.all:
        files = [f for f in files if f != "sample.pdf"]
    if args.only:
        files = [f for f in files if f == args.only]
    if not files:
        print("test_files/ 下没有可测试的文件")
        sys.exit(1)

    print(f"批量测试 {len(files)} 个文件（文件间串行，单文件内 UOCR → MinerU）")
    print("=" * 96)
    rows = []
    snapshot_files = []  # 用于组装 batch run 快照
    backends = ["uocr", "mineru"] if not args.skip_mineru else ["uocr"]
    batch_t0 = time.time()

    for fn in files:
        fp = os.path.join(TESTFILES, fn)
        size = os.path.getsize(fp)
        size_kb = size // 1024
        print(f"\n▶ {fn}  ({size_kb} KB)")
        row = {"file": fn, "size_kb": size_kb}
        results_for_snapshot = {}  # {backend: {status,time,page_count,avg_page_time,data}}
        uocr_ok = False
        source_ref = None
        for be in backends:
            label = "UOCR" if be == "uocr" else "MinerU"
            if be == "mineru" and not uocr_ok:
                print(f"  [{label}] 跳过（UOCR 失败）")
                row[be] = {"status": "skipped", "time": None}
                continue
            payload, elapsed, err = post_parse(be, fp)
            if err:
                print(f"  [{label}] ✗ 失败 ({elapsed:.1f}s): {err}")
                row[be] = {"status": "fail", "time": round(elapsed, 1), "error": err}
                continue
            uocr_ok = uocr_ok or (be == "uocr")
            pages = infer_pages(payload)
            total, title, text, image, table = count_blocks(payload)
            md = md_chars(payload)
            avg = (elapsed / pages) if pages else None
            avg_r = round(avg, 2) if avg else None
            row[be] = {
                "status": "ok",
                "time": round(elapsed, 1),
                "pages": pages,
                "avg_page": avg_r,
                "blocks": total,
                "title": title, "text": text, "image": image, "table": table,
                "md_chars": md,
            }
            print(f"  [{label}] ✓ {elapsed:.1f}s | {pages}页 | "
                  f"块{total}(标题{title}/文本{text}/图{image}/表{table}) | md {md}字"
                  f"{' | 单页 %.2fs' % avg if avg else ''}")
            # 收集快照所需结构（与前端 collectResultSnapshotMap 对齐）
            results_for_snapshot[be] = {
                "status": "done",
                "time": round(elapsed, 1),
                "page_count": pages,
                "avg_page_time": avg_r,
                "data": payload,
            }

        # 只要至少有一个后端成功，就归档原文 + 纳入快照
        if results_for_snapshot and not args.no_snapshot:
            source_ref = archive_source(fp)
            if source_ref and source_ref.get("path"):
                print(f"  [归档] {source_ref['path']}"
                      f"{'（复用已存在）' if source_ref.get('reused') else ''}")
            else:
                err = source_ref.get("error") if source_ref else "未知错误"
                print(f"  [归档] ⚠ 原文归档失败：{err}，快照将无原文预览")
                source_ref = None
            snapshot_files.append({
                "file_name": fn,
                "kind": get_file_kind(fn),
                "size": size,
                "source_path": source_ref["path"] if source_ref else None,
                "source_url": source_ref["url"] if source_ref else None,
                "results": results_for_snapshot,
            })
        rows.append(row)

    batch_dt = time.time() - batch_t0
    print("\n" + "=" * 96)
    print(f"批量完成，总耗时 {batch_dt:.1f}s\n")
    print(f"{'文件':<42}{'大小KB':>8}{'UOCR(s)':>9}{'UOCR页':>7}{'MinerU(s)':>10}{'MinerU页':>9}{'UOCR块':>7}{'MinerU块':>9}")
    print("-" * 96)
    for r in rows:
        u = r.get("uocr", {})
        m = r.get("mineru", {})
        us = f"{u['time']}" if u.get("status") == "ok" else u.get("status", "-")
        ms = f"{m['time']}" if m.get("status") == "ok" else m.get("status", "-")
        up = str(u.get("pages", "-")) if u.get("status") == "ok" else "-"
        mp = str(m.get("pages", "-")) if m.get("status") == "ok" else "-"
        ub = str(u.get("blocks", "-")) if u.get("status") == "ok" else "-"
        mb = str(m.get("blocks", "-")) if m.get("status") == "ok" else "-"
        print(f"{r['file'][:40]:<42}{r['size_kb']:>8}{us:>9}{up:>7}{ms:>10}{mp:>9}{ub:>7}{mb:>9}")
    print("-" * 96)

    # 汇总
    uocr_times = [r["uocr"]["time"] for r in rows if r.get("uocr", {}).get("status") == "ok"]
    mineru_times = [r["mineru"]["time"] for r in rows if r.get("mineru", {}).get("status") == "ok"]
    uocr_fail = sum(1 for r in rows if r.get("uocr", {}).get("status") in ("fail", "skipped"))
    mineru_fail = sum(1 for r in rows if r.get("mineru", {}).get("status") in ("fail", "skipped"))
    print(f"UOCR   成功 {len(uocr_times)}/{len(rows)}，失败/跳过 {uocr_fail}，"
          f"总 {sum(uocr_times):.1f}s，均 {sum(uocr_times)/max(1,len(uocr_times)):.1f}s/文件"
          if uocr_times else f"UOCR 无成功结果（失败/跳过 {uocr_fail}）")
    if "mineru" in backends:
        print(f"MinerU 成功 {len(mineru_times)}/{len(rows)}，失败/跳过 {mineru_fail}，"
              f"总 {sum(mineru_times):.1f}s，均 {sum(mineru_times)/max(1,len(mineru_times)):.1f}s/文件"
              if mineru_times else f"MinerU 无成功结果（失败/跳过 {mineru_fail}）")

    # 保存历史快照
    if snapshot_files and not args.no_snapshot:
        print("\n[快照] 正在保存历史快照...")
        resp = save_batch_snapshot(snapshot_files)
        if resp.get("ok"):
            sid = resp.get("id") or resp.get("fname") or "?"
            print(f"[快照] ✓ 已保存 batch run，id={sid}，含 {len(snapshot_files)} 个文件")
            print(f"[快照] 可在网页左侧历史列表查看，点击各文件 UOCR/MinerU 按钮对比")
        else:
            print(f"[快照] ✗ 保存失败: {resp.get('error', resp)}")
    elif args.no_snapshot:
        print("\n[快照] --no-snapshot 模式，未保存历史快照")

    out = os.path.join(os.path.dirname(TESTFILES), "batch_test_result.json")
    with open(out, "w", encoding="utf-8") as f:
        json.dump({"ts": time.strftime("%Y-%m-%d %H:%M:%S"),
                   "total_seconds": round(batch_dt, 1),
                   "rows": rows}, f, ensure_ascii=False, indent=2)
    print(f"\n明细已保存: {out}")


if __name__ == "__main__":
    main()
