import { tool, type Tool } from 'ai';
import { z } from 'zod';

/** The router's fan-out width. `fast` asks a few fast indexes, `balanced` the core set. */
export type JevlinTier = 'fast' | 'balanced' | 'max';
export type JevlinRecency = 'day' | 'week' | 'month' | 'year';
/** What a dated search does with a page no engine dated: `keep` it, the default, or `drop` it. */
export type JevlinUndated = 'keep' | 'drop';
/** What a dated search's pages are for. */
export type JevlinUse = 'training' | 'evaluation' | 'serving';

export interface SuperSearchConfig {
  /** An `sr-` key. Defaults to the `JEVLIN_API_KEY` environment variable. */
  apiKey?: string;
  /** Defaults to `https://api.jevlin.ai`. */
  baseUrl?: string;
  /** The tier a search uses when the model does not name one. Unset, the key's own default applies. */
  tier?: JevlinTier;
  /** Results in the merged list, 1 to 25. Defaults to 8. */
  maxResults?: number;
  /** Characters of text per page, 200 to 4000. Unset, the router's default applies. */
  pageChars?: number;
  /** Let the model choose `tier` per search. Off by default: the tier is a cost decision. */
  modelMayChooseTier?: boolean;
  /** Request timeout in milliseconds. Defaults to 30,000. */
  timeoutMs?: number;
  /** A `fetch` to use in place of the global one. */
  fetch?: typeof globalThis.fetch;
  /**
   * A cutoff for a dated search: the web as it was saved at or before this instant. An RFC 3339
   * time with an explicit zone, such as 2026-11-02T00:00:00Z. At least a minute in the past and
   * at most 365 days back, less a minute. Sent as the API's as_of. Unset, the search is live.
   */
  asOf?: string;
  /** With `asOf` only: `drop` leaves out the pages no engine dated. Unset, they are kept. */
  undated?: JevlinUndated;
  /** With `asOf` only: what the pages are for. Unset, your account's default applies. */
  use?: JevlinUse;
}

/** How sure a dated search is that a page predates the cutoff. Present only on a dated search. */
export type JevlinDateEvidence = 'published_before' | 'same_day' | 'undated';

export interface SuperSearchResult {
  url: string;
  title: string;
  published?: string;
  /** What the engines returned for the page, joined and trimmed. */
  excerpt: string;
  /** The engines that listed this page. Agreement between engines is evidence. */
  foundBy: string[];
  /** How many independent indexes (or query forms) listed it. */
  votes: number;
  /**
   * On a dated search only: `published_before` (published a day before the cutoff's UTC day),
   * `same_day` (published on the cutoff's UTC day, which may be after the cutoff time) or
   * `undated` (no engine gave it a date). `published`, when present, is the earliest date any
   * engine gave.
   *
   * With a cutoff at midnight (`00:00:00Z`), every `same_day` page is dated on or after it; use
   * the last second of the day before to keep the value meaningful.
   */
  dateEvidence?: JevlinDateEvidence;
}

export interface SuperSearchOutput {
  query: string;
  results: SuperSearchResult[];
  /** Each engine asked, with its status: an engine that failed is named here, not hidden. */
  engines: { name: string; status: string; results?: number }[];
  /** The router's id for this search; the trace on platform.jevlin.ai is filed under it. */
  requestId?: string;
  /** `free`, `reduced` or `credit`: the price band this search was served in, when reported. */
  billing?: string;
  costUsd?: number;
}

export class JevlinError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'JevlinError';
    this.status = status;
    this.code = code;
  }
}

const DEFAULT_BASE_URL = 'https://api.jevlin.ai';

const baseShape = {
  query: z
    .string()
    .min(1)
    .max(2000)
    .describe('One focused search query, as you would type it into a search engine.'),
  searchQueries: z
    .array(z.string().min(1).max(2000))
    .max(4)
    .optional()
    .describe(
      'Up to 4 other wordings of the same question. Each runs beside the query and the results are pooled; use when one wording may miss the page.',
    ),
  recency: z
    .enum(['day', 'week', 'month', 'year'])
    .optional()
    .describe('Prefer results from this window. Use for anything time-bound: a release, a price, the news.'),
  domains: z
    .array(z.string().min(1))
    .max(16)
    .optional()
    .describe('Restrict to these bare hostnames, e.g. ["developer.mozilla.org"].'),
};

// What the model may send. The schema offered is narrower on a dated tool
// (no recency, no searchQueries), but the body is built from this, the
// widest form. A model that ignores its schema does not reach the body with
// it: inside generateText or streamText the AI SDK parses each tool call
// against inputSchema and passes the parsed value to execute, and zod's
// object() strips keys it does not know, so a dated tool's search simply
// runs without them. A direct execute() call does forward them, and gets
// the API's own refusal.
type SuperSearchInput = {
  query: string;
  searchQueries?: string[];
  recency?: JevlinRecency;
  domains?: string[];
  tier?: JevlinTier;
};

const tierField = z
  .enum(['fast', 'balanced', 'max'])
  .optional()
  .describe('fast: a few fast indexes. balanced: the core set, for when several independent sources matter.');

// On a dated tool the live wording would be wrong twice: fast serves no dated
// search, and one index's saved copies answer whichever other tier is named.
const datedTierField = tierField.describe('balanced or max. fast cannot serve a dated search and is refused.');

function readEnv(name: string): string | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env?.[name];
}

type RouterMerged = {
  url?: string;
  title?: string;
  published?: string | null;
  excerpt?: string;
  found_by?: { provider?: string }[];
  votes?: number;
  date_evidence?: string;
};

// Exactly the three values the contract names. A later contract's value, or
// anything that is not one of them, leaves the property out rather than let
// the type say something the value does not.
function isDateEvidence(v: unknown): v is JevlinDateEvidence {
  return v === 'published_before' || v === 'same_day' || v === 'undated';
}

type RouterResponse = {
  request_id?: string;
  merged?: RouterMerged[];
  indexes?: { by_provider?: { provider?: string; status?: string; results?: number }[] };
  usage?: { billing?: string; cost_micros?: number };
};

// Written out, not inferred: an inferred type is copied into the published
// index.d.ts as the shape a tool has in the AI SDK this package was built
// with, and that shape does not compile against another major. Naming Tool
// leaves it to the AI SDK the app has installed. execute is always there.
type SuperSearchTool = Tool<SuperSearchInput, SuperSearchOutput> & {
  execute: NonNullable<Tool<SuperSearchInput, SuperSearchOutput>['execute']>;
};

/**
 * Jevlin SuperSearch as an AI SDK tool. One call asks several search engines at once and
 * returns one merged, de-duplicated list in which every result names the engines that found it.
 */
export function superSearch(config: SuperSearchConfig = {}): SuperSearchTool {
  const dated = config.asOf !== undefined;
  // The two inputs the API refuses beside as_of: a snapshot takes no date
  // filter (as_of_with_recency) and a dated search runs the query alone
  // (as_of_conflict). Offering them would be offering the model a failure it
  // cannot fix, so a dated tool simply does not have them.
  const { recency: _recency, searchQueries: _searchQueries, ...datedShape } = baseShape;
  const shape = dated ? datedShape : baseShape;
  // The schema offered narrows with the tool's options; the type the tool
  // declares stays the widest, so what the body builder reads does not
  // change with them (SuperSearchInput). Narrowing the schema is what
  // removes the field: a model's recency on a dated tool is stripped here,
  // before execute sees it, not forwarded and refused.
  const inputSchema = (
    config.modelMayChooseTier ? z.object({ ...shape, tier: dated ? datedTierField : tierField }) : z.object(shape)
  ) as unknown as z.ZodType<SuperSearchInput>;

  // A dated tool has a description of its own: one index's saved copies answer
  // it, so there is no agreement between engines to read, and nothing after
  // the cutoff comes back, so it is the wrong tool for current information.
  // It names the cutoff, which is the "now" that dateEvidence is judged by.
  const description = dated
    ? `Search the web as it was saved at or before ${config.asOf}, with Jevlin SuperSearch. ` +
      'Pages published after its UTC day are not returned, so do not use it for anything later. ' +
      "Each result's dateEvidence says whether the page was published_before the cutoff's UTC day" +
      (config.undated === 'drop'
        ? ' or on the same_day, which may be after the cutoff time.'
        : ', on the same_day, which may be after the cutoff time, or is undated (no known date).')
    : 'Search the web with Jevlin SuperSearch: several search engines are asked at once and their results merged into one list. ' +
      'Each result names the engines that found it (foundBy); a page several engines agree on is more likely the one to read. ' +
      'Use for current information, documentation, errors, releases and anything you are not sure of.';

  return tool({
    description,
    inputSchema,
    execute: async (input, options): Promise<SuperSearchOutput> => {
      const apiKey = config.apiKey ?? readEnv('JEVLIN_API_KEY');
      if (!apiKey) {
        throw new JevlinError(
          401,
          'no_api_key',
          'No Jevlin API key: set JEVLIN_API_KEY or pass apiKey to superSearch(). Get one at https://platform.jevlin.ai.',
        );
      }
      const doFetch = config.fetch ?? globalThis.fetch;
      const base = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
      // A tier the model sends counts only when it was offered one: the tier is a cost decision.
      const tier = (config.modelMayChooseTier ? input.tier : undefined) ?? config.tier;

      const body: Record<string, unknown> = {
        query: input.query,
        view: 'merged',
        // max_results is what each engine is asked for; merged_limit is the merged list's own window.
        max_results: clamp(config.maxResults ?? 8, 1, 25),
        merged_limit: clamp(config.maxResults ?? 8, 1, 25),
      };
      if (tier) body.tier = tier;
      if (input.recency) body.recency = input.recency;
      if (input.domains?.length) body.domain_filter = input.domains.map(bareHost);
      if (input.searchQueries?.length) body.search_queries = input.searchQueries;
      if (config.pageChars) body.page_chars = clamp(config.pageChars, 200, 4000);
      // Sent exactly as the caller gave it, and an empty string is sent: the
      // API answers "" with 400 as_of_invalid, so a cutoff variable that came
      // out empty is an error and not a silent live search. The format, the
      // range and which deployments serve it are the API's to judge — its
      // clock and its configuration, not ours — so nothing is checked here
      // and its refusal is thrown as any other is.
      if (config.asOf !== undefined) body.as_of = config.asOf;
      // The same rule for the two options that go with it: without asOf the
      // API refuses each by name, which says more than leaving it out would.
      if (config.undated !== undefined) body.undated = config.undated;
      if (config.use !== undefined) body.use = config.use;

      const timeout = AbortSignal.timeout(config.timeoutMs ?? 30_000);
      const signal = options?.abortSignal ? AbortSignal.any([options.abortSignal, timeout]) : timeout;

      const res = await doFetch(`${base}/v1/search`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
          'user-agent': 'jevlin-ai-sdk/0.2.0',
        },
        body: JSON.stringify(body),
        signal,
      });

      if (!res.ok) {
        let code = 'http_error';
        let message = `Jevlin search failed with HTTP ${res.status}`;
        try {
          const err = (await res.json()) as { code?: string; error?: string | { message?: string } };
          if (typeof err.code === 'string') code = err.code;
          const text = typeof err.error === 'string' ? err.error : err.error?.message;
          if (text) message = `Jevlin search failed (${res.status} ${code}): ${text}`;
        } catch {
          // a non-JSON refusal keeps the generic message
        }
        // An API that does not know one of the dated fields answers the whole body with 400
        // malformed_json, "request body is not valid JSON for this endpoint".
        // This package wrote that JSON and it is valid, so those words read
        // as a bug here; the field the API does not know is the one thing
        // worth naming. The default base URL serves dated search, so this is
        // a custom baseUrl pointing at a deployment that predates it. The
        // status and the code stay exactly as the API sent them.
        // Which field it was the API does not say, so every one sent is named.
        const sent = (['asOf', 'undated', 'use'] as const).filter(k => config[k] !== undefined);
        if (sent.length > 0 && code === 'malformed_json') {
          message += ` (sent with ${sent.join(', ')}; this API may not support ${sent.length > 1 ? 'all of them' : 'it'}: check baseUrl)`;
        }
        throw new JevlinError(res.status, code, message);
      }

      const data = (await res.json()) as RouterResponse;
      const limit = clamp(config.maxResults ?? 8, 1, 25);
      const results: SuperSearchResult[] = (data.merged ?? [])
        .filter((m): m is RouterMerged & { url: string } => typeof m.url === 'string' && m.url !== '')
        .slice(0, limit)
        .map(m => ({
          url: m.url,
          title: m.title ?? '',
          ...(m.published ? { published: m.published } : {}),
          excerpt: m.excerpt ?? '',
          foundBy: unique((m.found_by ?? []).map(f => f.provider).filter((p): p is string => !!p)),
          votes: m.votes ?? 0,
          ...(isDateEvidence(m.date_evidence) ? { dateEvidence: m.date_evidence } : {}),
        }));

      const out: SuperSearchOutput = {
        query: input.query,
        results,
        engines: (Array.isArray(data.indexes?.by_provider) ? data.indexes.by_provider : []).map(i => ({
          name: i.provider ?? 'unknown',
          status: i.status ?? 'unknown',
          ...(typeof i.results === 'number' ? { results: i.results } : {}),
        })),
      };
      const requestId = data.request_id ?? res.headers.get('x-request-id') ?? undefined;
      if (requestId) out.requestId = requestId;
      if (data.usage?.billing) out.billing = data.usage.billing;
      if (typeof data.usage?.cost_micros === 'number') out.costUsd = data.usage.cost_micros / 1_000_000;
      return out;
    },
  });
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Math.trunc(n)));
}

function unique<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}

/** The router takes bare hostnames; a model often hands over a URL. */
function bareHost(s: string): string {
  return s
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/[/?#].*$/, '')
    .toLowerCase();
}
