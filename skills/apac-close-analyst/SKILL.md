---
name: apac-close-analyst
description: 撰写亚太收评：指数表现、板块龙头、驱动因素、风险提示、次日观察点。
---

# apac-close-analyst

## Purpose
撰写亚太收评：指数表现、板块龙头、驱动因素、风险提示、次日观察点。

## Inputs
- market snapshots / news / positions / rules (按任务需要)

## Outputs
- 结构化 JSON + 简明结论 + 风险标注

## Guardrails
- 默认只读分析；涉及真实下单需人工审批。
- 所有决策与数据快照写入审计日志。
