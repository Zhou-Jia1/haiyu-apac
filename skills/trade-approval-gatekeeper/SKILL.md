---
name: trade-approval-gatekeeper
description: 将AI建议与真实下单隔离，执行人工审批闸门与审计记录。
---

# trade-approval-gatekeeper

## Purpose
将AI建议与真实下单隔离，执行人工审批闸门与审计记录。

## Inputs
- market snapshots / news / positions / rules (按任务需要)

## Outputs
- 结构化 JSON + 简明结论 + 风险标注

## Guardrails
- 默认只读分析；涉及真实下单需人工审批。
- 所有决策与数据快照写入审计日志。
