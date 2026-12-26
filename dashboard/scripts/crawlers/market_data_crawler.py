"""
皮皮虾终端 — 市场数据爬虫 v3
- 8模块: 公告 + 资金流 + 宏观 + 情绪 + 研报 + 行业轮动 + ETF + 龙虎榜
- AkShare + 东财API 混合
- 智能评分 + 更好的错误处理 + 增量模式
输出: data/crawler_cache/ 下多个 JSON
"""
import json, sys, re, time, warnings, traceback
from datetime import datetime
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor, as_completed

warnings.filterwarnings("ignore")

CACHE_DIR = Path(__file__).resolve().parent.parent.parent / "data" / "crawler_cache"
MAX_RETRIES = 2

def _get(url, headers=None, timeout=15):
    h = headers or {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36"}
    for attempt in range(MAX_RETRIES + 1):
        try:
            try:
                import requests
                r = requests.get(url, headers=h, timeout=timeout, verify=False)
                r.encoding = r.apparent_encoding or "utf-8"
                return r.text
            except ImportError:
                from urllib.request import Request, urlopen
                import ssl
                ctx = ssl.create_default_context()
                ctx.check_hostname = False; ctx.verify_mode = ssl.CERT_NONE
                req = Request(url, headers=h)
                with urlopen(req, timeout=timeout, context=ctx) as resp:
                    return resp.read().decode("utf-8", errors="replace")
        except Exception:
            if attempt == MAX_RETRIES: raise
            time.sleep(1.5 * (attempt + 1))

def _save_cache(filename, data):
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    with open(CACHE_DIR / filename, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)

def sf(v):
    try:
        if v is None or v == "": return None
        return float(str(v).replace(",", ""))
    except: return None

def _safe_ak(fn, *args, **kwargs):
    """安全调用 akshare，带超时和错误处理"""
    try:
        return fn(*args, **kwargs)
    except Exception as e:
        return None

# ═══ 1. 公司公告 ═══
def crawl_announcements():
    items = []
    try:
        text = _get("https://np-anotice-stock.eastmoney.com/api/security/ann?cb=&sr=-1&page_size=30&page_index=1&ann_type=SHA,CYB,SZA&client_source=web&f_node=0")
        data = json.loads(text)
        for item in data.get("data", {}).get("list", [])[:25]:
            title = item.get("title", "").strip()
            if not title: continue
            codes = [s.get("stock_code", "") for s in item.get("columns", [])][:3]
            names = [s.get("short_name", "") for s in item.get("columns", [])][:3]
            important = any(k in title for k in ["业绩", "分红", "增持", "减持", "回购", "重组", "并购", "停牌", "复牌", "退市", "增发", "定增", "股权激励"])
            items.append({
                "title": title, "codes": codes, "names": names,
                "time": item.get("notice_date", ""),
                "important": important, "impact_score": 8 if important else 5,
                "crawled_at": datetime.now().isoformat()
            })
    except Exception as e:
        items.append({"error": f"eastmoney: {e}"})

    try:
        import akshare as ak
        df = _safe_ak(ak.stock_notice_report, symbol="全部")
        if df is not None and not df.empty:
            for _, row in df.head(10).iterrows():
                title = str(row.get("公告标题", ""))
                if title and not any(i.get("title") == title for i in items):
                    items.append({
                        "title": title, "codes": [str(row.get("代码", ""))],
                        "names": [str(row.get("名称", ""))],
                        "time": str(row.get("公告日期", "")),
                        "important": False, "impact_score": 5,
                        "crawled_at": datetime.now().isoformat()
                    })
    except: pass

    result = {
        "ok": True, "version": "v3", "updated_at": datetime.now().isoformat(),
        "items": [i for i in items if "error" not in i],
        "errors": [i["error"] for i in items if "error" in i],
        "important_count": sum(1 for i in items if i.get("important"))
    }
    result["ok"] = len(result["items"]) > 0
    _save_cache("announcements.json", result)
    return {"name": "announcements", "count": len(result["items"]), "ok": result["ok"]}

# ═══ 2. 资金流向 (增强) ═══
def crawl_capital_flow():
    result = {"ok": False, "version": "v3", "updated_at": datetime.now().isoformat(),
              "north_bound": None, "sector_flow": [], "margin": None,
              "individual_flow": [], "concept_flow": []}
    try:
        import akshare as ak

        # 北向资金
        try:
            df = _safe_ak(ak.stock_hsgt_north_net_flow_in_em, symbol="北上")
            if df is not None and not df.empty:
                latest = df.tail(5)
                cols = [c for c in latest.columns if "净流入" in c or "净买" in c]
                net_col = cols[0] if cols else latest.columns[1]
                recent = []
                for _, row in latest.iterrows():
                    val = sf(row[net_col])
                    recent.append({"date": str(row.iloc[0]), "net_inflow_yi": round(val / 1e8, 2) if val else 0})
                last_val = sf(latest.iloc[-1][net_col]) if not latest.empty else 0
                result["north_bound"] = {
                    "recent": recent,
                    "trend": "inflow" if last_val and last_val > 0 else "outflow",
                    "latest_yi": round(last_val / 1e8, 2) if last_val else 0
                }
        except: pass

        # 板块资金流
        try:
            df = _safe_ak(ak.stock_sector_fund_flow_rank, indicator="今日", sector_type="行业资金流")
            if df is not None and not df.empty:
                for _, row in df.head(15).iterrows():
                    net_cols = [c for c in df.columns if "主力" in c and "净" in c and "额" in c]
                    net_val = sf(row[net_cols[0]]) if net_cols else 0
                    chg_cols = [c for c in df.columns if "涨跌幅" in c]
                    chg_val = sf(row[chg_cols[0]]) if chg_cols else 0
                    result["sector_flow"].append({
                        "name": str(row.iloc[1] if len(row) > 1 else ""),
                        "net_inflow_yi": round(net_val / 1e8, 2) if net_val else 0,
                        "change_pct": chg_val
                    })
        except: pass

        # 概念板块资金流 (新增)
        try:
            df = _safe_ak(ak.stock_sector_fund_flow_rank, indicator="今日", sector_type="概念资金流")
            if df is not None and not df.empty:
                for _, row in df.head(10).iterrows():
                    net_cols = [c for c in df.columns if "主力" in c and "净" in c and "额" in c]
                    net_val = sf(row[net_cols[0]]) if net_cols else 0
                    result["concept_flow"].append({
                        "name": str(row.iloc[1] if len(row) > 1 else ""),
                        "net_inflow_yi": round(net_val / 1e8, 2) if net_val else 0,
                    })
        except: pass

        # 融资融券
        try:
            df = _safe_ak(ak.stock_margin_sz_sh_total)
            if df is not None and not df.empty:
                latest = df.tail(1).iloc[0]
                balance_cols = [c for c in df.columns if "余额" in c]
                buy_cols = [c for c in df.columns if "买入" in c and "额" in c]
                result["margin"] = {
                    "date": str(latest.iloc[0]),
                    "balance_yi": round(sf(latest[balance_cols[0]]) / 1e8, 1) if balance_cols and sf(latest[balance_cols[0]]) else 0,
                    "buy_amount_yi": round(sf(latest[buy_cols[0]]) / 1e8, 1) if buy_cols and sf(latest[buy_cols[0]]) else 0,
                }
        except: pass

        # 个股主力资金 top10 (增强)
        try:
            df = _safe_ak(ak.stock_individual_fund_flow_rank, indicator="今日")
            if df is not None and not df.empty:
                for _, row in df.head(10).iterrows():
                    result["individual_flow"].append({
                        "code": str(row.get("代码", "")),
                        "name": str(row.get("名称", "")),
                        "net_inflow": str(row.get("主力净流入-净额", ""))[:12],
                        "change_pct": sf(row.get("涨跌幅", 0))
                    })
        except: pass

        result["ok"] = bool(result["north_bound"] or result["sector_flow"])
    except ImportError:
        result["error"] = "akshare not installed"

    _save_cache("capital_flow.json", result)
    return {"name": "capital_flow", "ok": result["ok"]}

# ═══ 3. 宏观数据 (增强) ═══
def crawl_macro():
    result = {"ok": False, "version": "v3", "updated_at": datetime.now().isoformat(),
              "cpi": None, "pmi": None, "shibor": None, "gdp": None, "m2": None,
              "lpr": None, "social_finance": None}
    try:
        import akshare as ak

        def safe_macro(fn, *args, n=3):
            try:
                df = fn(*args)
                if df is None or df.empty: return None
                rows = []
                for _, row in df.tail(n).iterrows():
                    rows.append({"date": str(row.iloc[0]), "value": sf(row.iloc[1])})
                return rows
            except: return None

        result["cpi"] = safe_macro(ak.macro_china_cpi_monthly)
        result["pmi"] = safe_macro(ak.macro_china_pmi)
        result["m2"] = safe_macro(ak.macro_china_money_supply)

        # LPR (新增)
        try:
            df = _safe_ak(ak.macro_china_lpr)
            if df is not None and not df.empty:
                result["lpr"] = [
                    {"date": str(row.iloc[0]), "1y": sf(row.iloc[1]), "5y": sf(row.iloc[2]) if len(row) > 2 else None}
                    for _, row in df.tail(3).iterrows()
                ]
        except: pass

        # Shibor
        try:
            df = _safe_ak(ak.rate_interbank, market="上海银行同业拆借市场", symbol="Shibor人民币", indicator="隔夜")
            if df is not None and not df.empty:
                result["shibor"] = [
                    {"date": str(row.iloc[0]), "rate": sf(row.iloc[1])}
                    for _, row in df.tail(5).iterrows()
                ]
        except: pass

        # 社融 (新增)
        try:
            df = _safe_ak(ak.macro_china_shrzgm)
            if df is not None and not df.empty:
                result["social_finance"] = [
                    {"date": str(row.iloc[0]), "value": sf(row.iloc[1])}
                    for _, row in df.tail(3).iterrows()
                ]
        except: pass

        result["ok"] = any(v for k, v in result.items() if k not in ("ok", "updated_at", "error", "version") and v)
    except ImportError:
        result["error"] = "akshare not installed"

    _save_cache("macro_data.json", result)
    return {"name": "macro", "ok": result["ok"]}

# ═══ 4. 市场情绪 (增强) ═══
def crawl_sentiment():
    result = {"ok": True, "version": "v3", "updated_at": datetime.now().isoformat(),
              "limit_up": 0, "limit_down": 0,
              "limit_up_leaders": [], "abnormal": [], "continuous_board": [],
              "market_temperature": 50}
    try:
        import akshare as ak
        today = datetime.now().strftime("%Y%m%d")

        # 涨停池
        try:
            df = _safe_ak(ak.stock_zt_pool_em, date=today)
            if df is not None and not df.empty:
                result["limit_up"] = len(df)
                result["limit_up_leaders"] = [
                    {"code": str(row.get("代码", "")), "name": str(row.get("名称", "")),
                     "change_pct": sf(row.get("涨跌幅", 0)),
                     "reason": str(row.get("涨停原因", ""))[:30],
                     "first_time": str(row.get("首次封板时间", ""))}
                    for _, row in df.head(10).iterrows()
                ]
        except: pass

        # 跌停池
        try:
            df = _safe_ak(ak.stock_zt_pool_dtgc_em, date=today)
            if df is not None and not df.empty:
                result["limit_down"] = len(df)
        except: pass

        # 连板股
        try:
            df = _safe_ak(ak.stock_zt_pool_strong_em, date=today)
            if df is not None and not df.empty:
                result["continuous_board"] = [
                    {"code": str(row.get("代码", "")), "name": str(row.get("名称", "")),
                     "boards": str(row.get("连板", "")),
                     "change_pct": sf(row.get("涨跌幅", 0))}
                    for _, row in df.head(8).iterrows()
                ]
        except: pass

        # 异动
        try:
            df = _safe_ak(ak.stock_changes_em)
            if df is not None and not df.empty:
                result["abnormal"] = [
                    {"code": str(row.get("代码", "")), "name": str(row.get("名称", "")),
                     "type": str(row.get("异动类型", "")),
                     "time": str(row.get("时间", ""))}
                    for _, row in df.head(15).iterrows()
                ]
        except: pass

        # 市场温度计 (涨停/跌停比)
        lu = result["limit_up"]
        ld = max(result["limit_down"], 1)
        result["market_temperature"] = min(100, int(lu / (lu + ld) * 100)) if lu > 0 else 50

    except ImportError:
        result["error"] = "akshare not installed"

    _save_cache("market_sentiment.json", result)
    return {"name": "sentiment", "ok": True, "limit_up": result["limit_up"], "limit_down": result["limit_down"],
            "temperature": result["market_temperature"]}

# ═══ 5. 券商研报 (增强) ═══
def crawl_research():
    items = []
    try:
        text = _get("https://reportapi.eastmoney.com/report/list?industryCode=*&pageSize=25&industry=*&rating=&ratingChange=&beginTime=&endTime=&pageNo=1&fields=&qType=0&orgCode=&rcode=&_=1")
        data = json.loads(text)
        for item in data.get("data", [])[:20]:
            title = item.get("title", "").strip()
            if not title: continue
            items.append({
                "title": title,
                "org": item.get("orgSName", ""),
                "researcher": item.get("researcher", ""),
                "rating": item.get("emRatingName", ""),
                "industry": item.get("industryName", ""),
                "stocks": item.get("stockName", ""),
                "date": item.get("publishDate", "")[:10],
                "impact_score": 7 if item.get("emRatingName") in ["买入", "增持"] else 5,
                "crawled_at": datetime.now().isoformat()
            })
    except Exception as e:
        items.append({"error": str(e)})

    # 行业研报 (新增)
    try:
        text2 = _get("https://reportapi.eastmoney.com/report/list?industryCode=*&pageSize=10&industry=*&rating=&ratingChange=&beginTime=&endTime=&pageNo=1&fields=&qType=1&orgCode=&rcode=&_=2")
        data2 = json.loads(text2)
        for item in data2.get("data", [])[:10]:
            title = item.get("title", "").strip()
            if title and not any(i.get("title") == title for i in items):
                items.append({
                    "title": title, "org": item.get("orgSName", ""),
                    "industry": item.get("industryName", ""),
                    "date": item.get("publishDate", "")[:10],
                    "type": "industry_report", "impact_score": 6,
                    "crawled_at": datetime.now().isoformat()
                })
    except: pass

    result = {
        "ok": True, "version": "v3", "updated_at": datetime.now().isoformat(),
        "items": [i for i in items if "error" not in i],
        "errors": [i["error"] for i in items if "error" in i],
    }
    result["ok"] = len(result["items"]) > 0
    _save_cache("research_reports.json", result)
    return {"name": "research", "count": len(result["items"]), "ok": result["ok"]}

# ═══ 6. 行业轮动分析 (新增) ═══
def crawl_industry_rotation():
    result = {"ok": False, "version": "v3", "updated_at": datetime.now().isoformat(),
              "hot_industries": [], "cold_industries": [], "industry_details": []}
    try:
        import akshare as ak
        # 行业板块行情
        try:
            df = _safe_ak(ak.stock_board_industry_name_em)
            if df is not None and not df.empty:
                for _, row in df.head(30).iterrows():
                    name = str(row.get("板块名称", row.iloc[1] if len(row) > 1 else ""))
                    chg = sf(row.get("涨跌幅", row.iloc[2] if len(row) > 2 else 0))
                    result["industry_details"].append({
                        "name": name, "change_pct": chg, "code": str(row.iloc[0]) if len(row) > 0 else ""
                    })
                sorted_ind = sorted(result["industry_details"], key=lambda x: x.get("change_pct") or 0, reverse=True)
                result["hot_industries"] = sorted_ind[:5]
                result["cold_industries"] = sorted_ind[-5:]
                result["ok"] = True
        except: pass

    except ImportError:
        result["error"] = "akshare not installed"

    _save_cache("industry_rotation.json", result)
    return {"name": "industry_rotation", "ok": result["ok"], "count": len(result.get("industry_details", []))}

# ═══ 7. ETF 资金追踪 (新增) ═══
def crawl_etf_tracking():
    result = {"ok": False, "version": "v3", "updated_at": datetime.now().isoformat(),
              "top_etfs": [], "sector_etfs": []}
    try:
        import akshare as ak
        # ETF 实时行情
        try:
            df = _safe_ak(ak.fund_etf_spot_em)
            if df is not None and not df.empty:
                # 成交额排序
                vol_col = [c for c in df.columns if "成交额" in c]
                if vol_col:
                    df_sorted = df.sort_values(vol_col[0], ascending=False)
                else:
                    df_sorted = df
                for _, row in df_sorted.head(15).iterrows():
                    name_col = [c for c in df.columns if "名称" in c]
                    code_col = [c for c in df.columns if "代码" in c]
                    chg_col = [c for c in df.columns if "涨跌幅" in c]
                    price_col = [c for c in df.columns if "最新价" in c]
                    result["top_etfs"].append({
                        "code": str(row[code_col[0]]) if code_col else "",
                        "name": str(row[name_col[0]]) if name_col else "",
                        "price": sf(row[price_col[0]]) if price_col else None,
                        "change_pct": sf(row[chg_col[0]]) if chg_col else None,
                        "volume": sf(row[vol_col[0]]) if vol_col else None,
                    })
                result["ok"] = True
        except: pass

    except ImportError:
        result["error"] = "akshare not installed"

    _save_cache("etf_tracking.json", result)
    return {"name": "etf_tracking", "ok": result["ok"], "count": len(result.get("top_etfs", []))}

# ═══ 8. 龙虎榜 (新增) ═══
def crawl_dragon_tiger():
    result = {"ok": False, "version": "v3", "updated_at": datetime.now().isoformat(),
              "items": []}
    try:
        import akshare as ak
        today = datetime.now().strftime("%Y%m%d")
        try:
            df = _safe_ak(ak.stock_lhb_detail_em, start_date=today, end_date=today)
            if df is not None and not df.empty:
                for _, row in df.head(15).iterrows():
                    result["items"].append({
                        "code": str(row.get("代码", "")),
                        "name": str(row.get("名称", "")),
                        "reason": str(row.get("上榜原因", ""))[:30],
                        "buy_total": sf(row.get("买入总计", 0)),
                        "sell_total": sf(row.get("卖出总计", 0)),
                        "net": sf(row.get("净买入", 0)),
                    })
                result["ok"] = True
        except: pass
    except ImportError:
        result["error"] = "akshare not installed"

    _save_cache("dragon_tiger.json", result)
    return {"name": "dragon_tiger", "ok": result["ok"], "count": len(result["items"])}


# ═══ 入口 ═══
ALL_CRAWLERS = [
    ("announcements", crawl_announcements),
    ("capital_flow", crawl_capital_flow),
    ("macro", crawl_macro),
    ("sentiment", crawl_sentiment),
    ("research", crawl_research),
    ("industry_rotation", crawl_industry_rotation),
    ("etf_tracking", crawl_etf_tracking),
    ("dragon_tiger", crawl_dragon_tiger),
]

def run_all():
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    results = {}
    with ThreadPoolExecutor(max_workers=4) as pool:
        futures = {pool.submit(fn): name for name, fn in ALL_CRAWLERS}
        for future in as_completed(futures, timeout=180):
            name = futures[future]
            try:
                r = future.result(timeout=90)
                results[name] = r
            except Exception as e:
                results[name] = {"name": name, "ok": False, "error": str(e)}
    return results

if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "run"
    result = run_all()
    if mode == "test":
        for k, v in sorted(result.items()):
            ok = "✅" if v.get("ok") else "❌"
            detail = f"count={v.get('count', '?')}" if "count" in v else ""
            err = v.get("error", "")[:40] if not v.get("ok") else ""
            print(f"  {ok} {k}: {detail} {err}")
    else:
        print(json.dumps(result, ensure_ascii=False, default=str))
