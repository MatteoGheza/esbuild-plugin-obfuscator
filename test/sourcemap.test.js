import path from 'node:path';
import {
  build, createProject, execute, getOriginalPosition, getOutput, getPosition,
} from './helpers.js';

// Global names aren't obfuscated, so the markers can be found in both the source and the bundle
const files = {
  'main.ts': `import { helper } from './helper.js';
interface Unused {
  a: string;
}

const version: string = process.env.VERSION as string;
DEV: { alert('dev'); }
function first(value: string): void {
  markerA(value);
}

first(version);   markerB(helper(1));
`,
  'helper.js': `// A comment
export function helper(value) {

  markerC(process.env.NODE_ENV);
  return value;
}

    markerD();
`,
};
const helperMarkers = { markerC: 'helper.js', markerD: 'helper.js' };
const allMarkers = { markerA: 'main.ts', markerB: 'main.ts', ...helperMarkers };
const substitutions = { define: { 'process.env.VERSION': '"1.2.3"' }, dropLabels: ['DEV'] };

let project;
beforeAll(async () => { project = await createProject(files); });
afterAll(() => project.remove());

async function buildWithMap(entry, buildOptions = {}, pluginOptions = {}) {
  const result = await build(
    { filter: ['**/*.{js,ts}'], shouldGenerateSourceMap: true, ...pluginOptions },
    {
      entryPoints: [project.resolve(entry)],
      outfile: project.resolve('out', 'bundle.js'),
      write: false,
      sourcemap: true,
      ...buildOptions,
    },
  );
  return { code: getOutput(result, '.js'), map: JSON.parse(getOutput(result, '.map')) };
}

test.each([
  ['TypeScript and JavaScript', 'main.ts', {}, {}, allMarkers],
  ['code changed by define and dropLabels', 'main.ts', substitutions, {}, allMarkers],
  ['minified code', 'main.ts', { ...substitutions, minify: true }, {}, allMarkers],
  ['a JavaScript entry', 'helper.js', {}, {}, helperMarkers],
  ['a JavaScript entry without substitutions', 'helper.js', { platform: 'node' }, {}, helperMarkers],
  ['only TypeScript obfuscated', 'main.ts', {}, { filter: ['**/*.ts'] }, allMarkers],
  ['only JavaScript obfuscated', 'main.ts', {}, { filter: ['**/helper.js'] }, allMarkers],
  [
    'heavier obfuscation',
    'main.ts',
    substitutions,
    { stringArrayThreshold: 1, controlFlowFlattening: true, compact: false },
    allMarkers,
  ],
])('maps to the exact original position: %s', async (_, entry, buildOptions, pluginOptions, markers) => {
  const { code, map } = await buildWithMap(entry, buildOptions, pluginOptions);

  for (const [marker, file] of Object.entries(markers)) {
    const { source, ...position } = getOriginalPosition(code, map, marker);
    expect(path.resolve(project.root, 'out', source)).toBe(project.resolve(file));
    expect({ marker, ...position }).toEqual({ marker, ...getPosition(files[file], marker) });
  }
  // The original code is embedded, not the obfuscated one
  map.sources.forEach((source, i) => {
    expect(map.sourcesContent[i]).toBe(files[path.basename(source)]);
  });
});

test("the bundle only links to esbuild's map", async () => {
  const { code } = await buildWithMap('main.ts');
  expect(code.match(/sourceMappingURL=.*/g)).toEqual(['sourceMappingURL=bundle.js.map']);
});

test("is harmless without esbuild's sourcemap option", async () => {
  const result = await build(
    { filter: ['**/*.{js,ts}'], shouldGenerateSourceMap: true },
    { entryPoints: [project.resolve('main.ts')], write: false, ...substitutions },
  );
  expect(result.outputFiles).toHaveLength(1);

  const calls = [];
  const markers = Object.fromEntries(Object.keys(allMarkers).map((marker) => (
    [marker, (...args) => { calls.push([marker, ...args]); }]
  )));
  const code = getOutput(result, '');
  expect(code).not.toContain('sourceMappingURL');
  execute(code, markers);
  expect(calls).toEqual([['markerD'], ['markerA', '1.2.3'], ['markerC', 'development'], ['markerB', 1]]);
});
