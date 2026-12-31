import ts from 'typescript';
import { expect, expectTypeOf, it } from 'vitest';
import type {
  JevlinDateEvidence,
  JevlinRecency,
  JevlinTier,
  JevlinUndated,
  JevlinUse,
  SuperSearchConfig,
  SuperSearchOutput,
  SuperSearchResult,
} from '../src/index';

// This file is the "nothing else changed" list, held by the type checker
// (tsconfig includes test/, so npm run typecheck reads it) rather than by
// anyone's memory. A rename, a removal or a field made required fails here.

it('the options of a dated search and its result field have the types the API gives them', () => {
  expectTypeOf<SuperSearchConfig['undated']>().toEqualTypeOf<JevlinUndated | undefined>();
  expectTypeOf<SuperSearchConfig['use']>().toEqualTypeOf<JevlinUse | undefined>();
  expectTypeOf<JevlinUndated>().toEqualTypeOf<'keep' | 'drop'>();
  expectTypeOf<JevlinUse>().toEqualTypeOf<'training' | 'evaluation' | 'serving'>();
  expectTypeOf<SuperSearchConfig['asOf']>().toEqualTypeOf<string | undefined>();
  expectTypeOf<JevlinDateEvidence>().toEqualTypeOf<'published_before' | 'same_day' | 'undated'>();
  expectTypeOf<SuperSearchResult['dateEvidence']>().toEqualTypeOf<
    'published_before' | 'same_day' | 'undated' | undefined
  >();
});

it('a result keeps every field it had, and gains only dateEvidence', () => {
  expectTypeOf<SuperSearchResult>().toExtend<{
    url: string;
    title: string;
    published?: string;
    excerpt: string;
    foundBy: string[];
    votes: number;
  }>();
  expectTypeOf<keyof Omit<SuperSearchResult, 'dateEvidence'>>().toEqualTypeOf<
    'url' | 'title' | 'published' | 'excerpt' | 'foundBy' | 'votes'
  >();
});

it('every existing option keeps its name and type', () => {
  expectTypeOf<SuperSearchConfig['apiKey']>().toEqualTypeOf<string | undefined>();
  expectTypeOf<SuperSearchConfig['baseUrl']>().toEqualTypeOf<string | undefined>();
  expectTypeOf<SuperSearchConfig['tier']>().toEqualTypeOf<JevlinTier | undefined>();
  expectTypeOf<SuperSearchConfig['maxResults']>().toEqualTypeOf<number | undefined>();
  expectTypeOf<SuperSearchConfig['pageChars']>().toEqualTypeOf<number | undefined>();
  expectTypeOf<SuperSearchConfig['modelMayChooseTier']>().toEqualTypeOf<boolean | undefined>();
  expectTypeOf<SuperSearchConfig['timeoutMs']>().toEqualTypeOf<number | undefined>();
  expectTypeOf<SuperSearchConfig['fetch']>().toEqualTypeOf<typeof globalThis.fetch | undefined>();
  expectTypeOf<keyof SuperSearchConfig>().toEqualTypeOf<
    'apiKey' | 'baseUrl' | 'tier' | 'maxResults' | 'pageChars' | 'modelMayChooseTier' | 'timeoutMs' | 'fetch' | 'asOf' | 'undated' | 'use'
  >();
  // The recency type is still exported and still these four windows.
  expectTypeOf<JevlinRecency>().toEqualTypeOf<'day' | 'week' | 'month' | 'year'>();
});

it('the output shape is untouched', () => {
  expectTypeOf<keyof SuperSearchOutput>().toEqualTypeOf<
    'query' | 'results' | 'engines' | 'requestId' | 'billing' | 'costUsd'
  >();
});

it('the runtime exports are exactly the two they were', async () => {
  expect(Object.keys(await import('../src/index')).sort()).toEqual(['JevlinError', 'superSearch']);
});

// Emits the declaration file as the build does. An inferred return type is
// written out there as one AI SDK major's tool, with imports from its internal
// packages, and an app on another major then fails to compile.
it("the published types name the AI SDK's Tool and copy nothing out of it", () => {
  let dts = '';
  const program = ts.createProgram(['src/index.ts'], {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    skipLibCheck: true,
    declaration: true,
    emitDeclarationOnly: true,
  });
  program.emit(undefined, (_file, text) => {
    dts += text;
  });
  expect(dts).toContain('export declare function superSearch(config?: SuperSearchConfig): SuperSearchTool;');
  expect(dts).toContain('type SuperSearchTool = Tool<SuperSearchInput, SuperSearchOutput>');
  expect(dts).not.toContain('@ai-sdk/');
}, 30_000);
