import { promises as fs } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build, createProject, getOriginalPosition } from './helpers.js';

let project;
beforeAll(async () => {
  project = await createProject({
    'app.js': 'function log(readableName) { console.log(readableName); }\nlog(1);\n',
    'style.css': 'body { color: red; }\n',
  });
});
afterAll(() => project.remove());

// Builds a JS and a CSS entry into a directory that doesn't exist yet
let builds = 0;
async function buildOutput(pluginOptions = {}, buildOptions = {}) {
  const outdir = `out${++builds}/nested`;
  const result = await build(
    { shouldObfuscateOutput: true, ...pluginOptions },
    {
      entryPoints: [project.resolve('app.js'), project.resolve('style.css')],
      outdir: project.resolve(outdir),
      ...buildOptions,
    },
  );
  return { outdir, result };
}

test.each([
  ['no filter', {}],
  ['an empty filter', { filter: [] }],
])('only obfuscates JavaScript with %s', async (_, options) => {
  const { outdir } = await buildOutput(options, { sourcemap: true });
  expect(await project.read(outdir, 'app.js')).not.toContain('readableName');
  expect(await project.read(outdir, 'style.css')).toContain('color: red');
  // esbuild's own map is written unchanged
  expect(JSON.parse(await project.read(outdir, 'app.js.map')).sources).toEqual(['../../app.js']);
});

test.each(['.mjs', '.cjs'])('obfuscates %s files', async (ext) => {
  const { outdir } = await buildOutput({}, { outExtension: { '.js': ext } });
  expect(await project.read(outdir, `app${ext}`)).not.toContain('readableName');
});

test('honors the filter', async () => {
  const { outdir } = await buildOutput({ filter: ['**/other.js'] });
  expect(await project.read(outdir, 'app.js')).toContain('readableName');
});

test('obfuscates every chunk when splitting', async () => {
  await project.write('shared.js', 'export function shared(sharedName) { console.log(sharedName); }');
  await project.write('one.js', 'import { shared } from "./shared.js"; shared(1);');
  await project.write('two.js', 'import { shared } from "./shared.js"; shared(2);');
  const { outdir } = await buildOutput({}, {
    entryPoints: [project.resolve('one.js'), project.resolve('two.js')],
    splitting: true,
    format: 'esm',
  });
  const files = await fs.readdir(project.resolve(outdir));
  expect(files).toHaveLength(3);
  for (const file of files) {
    expect(await project.read(outdir, file)).not.toContain('sharedName');
  }
});

test('write: false keeps files off disk, but exposes the obfuscated output', async () => {
  const { outdir, result } = await buildOutput({}, { write: false });
  expect(await project.exists(outdir)).toBe(false);
  const output = result.outputFiles.find((file) => file.path.endsWith('app.js'));
  expect(output.text).not.toContain('readableName');
  expect(new TextDecoder().decode(output.contents)).toBe(output.text);
});

describe('without outfile or outdir', () => {
  const buildStdout = async (buildOptions) => {
    const result = await build({ shouldObfuscateOutput: true }, { write: false, ...buildOptions });
    expect(result.outputFiles).toHaveLength(1);
    expect(result.outputFiles[0].path).toMatch(/<stdout>$/);
    return result.outputFiles[0].text;
  };
  const js = 'function log(readableName) { console.log(readableName); } log(1);';
  const css = 'body { color: red; }';

  test('obfuscates JavaScript', async () => {
    const app = project.resolve('app.js');
    for (const entryPoints of [[app], { app }, [{ in: app, out: 'app' }]]) {
      expect(await buildStdout({ entryPoints })).not.toContain('readableName');
    }
    expect(await buildStdout({ stdin: { contents: js } })).not.toContain('readableName');
  });

  test('leaves CSS alone', async () => {
    const style = project.resolve('style.css');
    for (const entryPoints of [[style], { style }, [{ in: style, out: 'style' }]]) {
      expect(await buildStdout({ entryPoints })).toContain('color: red');
    }
    expect(await buildStdout({ stdin: { contents: css, loader: 'css' } })).toContain('color: red');
  });
});

test('write: true writes the files', async () => {
  const { outdir } = await buildOutput({}, { write: true });
  expect(await project.read(outdir, 'app.js')).not.toContain('readableName');
});

describe('shouldWriteOutputSourceMap', () => {
  test.each([
    ['app', '.js'],
    ['app', '.mjs'],
    ['app', '.cjs'],
    ['my app#1', '.js'],
  ])('links "%s%s" to its source map', async (entry, ext) => {
    for (const sourcemap of [false, true]) {
      const { outdir } = await buildOutput(
        { shouldWriteOutputSourceMap: true },
        {
          entryPoints: { [entry]: project.resolve('app.js') },
          outExtension: { '.js': ext },
          sourcemap,
        },
      );
      const code = await project.read(outdir, entry + ext);
      const links = [...code.matchAll(/sourceMappingURL=(.*)/g)].map((match) => match[1]);
      expect(links).toHaveLength(1);

      const mapUrl = new URL(links[0], pathToFileURL(project.resolve(outdir, entry + ext)));
      expect(fileURLToPath(mapUrl)).toBe(project.resolve(outdir, `${entry}${ext}.map`));

      // It's the obfuscator's map, and it maps the code to the bundle it was made from
      const map = JSON.parse(await fs.readFile(fileURLToPath(mapUrl), 'utf8'));
      const position = getOriginalPosition(code, map, 'console');
      const line = map.sourcesContent[0].split('\n')[position.line];
      expect(line.slice(position.column)).toMatch(/^console\.log/);
    }
  });

  test.each([false, true, 'external', 'inline'])(
    'includes the source map in outputFiles with write: false and sourcemap: %j',
    async (sourcemap) => {
      const { outdir, result } = await buildOutput(
        { shouldWriteOutputSourceMap: true },
        { entryPoints: [project.resolve('app.js')], sourcemap, write: false },
      );
      expect(await project.exists(outdir)).toBe(false);
      expect(result.outputFiles.map((file) => file.path).sort())
        .toEqual(['app.js', 'app.js.map'].map((file) => project.resolve(outdir, file)));

      const [code, map] = ['app.js', 'app.js.map'].map((name) => (
        result.outputFiles.find((file) => file.path.endsWith(name))
      ));
      for (const file of [code, map]) {
        expect(file.hash).toEqual(expect.any(String));
        expect(new TextDecoder().decode(file.contents)).toBe(file.text);
      }
      const sourceMap = JSON.parse(map.text);
      const { line, column } = getOriginalPosition(code.text, sourceMap, 'console');
      expect(sourceMap.sourcesContent[0].split('\n')[line].slice(column)).toMatch(/^console\.log/);
    },
  );

  test('keeps a base URL', async () => {
    const { outdir } = await buildOutput({
      shouldWriteOutputSourceMap: true,
      sourceMapBaseUrl: 'https://example.com/maps/',
    });
    expect(await project.read(outdir, 'app.js'))
      .toMatch(/sourceMappingURL=https:\/\/example\.com\/maps\/app\.js\.map$/);
  });

  test('is off by default', async () => {
    const { outdir } = await buildOutput();
    expect(await project.exists(outdir, 'app.js.map')).toBe(false);
    expect(await project.read(outdir, 'app.js')).not.toContain('sourceMappingURL');
  });
});
