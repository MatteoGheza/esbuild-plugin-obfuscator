import { jest } from '@jest/globals';
import esbuild from 'esbuild';
import { ObfuscatorPlugin } from '../esbuild-plugin-obfuscator.js';
import { build, createProject, execute, getOutput } from './helpers.js';

let project;
beforeAll(async () => {
  project = await createProject({
    'simple.js': 'function log(readableName) {\n  report(readableName);\n}\nlog(1);\n',
    'require.js': 'report(require("./required.js").value);',
    'required.js': 'exports.value = "required";',
    'dynamic.js': 'import("./dynamic-dep.js").then(({ value }) => done(value));',
    'dynamic-dep.js': 'export const value = "imported";',
    'external.js': 'report(require("external-package"));',
    'invalid.js': 'const = 1;',
  });
});
afterAll(() => project.remove());
afterEach(() => jest.restoreAllMocks());

const bundle = async (file, pluginOptions, buildOptions = {}) => getOutput(
  await build(
    { filter: ['**/*.js'], stringArrayThreshold: 1, ...pluginOptions },
    {
      entryPoints: [project.resolve(file)],
      // Filters need a file name in output mode
      ...(!buildOptions.outfile && { outdir: project.resolve('out') }),
      write: false,
      ...buildOptions,
    },
  ),
  '',
);

describe('ignoreRequireImports', () => {
  test('lets esbuild bundle required files by default', async () => {
    const code = await bundle('require.js');
    expect(execute(code)).toEqual(['required']);
  });

  test('lets esbuild bundle dynamically imported files by default', async () => {
    const code = await bundle('dynamic.js');
    const value = await new Promise((done) => { execute(code, { done }); });
    expect(value).toBe('imported');
  });

  test.each([
    ['source', {}],
    ['output', { shouldObfuscateOutput: true }],
  ])('keeps external require paths readable in %s mode', async (_, options) => {
    const buildOptions = { platform: 'node', external: ['external-package'] };
    const kept = await bundle('external.js', options, buildOptions);
    expect(kept).toMatch(/require\(["']external-package["']\)/);
    expect(execute(kept, { require: (name) => name })).toEqual(['external-package']);

    const hidden = await bundle('external.js', { ...options, ignoreRequireImports: false }, buildOptions);
    expect(hidden).not.toMatch(/require\(["']external-package["']\)/);
  });

  test("is overridden by the obfuscator's own option", async () => {
    const buildOptions = { platform: 'node', external: ['external-package'] };
    expect(await bundle('external.js', { ignoreRequireImports: false, ignoreImports: true }, buildOptions))
      .toMatch(/require\(["']external-package["']\)/);
    expect(await bundle('external.js', { ignoreImports: false }, buildOptions))
      .not.toMatch(/require\(["']external-package["']\)/);
  });
});

describe('debug', () => {
  test.each([
    ['source', {}],
    ['output', { shouldObfuscateOutput: true }],
  ])('logs the processed files in %s mode', async (_, options) => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const buildOptions = { outdir: project.resolve('out') };

    await bundle('simple.js', options, buildOptions);
    expect(log).not.toHaveBeenCalled();

    const code = await bundle('simple.js', { ...options, debug: true }, buildOptions);
    expect(execute(code)).toEqual([1]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/^\[obfuscator\] processed: .*simple\.js \(\d+b => \d+b\)$/);
  });

  test('logs the file name in output mode with outfile', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    await bundle(
      'simple.js',
      { shouldObfuscateOutput: true, debug: true },
      { outfile: project.resolve('out', 'bundle.js') },
    );
    expect(log.mock.calls[0][0]).toMatch(/^\[obfuscator\] processed: bundle\.js \(/);
  });
});

test.each([
  ['source', {}],
  ['output', { shouldObfuscateOutput: true }],
])('passes other options to the obfuscator in %s mode', async (_, options) => {
  const seeded = { ...options, seed: 42, stringArray: false, identifierNamesGenerator: 'mangled' };
  const code = await bundle('simple.js', seeded);
  expect(code).not.toMatch(/readableName|_0x/);
  expect(await bundle('simple.js', seeded)).toBe(code);
});

test.each([
  ['source', {}],
  ['output', { shouldObfuscateOutput: true }],
])('reports syntax errors in %s mode', async (_, options) => {
  await expect(bundle('invalid.js', options)).rejects.toMatchObject({
    errors: [expect.objectContaining({ text: expect.any(String) })],
  });
});

test.each([
  ['source', {}],
  ['output', { shouldObfuscateOutput: true }],
])('obfuscates every rebuild in %s mode', async (_, options) => {
  await project.write('changing.js', 'function log(readableName) { report(readableName); } log(1);');
  const context = await esbuild.context({
    entryPoints: [project.resolve('changing.js')],
    outfile: project.resolve('out', 'changing.js'),
    bundle: true,
    logLevel: 'silent',
    plugins: [ObfuscatorPlugin({ filter: ['**/*.js'], ...options })],
  });
  try {
    for (const value of [1, 2]) {
      await project.write('changing.js', `function log(readableName) { report(readableName); } log(${value});`);
      await context.rebuild();
      const code = await project.read('out', 'changing.js');
      expect(execute(code)).toEqual([value]);
      expect(code).not.toContain('readableName');
    }
  } finally {
    await context.dispose();
  }
});
