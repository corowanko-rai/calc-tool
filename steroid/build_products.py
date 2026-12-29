#!/usr/bin/env python3
"""
products.js（通信できないときに使う、手元の製品一覧）を作る。作業用で、公開ページからは読み込まない。

  使い方  python3 build_products.py <medicationsupplystatus の steroid-products.json>

ふだんの一覧は、医薬品供給状況検索システムが毎日作って公開する steroid-products.json を
アプリが直接読む。製品の選び方や成分の割り当ては、そちらの make_steroid_list.py にある。
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
with open(sys.argv[1], encoding="utf-8") as f:
    data = json.load(f)
body = json.dumps(data, ensure_ascii=False, separators=(",", ":")).replace('{"y"', '\n{"y"')
with open(os.path.join(HERE, "products.js"), "w", encoding="utf-8") as f:
    f.write("/* 自動生成（build_products.py）。手で書き換えない。\n"
            "   通信できないときのための控え。ふだんは /medicationsupplystatus/steroid-products.json を読む。\n"
            "   出典：厚生労働省「医療用医薬品供給状況」「薬価基準収載品目リスト」を加工して作成\n"
            "   y=YJコード g=ranks.js の id n=品名 m=製造販売業者 t=区分 e=経過措置の期限\n"
            "   s=出荷対応 0通常 1限定 2停止   v=出荷量 0増加 1通常 2減少 3停止 4薬価削除予定 */\n"
            "(function (root) {\n'use strict';\nconst api = " + body + ";\n"
            "if (typeof module !== 'undefined' && module.exports) module.exports = api;\n"
            "else root.SteroidProducts = api;\n})(typeof window !== 'undefined' ? window : globalThis);\n")
print("%d製品（%s時点）" % (len(data["items"]), data["asOf"]))
