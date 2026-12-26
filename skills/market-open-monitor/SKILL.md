---
name: market-open-monitor
description: 市场开盘状态与异常波动监控。
---

# market-open-monitor

## Purpose
市场开盘状态与异常波动监控。

## Inputs
- market snapshots / news / positions / rules (按任务需要)

## Outputs
- 结构化 JSON + 简明结论 + 风险标注

## Guardrails
- 默认只读分析；涉及真实下单需人工审批。
- 所有决策与数据快照写入审计日志。
