---
name: corporate-actions-monitor
description: 监控停复牌、财报、分红、配股、回购与重大公告。
---

# corporate-actions-monitor

## Purpose
监控停复牌、财报、分红、配股、回购与重大公告。

## Inputs
- market snapshots / news / positions / rules (按任务需要)

## Outputs
- 结构化 JSON + 简明结论 + 风险标注

## Guardrails
- 默认只读分析；涉及真实下单需人工审批。
- 所有决策与数据快照写入审计日志。
