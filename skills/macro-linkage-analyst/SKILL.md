---
name: macro-linkage-analyst
description: 宏观（汇率/利率/商品）与权益市场联动归因。
---

# macro-linkage-analyst

## Purpose
宏观（汇率/利率/商品）与权益市场联动归因。

## Inputs
- market snapshots / news / positions / rules (按任务需要)

## Outputs
- 结构化 JSON + 简明结论 + 风险标注

## Guardrails
- 默认只读分析；涉及真实下单需人工审批。
- 所有决策与数据快照写入审计日志。
