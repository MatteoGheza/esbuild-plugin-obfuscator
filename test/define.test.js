import { build, createProject, execute, getOutput } from './helpers.js';

let project;
beforeAll(async () => { project = await createProject(); });
afterAll(() => project.remove());

// Bundles the source with transform-time obfuscation, then runs it.
// Returns the bundle and everything it passed to report() and console.log().
async function run(file, source, buildOptions = {}) {
  await project.write(file, source);
  const result = await build(
    {
      filter: ['**/*.{js,ts}'],
      // Always move strings (property names included) out of the code
      stringArrayThreshold: 1,
      stringArrayEncoding: ['base64'],
    },
    { entryPoints: [project.resolve(file)], write: false, ...buildOptions },
  );
  const code = getOutput(result, '');
  const logs = [];
  const report = (...values) => { logs.push(...values); };
  execute(code, { report, console: { log: report }, process: { env: {} } });
  return { code, reported: logs };
}

const define = { 'process.env.VERSION': '"1.2.3"', DEBUG_FLAG: 'false' };

test.each([
  ['define.ts', 'const v: string = process.env.VERSION; report(v, DEBUG_FLAG);'],
  ['define.js', 'const v = process.env.VERSION; report(v, DEBUG_FLAG);'],
])('applies define in %s', async (file, source) => {
  expect((await run(file, source, { define })).reported).toEqual(['1.2.3', false]);
});

test("doesn't replace local variables that share their name with a define", async () => {
  const source = '(function (DEBUG_FLAG) { report(DEBUG_FLAG); })("local");';
  expect((await run('shadowed.js', source, { define })).reported).toEqual(['local']);
});

test('keeps non-ASCII text', async () => {
  const source = 'report("é ✓ 😀", process.env.VERSION);';
  expect((await run('unicode.js', source, { define })).reported).toEqual(['é ✓ 😀', '1.2.3']);
});

test.each([
  ['development', {}],
  ['production', { minify: true }],
  ['production', { minifyWhitespace: true, minifyIdentifiers: true, minifySyntax: true }],
  ['development', { minify: true, minifySyntax: false }],
  ['development', { platform: 'browser' }],
  ['custom', { define: { 'process.env.NODE_ENV': '"custom"' } }],
  [undefined, { platform: 'node' }],
  [undefined, { define: { process: '{"env":{}}' } }],
])('NODE_ENV is %s with %j', async (expected, buildOptions) => {
  const source = 'report(process.env.NODE_ENV);';
  expect((await run('env.js', source, buildOptions)).reported).toEqual([expected]);
});

describe('drop and dropLabels', () => {
  const source = 'console.log("log"); DEV: { report("dev"); } report("kept");';

  test.each([
    [{}, ['log', 'dev', 'kept']],
    [{ drop: ['console'] }, ['dev', 'kept']],
    [{ dropLabels: ['DEV'] }, ['log', 'kept']],
    [{ drop: ['console'], dropLabels: ['DEV'] }, ['kept']],
  ])('%j', async (buildOptions, expected) => {
    expect((await run('drop.js', source, buildOptions)).reported).toEqual(expected);
  });
});

test("keeps the obfuscator's conditional comments working", async () => {
  const source = [
    '// javascript-obfuscator:disable',
    'function a(visibleName) { report(visibleName); }',
    '// javascript-obfuscator:enable',
    'function b(hiddenName) { report(hiddenName); }',
    'a(process.env.VERSION); b(2);',
  ].join('\n');
  const { code, reported } = await run('conditional.js', source, { define });
  expect(reported).toEqual(['1.2.3', 2]);
  expect(code).toContain('visibleName');
  expect(code).not.toContain('hiddenName');
});
