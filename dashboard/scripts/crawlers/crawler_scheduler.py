"""
统一爬虫调度器 — 管理所有爬虫的运行周期和重试
用法:
  python crawler_scheduler.py          # 运行一轮全部爬虫
  python crawler_scheduler.py daemon   # 常驻后台（按频率循环）
  python crawler_scheduler.py status   # 查看各爬虫状态
"""
import json, sys, os, time, importlib, traceback
from datetime import datetime
from pathlib import Path

CACHE_DIR = Path(__file__).resolve().parent.parent.parent / "data" / "crawler_cache"
STATUS_FILE = CACHE_DIR / "_scheduler_status.json"

CRAWLERS = [
    {
        "name": "policy_news",
        "module": "policy_crawler",
        "interval_sec": 1800,  # 30 min
        "description": "政策新闻（国务院/央行/证监会/东财/财联社）"
    },
    {
        "name": "market_data",
        "module": "market_data_crawler",
        "interval_sec": 900,  # 15 min
        "description": "公告+资金流+宏观+情绪"
    },
]

def load_status():
    try:
        if STATUS_FILE.exists():
            with open(STATUS_FILE, "r", encoding="utf-8") as f:
                return json.load(f)
    except Exception:
        pass
    return {"crawlers": {}, "last_full_run": None, "total_runs": 0}

def save_status(status):
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    with open(STATUS_FILE, "w", encoding="utf-8") as f:
        json.dump(status, f, ensure_ascii=False, indent=2)

def run_crawler(crawler_config, force=False):
    name = crawler_config["name"]
    module_name = crawler_config["module"]
    status = load_status()
    crawler_status = status.get("crawlers", {}).get(name, {})

    # Check interval
    if not force:
        last_run = crawler_status.get("last_run_at")
        if last_run:
            elapsed = (datetime.now() - datetime.fromisoformat(last_run)).total_seconds()
            if elapsed < crawler_config["interval_sec"]:
                return {"skipped": True, "reason": f"interval ({int(elapsed)}s < {crawler_config['interval_sec']}s)"}

    started_at = datetime.now()
    try:
        # Dynamic import from same directory
        scripts_dir = str(Path(__file__).parent)
        if scripts_dir not in sys.path:
            sys.path.insert(0, scripts_dir)
        mod = importlib.import_module(module_name)
        importlib.reload(mod)  # ensure fresh code
        result = mod.run_all()

        duration = (datetime.now() - started_at).total_seconds()
        crawler_status = {
            "last_run_at": datetime.now().isoformat(),
            "last_duration_sec": round(duration, 1),
            "last_ok": True,
            "last_error": None,
            "consecutive_failures": 0,
            "total_runs": crawler_status.get("total_runs", 0) + 1,
            "result_summary": result if isinstance(result, dict) else str(result)[:200]
        }
    except Exception as e:
        duration = (datetime.now() - started_at).total_seconds()
        failures = crawler_status.get("consecutive_failures", 0) + 1
        crawler_status = {
            "last_run_at": datetime.now().isoformat(),
            "last_duration_sec": round(duration, 1),
            "last_ok": False,
            "last_error": str(e),
            "consecutive_failures": failures,
            "total_runs": crawler_status.get("total_runs", 0) + 1,
        }

    status["crawlers"][name] = crawler_status
    status["last_full_run"] = datetime.now().isoformat()
    status["total_runs"] = status.get("total_runs", 0) + 1
    save_status(status)
    return crawler_status

def run_all(force=False):
    results = {}
    for crawler in CRAWLERS:
        print(f"[{datetime.now().strftime('%H:%M:%S')}] Running {crawler['name']}...", flush=True)
        result = run_crawler(crawler, force=force)
        results[crawler["name"]] = result
        if result.get("skipped"):
            print(f"  → Skipped: {result['reason']}")
        elif result.get("last_ok"):
            print(f"  → OK ({result['last_duration_sec']}s)")
        else:
            print(f"  → FAILED: {result.get('last_error', '?')}")
    return results

def daemon_loop():
    print(f"[Crawler Scheduler] Starting daemon loop...")
    print(f"  Crawlers: {len(CRAWLERS)}")
    for c in CRAWLERS:
        print(f"    - {c['name']}: every {c['interval_sec']}s ({c['description']})")
    print()

    # First run: force all
    run_all(force=True)

    while True:
        time.sleep(60)  # Check every minute
        run_all(force=False)

def show_status():
    status = load_status()
    print(f"Total runs: {status.get('total_runs', 0)}")
    print(f"Last full run: {status.get('last_full_run', 'never')}")
    for name, s in status.get("crawlers", {}).items():
        ok = "✅" if s.get("last_ok") else "❌"
        print(f"  {ok} {name}: last={s.get('last_run_at', '?')} dur={s.get('last_duration_sec', '?')}s fails={s.get('consecutive_failures', 0)}")

if __name__ == "__main__":
    action = sys.argv[1] if len(sys.argv) > 1 else "run"
    if action == "daemon":
        daemon_loop()
    elif action == "status":
        show_status()
    else:
        result = run_all(force=True)
        print(json.dumps(result, ensure_ascii=False, default=str))
