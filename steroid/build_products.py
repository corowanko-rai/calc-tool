#!/usr/bin/env python3
"""
products.js（外用ステロイドの製品一覧）を作る。公開ページからは読み込まない、作業用のスクリプト。

  使い方  python3 build_products.py <medicationsupplystatus を取得したフォルダ>
  入力    latest.xlsx        … 厚労省「医療用医薬品供給状況」（製品名・会社・区分・供給）
          gaiyo_latest.xlsx  … 厚労省「薬価基準収載品目リスト（外用薬）」（経過措置の期限）
          snapshot.json / prices.json … 上の2つの日付とファイル名
  出力    products.js

薬価や在庫は入れない。どの成分にも割り当てられない製品があれば、止めて知らせる。
"""
import json
import os
import re
import sys
import unicodedata

import openpyxl

HERE = os.path.dirname(os.path.abspath(__file__))

# YJコードの先頭7桁 → ranks.js の id。濃度や剤形で分かれるものは group_of() で決める
BY_YJ7 = {
    "2646713": "cbp", "2646723": "dfa", "2646731": "mf", "2646730": "bbp", "2646708": "fcn",
    "2646703": "bdp", "2646725": "dfp", "2646718": "amc", "2646700": "dfv", "2646721": "hbp",
    "2646729": "ddp", "2646726": "dxp", "2646724": "dxv", "2646701": "bmv", "2646709": "fca",
    "2646720": "pva", "2646705": "tac", "2646727": "acm", "2646722": "cbb", "2646717": "hcb",
    "2646704": "dex", "2649801": "dex", "2646712": "psl",
    "2699802": "c-dov", "2699804": "c-mar", "2647709": "c-vg", "264780A": "c-vg", "2647708": "c-bn",
    "2647707": "c-ff", "2649852": "c-ex", "2647705": "c-tc", "2649800": "c-eh", "2649866": "c-rc",
    "1315705": "psa-e", "1319812": "c-rda", "1319807": "c-nm", "1315700": "dex-e",
}
# 表の濃度（YJコードの先頭7桁が 2646 のものは、規格の濃度が ranks.js と同じか確かめる）
CONC = {
    "cbp": "0.05%", "dfa": "0.05%", "mf": "0.1%", "bbp": "0.05%", "fcn": "0.05%", "bdp": "0.064%",
    "dfp": "0.05%", "amc": "0.1%", "dfv": "0.1%", "hbp": "0.1%", "ddp": "0.3%", "dxp": "0.1%",
    "dxv": "0.12%", "bmv": "0.12%", "fca": "0.025%", "pva": "0.3%", "tac": "0.1%", "acm": "0.1%",
    "cbb": "0.05%", "hcb": "0.1%", "dex": "0.1%", "dex05": "0.05%", "psl": "0.5%", "fca01": "0.01%",
}
STEROID = re.compile(
    r"クロベタゾ|ジフロラゾン|モメタゾン|ベタメタゾン|フルオシノ|ジフルプレド|アムシノ|コルトロン|コルチゾン|"
    r"デプロドン|デキサメタゾン|プレドニゾロン|トリアムシノロン|アルクロメタゾン|フルドロキシ|ハルシノニド|ベクロメタゾン|ブデソニド|混合死菌"
)
TYPE = {"1": "先発", "4": "先発", "3": "準先発", "2": "後発", "5": "その他"}


def n(v):
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", "" if v is None else str(v))).strip()


def in_scope(yj):
    """皮膚に塗る（貼る）もの（264・269）と、眼軟膏（131 の M）。吸入・点鼻・口腔用・坐剤・注腸・点眼液・痔の薬は対象外"""
    return yj[:3] in ("264", "269") or (yj[:3] == "131" and yj[7] == "M")


def group_of(yj, spec):
    g = BY_YJ7.get(yj[:7])
    if g == "dex" and spec.startswith("0.05%"):
        return "dex05"
    if g == "fca" and spec.startswith("0.01%"):
        return "fca01"
    if g == "ddp" and yj[7] == "S":
        return "ddp-t"
    return g


def main():
    src = sys.argv[1]
    snap = json.load(open(os.path.join(src, "snapshot.json"), encoding="utf-8"))
    files = json.load(open(os.path.join(src, "prices.json"), encoding="utf-8"))["files"]

    expiry, listed = {}, {}
    for r in openpyxl.load_workbook(os.path.join(src, "gaiyo_latest.xlsx"), read_only=True, data_only=True).worksheets[0].iter_rows(min_row=2, values_only=True):
        yj = n(r[1])
        if len(yj) != 12:
            continue
        listed[yj] = (n(r[2]), n(r[7]), n(r[8]))
        m = re.match(r"R(\d+)\.(\d+)\.(\d+)まで", n(r[13]))
        if m:
            expiry[yj] = "%04d-%02d-%02d" % (2018 + int(m[1]), int(m[2]), int(m[3]))

    items, bad, seen = [], [], set()
    for r in openpyxl.load_workbook(os.path.join(src, "latest.xlsx"), read_only=True, data_only=True).worksheets[0].iter_rows(min_row=3, values_only=True):
        yj, ing, name, spec = n(r[4]), n(r[2]), n(r[5]), n(r[3])
        if "外用" not in n(r[0]) or len(yj) != 12 or not in_scope(yj) or not STEROID.search(ing + name):
            continue
        g = group_of(yj, spec)
        if not g:
            bad.append(("成分に割り当てられない", yj, name, ing))
            continue
        if yj[:4] == "2646" and g in CONC and not spec.startswith(CONC[g]):
            bad.append(("濃度が表と違う", yj, name, spec))
            continue
        seen.add(yj)
        it = {"y": yj, "g": g, "n": name, "m": n(r[6]), "t": TYPE.get(n(r[7])[:1], ""),
              "s": snap["sc"][yj], "v": snap["vc"][yj]}
        if yj in expiry:
            it["e"] = expiry[yj]
        items.append(it)
    # 薬価のリストだけにある製品（会社名のない「統一名」は除く）があれば知らせる
    for yj, (ing, name, maker) in listed.items():
        if in_scope(yj) and STEROID.search(ing + name) and yj not in seen and maker:
            bad.append(("供給状況の一覧にない", yj, name, maker))
    if bad:
        for b in bad:
            print("要確認:", *b)
        return 1

    order = {"先発": 0, "準先発": 1, "その他": 2, "後発": 3, "": 4}
    form = {"M": 0, "N": 1, "Q": 2, "R": 3, "S": 4}
    items.sort(key=lambda i: (i["g"], order[i["t"]], i["n"].split("軟膏")[0].split("クリーム")[0].split("ローション")[0], form.get(i["y"][7], 9), i["n"]))
    out = {"asOf": snap["date"], "listFile": files["外用薬"]["name"], "listDate": files["外用薬"]["date"], "items": items}
    head = ("/* 自動生成（build_products.py）。手で書き換えない。\n"
            "   出典：厚生労働省「医療用医薬品供給状況」「薬価基準収載品目リスト」を加工して作成\n"
            "   y=YJコード g=ranks.js の id n=品名 m=製造販売業者 t=区分 e=経過措置の期限\n"
            "   s=出荷対応 0通常 1限定 2停止   v=出荷量 0増加 1通常 2減少 3停止 4薬価削除予定 */\n")
    body = json.dumps(out, ensure_ascii=False, separators=(",", ":")).replace('{"y"', '\n{"y"')
    with open(os.path.join(HERE, "products.js"), "w", encoding="utf-8") as f:
        f.write(head + "(function (root) {\n'use strict';\nconst api = " + body + ";\n"
                "if (typeof module !== 'undefined' && module.exports) module.exports = api;\n"
                "else root.SteroidProducts = api;\n})(typeof window !== 'undefined' ? window : globalThis);\n")
    print("%d製品を書き出しました（%s時点）" % (len(items), out["asOf"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
