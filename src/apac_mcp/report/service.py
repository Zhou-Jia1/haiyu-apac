"""Report generation service layer."""

from __future__ import annotations

from html import escape
from typing import Any


class ReportService:
    def compose_apac_close_report(
        self,
        *,
        report_date: str,
        market_snapshot: dict[str, Any],
        headlines: list[dict[str, Any]],
        house_view: str | None = None,
        watchlist: list[str] | None = None,
    ) -> dict[str, Any]:
        watchlist = watchlist or []
        leaders = market_snapshot.get("leaders", [])
        laggards = market_snapshot.get("laggards", [])
        quotes = market_snapshot.get("quotes", [])

        top_line = self._build_top_line(quotes)
        drivers = self._build_driver_lines(headlines)
        markdown = "\n".join(
            [
                f"# 亚太市场收评 | {report_date}",
                "",
                f"**总览**：{top_line}",
                "",
                "## 盘面概况",
                self._render_quote_bullets(quotes),
                "",
                "## 领涨与承压",
                f"**领涨**：{self._render_compact_moves(leaders)}",
                "",
                f"**承压**：{self._render_compact_moves(laggards)}",
                "",
                "## 主要驱动",
                drivers,
                "",
                "## AI 观点",
                house_view
                or "短线情绪偏中性，建议优先跟踪盈利修正和政策催化同时具备的板块。",
                "",
                "## 观察池",
                self._render_watchlist(watchlist),
            ]
        )
        return {
            "report_date": report_date,
            "title": f"亚太市场收评 | {report_date}",
            "summary": top_line,
            "markdown": markdown,
            "sections": {
                "overview": top_line,
                "drivers": drivers.splitlines(),
                "watchlist": watchlist,
            },
        }

    def render_email_package(self, title: str, markdown: str) -> dict[str, str]:
        subject = f"[APAC Close] {title}"
        html = self._markdown_to_html(markdown)
        return {"subject": subject, "html": html}

    def score_report_quality(self, markdown: str) -> dict[str, Any]:
        checks = {
            "has_title": markdown.startswith("# "),
            "has_overview": "## 盘面概况" in markdown,
            "has_drivers": "## 主要驱动" in markdown,
            "has_ai_view": "## AI 观点" in markdown,
            "has_watchlist": "## 观察池" in markdown,
        }
        score = round(sum(1 for value in checks.values() if value) / len(checks) * 100, 1)
        return {"score": score, "checks": checks}

    def _build_top_line(self, quotes: list[dict[str, Any]]) -> str:
        if not quotes:
            return "今日未获取到市场快照。"
        advancers = [quote for quote in quotes if quote.get("change_percent", 0) >= 0]
        decliners = [quote for quote in quotes if quote.get("change_percent", 0) < 0]
        best = max(quotes, key=lambda quote: quote.get("change_percent", 0))
        worst = min(quotes, key=lambda quote: quote.get("change_percent", 0))
        return (
            f"亚太主要指数中，{len(advancers)} 个上涨、{len(decliners)} 个下跌；"
            f"{best['display_name']} 领涨 {best['change_percent']:.2f}%，"
            f"{worst['display_name']} 相对承压 {worst['change_percent']:.2f}%。"
        )

    def _build_driver_lines(self, headlines: list[dict[str, Any]]) -> str:
        if not headlines:
            return "- 暂无新闻输入，建议补充宏观与公司事件流。"
        lines = []
        for item in headlines[:3]:
            headline = item.get("headline") or item.get("title") or "未命名事件"
            summary = item.get("summary") or "暂无摘要。"
            lines.append(f"- {headline}：{summary}")
        return "\n".join(lines)

    def _render_quote_bullets(self, quotes: list[dict[str, Any]]) -> str:
        if not quotes:
            return "- 无市场数据。"
        lines = []
        for quote in quotes:
            lines.append(
                f"- {quote['display_name']} ({quote['symbol']}) 收于 {quote['price']:.2f}，"
                f"日内 {quote['change_percent']:.2f}%"
            )
        return "\n".join(lines)

    def _render_compact_moves(self, quotes: list[dict[str, Any]]) -> str:
        if not quotes:
            return "无"
        return "；".join(
            f"{quote['display_name']} {quote['change_percent']:.2f}%"
            for quote in quotes
        )

    def _render_watchlist(self, watchlist: list[str]) -> str:
        if not watchlist:
            return "- 暂无自定义观察池。"
        return "\n".join(f"- {item}" for item in watchlist)

    def _markdown_to_html(self, markdown: str) -> str:
        lines = markdown.splitlines()
        html_lines = [
            "<html><body style=\"font-family:Segoe UI,Arial,sans-serif;line-height:1.6\">"
        ]
        for line in lines:
            if not line:
                continue
            if line.startswith("# "):
                html_lines.append(f"<h1>{self._inline_markdown_to_html(line[2:])}</h1>")
            elif line.startswith("## "):
                html_lines.append(f"<h2>{self._inline_markdown_to_html(line[3:])}</h2>")
            elif line.startswith("- "):
                html_lines.append(
                    f"<p>&bull; {self._inline_markdown_to_html(line[2:])}</p>"
                )
            else:
                html_lines.append(f"<p>{self._inline_markdown_to_html(line)}</p>")
        html_lines.append("</body></html>")
        return "".join(html_lines)

    def _inline_markdown_to_html(self, text: str) -> str:
        escaped = escape(text)
        segments = escaped.split("**")
        if len(segments) == 1:
            return escaped
        rendered = []
        for index, segment in enumerate(segments):
            if index % 2 == 1:
                rendered.append(f"<strong>{segment}</strong>")
            else:
                rendered.append(segment)
        return "".join(rendered)
