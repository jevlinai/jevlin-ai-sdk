# @jevlinsearch/ai-sdk

[Jevlin](https://jevlin.ai) SuperSearch as a tool for the [AI SDK](https://ai-sdk.dev). One call asks several search engines at once and returns one merged, de-duplicated list. Every result names the engines that found it, so your model can see which pages independent indexes agree on.

## Install

```bash
npm install @jevlinsearch/ai-sdk
```

It works with version 5, 6 or 7 of `ai`, and version 4 of `zod`.

Set `JEVLIN_API_KEY` to an `sr-` key from [platform.jevlin.ai](https://platform.jevlin.ai).

## Use

```ts
import { generateText, isStepCount } from 'ai';
import { superSearch } from '@jevlinsearch/ai-sdk';

const { text } = await generateText({
  model: 'openai/gpt-5-mini',
  prompt: 'What changed in the latest stable Kubernetes release?',
  tools: {
    superSearch: superSearch(),
  },
  stopWhen: isStepCount(3),
});

console.log(text);
```

In version 5 and 6 of `ai`, `isStepCount` is called `stepCountIs`.

The model sends a `query` and, when it helps, `recency` (`day`, `week`, `month`, `year`), `domains` (bare hostnames) and `searchQueries` (up to four other wordings of the same question, pooled with the first).

## What the tool returns

A search on `tier: 'max'`, for example:

```ts
{
  query: 'latest stable Kubernetes release',
  results: [
    {
      url: 'https://kubernetes.io/releases/',
      title: 'Releases',
      published: '2026-10-28',
      excerpt: '…',
      foundBy: ['exa', 'brave', 'serper'], // the engines that listed this page
      votes: 3,                             // how many independent indexes did
    },
  ],
  engines: [{ name: 'exa', status: 'ok', results: 8 }, { name: 'tinyfish', status: 'timeout' }],
  requestId: '01a1…',   // the trace on platform.jevlin.ai is filed under this
  billing: 'credit',
  costUsd: 0.027,
}
```

An engine that failed is named in `engines`, not hidden. The rest of the fan-out still answers.

## Options

```ts
superSearch({
  apiKey: process.env.JEVLIN_API_KEY, // the default
  tier: 'fast',              // 'fast' | 'balanced' | 'max'; unset, your key's default applies
  maxResults: 8,             // 1 to 25
  pageChars: 1200,           // text per page, 200 to 4000
  modelMayChooseTier: false, // true adds `tier` to what the model may send
  timeoutMs: 30_000,
  baseUrl: 'https://api.jevlin.ai',
});
```

`tier` decides how many engines a search asks and what it costs, so the model cannot change it unless you set `modelMayChooseTier`. `asOf` is in the next section: it does not combine with the `tier: 'fast'` above.

## Dated search

```ts
superSearch({
  asOf: '2026-11-02T00:00:00Z', // the web as it was saved at or before this instant
  tier: 'balanced',             // 'fast' does not serve a dated search
  undated: 'drop',              // leave out pages no engine dated; 'keep' is the default
  use: 'evaluation',            // 'training' | 'evaluation' | 'serving': what the pages are for
});
```

A dated search runs on `balanced` (the default) or `max`. `fast` has no engine that serves one
and is refused with `422 as_of_unsupported_for_selection`, so a key limited to `fast` cannot run
one — and with `modelMayChooseTier` the model may pick `fast` and get that error.

`asOf` makes every search of that tool a dated one: the web as it was saved at or before that
instant, for a question whose answer came later, or for an evaluation or training run that must
not see later pages. It is an RFC 3339 time with an explicit zone (`Z` or an offset): at least a
minute in the past and at most 365 days back, less a minute (a margin against clock
differences), normalised by the API to UTC with `Z` and cut to the second — never rounded up, so
the cutoff used is never later than the one asked for.

The cutoff is a decision of the code that builds the tool, not of the model, so it is an option
and not a model input: a model that could choose it could widen its own cutoff. One tool has one
cutoff; build another tool for another cutoff. The tool's description tells the model the cutoff.
Left `undefined`, `asOf` means a live search, so check a cutoff you read from a variable.

`undated` and `use` are for a dated search only. Without `asOf` the API refuses each, with
`undated_requires_as_of` or `use_requires_as_of`.

With `asOf` set, the model is **not** offered `recency` or `searchQueries`, because the API
refuses either beside a cutoff (`as_of_with_recency`, `as_of_conflict`) and a model cannot fix
that refusal. `domains` stays. Without `asOf` the model's inputs are unchanged.

A dated search's pages come from one index's saved copies and nothing else is merged in, so a
dated result names one engine and has `votes: 1` — agreement between engines does not apply to
one:

```ts
{
  url: 'https://kubernetes.io/releases/',
  title: 'Releases',
  published: '2026-10-28',
  excerpt: '…',
  foundBy: ['keenable'],
  votes: 1,
  dateEvidence: 'published_before', // on a dated search only; absent on a live one
}
```

Each result then carries `dateEvidence`: `published_before` (published a day before the
cutoff's UTC day), `same_day` (published on the cutoff's UTC day, so it may still postdate the
cutoff time) or `undated` (no engine gave it a date). A live search's results carry no such key.
`published`, when present, is the earliest date any engine gave the page.

With a cutoff at `00:00:00Z`, as in the example above, every `same_day` page is dated on or after
the cutoff. To keep `same_day` meaningful, use the last second of the day before
(`2026-11-01T23:59:59Z`), or treat `same_day` as after the cutoff wherever later pages must not
be seen.

The value is sent exactly as you give it and nothing is checked here — the format, the range and
whether a deployment serves dated searches are the API's to judge. Its refusals arrive as
`JevlinError`: `as_of_invalid` (not RFC 3339 with a zone, including `''`), `as_of_out_of_range`,
`as_of_not_enabled`, `as_of_with_recency`, `as_of_conflict`, `422 as_of_unsupported_for_selection`
(no engine in the selected tier or preset serves a dated search; the message names the ones that
do), `403 as_of_requires_platform_key` and `429 as_of_rate_limited` (wait a few seconds and try again).

## Errors

A refusal from the router is thrown as a `JevlinError` with the HTTP `status` and the router's `code`, for example `401 bad_key`, `402 credits_exhausted` or `429 rate_limited`. The AI SDK hands a thrown tool error back to the model as a tool error.

## Pricing

A search from this package costs the same as one sent to the API directly, paid from your account's credit: see [Pricing](https://docs.jevlin.ai/use/pricing).

## Links

- [AI SDK integration guide](https://docs.jevlin.ai/integrations/ai-sdk)
- [Web search router vs SuperSearch](https://jevlin.ai/web-search-router/): asking every engine against routing each query to one, measured on 485 questions
- [Request options](https://docs.jevlin.ai/use/request-options)
- [Jevlin for coding agents](https://docs.jevlin.ai/quickstart): Claude Code, Cursor, Codex, opencode, Pi and Hermes

Apache-2.0
