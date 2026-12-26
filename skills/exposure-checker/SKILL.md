---
name: exposure-checker
description: 组合敞口与集中度检查。
---

# exposure-checker

## Purpose
组合敞口与集中度检查。

## Inputs
- market snapshots / news / positions / rules (按任务需要)

## Outputs
- 结构化 JSON + 简明结论 + 风险标注

## Guardrails
- 默认只读分析；涉及真实下单需人工审批。
- 所有决策与数据快照写入审计日志。
