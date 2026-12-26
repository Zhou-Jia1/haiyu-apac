---
name: order-drafter
description: 将建议转化为标准化订单草案（不直接执行）。
---

# order-drafter

## Purpose
将建议转化为标准化订单草案（不直接执行）。

## Inputs
- market snapshots / news / positions / rules (按任务需要)

## Outputs
- 结构化 JSON + 简明结论 + 风险标注

## Guardrails
- 默认只读分析；涉及真实下单需人工审批。
- 所有决策与数据快照写入审计日志。
