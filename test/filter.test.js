import { build, createProject, getOutput } from './helpers.js';

// Every file has a parameter named after it, which only survives if it isn't obfuscated
const files = {
  main: 'src/main.ts',
  util: 'src/util.js',
  nested: 'src/lib/nested.ts',
  excluded: 'src/exclude/excluded.js',
  excludedTs: 'src/exclude/excluded.ts',
  dep: 'node_modules/dep/index.js',
  depTs: 'node_modules/dep/src/index.ts',
  pnpm: 'node_modules/.pnpm/dep/index.js',
};
const all = Object.keys(files);
const own = ['main', 'util', 'nested', 'excluded', 'excludedTs'];

const js = 'globalThis.run(function (readableName) { return readableName; });';

let project;
beforeAll(async () => {
  project = await createProject({
    'app.js': js,
    'vendor.js': js,
    'style.css': 'body { color: red; }',
    ...Object.fromEntries(Object.entries(files).map(([name, file]) => [
      file,
      `globalThis.run(function (${name}Param) { return ${name}Param; });`,
    ])),
  });
});
afterAll(() => project.remove());

describe('source files', () => {
  test.each([
    // No filter: nothing is obfuscated
    [[], []],
    // Inclusions only
    [['**/util.js'], ['util']],
    [['**/src/*.ts'], ['main', 'depTs']],
    [['**/util.js', '**/nested.ts'], ['util', 'nested']],
    // Patterns written for the compiled path of TypeScript files keep working
    [['**/main.ts.js'], ['main']],
    [['**/src/*.js'], ['main', 'util', 'depTs']],
    // Inclusions and exclusions, in any order
    [['**/*.{js,ts}', '!**/exclude/**', '!**/node_modules/**'], ['main', 'util', 'nested']],
    [['!**/node_modules/**', '!**/exclude/**', '**/*.{js,ts}'], ['main', 'util', 'nested']],
    [['**/src/*.ts', '!**/node_modules/**'], ['main']],
    [['**/*.{js,ts}', '!**/*.ts'], ['util', 'excluded', 'dep']],
    // Exclusions only: everything else is obfuscated
    [['!**/node_modules/**'], own],
    [['!**/util.js'], all.filter((name) => name !== 'util')],
    // Extglobs aren't exclusions
    [['**/src/!(util).js'], ['main', 'depTs']],
    // A single string
    ['**/util.js', ['util']],
    ['!**/node_modules/**', own],
  ])('%j obfuscates %j', async (filter, expected) => {
    const result = await build({ filter }, {
      stdin: {
        contents: Object.values(files).map((file) => `import './${file}';`).join('\n'),
        resolveDir: project.root,
      },
      write: false,
    });
    const code = getOutput(result, '');
    expect(all.filter((name) => !code.includes(`${name}Param`))).toEqual(expected);
  });
});

describe('output files', () => {
  test.each([
    [['**/*.js', '!**/vendor.js']],
    [['!**/vendor.js']],
  ])('%j excludes a file, and never selects CSS or source maps', async (filter) => {
    const result = await build({ shouldObfuscateOutput: true, filter }, {
      entryPoints: ['app.js', 'vendor.js', 'style.css'].map((file) => project.resolve(file)),
      outdir: project.resolve('out'),
      sourcemap: true,
      write: false,
    });
    expect(getOutput(result, 'app.js')).not.toContain('readableName');
    expect(getOutput(result, 'vendor.js')).toContain('readableName');
    expect(getOutput(result, 'style.css')).toContain('color: red');
    expect(() => JSON.parse(getOutput(result, 'app.js.map'))).not.toThrow();
  });
});
