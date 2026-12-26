"""
皮皮虾终端 — 政策新闻爬虫 v3
- 9源并发: 财联社/东财/新浪/同花顺/国务院/证券时报/上证报/21世纪/港美股
- AI重要性评分 + 关键词分类
- 智能降级 + 超时保护 + 全局去重
输出: data/crawler_cache/policy_news.json
"""
import json, sys, re, time, hashlib
from datetime import datetime
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor, as_completed

CACHE_DIR = Path(__file__).resolve().parent.parent.parent / "data" / "crawler_cache"
CACHE_FILE = CACHE_DIR / "policy_news.json"
MAX_RETRIES = 2
TIMEOUT = 15

# ── 关键词重要性评分引擎 ──
URGENT_KEYWORDS = [
    "降准", "降息", "加息", "央行", "国务院", "政治局", "证监会",
    "暂停IPO", "印花税", "熔断", "战争", "制裁", "突发", "紧急",
    "系统性风险", "银保监", "金融委", "金融稳定", "汇率大幅"
]
IMPORTANT_KEYWORDS = [
    "GDP", "CPI", "PMI", "社融", "LPR", "MLF", "逆回购",
    "财政政策", "货币政策", "产业政策", "新能源", "半导体", "人工智能",
    "北向资金", "外资", "融资融券", "注册制", "退市", "并购重组",
    "科创板", "创业板", "沪深", "港股通", "QFII", "RQFII",
    "美联储", "非农", "通胀", "衰退", "贸易", "关税"
]
CATEGORY_KEYWORDS = {
    "货币政策": ["降准", "降息", "加息", "央行", "LPR", "MLF", "逆回购", "货币"],
    "财政政策": ["财政", "税收", "印花税", "国债", "地方债", "减税"],
    "产业政策": ["新能源", "半导体", "芯片", "人工智能", "5G", "碳中和", "数字经济"],
    "监管政策": ["证监会", "银保监", "注册制", "退市", "IPO", "再融资"],
    "国际形势": ["美联储", "非农", "美国", "欧洲", "日本", "中美", "关税", "制裁"],
    "资金动向": ["北向", "外资", "融资", "QFII", "主力", "大单"],
    "市场要闻": ["涨停", "跌停", "暴涨", "暴跌", "大涨", "大跌", "突破"],
}

def smart_classify(title, content=""):
    """智能分类 + 影响力评分"""
    text = f"{title} {content}".lower()
    level = "normal"
    score = 5

    for kw in URGENT_KEYWORDS:
        if kw in text:
            level = "urgent"
            score = max(score, 9)
            break
    if level != "urgent":
        for kw in IMPORTANT_KEYWORDS:
            if kw in text:
                level = "important"
                score = max(score, 7)
                break

    categories = []
    for cat, keywords in CATEGORY_KEYWORDS.items():
        if any(kw in text for kw in keywords):
            categories.append(cat)

    return level, score, categories[:3] or ["综合"]

def _get(url, headers=None, timeout=TIMEOUT):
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
                ctx.check_hostname = False
                ctx.verify_mode = ssl.CERT_NONE
                req = Request(url, headers=h)
                with urlopen(req, timeout=timeout, context=ctx) as resp:
                    return resp.read().decode("utf-8", errors="replace")
        except Exception as e:
            if attempt == MAX_RETRIES:
                raise
            time.sleep(1.5 * (attempt + 1))

# ═══ Source 1: 财联社电报 ═══
def crawl_cls():
    items = []
    try:
        text = _get("https://www.cls.cn/nodeapi/updateTelegraphList?app=CailianpressWeb&os=web&sv=7.7.0")
        data = json.loads(text)
        for item in data.get("data", {}).get("roll_data", [])[:30]:
            content = item.get("content", "").strip()
            title = item.get("title", "").strip() or content[:80]
            if not content or len(content) < 8: continue
            cls_level = {"A": "urgent", "B": "important"}.get(item.get("level"), None)
            level, score, cats = smart_classify(title, content)
            if cls_level: level = cls_level; score = max(score, 8 if cls_level == "urgent" else 7)
            subjects = [s.get("subject_name", "") for s in item.get("subjects", [])]
            items.append({
                "source": "财联社", "title": title, "content": content[:400],
                "level": level, "impact_score": score, "categories": cats,
                "tags": subjects[:3],
                "time": datetime.fromtimestamp(item.get("ctime", 0)).strftime("%H:%M") if item.get("ctime") else "",
                "crawled_at": datetime.now().isoformat()
            })
    except Exception as e:
        items.append({"source": "财联社", "error": str(e)})
    return items

# ═══ Source 2: 东方财富 7x24 ═══
def crawl_eastmoney():
    items = []
    try:
        text = _get("https://np-listapi.eastmoney.com/comm/web/getNewsByColumns?client=web&biz=web_724&column=102&order=1&needInteractData=0&page_index=1&page_size=30")
        data = json.loads(text)
        for item in (data.get("data") or {}).get("list", [])[:25]:
            title = item.get("title", "").strip()
            digest = item.get("digest", "").strip()
            if not title or len(title) < 6: continue
            level, score, cats = smart_classify(title, digest)
            items.append({
                "source": "东财快讯", "title": title, "content": digest[:300] if digest else "",
                "level": level, "impact_score": score, "categories": cats,
                "time": item.get("showtime", "")[-5:] if item.get("showtime") else "",
                "crawled_at": datetime.now().isoformat()
            })
    except Exception as e:
        items.append({"source": "东财快讯", "error": str(e)})
    return items

# ═══ Source 3: 新浪财经 ═══
def crawl_sina():
    items = []
    try:
        text = _get("https://feed.mix.sina.com.cn/api/roll/get?pageid=153&lid=2516&k=&num=25&page=1&r=0.1")
        data = json.loads(text)
        for item in data.get("result", {}).get("data", [])[:20]:
            title = item.get("title", "").strip()
            if not title or len(title) < 8: continue
            level, score, cats = smart_classify(title, item.get("intro", ""))
            items.append({
                "source": "新浪财经", "title": title, "content": item.get("intro", "")[:200],
                "level": level, "impact_score": score, "categories": cats,
                "url": item.get("url", ""),
                "time": datetime.fromtimestamp(int(item.get("ctime", 0))).strftime("%H:%M") if item.get("ctime") else "",
                "crawled_at": datetime.now().isoformat()
            })
    except Exception as e:
        items.append({"source": "新浪财经", "error": str(e)})
    return items

# ═══ Source 4: 同花顺 ═══
def crawl_10jqka():
    items = []
    try:
        text = _get("https://news.10jqka.com.cn/tapp/news/push/stock/?page=1&tag=&track=website&pagesize=20",
                     headers={"User-Agent": "Mozilla/5.0", "Referer": "https://news.10jqka.com.cn/"})
        data = json.loads(text)
        for item in data.get("data", {}).get("list", [])[:15]:
            title = item.get("title", "").strip()
            if not title or len(title) < 6: continue
            level, score, cats = smart_classify(title, item.get("digest", ""))
            if item.get("is_top"): level = "important"; score = max(score, 7)
            items.append({
                "source": "同花顺", "title": title, "content": item.get("digest", "")[:200],
                "level": level, "impact_score": score, "categories": cats,
                "time": item.get("ctime", "")[-5:] if item.get("ctime") else "",
                "crawled_at": datetime.now().isoformat()
            })
    except Exception as e:
        items.append({"source": "同花顺", "error": str(e)})
    return items

# ═══ Source 5: 国务院 ═══
def crawl_gov():
    items = []
    try:
        text = _get("http://www.gov.cn/zhengce/zuixin/index.htm", timeout=8)
        pattern = r'<a[^>]*href="(/zhengce/[^"]*)"[^>]*>([^<]{8,})</a>'
        for href, title in re.findall(pattern, text)[:10]:
            level, score, cats = smart_classify(title)
            score = max(score, 7)  # 国务院发布默认重要
            items.append({
                "source": "国务院", "title": title.strip(),
                "level": max(level, "important"), "impact_score": score, "categories": cats,
                "url": "http://www.gov.cn" + href,
                "crawled_at": datetime.now().isoformat()
            })
    except: pass
    return items

# ═══ Source 6: 证券时报 ═══
def crawl_stcn():
    items = []
    try:
        text = _get("https://kuaixun.stcn.com/", timeout=10)
        pattern = r'<a[^>]*href="(https?://kuaixun\.stcn\.com/[^"]*)"[^>]*>([^<]{8,80})</a>'
        for url, title in re.findall(pattern, text)[:15]:
            title = title.strip()
            if not title or len(title) < 8: continue
            level, score, cats = smart_classify(title)
            items.append({
                "source": "证券时报", "title": title,
                "level": level, "impact_score": score, "categories": cats,
                "url": url. strip(),
                "crawled_at": datetime.now().isoformat()
            })
    except Exception as e:
        items.append({"source": "证券时报", "error": str(e)})
    return items

# ═══ Source 7: 上海证券报 ═══
def crawl_cnstock():
    items = []
    try:
        text = _get("https://news.cnstock.com/news/sns_bwkx/index.html", timeout=10)
        # 抓取标题列表
        pattern = r'<a[^>]*href="(https?://news\.cnstock\.com/[^"]*)"[^>]*title="([^"]{8,})"'
        for url, title in re.findall(pattern, text)[:15]:
            level, score, cats = smart_classify(title)
            items.append({
                "source": "上证报", "title": title.strip(),
                "level": level, "impact_score": score, "categories": cats,
                "url": url,
                "crawled_at": datetime.now().isoformat()
            })
    except Exception as e:
        items.append({"source": "上证报", "error": str(e)})
    return items

# ═══ Source 8: 21世纪经济报道 ═══
def crawl_21jingji():
    items = []
    try:
        text = _get("https://www.21jingji.com/channel/finance", timeout=10)
        pattern = r'<a[^>]*href="(https?://www\.21jingji\.com/article/[^"]*)"[^>]*>\s*([^<]{8,80})'
        for url, title in re.findall(pattern, text)[:12]:
            title = re.sub(r'\s+', ' ', title).strip()
            if not title or len(title) < 8: continue
            level, score, cats = smart_classify(title)
            items.append({
                "source": "21经济", "title": title,
                "level": level, "impact_score": score, "categories": cats,
                "url": url,
                "crawled_at": datetime.now().isoformat()
            })
    except Exception as e:
        items.append({"source": "21经济", "error": str(e)})
    return items

# ═══ Source 9: 港美股快讯 (东财全球) ═══
def crawl_global_news():
    items = []
    try:
        # 港股
        text = _get("https://np-listapi.eastmoney.com/comm/web/getNewsByColumns?client=web&biz=web_724&column=303&order=1&needInteractData=0&page_index=1&page_size=15")
        data = json.loads(text)
        for item in (data.get("data") or {}).get("list", [])[:10]:
            title = item.get("title", "").strip()
            if not title: continue
            level, score, cats = smart_classify(title)
            items.append({
                "source": "港美股", "title": title,
                "content": item.get("digest", "")[:200],
                "level": level, "impact_score": score, "categories": cats + ["港美股"],
                "time": item.get("showtime", "")[-5:] if item.get("showtime") else "",
                "crawled_at": datetime.now().isoformat()
            })
    except Exception as e:
        items.append({"source": "港美股", "error": str(e)})
    return items

# ═══ 入口 ═══
CRAWLERS = [
    ("cls", crawl_cls),
    ("eastmoney", crawl_eastmoney),
    ("sina", crawl_sina),
    ("10jqka", crawl_10jqka),
    ("gov", crawl_gov),
    ("stcn", crawl_stcn),
    ("cnstock", crawl_cnstock),
    ("21jingji", crawl_21jingji),
    ("global", crawl_global_news),
]

def run_all():
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    results = {"ok": True, "version": "v3", "updated_at": datetime.now().isoformat(), "sources": {}}
    total = 0
    errors = []

    with ThreadPoolExecutor(max_workers=9) as pool:
        futures = {pool.submit(fn): name for name, fn in CRAWLERS}
        for future in as_completed(futures, timeout=45):
            name = futures[future]
            try:
                items = future.result(timeout=25)
                results["sources"][name] = items
                valid = [i for i in items if "error" not in i]
                total += len(valid)
                if not valid and items:
                    errors.append(f"{name}: {items[0].get('error', 'empty')}")
            except Exception as e:
                results["sources"][name] = [{"source": name, "error": str(e)}]
                errors.append(f"{name}: {e}")

    # 全局去重
    seen = set()
    deduped = {}
    for src, items in results["sources"].items():
        unique = []
        for item in items:
            t = item.get("title", "")
            h = hashlib.md5(t.encode()).hexdigest()[:12] if t else None
            if h and h not in seen:
                seen.add(h)
                unique.append(item)
            elif not t:
                unique.append(item)
        deduped[src] = unique
    results["sources"] = deduped

    total_deduped = sum(len([i for i in v if "error" not in i]) for v in deduped.values())
    results["total_items"] = total_deduped
    results["errors"] = errors
    results["ok"] = total_deduped > 0
    results["source_count"] = len(CRAWLERS)

    with open(CACHE_FILE, "w", encoding="utf-8") as f:
        json.dump(results, f, ensure_ascii=False, indent=2)
    return results

if __name__ == "__main__":
    import warnings; warnings.filterwarnings("ignore")
    mode = sys.argv[1] if len(sys.argv) > 1 else "run"
    result = run_all()
    if mode == "test":
        print(f"OK={result['ok']} total={result['total_items']} sources={result['source_count']} errors={len(result['errors'])}")
        for src, items in result["sources"].items():
            valid = [i for i in items if "error" not in i]
            errored = [i for i in items if "error" in i]
            status = f"✅ {len(valid)}" if valid else f"❌ {errored[0]['error'][:40]}" if errored else "⚠️ empty"
            print(f"  {src}: {status}")
            for i in valid[:2]:
                s = i.get("impact_score", "?")
                print(f"    [{s}] {i.get('title', '')[:55]}")
    else:
        print(json.dumps(result, ensure_ascii=False))
