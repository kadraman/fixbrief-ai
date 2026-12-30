# Documentation index

| Audience | Document | Covers |
|---|---|---|
| Users — evaluating | [../README.md](../README.md) | value proposition, quickstart, inputs summary |
| Users — configuring and troubleshooting | [usage.md](usage.md) | local driver, every input, provider examples, categories, fix brief, large diffs, posting behavior, security notes, troubleshooting |
| Users — applying fixes | [fix-brief.md](fix-brief.md) | the fix brief end to end: confidence gates, where it lands, assistant hand-off, report-back mechanics, troubleshooting; sample in [../examples/fix-brief.md](../examples/fix-brief.md) |
| Contributors — policy | [../AGENTS.md](../AGENTS.md) | repository policy for agents and contributors |
| Contributors — workflow | [../CONTRIBUTING.md](../CONTRIBUTING.md) | development setup, tests, pull request process, branching and releasing |
| Contributors — implementation | [architecture.md](architecture.md) | pipeline and repository layout |
| Contributors — decisions | [decisions.md](decisions.md) | why key design and behavior choices were made |
| Contributors — implementation | [posting-surfaces.md](posting-surfaces.md) | posting flow: surfaces, warnings, ordering, review immutability |
| Contributors — implementation | [protocol-markers.md](protocol-markers.md) | comment markers, dedupe, progress env vars, checklist authority |
| Project | [../SECURITY.md](../SECURITY.md) | vulnerability reporting and security model |
| Project | [../CHANGELOG.md](../CHANGELOG.md) | notable changes by release |
| Reference | [../action.yml](../action.yml) | canonical action input/output definitions |
| Reference | [../examples/fixbrief-ai.yml](../examples/fixbrief-ai.yml) | copy-paste workflow |
| Reference | [../examples/pricing.json](../examples/pricing.json) and [../examples/pricing.md](../examples/pricing.md) | dated example rates, official sources, and tier assumptions |

User-facing behavior lives in [usage.md](usage.md); implementation details live in the contributor documents above and are linked from [../AGENTS.md](../AGENTS.md).
