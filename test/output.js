import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import esbuild from 'esbuild';
import { ObfuscatorPlugin } from '../esbuild-plugin-obfuscator.js';

const JS = 'function log(readableName) { console.log(readableName); }\nlog(1);\n';
const CSS = 'body { color: red; }\n';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'obfuscator-test-'));

// Builds a JS and a CSS entry into a directory that doesn't exist yet
async function build(name, pluginOptions = {}, buildOptions = {}) {
  const outdir = path.join(root, name, 'nested');
  const result = await esbuild.build({
    entryPoints: [path.join(root, 'app.js'), path.join(root, 'style.css')],
    outdir,
    logLevel: 'silent',
    plugins: [ObfuscatorPlugin({ shouldObfuscateOutput: true, ...pluginOptions })],
    ...buildOptions,
  });
  return { outdir, result };
}

const read = (dir, file) => fs.readFile(path.join(dir, file), 'utf8');

try {
  await fs.writeFile(path.join(root, 'app.js'), JS);
  await fs.writeFile(path.join(root, 'style.css'), CSS);

  // No filter (or an empty one): JavaScript is obfuscated, everything else is left alone
  for (const [name, options] of [['default', {}], ['empty', { filter: [] }]]) {
    const { outdir } = await build(name, options, { sourcemap: true });
    assert.doesNotMatch(await read(outdir, 'app.js'), /readableName/);
    assert.match(await read(outdir, 'style.css'), /color: red/);
    JSON.parse(await read(outdir, 'app.js.map'));
  }

  for (const ext of ['.mjs', '.cjs']) {
    const { outdir } = await build(`ext${ext}`, {}, { outExtension: { '.js': ext } });
    assert.doesNotMatch(await read(outdir, `app${ext}`), /readableName/);
  }

  // An explicit filter is honored
  const filtered = await build('filtered', { filter: ['**/other.js'] });
  assert.match(await read(filtered.outdir, 'app.js'), /readableName/);

  // write: false keeps files off disk, but exposes the obfuscated output
  const { outdir, result } = await build('no-write', {}, { write: false });
  await assert.rejects(fs.access(outdir));
  const output = result.outputFiles.find((file) => file.path.endsWith('app.js'));
  assert.doesNotMatch(output.text, /readableName/);

  console.log('Output obfuscation tests passed');
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
