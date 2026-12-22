import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import esbuild from 'esbuild';
import { ObfuscatorPlugin } from '../esbuild-plugin-obfuscator.js';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'obfuscator-test-'));

// Bundles the source with transform-time obfuscation, then runs it.
// Returns the bundle and everything it passed to report() and console.log().
async function run(file, source, buildOptions = {}, pluginOptions = {}) {
  const entry = path.join(root, file);
  await fs.writeFile(entry, source);
  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    logLevel: 'silent',
    plugins: [ObfuscatorPlugin({
      filter: ['**/*.{js,ts}'],
      // Always move strings (property names included) out of the code
      stringArrayThreshold: 1,
      stringArrayEncoding: ['base64'],
      ...pluginOptions,
    })],
    ...buildOptions,
  });
  const code = result.outputFiles[0].text;
  const reported = [];
  const report = (...values) => reported.push(...values);
  new Function('report', 'console', 'process', code)(report, { log: report }, { env: {} });
  return { code, reported };
}

try {
  // define, in TypeScript and JavaScript files
  const define = { 'process.env.VERSION': '"1.2.3"', DEBUG_FLAG: 'false' };
  for (const [file, type] of [['define.ts', ': string'], ['define.js', '']]) {
    const source = `const v${type} = process.env.VERSION; report(v, DEBUG_FLAG);`;
    assert.deepEqual((await run(file, source, { define })).reported, ['1.2.3', false]);
  }

  // A local variable that shares its name with a define is not replaced
  const shadowed = '(function (DEBUG_FLAG) { report(DEBUG_FLAG); })("local");';
  assert.deepEqual((await run('shadowed.js', shadowed, { define })).reported, ['local']);

  // esbuild's default NODE_ENV
  const nodeEnv = 'report(process.env.NODE_ENV);';
  assert.deepEqual((await run('env.js', nodeEnv)).reported, ['development']);
  assert.deepEqual((await run('env.js', nodeEnv, { minify: true })).reported, ['production']);
  assert.deepEqual((await run('env.js', nodeEnv, { platform: 'node' })).reported, [undefined]);

  // drop and dropLabels
  const dropped = 'console.log("log"); DEV: { report("dev"); } report("kept");';
  assert.deepEqual((await run('drop.js', dropped)).reported, ['log', 'dev', 'kept']);
  assert.deepEqual(
    (await run('drop.js', dropped, { drop: ['console'], dropLabels: ['DEV'] })).reported,
    ['kept'],
  );

  // The obfuscator's conditional comments still work
  const conditional = [
    '// javascript-obfuscator:disable',
    'function a(visibleName) { report(visibleName); }',
    '// javascript-obfuscator:enable',
    'function b(hiddenName) { report(hiddenName); }',
    'a(process.env.VERSION); b(2);',
  ].join('\n');
  const { code, reported } = await run('conditional.js', conditional, { define });
  assert.deepEqual(reported, ['1.2.3', 2]);
  assert.match(code, /visibleName/);
  assert.doesNotMatch(code, /hiddenName/);

  // debug doesn't break transform-time obfuscation
  assert.deepEqual((await run('debug.js', 'report(1);', {}, { debug: true })).reported, [1]);

  console.log('Define tests passed');
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
