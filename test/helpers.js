import { promises as fs } from 'node:fs';
import { SourceMap } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import esbuild from 'esbuild';
import { ObfuscatorPlugin } from '../esbuild-plugin-obfuscator.js';

// A temporary directory with the given files ({ path: contents })
export async function createProject(files = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'obfuscator-test-')));
  const write = async (file, contents) => {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), contents);
  };
  for (const [file, contents] of Object.entries(files)) {
    await write(file, contents);
  }

  return {
    root,
    write,
    resolve: (...parts) => path.join(root, ...parts),
    read: (...parts) => fs.readFile(path.join(root, ...parts), 'utf8'),
    exists: (...parts) => fs.access(path.join(root, ...parts)).then(() => true, () => false),
    remove: () => fs.rm(root, { recursive: true, force: true }),
  };
}

export const build = (pluginOptions, buildOptions) => esbuild.build({
  bundle: true,
  logLevel: 'silent',
  plugins: [ObfuscatorPlugin(pluginOptions)],
  ...buildOptions,
});

export const getOutput = ({ outputFiles }, ending) => (
  outputFiles.find((file) => file.path.endsWith(ending))?.text
);

// Runs a bundle, and returns everything it passed to report()
export function execute(code, globals = {}) {
  const reported = [];
  const env = { report: (...values) => { reported.push(...values); }, ...globals };
  new Function(...Object.keys(env), code)(...Object.values(env));
  return reported;
}

// The zero-based line and column of a text inside a file
export function getPosition(contents, text) {
  const index = contents.indexOf(text);
  if (index < 0) {
    throw new Error(`${text} not found`);
  }
  const lines = contents.slice(0, index).split('\n');
  return { line: lines.length - 1, column: lines.at(-1).length };
}

// Where a text of the bundle comes from, according to the source map
export function getOriginalPosition(code, map, text) {
  const { line, column } = getPosition(code, text);
  const entry = new SourceMap(map).findEntry(line, column);
  return { source: entry.originalSource, line: entry.originalLine, column: entry.originalColumn };
}
