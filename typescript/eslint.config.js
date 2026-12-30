import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import prettierConfig from 'eslint-config-prettier'

// JavaScript's default comparator orders by UTF-16 code unit, so an astral
// filename (U+10000 and up, stored as a surrogate pair in 0xD800-0xDFFF)
// sorts before every BMP name from U+E000 up, while Python's `sorted` puts
// it after -- issue #370. It is also wrong for numbers and tuples, which it
// compares as strings. Pass an explicit comparator: `compareCodePoints` for
// anything a user sees the order of. Tests are exempt, as they are for the
// flag rule below: a test sorts its own expectation, so it stays
// self-consistent either way.
const SORT_COMPARATOR_SELECTOR = {
  selector: "CallExpression[callee.property.name='sort'][arguments.length=0]",
  message:
    'Pass a comparator to .sort(); the default orders by UTF-16 code unit and diverges from Python on astral characters (#370). Use compareCodePoints for strings.',
}

// `import { z } from 'zod'` names zod's whole namespace as a value, so a
// bundler keeps every member of it, all of zod's locales included: 269 KB of
// the Worker the Cloudflare upload limit counts. `import * as z` keeps only
// what is read.
const ZOD_NAMESPACE_SELECTOR = {
  selector:
    "ImportDeclaration[source.value='zod'][importKind='value'] > ImportSpecifier[imported.name='z'][importKind='value']",
  message: "Import zod as `import * as z from 'zod'`; a named z keeps all of zod in a bundle.",
}

const FLAG_BAG_MESSAGE =
  'Read flags through FlagView (new FlagView(ctx.flags, specOf(name))), not the flag bag directly.'

// Commands read flags only through FlagView, which is constructed with the
// command's spec and throws on a name the spec does not declare. Reaching
// into the bag directly reads a renamed or misspelled flag as false, which
// no test catches. Python's twin is
// `tests/commands/test_no_raw_flag_reads.py`, which walks the whole
// `mirage/commands` tree and bans `flags.get(...)` / `flags[...]` under the
// three names the bag arrives as; these selectors cover the same ground for
// the shapes TypeScript writes it in.
const FLAG_BAG_SELECTORS = [
  {
    // ctx.flags.x, ctx.flags['x'] -- the bag reached through the context
    // every command and CLI handler gets.
    selector:
      "MemberExpression[object.type='MemberExpression'][object.object.name='ctx'][object.property.name='flags']",
    message: FLAG_BAG_MESSAGE,
  },
  {
    // `const flags = ctx.flags`. Aliasing the bag into a local is how
    // every read below the alias escaped the old selector; banning the
    // alias itself is what makes `flags.c` unwritable without naming a
    // second shape. Passing `ctx.flags` to FlagView or to a helper that
    // takes the whole bag stays legal.
    selector:
      "VariableDeclarator[init.type='MemberExpression'][init.object.name='ctx'][init.property.name='flags']",
    message: FLAG_BAG_MESSAGE,
  },
  {
    // bag['x'] / flags[name] / kwargs[name]. Reads only: a wrapper still
    // builds an overridden bag to hand down (crossmount fanout does), which
    // is the same exemption Python's regex makes with its `(?!\s*=[^=])`
    // lookahead.
    selector:
      'MemberExpression[computed=true][object.name=/^(bag|flags|flagKwargs|kwargs)$/]:not(AssignmentExpression > MemberExpression.left)',
    message: FLAG_BAG_MESSAGE,
  },
  {
    // bag.name / bag.show_all / flagKwargs.total -- ANY property, not only
    // an underscored one. A simple dest (`name`, `count`, `total`) is as
    // silent a miss as `show_all` when the spec renames it, so the property
    // name cannot be the gate. What makes this precise instead is the
    // declaration rule below: a raw bag is named `bag`, never `flags`, so
    // an identifier named `bag` is always a bag and `flags` is always a
    // parsed flag struct whose fields are nobody's business here.
    selector:
      'MemberExpression[computed=false][object.name=/^(bag|flagKwargs|kwargs)$/]:not(AssignmentExpression > MemberExpression.left)',
    message: FLAG_BAG_MESSAGE,
  },
  {
    // The residual catch for a bag that is still spelled `flags`: a dest
    // carries an underscore far more often than a struct field does, so
    // this reports the obvious half of a shape the rule below forbids
    // outright.
    selector:
      'MemberExpression[computed=false][object.name="flags"][property.name=/_/]:not(AssignmentExpression > MemberExpression.left)',
    message: FLAG_BAG_MESSAGE,
  },
  {
    // `function f(flags: Record<string, FlagValue>)`. The name is what
    // makes the read rules above precise: `flags.lines` on a `WcFlags`
    // struct and `flags.lines` on the bag are the same three tokens, so no
    // selector can tell them apart. Naming the bag `bag` can, and this is
    // what keeps that convention from eroding -- without it a new
    // `flags`-named bag parameter would read simple dests unreported.
    selector:
      'Identifier[name="flags"][typeAnnotation.typeAnnotation.typeName.name=/^(Record|Readonly)$/]',
    message:
      'Name a raw flag bag `bag`, not `flags`: `flags` is a parsed flag struct, and the two read identically.',
  },
]

// The spec layer builds the flag mapping, so it reads and writes it
// directly, and the @command wrapper answers --help/--version off the bag
// before the command it wraps ever sees it. One entry per member of
// Python's `EXEMPT` set in tests/commands/test_no_raw_flag_reads.py.
const FLAG_BAG_EXEMPT = [
  'packages/*/src/commands/spec/parser.ts',
  'packages/*/src/commands/spec/scan.ts',
  'packages/*/src/commands/spec/shell.ts',
  'packages/*/src/commands/spec/flag_view.ts',
  'packages/*/src/commands/cli/walk.ts',
  'packages/*/src/commands/registry.ts',
]

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/dist-node/**',
      '**/node_modules/**',
      '**/*.d.ts',
      // Narrowed from '**/scripts/**': `packages/*/scripts/*.mjs` are
      // build helpers, but `typescript/scripts/*.ts` generates `spec/`,
      // which pre-commit's Spec drift step and `check_spec_parity.py` both
      // read, so it is production code and is linted (issue #1089 item
      // 20b).
      'packages/*/scripts/**',
      '**/generated/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    // `typescript/scripts/*.ts` is production code: pre-commit runs
    // `gen-specs.ts` and then `git diff --exit-code spec/`, and
    // `check_spec_parity.py` reads what it emits. It was excluded from
    // eslint by a blanket `**/scripts/**` ignore, which is why eight bare
    // `.sort()` calls feeding `spec/**` survived the repo's own #370 rule
    // (issue #1089 item 20b).
    //
    // The type-aware preset is off here, not on: these files have no
    // package tsconfig above them, so the project service finds no program
    // and every file parse-errors instead of linting. The syntactic rules
    // -- the sort gate above all, plus no-unused-vars and no-empty -- are
    // what this directory needed and they need no types. Giving it its own
    // tsconfig and turning the type-aware layer back on is a follow-up:
    // it reports ~120 findings, most of them in `gen-specs.ts`, and
    // `pnpm -r typecheck` excludes the workspace root, so wiring tsc for
    // it also needs a CI step rather than a root script.
    // A build or test config is source too, and this category was ignored by
    // eslint AND outside every tsconfig `include: ['src']`, so it was gated
    // by neither tool -- the same hole `scripts/` was in. Violation count
    // when this landed was zero across all 9 files, so it is a pure ratchet.
    // Type-aware rules stay off for the same reason as `scripts/`'s own
    // entry below: no program covers them.
    ...tseslint.configs.disableTypeChecked,
    files: ['scripts/**/*.ts', '**/*.config.ts', '**/*.config.js', '**/*.setup.ts'],
    languageOptions: { parserOptions: { projectService: false } },
  },
  {
    // QuickJS's Node shim is guest code, embedded as text and evaluated
    // inside the engine, so no program covers it either: the syntactic
    // rules run, against the engine's globals instead of node's. Its value
    // is the function it ends on, which is what evalScript hands back. It
    // is JavaScript, with no readonly fields to spell a getter as, and its
    // require.cache is node's plain object, which a failed load deletes
    // from.
    ...tseslint.configs.disableTypeChecked,
    files: ['python/mirage/runtime/js/quickjs/shim.js'],
    languageOptions: {
      parserOptions: { projectService: false },
      sourceType: 'script',
      globals: Object.fromEntries(
        ['std', 'os', 'console', 'queueMicrotask', 'atob', 'btoa'].map((name) => [
          name,
          'readonly',
        ]),
      ),
    },
    rules: {
      ...tseslint.configs.disableTypeChecked.rules,
      '@typescript-eslint/no-unused-expressions': 'off',
      '@typescript-eslint/class-literal-property-style': 'off',
      '@typescript-eslint/no-dynamic-delete': 'off',
    },
  },
  {
    files: ['packages/*/src/**/*.ts', 'scripts/**/*.ts'],
    ignores: ['packages/*/src/**/*.test.ts'],
    rules: {
      'no-restricted-syntax': ['error', SORT_COMPARATOR_SELECTOR, ZOD_NAMESPACE_SELECTOR],
    },
  },
  {
    files: ['packages/*/src/commands/**/*.ts'],
    ignores: ['packages/*/src/commands/**/*.test.ts', ...FLAG_BAG_EXEMPT],
    rules: {
      'no-restricted-syntax': [
        'error',
        SORT_COMPARATOR_SELECTOR,
        ZOD_NAMESPACE_SELECTOR,
        ...FLAG_BAG_SELECTORS,
      ],
    },
  },
  {
    // CLAUDE.md: code in `core` must work in both the browser and the Node
    // runtimes. The Node half is already gated -- `tsconfig.build.json`
    // sets `types: []`, so a `node:*` import or a bare `process`/`Buffer`
    // fails the build. The browser half was gated by nothing: `document`,
    // `window` and friends come from `lib.dom`, which core needs for
    // `fetch`/`Response`/`Headers`/`CompressionStream`, so they typecheck,
    // test and build clean and only fail at runtime inside a Node consumer
    // of the package. Violation count when this landed was zero, so it is a
    // pure ratchet (issue #1089 item 10).
    files: ['packages/core/src/**/*.ts'],
    rules: {
      'no-restricted-globals': [
        'error',
        ...[
          'document',
          'window',
          'localStorage',
          'sessionStorage',
          'navigator',
          'indexedDB',
          'alert',
          'FileSystemDirectoryHandle',
        ].map((name) => ({
          name,
          message: `${name} is browser-only; core runs in Node too. Put it in @struktoai/mirage-browser.`,
        })),
      ],
    },
  },
  {
    // Bun answers `undici` with a stub of its own that has no dispatchers, so
    // `new Workspace(...)` failed there, and with it an OpenCode plugin.
    files: ['packages/*/src/**/*.ts'],
    ignores: ['packages/{openai-agents,vercel}/src/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'undici', message: "Import 'undici/index.js'; Bun stubs the bare name." },
          ],
        },
      ],
    },
  },
  {
    // The vercel and openai adapters are the agent loops a browser app
    // bundles, so every module they load must run without Node. A
    // `node:crypto` import in file_version.ts typechecked, tested and
    // built clean and only failed inside a browser bundle.
    files: ['packages/{openai-agents,vercel}/src/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['node:*'],
              message: 'The vercel and openai adapters run in browsers; use a Web API.',
            },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        ...['Buffer', 'process'].map((name) => ({
          name,
          message: `${name} is Node-only; the vercel and openai adapters run in browsers.`,
        })),
      ],
    },
  },
  prettierConfig,
)
