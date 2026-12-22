import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { SourceMap } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import esbuild from 'esbuild';
import { ObfuscatorPlugin } from '../esbuild-plugin-obfuscator.js';

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'obfuscator-test-')));

// Global names aren't obfuscated, so the markers can be found in both the source and the bundle
const typescript = `import { helper } from './helper.js';
interface Unused {
  a: string;
}

const version: string = process.env.VERSION as string;
DEV: { alert('dev'); }
function first(value: string): void {
  markerA(value);
}

first(version);   markerB(helper(1));
`;
const javascript = `// A comment
export function helper(value) {

  markerC(process.env.NODE_ENV);
  return value;
}

    markerD();
`;
const sources = { 'main.ts': typescript, 'helper.js': javascript };

const getPosition = (text, index) => {
  const lines = text.slice(0, index).split('\n');
  return [lines.length - 1, lines.at(-1).length];
};

async function build(entry, buildOptions = {}, pluginOptions = {}) {
  const { outputFiles } = await esbuild.build({
    entryPoints: [path.join(root, entry)],
    outfile: path.join(root, 'out', 'bundle.js'),
    bundle: true,
    write: false,
    sourcemap: true,
    logLevel: 'silent',
    plugins: [ObfuscatorPlugin({
      filter: ['**/*.{js,ts}'],
      shouldGenerateSourceMap: true,
      ...pluginOptions,
    })],
    ...buildOptions,
  });
  const find = (ext) => outputFiles.find((file) => file.path.endsWith(ext))?.text;
  return { code: find('.js'), map: JSON.parse(find('.map')) };
}

// Checks that every marker in the bundle maps to its exact position in the original file
function checkMarkers({ code, map }, markers) {
  const sourceMap = new SourceMap(map);
  for (const [marker, file] of Object.entries(markers)) {
    const generated = getPosition(code, code.indexOf(marker));
    assert.ok(code.includes(marker), `${marker} is in the bundle`);
    const entry = sourceMap.findEntry(...generated);
    assert.equal(path.resolve(root, 'out', entry.originalSource ?? ''), path.join(root, file), marker);
    assert.deepEqual(
      [entry.originalLine, entry.originalColumn],
      getPosition(sources[file], sources[file].indexOf(marker)),
      marker,
    );
  }
  // The original code is embedded, not the obfuscated one
  map.sources.forEach((source, i) => {
    assert.equal(map.sourcesContent[i], sources[path.basename(source)], source);
  });
}

try {
  for (const [file, source] of Object.entries(sources)) {
    await fs.writeFile(path.join(root, file), source);
  }

  const mainMarkers = { markerA: 'main.ts', markerB: 'main.ts' };
  const helperMarkers = { markerC: 'helper.js', markerD: 'helper.js' };
  const allMarkers = { ...mainMarkers, ...helperMarkers };
  const substitutions = { define: { 'process.env.VERSION': '"1.2.3"' }, dropLabels: ['DEV'] };

  // TypeScript and JavaScript, with and without define changing the code before obfuscation
  checkMarkers(await build('main.ts'), allMarkers);
  checkMarkers(await build('main.ts', substitutions), allMarkers);
  checkMarkers(await build('main.ts', { ...substitutions, minify: true }), allMarkers);
  checkMarkers(await build('helper.js'), helperMarkers);
  checkMarkers(await build('helper.js', { platform: 'node' }), helperMarkers);

  // Only some of the files are obfuscated
  checkMarkers(await build('main.ts', {}, { filter: ['**/*.ts'] }), allMarkers);
  checkMarkers(await build('main.ts', {}, { filter: ['**/helper.js'] }), allMarkers);

  // Heavier obfuscation moves the code around more
  checkMarkers(
    await build('main.ts', substitutions, { stringArrayThreshold: 1, compact: false, selfDefending: false }),
    allMarkers,
  );

  // The bundle only points to esbuild's own map
  const { code } = await build('main.ts');
  assert.deepEqual(code.match(/sourceMappingURL=.*/g), ['sourceMappingURL=bundle.js.map']);

  // The option is harmless without esbuild's sourcemap, and the bundle still runs
  const { outputFiles } = await esbuild.build({
    entryPoints: [path.join(root, 'main.ts')],
    bundle: true,
    write: false,
    logLevel: 'silent',
    ...substitutions,
    plugins: [ObfuscatorPlugin({ filter: ['**/*.{js,ts}'], shouldGenerateSourceMap: true })],
  });
  assert.equal(outputFiles.length, 1);
  const calls = [];
  const markers = ['markerA', 'markerB', 'markerC', 'markerD'];
  new Function(...markers, outputFiles[0].text)(
    ...markers.map((marker) => (...args) => calls.push([marker, ...args])),
  );
  assert.deepEqual(calls, [['markerD'], ['markerA', '1.2.3'], ['markerC', 'development'], ['markerB', 1]]);

  console.log('Source map tests passed');
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
