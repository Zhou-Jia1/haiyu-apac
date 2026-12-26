---
name: portfolio-risk-officer
description: 执行交易前风控审查：仓位、单票限额、回撤、相关性、黑名单。
---

# portfolio-risk-officer

## Purpose
执行交易前风控审查：仓位、单票限额、回撤、相关性、黑名单。

## Inputs
- market snapshots / news / positions / rules (按任务需要)

## Outputs
- 结构化 JSON + 简明结论 + 风险标注

## Guardrails
- 默认只读分析；涉及真实下单需人工审批。
- 所有决策与数据快照写入审计日志。
