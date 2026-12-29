# Haiyu APAC developer handbook

[English project page](../../README.en.md) · [中文首页](../../README.md) · [Open the explorer](https://haiyu-apac-demo.dewy-tang-4925.chatgpt.site/) · [v6.4.1 downloads](https://github.com/Zhou-Jia1/haiyu-apac/releases/tag/v6.4.1)

Start with a question: did a change improve stock selection, change exposure, or merely move costs between trades? The workbench keeps signal time, simulated execution, attribution and external-model evidence separate.

| Task | Read | Try |
| --- | --- | --- |
| Inspect a trade without installing anything | [First run & UI translation](getting-started.md) | [Open a losing window](https://haiyu-apac-demo.dewy-tang-4925.chatgpt.site/#desk?view=terminal&size=24&filter=loss&start=2019-03-21&detail=1&group=X) |
| Check a result against its underlying lots | [Research and data contracts](research.md) | `node examples/reconcile.js` |
| Modify a signal or connect a local tool | [Architecture, APIs and MCP](architecture.md) | [Formula example](architecture.md#evaluate-a-formula-locally) |
| Configure an isolated research machine | [Operations, privacy and troubleshooting](operations.md) | Run the mock smoke checks |
| Test a patch or build a portable release | [Contributing and packaging](operations.md#contributing) | [Build instructions](../../packaging/windows/README.md) |

### Scope and vocabulary

**Paper** means simulated trades in local databases. **Live** in an adapter name means external data or inference, not a broker. **Archive** means the read-only synthetic research explorer. **Bridge** means the local Node-to-Python worker pool. A **window** is a bounded historical comparison; a **round** can carry the previous round's balance under the V7 protocol.

The public archive covers synthetic Hong Kong equity scenarios. The broader application has additional Asia-Pacific market adapters; availability and data quality vary by market, provider, calendar and configured mode. The workbench, V6/V7 research protocols and the Python package have separate version numbers.

The source license is [ISC](../../LICENSE). This does not grant redistribution rights to third-party feeds, model services or optional applications. See [dependency notices](../../THIRD_PARTY.md) and [security reporting](operations.md#reporting-a-security-issue).
