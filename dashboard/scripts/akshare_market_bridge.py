import json
import sys
from typing import Any

import akshare as ak


def safe_float(value: Any) -> float | None:
    try:
        if value is None or value == "":
            return None
        return float(str(value).replace(",", ""))
    except Exception:
        return None


def pick_field(row: dict[str, Any], names: list[str], contains: list[str] | None = None) -> Any:
    for name in names:
        if name in row:
            return row.get(name)
    if contains:
        for key, value in row.items():
            label = str(key)
            if all(token in label for token in contains):
                return value
    return None


def normalize_index_rows(rows: list[dict[str, Any]], mapping: list[dict[str, Any]]) -> list[dict[str, Any]]:
    result = []
    for rule in mapping:
        matched = None
        for row in rows:
            code = str(pick_field(row, ["代码", "symbol", "Symbol", "index_code"], []) or "")
            name = str(pick_field(row, ["名称", "name", "Name", "指数名称"], []) or "")
            if rule.get("code") and code == rule["code"]:
                matched = row
                break
            if rule.get("name_contains") and rule["name_contains"] in name:
                matched = row
                break
        if not matched:
            continue
        result.append(
            {
                "id": rule["id"],
                "label": rule["label"],
                "code": str(pick_field(matched, ["代码", "symbol", "Symbol", "index_code"]) or rule["id"]),
                "name": str(pick_field(matched, ["名称", "name", "Name", "指数名称"]) or rule["label"]),
                "price": safe_float(pick_field(matched, ["最新价", "最新", "现价", "price", "last"])),
                "change_pct": safe_float(
                    pick_field(matched, ["涨跌幅", "涨跌幅%", "change_percent", "pct_chg"], ["涨跌", "幅"])
                ),
                "change_amount": safe_float(
                    pick_field(matched, ["涨跌额", "change_amount", "change"], ["涨跌", "额"])
                ),
                "amount": safe_float(pick_field(matched, ["成交额", "amount", "turnover"], ["成交", "额"])),
            }
        )
    return result


def normalize_sector_rows(rows: list[dict[str, Any]], limit: int = 10) -> list[dict[str, Any]]:
    normalized = []
    for row in rows:
        name = str(pick_field(row, ["板块名称", "名称", "name", "行业名称"]) or "").strip()
        if not name:
            continue
        normalized.append(
            {
                "name": name,
                "change_pct": safe_float(pick_field(row, ["涨跌幅", "涨跌幅%", "change_percent"], ["涨跌", "幅"])),
                "turnover": safe_float(pick_field(row, ["成交额", "amount", "总成交额"], ["成交", "额"])),
                "leader": str(
                    pick_field(row, ["领涨股票", "领涨股", "上涨家数领先个股"], ["领涨"])
                    or pick_field(row, ["上涨家数", "up_count"], [])
                    or ""
                ),
            }
        )
    normalized = [item for item in normalized if item["change_pct"] is not None]
    normalized.sort(key=lambda item: item["change_pct"], reverse=True)
    return normalized[:limit]


def normalize_stock_rows(rows: list[dict[str, Any]], limit: int = 8) -> list[dict[str, Any]]:
    normalized = []
    for row in rows:
        code = str(pick_field(row, ["代码", "symbol", "Symbol"]) or "").strip()
        name = str(pick_field(row, ["名称", "name", "Name"]) or "").strip()
        if not code:
            continue
        normalized.append(
            {
                "code": code,
                "name": name or code,
                "price": safe_float(pick_field(row, ["最新价", "最新", "price", "last"])),
                "change_pct": safe_float(pick_field(row, ["涨跌幅", "涨跌幅%", "change_percent"], ["涨跌", "幅"])),
                "amount": safe_float(pick_field(row, ["成交额", "amount", "turnover"], ["成交", "额"])),
            }
        )
    normalized = [item for item in normalized if item["change_pct"] is not None]
    normalized.sort(key=lambda item: item["change_pct"], reverse=True)
    return normalized[:limit]


def cn_overview() -> dict[str, Any]:
    payload: dict[str, Any] = {"source": "akshare", "market": "CN", "indices": [], "sectors": [], "leaders": []}
    errors: list[str] = []

    try:
        index_df = ak.stock_zh_index_spot_em()
        payload["indices"] = normalize_index_rows(
            index_df.to_dict("records"),
            [
                {"id": "shcomp", "label": "上证指数", "code": "000001"},
                {"id": "szcomp", "label": "深证成指", "code": "399001"},
                {"id": "chinext", "label": "创业板指", "code": "399006"},
            ],
        )
    except Exception as exc:
        errors.append(f"indices: {exc}")

    try:
        sector_df = ak.stock_board_industry_spot_em()
        payload["sectors"] = normalize_sector_rows(sector_df.to_dict("records"), limit=12)
    except Exception as exc:
        errors.append(f"sectors: {exc}")

    try:
        spot_df = ak.stock_zh_a_spot_em()
        payload["leaders"] = normalize_stock_rows(spot_df.to_dict("records"), limit=10)
    except Exception as exc:
        errors.append(f"leaders: {exc}")

    payload["ok"] = bool(payload["indices"] or payload["sectors"] or payload["leaders"])
    payload["errors"] = errors
    return payload


def hk_overview() -> dict[str, Any]:
    payload: dict[str, Any] = {"source": "akshare", "market": "HK", "indices": [], "sectors": [], "leaders": []}
    errors: list[str] = []

    try:
        index_df = ak.stock_hk_index_spot_em()
        payload["indices"] = normalize_index_rows(
            index_df.to_dict("records"),
            [
                {"id": "hsi", "label": "恒生指数", "name_contains": "恒生指数"},
                {"id": "hscei", "label": "国企指数", "name_contains": "国企"},
                {"id": "hstech", "label": "恒生科技", "name_contains": "科技"},
            ],
        )
    except Exception as exc:
        errors.append(f"indices: {exc}")

    try:
        board_df = ak.stock_hk_main_board_spot_em()
        payload["leaders"] = normalize_stock_rows(board_df.to_dict("records"), limit=10)
    except Exception as exc:
        errors.append(f"leaders: {exc}")

    try:
        spot_df = ak.stock_hk_spot_em()
        leaders = normalize_stock_rows(spot_df.to_dict("records"), limit=12)
        payload["leaders"] = leaders or payload["leaders"]
        payload["sectors"] = [
            {"name": "互联网平台", "change_pct": next((item["change_pct"] for item in leaders if "腾讯" in item["name"]), None), "leader": "腾讯"},
            {"name": "金融地产", "change_pct": next((item["change_pct"] for item in leaders if "汇丰" in item["name"] or "友邦" in item["name"]), None), "leader": "汇丰/友邦"},
            {"name": "新能源车", "change_pct": next((item["change_pct"] for item in leaders if "比亚迪" in item["name"]), None), "leader": "比亚迪"},
        ]
        payload["sectors"] = [item for item in payload["sectors"] if item["change_pct"] is not None]
    except Exception as exc:
        errors.append(f"spot: {exc}")

    payload["ok"] = bool(payload["indices"] or payload["leaders"])
    payload["errors"] = errors
    return payload


def main() -> None:
    action = sys.argv[1] if len(sys.argv) > 1 else ""
    try:
        if action == "cn_overview":
            result = cn_overview()
        elif action == "hk_overview":
            result = hk_overview()
        else:
            result = {"ok": False, "error": f"unsupported action: {action}"}
    except Exception as exc:
        result = {"ok": False, "error": str(exc)}
    sys.stdout.write(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
