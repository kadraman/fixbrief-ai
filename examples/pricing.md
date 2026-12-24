# Example pricing snapshot

[`pricing.json`](pricing.json) is a starting point, not an automatically updated price table. The rates were checked against the official pages below on **2026-12-24 UTC**. Copy the file, verify current rates for your account and endpoint, and adjust it for your usage before relying on an estimate.

## Included models

- **OpenAI:** `gpt-6.3-astra` (flagship for complex reasoning and coding), `gpt-6.2-sol` (everyday work and agents), `gpt-6.1-terra` (the FixBrief AI recommended default), and `gpt-6-luna` (efficient high-volume tasks).
- **Anthropic:** `claude-fable-5-2` (demanding reasoning and long-horizon work), `claude-opus-5-6` (Anthropic’s suggested starting point for most workloads), `claude-sonnet-5-6` (speed and intelligence), and `claude-haiku-5-5` (high-volume, latency-sensitive tasks).

Model inclusion does not guarantee compatibility with a particular API endpoint or API shape; check the provider’s model documentation as well as its price.

## Rate assumptions and limitations

- All values are USD per million tokens. OpenAI values are **Standard, short-context** rates (up to 272,000 input tokens, including cached input), not Fast, Ultrafast, Batch, Flex, background, or regional rates. Long-context rates are higher. The current estimator does not break out OpenAI cached-input discounts, so cached input is priced at the configured base input rate.
- Anthropic `cacheCreationPerMillion` values use the **5-minute cache-write TTL**, which is the default. The usage records do not distinguish 5-minute from 1-hour writes. For 1-hour writes, replace those values with the official 1-hour rates: Fable 5.2 `16`, Opus 5.6 `8`, Sonnet 5.6 `4`, and Haiku 5.5 `0.20` for the short tier or `1` for the long tier.
- Haiku 5.5 values in the JSON are for prompts **up to 100,000 tokens**. For longer prompts, use the official long-tier values instead: input `0.5`, output `2.5`, 5-minute cache creation `0.625`, and cache read `0.05` per million tokens.
- Anthropic cache-read values are the official cache-hit/refresh rates. Batch discounts, fast mode, regional multipliers, and other provider-specific adjustments are not represented.
- For GitHub Actions, keep the copied file outside the PR-controlled workspace or use inline JSON; a repository-relative file can be changed by the PR being reviewed.

## Official sources

- OpenAI model lineup and recommendations: <https://developers.openai.com/api/docs/models>
- OpenAI standard and context-tier pricing: <https://developers.openai.com/api/docs/pricing>
- Anthropic model lineup and recommendations: <https://platform.claude.com/docs/en/models/overview>
- Anthropic model, cache, and context-tier pricing: <https://platform.claude.com/docs/en/about-claude/pricing>
- Anthropic cache TTL behavior: <https://platform.claude.com/docs/en/build-with-claude/prompt-caching>
