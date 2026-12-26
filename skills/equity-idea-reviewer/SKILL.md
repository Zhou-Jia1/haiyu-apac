---
name: equity-idea-reviewer
description: 输出个股/板块建议，包含催化剂、反证点、置信度与触发条件。
---

# equity-idea-reviewer

## Purpose
输出个股/板块建议，包含催化剂、反证点、置信度与触发条件。

## Inputs
- market snapshots / news / positions / rules (按任务需要)

## Outputs
- 结构化 JSON + 简明结论 + 风险标注

## Guardrails
- 默认只读分析；涉及真实下单需人工审批。
- 所有决策与数据快照写入审计日志。
