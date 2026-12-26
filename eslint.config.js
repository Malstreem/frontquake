import eslint from '@eslint/js';
import perfectionist from 'eslint-plugin-perfectionist';
import tseslint from 'typescript-eslint';

/**
 * Package boundaries, see docs/architecture/ARCHITECTURE.md section 5.
 * tests/architecture proves that each of them fires.
 */
const allowImports = (allowed, message) => ({
  'no-restricted-imports': [
    'error',
    {
      patterns: [
        { regex: `^(?!${allowed})`, message },
        { regex: '^\\..*/(src|dist)/', message: 'Import other packages by name.' },
      ],
    },
  ],
});

export default tseslint.config(
  { ignores: ['**/dist/', '**/.build/', '**/test-results/', 'docs/'] },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    plugins: { perfectionist },
    rules: {
      // Longest name first. `pnpm lint --fix` sorts them.
      'perfectionist/sort-named-imports': [
        'error',
        {
          type: 'line-length',
          order: 'desc',
          fallbackSort: { type: 'alphabetical', order: 'asc' },
        },
      ],
    },
  },
  {
    files: ['packages/*/src/**'],
    rules: {
      'no-restricted-properties': [
        'error',
        ...[
          ['Math', 'random'],
          ['crypto', 'randomUUID'],
          ['crypto', 'getRandomValues'],
        ].map(([object, property]) => ({
          object,
          property,
          message: 'Only the seed may introduce randomness. Use createRng in core.',
        })),
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ImportExpression, TSImportType',
          message: 'Use a static import, so that package boundaries can be checked.',
        },
      ],
    },
  },
  {
    files: ['packages/core/src/**'],
    rules: {
      ...allowImports('\\.', 'Core has no dependencies.'),
      'no-restricted-globals': ['error', { name: 'Date', message: 'Use virtual time.' }],
    },
  },
  {
    files: ['packages/core/src/protocol.ts'],
    rules: allowImports('$', 'The protocol is bundled into every page, so it imports nothing.'),
  },
  {
    files: ['packages/core/src/engine/**'],
    ignores: ['**/context.ts', '**/plan.ts'],
    rules: allowImports(
      '\\.\\./(?!run\\.js)|\\./(context|require)\\.js$',
      'Each part of the engine looks after one thing. Only run.ts knows them all.',
    ),
  },
  {
    files: ['packages/browser/src/**'],
    rules: allowImports(
      '\\.|@frontquake/core/protocol$',
      'The browser runtime only carries out commands. It may use @frontquake/core/protocol, nothing else.',
    ),
  },
  {
    files: ['packages/playwright/src/**'],
    rules: allowImports(
      '\\.|node:|@playwright/test$|@frontquake/core(/host|/protocol)?$',
      'The Playwright package may use core and Playwright. It loads the browser runtime as a script.',
    ),
  },
  {
    files: ['examples/**'],
    rules: allowImports('(?!@frontquake)', 'Examples show that apps need not know the framework.'),
  },
);
