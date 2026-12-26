'use strict';

// A native disclosure switches the reading palette without a script, storage or network access.
const mast=`<div class="report-mast"><div>
  <strong><svg width="28" height="28" viewBox="0 0 36 36" fill="currentColor" aria-hidden="true"><path d="M2 27 12 9l5 9-5 9zM14 27 26 5l4 7-8 15zM25 27l6-11 4 7-2 4z"/></svg>海隅 <span>策略实验 · 合成行情示例（非真实收益）</span></strong>
  <details class="report-theme"><summary><span>浅色阅读</span><span>深色阅读</span></summary></details>
</div></div>`;

const reading=`@media screen {
  :root {--ink:#edf2ff;--muted:#aebbd5;--paper:#171e2f;--wash:#1e263b;--up:#ff8883;--down:#60d4b0;
    --sky:#0f1422;--brass:#efc088;--blue:#9bb5ff;--edge:#2b354d;--night:#1b2439;color-scheme:dark}
  :root:has(.report-theme[open]) {--ink:#162746;--muted:#586b8a;--paper:#fff;--wash:#f2f5fc;--up:#c53040;--down:#06735f;
    --sky:#edf1f8;--brass:#94501e;--blue:#3456af;--edge:#d9e1ef;--night:#e8efff;color-scheme:light}
  body {--white:var(--paper);--sea:var(--up);--rust:var(--down);--rule:1px solid var(--edge);
    --line:var(--rule);--soft:var(--muted);--mono:"Cascadia Mono",Consolas,monospace;--num:var(--mono);
    background:var(--sky);font-family:"Microsoft YaHei UI","PingFang SC",sans-serif}
  body.report-cross {--line:var(--edge)}
  .report-mast {border-bottom:var(--rule);background:var(--paper)}
  .report-mast>div,.report-mast strong {display:flex;align-items:center;gap:10px}
  .report-mast>div {justify-content:space-between;max-width:1224px;margin:auto;padding:0 clamp(14px,3vw,32px);height:58px}
  .report-mast strong {font-size:18px;color:var(--ink)}
  .report-mast svg {color:var(--brass)}
  .report-mast strong span {font-size:12px;font-weight:500;color:var(--muted);border-left:var(--rule);padding-left:10px}
  details.report-theme {padding:0;margin:0;border:0}
  details.report-theme summary {color:var(--blue);font-size:13px;line-height:1.45;cursor:pointer;border:var(--rule);
    border-radius:7px;display:block;list-style:none;padding:6px 10px;background:var(--wash)}
  details.report-theme summary::-webkit-details-marker,.report-theme:not([open]) span+span,.report-theme[open] span:first-child {display:none}
  body:not(.report-cross)>main {background:var(--paper);border:var(--rule);border-radius:12px;margin:22px auto 32px}
  body header {background:linear-gradient(108deg,var(--night),var(--paper));color:var(--ink);border-bottom:var(--rule)}
  body main>header {border-radius:12px 12px 0 0}
  body header :is(.mast,.meta,.meta>span,.mast>span) {font-weight:600;color:var(--brass);font-size:13px}
  body header h1 {font-size:clamp(23px,2.6vw,34px);color:var(--ink);line-height:1.35;margin-block:16px 10px}
  body header p {color:var(--muted);font-size:14px}
  body header summary {color:var(--blue)}
  body .ledger th:first-child {background:var(--paper)}
  body .ledger thead th:first-child,body thead th {background:var(--wash);color:var(--muted)}
  body .overview,body .compare,body .ledger,body .source {border-radius:10px}
  body a:not(.bar) {color:var(--blue)}
  body :focus-visible {outline:2px solid var(--blue);outline-offset:2px}
  @media(max-width:1120px){body:not(.report-cross)>main{margin:0 auto;border:0;border-radius:0}}
  @media(max-width:360px){.report-mast strong span{display:none}}
}
@media print {.report-mast{display:none}}`;
module.exports={mast,reading};
