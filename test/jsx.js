import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { SourceMap } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import esbuild from 'esbuild';
import { ObfuscatorPlugin } from '../esbuild-plugin-obfuscator.js';

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'obfuscator-test-')));

const tsx = `import type { Unused } from './missing';
interface Props { name: string }

const View = ({ name: visibleName }: Props) => <b id={visibleName}>{process.env.VERSION}</b>;
  report(<><View name={'x' as string} /></>);
`;
const jsx = `const View = ({ name: visibleName }) => <b id={visibleName}>{process.env.VERSION}</b>;

  report(<><View name="x" /></>);
`;

// Fake JSX runtimes, which render to a string and tell which one was used
const files = {
  'src/app.tsx': tsx,
  'src/app.jsx': jsx,
  'src/react-in-js.js': jsx,
  'src/conditional.tsx': `// javascript-obfuscator:disable
function a(visibleName: string) { return <i>{visibleName}</i>; }
// javascript-obfuscator:enable
function b(hiddenName: string) { return <i>{hiddenName}</i>; }
report(a('a'), b('b'));`,
  'src/invalid.tsx': 'const a = <div>;',
};
for (const name of ['react', 'custom']) {
  files[`node_modules/${name}/jsx-runtime.js`] = `
    export const Fragment = 'fragment';
    const render = (type, props) => typeof type === 'function' ? type(props)
      : '${name}:' + type + (props.id ? '#' + props.id : '') + '(' + [props.children].flat().join() + ')';
    export { render as jsx, render as jsxs, render as jsxDEV };`;
  files[`node_modules/${name}/jsx-dev-runtime.js`] = "export * from './jsx-runtime.js';";
}
const createElement = (name) => (type, props, ...children) => (typeof type === 'function'
  ? type({ ...props, children })
  : `${name}:${type}${props?.id ? `#${props.id}` : ''}(${children.join()})`);
const globals = {
  React: { createElement: createElement('classic'), Fragment: 'fragment' },
  h: createElement('h'),
  Frag: 'fragment',
};

async function run(file, buildOptions = {}, pluginOptions = {}) {
  const { outputFiles } = await esbuild.build({
    entryPoints: [path.join(root, file)],
    outdir: path.join(root, 'out'),
    bundle: true,
    write: false,
    sourcemap: true,
    logLevel: 'silent',
    define: { 'process.env.VERSION': '"1.2.3"' },
    plugins: [ObfuscatorPlugin({
      filter: ['**/src/*'],
      shouldGenerateSourceMap: true,
      ...pluginOptions,
    })],
    ...buildOptions,
  });
  const find = (ext) => outputFiles.find((output) => output.path.endsWith(ext)).text;
  const code = find('.js');
  const reported = [];
  const env = { report: (...values) => reported.push(...values), ...globals };
  new Function(...Object.keys(env), code)(...Object.values(env));
  return { code, map: JSON.parse(find('.map')), reported };
}

const output = (name) => [`${name}:fragment(${name}:b#x(1.2.3))`];

try {
  for (const [file, contents] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents);
  }

  const settings = [
    [{}, 'classic'],
    [{ jsx: 'preserve' }, 'classic'],
    [{ jsxFactory: 'h', jsxFragment: 'Frag' }, 'h'],
    [{ jsx: 'automatic' }, 'react'],
    [{ jsx: 'automatic', jsxDev: true }, 'react'],
    [{ jsx: 'automatic', jsxImportSource: 'custom' }, 'custom'],
    [{ tsconfigRaw: { compilerOptions: { jsx: 'react-jsx', jsxImportSource: 'custom' } } }, 'custom'],
  ];
  const check = async (options, expected) => {
    for (const file of ['src/app.tsx', 'src/app.jsx']) {
      const message = `${file} ${JSON.stringify(options)}`;

      // Obfuscated, with a source map to the original code
      const { code, map, reported } = await run(file, options);
      assert.deepEqual(reported, output(expected), message);
      assert.doesNotMatch(code, /visibleName/, message);
      const before = code.slice(0, code.search(/\breport\(/)).split('\n');
      const entry = new SourceMap(map).findEntry(before.length - 1, before.at(-1).length);
      const original = files[file].slice(0, files[file].indexOf('report(')).split('\n');
      assert.equal(path.resolve(root, 'out', entry.originalSource), path.join(root, file), message);
      assert.deepEqual(
        [entry.originalLine, entry.originalColumn],
        [original.length - 1, original.at(-1).length],
        message,
      );
      assert.equal(map.sourcesContent[map.sources.indexOf(entry.originalSource)], files[file], message);

      // Not matched by the filter: compiled with the same settings, but not obfuscated
      const skipped = await run(file, options, { filter: ['**/other.js'] });
      assert.deepEqual(skipped.reported, output(expected), message);
      assert.match(skipped.code, /visibleName/, message);
    }
  };
  for (const [options, expected] of settings) {
    await check(options, expected);
  }

  // Settings from a tsconfig.json that extends another one
  await fs.writeFile(path.join(root, 'tsconfig.json'), '{ "extends": "./base.json" }');
  for (const [mode, expected] of [['react-jsx', 'custom'], ['preserve', 'classic']]) {
    await fs.writeFile(path.join(root, 'base.json'), JSON.stringify({
      compilerOptions: { jsx: mode, ...(mode === 'react-jsx' && { jsxImportSource: 'custom' }) },
    }));
    await check({}, expected);
  }
  await fs.rm(path.join(root, 'tsconfig.json'));

  // Filters use the original extension
  const isObfuscated = async (file, filter) => (
    !(await run(file, {}, { filter })).code.includes('visibleName')
  );
  assert.equal(await isObfuscated('src/app.tsx', ['**/*.tsx']), true);
  assert.equal(await isObfuscated('src/app.tsx', ['**/*.ts']), false);
  assert.equal(await isObfuscated('src/app.tsx', ['**/src/*', '!**/*.tsx']), false);
  assert.equal(await isObfuscated('src/app.jsx', ['**/*.jsx']), true);

  // JSX in .js files
  const inJs = await run('src/react-in-js.js', { loader: { '.js': 'jsx' }, jsx: 'automatic' });
  assert.deepEqual(inJs.reported, output('react'));
  assert.doesNotMatch(inJs.code, /visibleName/);

  // Conditional comments
  const conditional = await run('src/conditional.tsx');
  assert.deepEqual(conditional.reported, ['classic:i(a)', 'classic:i(b)']);
  assert.match(conditional.code, /visibleName/);
  assert.doesNotMatch(conditional.code, /hiddenName/);

  // Syntax errors still name the file
  await assert.rejects(run('src/invalid.tsx'), /invalid\.tsx/);

  console.log('JSX tests passed');
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
