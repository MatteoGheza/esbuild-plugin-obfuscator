import JavaScriptObfuscator from 'javascript-obfuscator';
import micromatch from 'micromatch';
import { promises as fs } from 'fs';
import { getBuildExtensions } from 'esbuild-extra';
import { createHash } from 'node:crypto';
import path from 'node:path';

const pluginName = 'obfuscator';

// Output files obfuscated when no filter is given (skips CSS, source maps, assets...)
const defaultOutputPattern = /\.[cm]?js$/;

// esbuild uses this name for the output when there's no outfile or outdir
const stdoutPattern = /<stdout>$/;

function isJavaScriptOutput(filePath, { entryPoints = [], stdin }) {
  if (stdoutPattern.test(filePath)) {
    // There's only one entry point in this case, and it can be a CSS file
    const [entry] = Object.values(entryPoints);
    return !/\.css$/.test(entry?.in ?? entry ?? '') && !/css$/.test(stdin?.loader ?? '');
  }
  return defaultOutputPattern.test(filePath);
}

// "!pattern" excludes files, but "!(pattern)" is an extglob
const isExclusion = (pattern) => /^!(?![!(])/.test(pattern);

// Adds a file to the build result, or replaces its contents if it's already there
function setOutputFile(outputFiles, filePath, text) {
  const contents = new TextEncoder().encode(text);
  const existing = outputFiles.find((file) => file.path === filePath);
  if (existing) {
    existing.contents = contents;
  } else {
    const hash = createHash('sha256').update(contents).digest('base64url').slice(0, 11);
    outputFiles.push({ path: filePath, contents, hash, text });
  }
}

// Checks a file against the filter. Exclusions always win, regardless of the order.
// `paths` are the possible paths of the file. Exclusions only look at the first one.
// `fallback` is used when the filter has no including patterns.
function matchesFilter(paths, filter, fallback) {
  const patterns = [].concat(filter);
  const inclusions = patterns.filter((pattern) => !isExclusion(pattern));
  const exclusions = patterns.filter(isExclusion).map((pattern) => pattern.slice(1));

  // `dot` also excludes files inside directories like node_modules/.pnpm
  if (micromatch.isMatch(paths[0], exclusions, { dot: true })) {
    return false;
  }
  return inclusions.length > 0
    ? paths.some((filePath) => micromatch.isMatch(filePath, inclusions))
    : fallback;
}

// Returns the esbuild options that replace or remove code by matching names in the source
function getSubstitutionOptions({ define, drop = [], dropLabels = [], platform, ...rest }) {
  define = { ...define };

  // esbuild defines NODE_ENV by default when building for the browser
  if (
    (platform === undefined || platform === 'browser') &&
    !('process' in define) &&
    !('process.env.NODE_ENV' in define)
  ) {
    const isMinified = ['minifyWhitespace', 'minifyIdentifiers', 'minifySyntax']
      .every((key) => rest[key] ?? rest.minify);
    define['process.env.NODE_ENV'] = isMinified ? '"production"' : '"development"';
  }

  return { define, drop, dropLabels };
}

// esbuild only keeps "legal" comments, so mark the obfuscator's conditional comments as such
const keepConditionalComments = (code) => (
  code.replace(/(\/\/|\/\*)(?=\s*javascript-obfuscator:(?:disable|enable))/g, '$1!')
);

// Compiles a JSX or TSX file to JavaScript, like esbuild would do without this plugin.
// esbuild-extra doesn't compile TSX to plain JavaScript, and ignores the JSX options.
async function compileJsx(esbuild, { code, path: filePath, loader }, initialOptions) {
  const jsxOptions = Object.fromEntries(
    ['jsx', 'jsxDev', 'jsxFactory', 'jsxFragment', 'jsxImportSource', 'jsxSideEffects',
      'absWorkingDir', 'platform', 'tsconfig', 'tsconfigRaw']
      .filter((key) => initialOptions[key] !== undefined)
      .map((key) => [key, initialOptions[key]]),
  );
  // JSX syntax can't be obfuscated
  if (jsxOptions.jsx === 'preserve') {
    jsxOptions.jsx = 'transform';
  }

  // Unlike the transform API, building the actual file respects its tsconfig.json
  const result = await esbuild.build({
    ...jsxOptions,
    entryPoints: [filePath],
    outfile: `${filePath}.js`,
    write: false,
    sourcemap: 'external',
    charset: 'utf8',
    legalComments: 'inline',
    treeShaking: false,
    logLevel: 'silent',
    plugins: [{
      name: `${pluginName}-jsx`,
      setup(build) {
        build.onLoad({ filter: /.*/ }, () => ({ contents: keepConditionalComments(code), loader }));
      },
    }],
  });

  const getOutput = (extension) => (
    result.outputFiles.find((file) => file.path.endsWith(extension)).text
  );
  return {
    code: getOutput('.js'),
    map: { ...JSON.parse(getOutput('.map')), sources: [filePath], sourcesContent: [code] },
    loader: 'js',
  };
}

// Obfuscation hides the names that `define`, `drop` and `dropLabels` look for, and it runs
// before esbuild applies those options. Apply them here first, so that they still work.
// Returns undefined if there's nothing to do.
async function applySubstitutions(esbuild, { code, path: sourcefile }, substitutions, sourcemap) {
  const { define, drop, dropLabels } = substitutions;

  // Leave files that can't be affected untouched
  const names = [...Object.keys(define).map((key) => key.split('.').pop()), ...drop, ...dropLabels];
  if (!names.some((name) => code.includes(name))) {
    return undefined;
  }

  const result = await esbuild.transform(keepConditionalComments(code), {
    ...substitutions,
    sourcefile,
    sourcemap,
    loader: 'js',
    charset: 'utf8',
    legalComments: 'inline',
    treeShaking: false,
  });
  return sourcemap
    ? { code: result.code, map: { ...JSON.parse(result.map), sourcesContent: [code] } }
    : { code: result.code };
}

export function ObfuscatorPlugin({
  filter = [],
  shouldObfuscateOutput = false,
  shouldWriteOutputSourceMap = false,
  shouldGenerateSourceMap = false,
  ignoreRequireImports = true,
  debug = false,
  ...options
} = {}) {
  return {
    name: pluginName,

    async setup(build) {
      const { onTransform } = getBuildExtensions(build, 'obfuscator');

      options = {
        // javascript-obfuscator's name for this option
        ignoreImports: ignoreRequireImports,
        ...options,
      };

      if (shouldObfuscateOutput) {
        // Work around esbuild issue by deferring file writes.
        // See: https://github.com/evanw/esbuild/issues/2999
        const writeFlag = build.initialOptions.write;
        build.initialOptions.write = false;

        build.onEnd(async (result) => {
          // Source maps can be added to outputFiles in the loop, so go through a copy
          for (const output of [...result.outputFiles]) {
            const filePath = output.path;

            const originalCode = output.text;

            // Check if the OUTPUT file matches the filter.
            // Without including patterns, obfuscate every JavaScript output file.
            const shouldObfuscate = matchesFilter(
              [filePath],
              filter,
              isJavaScriptOutput(filePath, build.initialOptions),
            );
            if (!shouldObfuscate) {
              continue;
            }

            // Obfuscate the code using javascript-obfuscator with conditional sourcemap generation
            const obfuscatorOptions = {
              ...options,
              sourceMap: shouldWriteOutputSourceMap
            };

            if (shouldWriteOutputSourceMap) {
              obfuscatorOptions.sourceMapFileName = path.basename(filePath) + '.map';
            }

            const obfuscationResult = JavaScriptObfuscator.obfuscate(originalCode, obfuscatorOptions);

            // The obfuscator changes some file names (like *.mjs.map) in the link to the source map
            const obfuscatedCode = obfuscationResult.getObfuscatedCode().replace(
              /(\/\/# sourceMappingURL=(?!data:)(?:.*\/)?)[^/]*$/,
              (_, prefix) => prefix + encodeURIComponent(obfuscatorOptions.sourceMapFileName),
            );
            setOutputFile(result.outputFiles, filePath, obfuscatedCode);

            if (shouldWriteOutputSourceMap) {
              // This replaces esbuild's own source map, if there is one
              setOutputFile(result.outputFiles, filePath + '.map', obfuscationResult.getSourceMap());
            }

            if (debug) {
              const shortPath = build.initialOptions.outdir
                ? path.relative(build.initialOptions.outdir, filePath)
                : path.basename(filePath);
              console.log(
                `[${pluginName}] processed: ${shortPath} ` +
                `(${originalCode.length}b => ${obfuscatedCode.length}b)`
              );
            }
          }

          // Write modified data if file writing was originally enabled.
          if (writeFlag === undefined || writeFlag) {
            await Promise.all(result.outputFiles.map(async (file) => {
              await fs.mkdir(path.dirname(file.path), { recursive: true });
              await fs.writeFile(file.path, file.contents);
            }));
          }
        });
      } else {
        const substitutions = getSubstitutionOptions(build.initialOptions);

        const isIncluded = (args) => {
          // TypeScript and JSX files are compiled to JavaScript first, and ".js" is added to their
          // path. Filter on the original path, but still accept patterns written for the new one.
          return matchesFilter([args.initialPath ?? args.path, args.path], filter, filter.length > 0);
        };

        // esbuild-extra modifies the options, so each onTransform call needs its own.
        // Each step returns its own source map (if enabled), and esbuild-extra combines them.
        const getTransformOptions = (loaders = ['js']) => ({ loaders, namespace: 'file' });

        // This includes files that aren't obfuscated, because esbuild-extra changes them too
        onTransform(getTransformOptions(['jsx', 'tsx']), (args) => (
          compileJsx(build.esbuild, args, build.initialOptions)
        ));

        onTransform(getTransformOptions(), async (args) => {
          if (isIncluded(args)) {
            return applySubstitutions(build.esbuild, args, substitutions, shouldGenerateSourceMap);
          }
        });

        onTransform(getTransformOptions(), async (args) => {
          // If the input file does not match the filter, skip obfuscation
          if (!isIncluded(args)) {
            return { code: args.code };
          }

          const obfuscationResult = JavaScriptObfuscator.obfuscate(args.code, {
            ...options,
            sourceMap: shouldGenerateSourceMap
          });

          const obfuscatedCode = obfuscationResult.getObfuscatedCode();

          if (debug) {
            console.log(
              `[${pluginName}] processed: ${path.relative('', args.initialPath ?? args.path)} ` +
              `(${args.code.length}b => ${obfuscatedCode.length}b)`
            );
          }

          if (shouldGenerateSourceMap) {
            const sourceMap = JSON.parse(obfuscationResult.getSourceMap());
            // The obfuscator uses a placeholder for the file name, and trims the source
            sourceMap.sources = [args.initialPath ?? args.path];
            sourceMap.sourcesContent = [args.code];

            return {
              code: obfuscatedCode,
              map: sourceMap
            };
          } else {
            return {
              code: obfuscatedCode
            };
          }
        });
      }
    },
  };
}
