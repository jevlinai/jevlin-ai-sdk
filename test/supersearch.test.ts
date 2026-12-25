import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { generateText, isStepCount } from 'ai';
import { MockLanguageModelV3 } from 'ai/test';
import { toJSONSchema } from 'zod';
import { JevlinError, superSearch, type SuperSearchOutput } from '../src/index';

const routerAnswer = {
  request_id: '01a1-test',
  merged: [
    {
      url: 'https://www.postgresql.org/docs/18/functions-uuid.html',
      title: 'UUID Functions',
      published: '2026-09-25',
      excerpt: 'uuidv7() generates a version 7 UUID.',
      found_by: [{ provider: 'exa', rank: 1 }, { provider: 'brave', rank: 2 }, { provider: 'exa', rank: 4 }],
      votes: 2,
    },
    { url: 'https://example.com/b', title: 'B', published: null, excerpt: 'b', found_by: [{ provider: 'serper', rank: 1 }], votes: 1 },
    { title: 'no url, dropped' },
  ],
  indexes: {
    selected: 2,
    ok: 1,
    pending: 0,
    by_provider: [
      { provider: 'exa', status: 'ok', results: 8, latency_ms: 700 },
      { provider: 'tinyfish', status: 'timeout' },
    ],
  },
  usage: { billing: 'credit', cost_micros: 15000 },
};

function fakeFetch(status = 200, body: unknown = routerAnswer) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { f, calls };
}

const opts = { toolCallId: 't1', messages: [] } as never;

describe('superSearch', () => {
  it('posts the merged-view request with the key as a bearer and maps the answer', async () => {
    const { f, calls } = fakeFetch();
    const t = superSearch({ apiKey: 'sr-test', fetch: f, tier: 'fast', maxResults: 5, pageChars: 99999 });
    const out = await t.execute!(
      { query: 'postgres uuidv7', recency: 'month', domains: ['https://PostgreSQL.org/docs/'], searchQueries: ['pg18 uuid v7'] },
      opts,
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.jevlin.ai/v1/search');
    const h = calls[0]!.init.headers as Record<string, string>;
    expect(h.authorization).toBe('Bearer sr-test');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      query: 'postgres uuidv7',
      view: 'merged',
      max_results: 5,
      merged_limit: 5,
      tier: 'fast',
      recency: 'month',
      domain_filter: ['postgresql.org'],
      search_queries: ['pg18 uuid v7'],
      page_chars: 4000,
    });

    expect(out).toEqual({
      query: 'postgres uuidv7',
      results: [
        {
          url: 'https://www.postgresql.org/docs/18/functions-uuid.html',
          title: 'UUID Functions',
          published: '2026-09-25',
          excerpt: 'uuidv7() generates a version 7 UUID.',
          foundBy: ['exa', 'brave'],
          votes: 2,
        },
        { url: 'https://example.com/b', title: 'B', excerpt: 'b', foundBy: ['serper'], votes: 1 },
      ],
      engines: [
        { name: 'exa', status: 'ok', results: 8 },
        { name: 'tinyfish', status: 'timeout' },
      ],
      requestId: '01a1-test',
      billing: 'credit',
      costUsd: 0.015,
    });
  });

  it('names the version in package.json as its user-agent', async () => {
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    const { f, calls } = fakeFetch();
    await superSearch({ apiKey: 'sr-test', fetch: f }).execute!({ query: 'q' }, opts);
    expect((calls[0]!.init.headers as Record<string, string>)['user-agent']).toBe(`jevlin-ai-sdk/${version}`);
  });

  it('sends no tier unless one is configured, and hides tier from the model by default', async () => {
    const { f, calls } = fakeFetch();
    const t = superSearch({ apiKey: 'sr-test', fetch: f });
    await t.execute!({ query: 'q', tier: 'max' } as never, opts);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ query: 'q', view: 'merged', max_results: 8, merged_limit: 8 });
  });

  it('lets the model choose the tier when asked to', async () => {
    const { f, calls } = fakeFetch();
    const t = superSearch({ apiKey: 'sr-test', fetch: f, tier: 'fast', modelMayChooseTier: true });
    await t.execute!({ query: 'q', tier: 'balanced' } as never, opts);
    expect(JSON.parse(String(calls[0]!.init.body)).tier).toBe('balanced');
  });

  it('raises the router code on a refusal and never the key', async () => {
    const { f } = fakeFetch(402, { error: 'out of credit', code: 'credits_exhausted' });
    const t = superSearch({ apiKey: 'sr-secret-value', fetch: f });
    const err = (await (t.execute!({ query: 'q' }, opts) as Promise<unknown>).catch(e => e)) as JevlinError;
    expect(err).toBeInstanceOf(JevlinError);
    expect(err.status).toBe(402);
    expect(err.code).toBe('credits_exhausted');
    expect(err.message).toContain('out of credit');
    expect(err.message).not.toContain('sr-secret-value');
  });

  it('survives a non-JSON refusal', async () => {
    const { f } = fakeFetch(503, '<html>bad gateway</html>');
    const t = superSearch({ apiKey: 'sr-test', fetch: f });
    const err = (await (t.execute!({ query: 'q' }, opts) as Promise<unknown>).catch(e => e)) as JevlinError;
    expect(err.status).toBe(503);
    expect(err.code).toBe('http_error');
  });

  it('refuses before the network when there is no key', async () => {
    const prev = process.env.JEVLIN_API_KEY;
    delete process.env.JEVLIN_API_KEY;
    try {
      const { f, calls } = fakeFetch();
      const t = superSearch({ fetch: f });
      const err = (await (t.execute!({ query: 'q' }, opts) as Promise<unknown>).catch(e => e)) as JevlinError;
      expect(err.code).toBe('no_api_key');
      expect(calls).toHaveLength(0);
    } finally {
      if (prev !== undefined) process.env.JEVLIN_API_KEY = prev;
    }
  });


  // A cutoff is the caller's decision, so it is a config option and never a
  // model input, and it goes out exactly as it was given: the API's clock
  // and configuration decide what is valid, not this package.
  it('sends as_of exactly as given, and only when set', async () => {
    for (const asOf of ['2026-11-02T00:00:00Z', '2026-11-02T05:30:00+05:30', '2026-11-02T00:00:00.999Z', '']) {
      const { f, calls } = fakeFetch();
      const t = superSearch({ apiKey: 'sr-test', fetch: f, asOf });
      await t.execute!({ query: 'q' }, opts);
      expect(JSON.parse(String(calls[0]!.init.body)).as_of).toBe(asOf);
    }
    const { f, calls } = fakeFetch();
    const live = superSearch({ apiKey: 'sr-test', fetch: f, tier: 'fast', maxResults: 5 });
    await live.execute!({ query: 'q' }, opts);
    const body = JSON.parse(String(calls[0]!.init.body));
    expect('as_of' in body).toBe(false);
    expect(body).toEqual({ query: 'q', view: 'merged', max_results: 5, merged_limit: 5, tier: 'fast' });
  });

  it('sends undated and use as given, only when set, and never offers them to the model', async () => {
    const bodyOf = async (cfg: Parameters<typeof superSearch>[0]) => {
      const { f, calls } = fakeFetch();
      await superSearch({ apiKey: 'sr-test', fetch: f, ...cfg }).execute!({ query: 'q' }, opts);
      return JSON.parse(String(calls[0]!.init.body));
    };
    const asOf = '2026-11-02T00:00:00Z';
    const base = { query: 'q', view: 'merged', max_results: 8, merged_limit: 8 };
    expect(await bodyOf({ asOf })).toEqual({ ...base, as_of: asOf });
    expect(await bodyOf({ asOf, undated: 'drop', use: 'evaluation' })).toEqual({
      ...base,
      as_of: asOf,
      undated: 'drop',
      use: 'evaluation',
    });
    // An empty value goes out too, as asOf's does: the API refuses it by name.
    expect(await bodyOf({ asOf, undated: '' as never, use: '' as never })).toEqual({ ...base, as_of: asOf, undated: '', use: '' });
    // Without asOf they still go out: the API's refusal names what is missing.
    expect(await bodyOf({ undated: 'keep' })).toEqual({ ...base, undated: 'keep' });
    expect(await bodyOf({ use: 'training' })).toEqual({ ...base, use: 'training' });
    const schema = toJSONSchema(superSearch({ asOf, undated: 'drop', use: 'training' }).inputSchema as never);
    expect(Object.keys((schema as { properties: object }).properties)).toEqual(['query', 'domains']);
  });

  it("passes the API's refusal through and checks nothing itself", async () => {
    for (const [status, code] of [
      [400, 'as_of_invalid'],
      [400, 'as_of_out_of_range'],
      [400, 'as_of_not_enabled'],
      [422, 'as_of_unsupported_for_selection'],
      [403, 'as_of_requires_platform_key'],
      [429, 'as_of_rate_limited'],
    ] as [number, string][]) {
      const { f, calls } = fakeFetch(status, { code, error: 'the API says so' });
      // An invalid value has to reach the network: a local check here would
      // be a second copy of a rule that lives in the API.
      const t = superSearch({ apiKey: 'sr-test', fetch: f, asOf: 'not a date' });
      await expect(t.execute!({ query: 'q' }, opts)).rejects.toMatchObject({ status, code });
      expect(calls).toHaveLength(1);
      // And it reached the network as given, rather than being dropped or
      // corrected on the way: the comment above is only true if it did.
      expect(JSON.parse(String(calls[0]!.init.body)).as_of).toBe('not a date');
      await expect(t.execute!({ query: 'q' }, opts)).rejects.not.toThrow(/sr-test/);
    }
  });

  it('maps date evidence only for the three known values', async () => {
    for (const [value, want] of [
      ['published_before', 'published_before'],
      ['same_day', 'same_day'],
      ['undated', 'undated'],
      ['future_value', undefined],
      [null, undefined],
      ['', undefined],
      [7, undefined],
    ] as [unknown, string | undefined][]) {
      const merged = [{ url: 'https://example.com/a', title: 'Example title', excerpt: 'x', found_by: [{ provider: 'exa' }], votes: 1, date_evidence: value }];
      const { f } = fakeFetch(200, { ...routerAnswer, merged });
      const t = superSearch({ apiKey: 'sr-test', fetch: f, asOf: '2026-11-02T00:00:00Z' });
      const out = (await t.execute!({ query: 'q' }, opts)) as SuperSearchOutput;
      const result = out.results[0]!;
      if (want === undefined) {
        expect('dateEvidence' in result, `date_evidence ${JSON.stringify(value)} was mapped`).toBe(false);
      } else {
        expect(result.dateEvidence).toBe(want);
      }
    }
    // Absent entirely.
    const { f } = fakeFetch();
    const t = superSearch({ apiKey: 'sr-test', fetch: f, asOf: '2026-11-02T00:00:00Z' });
    const absent = (await t.execute!({ query: 'q' }, opts)) as SuperSearchOutput;
    expect('dateEvidence' in absent.results[0]!).toBe(false);
  });

  it("a live search result has no dateEvidence key and keeps today's key order", async () => {
    const { f } = fakeFetch();
    const t = superSearch({ apiKey: 'sr-test', fetch: f });
    const out = (await t.execute!({ query: 'q' }, opts)) as SuperSearchOutput;
    expect(Object.keys(out.results[0]!)).toEqual(['url', 'title', 'published', 'excerpt', 'foundBy', 'votes']);
  });

  it('with asOf the model is not offered recency or searchQueries; without it the schema is unchanged', async () => {
    const keys = (tool: { inputSchema: unknown }) =>
      Object.keys((toJSONSchema(tool.inputSchema as never) as { properties: object }).properties);
    expect(keys(superSearch({ apiKey: 'sr-test' }))).toEqual(['query', 'searchQueries', 'recency', 'domains']);
    expect(keys(superSearch({ apiKey: 'sr-test', asOf: '2026-11-02T00:00:00Z' }))).toEqual(['query', 'domains']);
    expect(keys(superSearch({ apiKey: 'sr-test', asOf: '2026-11-02T00:00:00Z', modelMayChooseTier: true }))).toEqual([
      'query',
      'domains',
      'tier',
    ]);
    expect(keys(superSearch({ apiKey: 'sr-test', modelMayChooseTier: true }))).toEqual([
      'query',
      'searchQueries',
      'recency',
      'domains',
      'tier',
    ]);
  });

  it('an empty asOf builds a dated tool, and undated or use alone a live one', () => {
    const keys = (cfg: Parameters<typeof superSearch>[0]) =>
      Object.keys((toJSONSchema(superSearch({ apiKey: 'sr-test', ...cfg }).inputSchema as never) as { properties: object }).properties);
    expect(keys({ asOf: '' })).toEqual(['query', 'domains']);
    expect(keys({ undated: 'drop', use: 'training' })).toEqual(['query', 'searchQueries', 'recency', 'domains']);
  });

  it('a dated tool offers the tier in its own words, and sends the one the model picks', async () => {
    const asOf = '2026-11-02T00:00:00Z';
    const tierText = (cfg: Parameters<typeof superSearch>[0]) =>
      (toJSONSchema(superSearch({ modelMayChooseTier: true, ...cfg }).inputSchema as never) as unknown as { properties: { tier: { description: string } } })
        .properties.tier.description;
    expect(tierText({ asOf })).toBe('balanced or max. fast cannot serve a dated search and is refused.');
    expect(tierText({})).toBe('fast: a few fast indexes. balanced: the core set, for when several independent sources matter.');
    const { f, calls } = fakeFetch();
    const t = superSearch({ apiKey: 'sr-test', fetch: f, asOf, tier: 'balanced', modelMayChooseTier: true });
    await t.execute!({ query: 'q', tier: 'max' }, opts);
    expect(JSON.parse(String(calls[0]!.init.body)).tier).toBe('max');
  });

  it('the description changes only when asOf is set', () => {
    const live =
      'Search the web with Jevlin SuperSearch: several search engines are asked at once and their results merged into one list. ' +
      'Each result names the engines that found it (foundBy); a page several engines agree on is more likely the one to read. ' +
      'Use for current information, documentation, errors, releases and anything you are not sure of.';
    expect(superSearch({ apiKey: 'sr-test' }).description).toBe(live);
    // description may also be a function in the AI SDK's type; this tool's
    // is always a string.
    const dated = superSearch({ apiKey: 'sr-test', asOf: '2026-11-02T00:00:00Z' }).description as string;
    expect(dated).toBe(
      'Search the web as it was saved at or before 2026-11-02T00:00:00Z, with Jevlin SuperSearch. ' +
        'Pages published after its UTC day are not returned, so do not use it for anything later. ' +
        "Each result's dateEvidence says whether the page was published_before the cutoff's UTC day, on the same_day, " +
        'which may be after the cutoff time, or is undated (no known date).',
    );
    // What a dated search cannot give is not promised.
    expect(dated).not.toMatch(/several (search )?engines|current information/);
    const dropped = superSearch({ apiKey: 'sr-test', asOf: '2026-11-02T00:00:00Z', undated: 'drop' }).description as string;
    expect(dropped.slice(dropped.indexOf("Each result's"))).toBe(
      "Each result's dateEvidence says whether the page was published_before the cutoff's UTC day or on the same_day, " +
        'which may be after the cutoff time.',
    );
    const kept = superSearch({ apiKey: 'sr-test', asOf: '2026-11-02T00:00:00Z', undated: 'keep' }).description;
    expect(kept).toBe(dated);
    // undated and use belong to a dated search: alone they change nothing the model reads.
    expect(superSearch({ apiKey: 'sr-test', undated: 'drop', use: 'evaluation' }).description).toBe(live);
  });

  it.each([
    { name: 'live', asOf: undefined },
    { name: 'dated', asOf: '2026-11-02T00:00:00Z' },
  ])('runs inside generateText ($name): the model calls the tool, reads the result and answers', async ({ asOf }) => {
    const { f, calls } = fakeFetch();
    let turn = 0;
    const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        turn++;
        if (turn === 1) {
          return {
            content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'superSearch', input: JSON.stringify({ query: 'postgres 18 uuidv7' }) }],
            finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
            usage,
            warnings: [],
          } as never;
        }
        return {
          content: [{ type: 'text', text: 'uuidv7() is built in.' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage,
          warnings: [],
        } as never;
      },
    });

    const result = await generateText({
      model,
      prompt: 'Does Postgres 18 have uuidv7?',
      tools: { superSearch: superSearch({ apiKey: 'sr-test', fetch: f, ...(asOf === undefined ? {} : { asOf }) }) },
      stopWhen: isStepCount(3),
    });

    expect(calls).toHaveLength(1);
    // The cutoff reaches the wire from inside a real run, not only from a
    // direct execute().
    expect(JSON.parse(String(calls[0]!.init.body)).as_of).toBe(asOf);
    expect(result.text).toBe('uuidv7() is built in.');
    const toolResults = result.steps.flatMap(s => s.toolResults);
    expect(toolResults).toHaveLength(1);
    expect((toolResults[0] as { output: { results: unknown[] } }).output.results).toHaveLength(2);
  });

  // A dated tool is not offered recency or searchQueries, and a model that
  // sends one anyway does not reach the body with it: the AI SDK parses the
  // call against inputSchema and zod's object() strips what it does not
  // know. The search runs dated and without them, rather than being
  // forwarded and refused — which is what the code comments now say.
  it("strips a model's unoffered fields on a dated tool, inside generateText", async () => {
    const { f, calls } = fakeFetch();
    let turn = 0;
    const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        turn++;
        if (turn === 1) {
          return {
            content: [
              {
                type: 'tool-call',
                toolCallId: 'c1',
                toolName: 'superSearch',
                input: JSON.stringify({ query: 'q', recency: 'week', searchQueries: ['another wording'] }),
              },
            ],
            finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
            usage,
            warnings: [],
          } as never;
        }
        return {
          content: [{ type: 'text', text: 'done.' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage,
          warnings: [],
        } as never;
      },
    });

    await generateText({
      model,
      prompt: 'anything',
      tools: { superSearch: superSearch({ apiKey: 'sr-test', fetch: f, asOf: '2026-11-02T00:00:00Z' }) },
      stopWhen: isStepCount(3),
    });

    expect(calls).toHaveLength(1);
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body.as_of).toBe('2026-11-02T00:00:00Z');
    expect(body.query).toBe('q');
    expect(body).not.toHaveProperty('recency');
    expect(body).not.toHaveProperty('search_queries');
  });

  // The same refusal from an API that does not serve as_of names the field,
  // because "request body is not valid JSON" is about JSON this package
  // wrote and reads as a bug here. The status and the code are the API's.
  it('names the dated fields sent when an API refuses the whole body', async () => {
    const malformed = { code: 'malformed_json', error: 'request body is not valid JSON for this endpoint' };

    // message is a non-enumerable property of Error, so toMatchObject skips
    // it; it has to be read off the thrown error itself.
    const thrownBy = async (cfg: Parameters<typeof superSearch>[0], refusal: object = malformed) => {
      const t = superSearch({ apiKey: 'sr-test', fetch: fakeFetch(400, refusal).f, ...cfg });
      try {
        await t.execute!({ query: 'q' }, opts);
      } catch (e) {
        return e as JevlinError;
      }
      throw new Error('the refusal did not throw');
    };

    const dated = await thrownBy({ asOf: '2026-11-02T00:00:00Z' });
    expect(dated).toBeInstanceOf(JevlinError);
    expect(dated.status).toBe(400);
    expect(dated.code).toBe('malformed_json');
    expect(dated.message).toContain('request body is not valid JSON for this endpoint');
    expect(dated.message).toContain('(sent with asOf; this API may not support it: check baseUrl)');
    const all = await thrownBy({ asOf: '2026-11-02T00:00:00Z', undated: 'drop', use: 'evaluation' });
    expect(all.message).toContain('(sent with asOf, undated, use; this API may not support all of them: check baseUrl)');
    // Any other refusal says what is wrong itself.
    const range = await thrownBy({ asOf: '2026-11-02T00:00:00Z' }, { code: 'as_of_out_of_range', error: 'too old' });
    expect(range.message).toBe('Jevlin search failed (400 as_of_out_of_range): too old');

    // The same 400 on a live search keeps the API's own words alone: asOf is
    // then not the reason, and naming it would be a guess.
    const live = await thrownBy({});
    expect(live.status).toBe(400);
    expect(live.code).toBe('malformed_json');
    expect(live.message).toBe('Jevlin search failed (400 malformed_json): request body is not valid JSON for this endpoint');
  });
});
