import path from 'node:path';
import {
  build, createProject, execute, getOriginalPosition, getOutput, getPosition,
} from './helpers.js';

const jsx = `const View = ({ name: visibleName }) => <b id={visibleName}>{process.env.VERSION}</b>;

  report(<><View name="x" /></>);
`;
const files = {
  'src/app.tsx': `import type { Unused } from './missing';
interface Props { name: string }

const View = ({ name: visibleName }: Props) => <b id={visibleName}>{process.env.VERSION}</b>;
  report(<><View name={'x' as string} /></>);
`,
  'src/app.jsx': jsx,
  'src/react-in-js.js': jsx,
  'src/conditional.tsx': `// javascript-obfuscator:disable
function a(visibleName: string) { return <i>{visibleName}</i>; }
// javascript-obfuscator:enable
function b(hiddenName: string) { return <i>{hiddenName}</i>; }
report(a('a'), b('b'));`,
  'src/invalid.tsx': 'const a = <div>;',
};

// Fake JSX runtimes, which render to a string and tell which one was used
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
const rendered = (name) => [`${name}:fragment(${name}:b#x(1.2.3))`];

let project;
beforeAll(async () => { project = await createProject(files); });
afterAll(() => project.remove());

async function run(file, buildOptions = {}, pluginOptions = {}) {
  const result = await build(
    { filter: ['**/src/*'], shouldGenerateSourceMap: true, ...pluginOptions },
    {
      entryPoints: [project.resolve(file)],
      outdir: project.resolve('out'),
      write: false,
      sourcemap: true,
      define: { 'process.env.VERSION': '"1.2.3"' },
      ...buildOptions,
    },
  );
  const code = getOutput(result, '.js');
  return { code, map: JSON.parse(getOutput(result, '.map')), reported: execute(code, globals) };
}

async function check(file, buildOptions, expected) {
  // Obfuscated, with a source map to the original code
  const { code, map, reported } = await run(file, buildOptions);
  expect(reported).toEqual(rendered(expected));
  expect(code).not.toContain('visibleName');
  const { source, ...position } = getOriginalPosition(code, map, 'report(');
  expect(path.resolve(project.root, 'out', source)).toBe(project.resolve(file));
  expect(position).toEqual(getPosition(files[file], 'report('));
  expect(map.sourcesContent[map.sources.indexOf(source)]).toBe(files[file]);

  // Not matched by the filter: compiled with the same settings, but not obfuscated
  const skipped = await run(file, buildOptions, { filter: ['**/other.js'] });
  expect(skipped.reported).toEqual(rendered(expected));
  expect(skipped.code).toContain('visibleName');
}

describe.each(['src/app.tsx', 'src/app.jsx'])('%s', (file) => {
  test.each([
    ['classic', {}],
    ['classic', { jsx: 'preserve' }],
    ['h', { jsxFactory: 'h', jsxFragment: 'Frag' }],
    ['react', { jsx: 'automatic' }],
    ['react', { jsx: 'automatic', jsxDev: true }],
    ['custom', { jsx: 'automatic', jsxImportSource: 'custom' }],
    ['custom', { tsconfigRaw: { compilerOptions: { jsx: 'react-jsx', jsxImportSource: 'custom' } } }],
  ])('uses the %s runtime with %j', (expected, buildOptions) => check(file, buildOptions, expected));
});

describe('tsconfig.json that extends another one', () => {
  let tsProject;
  const outer = () => project;
  afterEach(() => tsProject.remove());

  test.each([
    ['custom', { jsx: 'react-jsx', jsxImportSource: 'custom' }],
    ['classic', { jsx: 'preserve' }],
  ])('uses the %s runtime with %j', async (expected, compilerOptions) => {
    const previous = outer();
    tsProject = await createProject({
      ...files,
      'tsconfig.json': '{ "extends": "./base.json" }',
      'base.json': JSON.stringify({ compilerOptions }),
    });
    project = tsProject;
    try {
      await check('src/app.tsx', {}, expected);
      await check('src/app.jsx', {}, expected);
    } finally {
      project = previous;
    }
  });
});

test.each([
  ['src/app.tsx', ['**/*.tsx'], true],
  ['src/app.tsx', ['**/*.ts'], false],
  ['src/app.tsx', ['**/src/*', '!**/*.tsx'], false],
  ['src/app.jsx', ['**/*.jsx'], true],
])('%s with filter %j: obfuscated = %s', async (file, filter, expected) => {
  const { code } = await run(file, {}, { filter });
  expect(!code.includes('visibleName')).toBe(expected);
});

test('JSX in .js files', async () => {
  const { code, reported } = await run('src/react-in-js.js', { loader: { '.js': 'jsx' }, jsx: 'automatic' });
  expect(reported).toEqual(rendered('react'));
  expect(code).not.toContain('visibleName');
});

test('conditional comments', async () => {
  const { code, reported } = await run('src/conditional.tsx');
  expect(reported).toEqual(['classic:i(a)', 'classic:i(b)']);
  expect(code).toContain('visibleName');
  expect(code).not.toContain('hiddenName');
});

test('syntax errors name the file', async () => {
  await expect(run('src/invalid.tsx')).rejects.toThrow(/invalid\.tsx/);
});
