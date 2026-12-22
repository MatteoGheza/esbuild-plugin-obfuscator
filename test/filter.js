import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import esbuild from 'esbuild';
import { ObfuscatorPlugin } from '../esbuild-plugin-obfuscator.js';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'obfuscator-test-'));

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

async function getObfuscated(filter) {
  const result = await esbuild.build({
    stdin: {
      contents: Object.values(files).map((file) => `import './${file}';`).join('\n'),
      resolveDir: root,
    },
    bundle: true,
    write: false,
    logLevel: 'silent',
    plugins: [ObfuscatorPlugin({ filter })],
  });
  return all.filter((name) => !result.outputFiles[0].text.includes(`${name}Param`));
}

try {
  for (const [name, file] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(
      path.join(root, file),
      `globalThis.run(function (${name}Param) { return ${name}Param; });`,
    );
  }

  const own = ['main', 'util', 'nested', 'excluded', 'excludedTs'];
  const cases = [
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
    // Exclusions only: everything else is obfuscated, but not dot directories in node_modules
    [['!**/node_modules/**'], own],
    [['!**/util.js'], all.filter((name) => name !== 'util')],
    // Extglobs aren't exclusions
    [['**/src/!(util).js'], ['main', 'depTs']],
    // A single string
    ['**/util.js', ['util']],
    ['!**/node_modules/**', own],
  ];
  for (const [filter, expected] of cases) {
    assert.deepEqual(await getObfuscated(filter), expected, `filter: ${JSON.stringify(filter)}`);
  }

  // Exclusions work on output files too, and never select CSS or source maps
  const js = 'globalThis.run(function (readableName) { return readableName; });';
  await fs.writeFile(path.join(root, 'app.js'), js);
  await fs.writeFile(path.join(root, 'vendor.js'), js);
  await fs.writeFile(path.join(root, 'style.css'), 'body { color: red; }');
  for (const filter of [['**/*.js', '!**/vendor.js'], ['!**/vendor.js']]) {
    const { outputFiles } = await esbuild.build({
      entryPoints: ['app.js', 'vendor.js', 'style.css'].map((file) => path.join(root, file)),
      outdir: path.join(root, 'out'),
      sourcemap: true,
      write: false,
      logLevel: 'silent',
      plugins: [ObfuscatorPlugin({ shouldObfuscateOutput: true, filter })],
    });
    const text = (file) => outputFiles.find((output) => output.path.endsWith(file)).text;
    assert.doesNotMatch(text('app.js'), /readableName/);
    assert.match(text('vendor.js'), /readableName/);
    assert.match(text('style.css'), /color: red/);
    JSON.parse(text('app.js.map'));
  }

  console.log('Filter tests passed');
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
