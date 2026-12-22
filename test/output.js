import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { SourceMap } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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

  // The link to the source map has to resolve to the file that was written
  for (const [ext, entry] of [['.js', 'app'], ['.mjs', 'app'], ['.cjs', 'app'], ['.js', 'my app#1']]) {
    for (const sourcemap of [false, true]) {
      const { outdir } = await build(
        `map${ext}${entry.length}${sourcemap}`,
        { shouldWriteOutputSourceMap: true },
        {
          entryPoints: { [entry]: path.join(root, 'app.js') },
          outExtension: { '.js': ext },
          sourcemap,
        },
      );
      const code = await read(outdir, entry + ext);
      const links = [...code.matchAll(/sourceMappingURL=(.*)/g)].map((match) => match[1]);
      assert.equal(links.length, 1);
      const mapUrl = new URL(links[0], pathToFileURL(path.join(outdir, entry + ext)));
      const map = JSON.parse(await fs.readFile(mapUrl, 'utf8'));
      assert.equal(fileURLToPath(mapUrl), path.join(outdir, `${entry}${ext}.map`));

      // It's the obfuscator's map, and it maps the code to the bundle it was made from
      const position = new SourceMap(map).findEntry(0, code.indexOf('console'));
      const line = map.sourcesContent[0].split('\n')[position.originalLine];
      assert.ok(line.slice(position.originalColumn).startsWith('console.log'));
    }
  }

  // A base URL is kept
  const based = await build('base-url', {
    shouldWriteOutputSourceMap: true,
    sourceMapBaseUrl: 'https://example.com/maps/',
  });
  assert.match(
    await read(based.outdir, 'app.js'),
    /sourceMappingURL=https:\/\/example\.com\/maps\/app\.js\.map$/,
  );

  // write: false keeps files off disk, but exposes the obfuscated output
  const { outdir, result } = await build('no-write', {}, { write: false });
  await assert.rejects(fs.access(outdir));
  const output = result.outputFiles.find((file) => file.path.endsWith('app.js'));
  assert.doesNotMatch(output.text, /readableName/);

  console.log('Output obfuscation tests passed');
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
