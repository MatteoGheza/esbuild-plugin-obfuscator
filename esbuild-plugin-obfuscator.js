import JavaScriptObfuscator from 'javascript-obfuscator';
import micromatch from 'micromatch';
import { promises as fs } from 'fs';
import { getBuildExtensions } from 'esbuild-extra';
import path from 'node:path';

const pluginName = 'obfuscator';

// Output files obfuscated when no filter is given (skips CSS, source maps, assets...)
const defaultOutputPattern = /\.[cm]?js$/;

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

// Obfuscation hides the names that `define`, `drop` and `dropLabels` look for, and it runs
// before esbuild applies those options. Apply them here first, so that they still work.
async function applySubstitutions(esbuild, { code, path: sourcefile }, substitutions) {
  const { define, drop, dropLabels } = substitutions;

  // Leave files that can't be affected untouched
  const names = [...Object.keys(define).map((key) => key.split('.').pop()), ...drop, ...dropLabels];
  if (!names.some((name) => code.includes(name))) {
    return code;
  }

  // esbuild only keeps "legal" comments, so mark the obfuscator's conditional comments as such
  const source = code.replace(/(\/\/|\/\*)(?=\s*javascript-obfuscator:(?:disable|enable))/g, '$1!');

  const result = await esbuild.transform(source, {
    ...substitutions,
    sourcefile,
    loader: 'js',
    charset: 'utf8',
    legalComments: 'inline',
    treeShaking: false,
  });
  return result.code;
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
        ignoreRequireImports,
        ...options,
      };

      if (shouldObfuscateOutput) {
        // Work around esbuild issue by deferring file writes.
        // See: https://github.com/evanw/esbuild/issues/2999
        const writeFlag = build.initialOptions.write;
        build.initialOptions.write = false;

        build.onEnd(async (result) => {
          const outputData = {};

          for (const output of result.outputFiles) {
            const filePath = output.path;

            const originalCode = output.text;

            // Use micromatch to check if the OUTPUT file matches any patterns in the filter array.
            // Without a filter, obfuscate every JavaScript output file.
            const shouldObfuscate = filter.length > 0
              ? micromatch.isMatch(filePath, filter)
              : defaultOutputPattern.test(filePath);
            if (!shouldObfuscate) {
              outputData[filePath] = output.contents;
              continue;
            }

            // Obfuscate the code using javascript-obfuscator with conditional sourcemap generation
            const obfuscatorOptions = {
              ...options,
              sourceMap: shouldWriteOutputSourceMap
            };

            if (shouldWriteOutputSourceMap) {
              obfuscatorOptions.sourceMapFileName = filePath + '.map';
            }


            const obfuscationResult = JavaScriptObfuscator.obfuscate(originalCode, obfuscatorOptions);

            const obfuscatedCode = obfuscationResult.getObfuscatedCode();
            output.contents = new TextEncoder().encode(obfuscatedCode);

            // Write the obfuscated code to the file
            outputData[filePath] = obfuscatedCode;

            if (shouldWriteOutputSourceMap) {
              const sourceMap = obfuscationResult.getSourceMap();
              // Write the sourcemap file
              outputData[obfuscatorOptions.sourceMapFileName] = sourceMap;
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
            await Promise.all(Object.entries(outputData).map(async ([p, c]) => {
              await fs.mkdir(path.dirname(p), { recursive: true });
              await fs.writeFile(p, c);
            }));
          }
        });
      } else {
        const substitutions = getSubstitutionOptions(build.initialOptions);

        onTransform({
          loaders: ['js'],
          namespace: 'file'
        }, async (args) => {
          // Use micromatch to check if the input file matches any patterns in the filter array
          const shouldObfuscate = micromatch.isMatch(args.path, filter);

          // If the input file does not match the filter, skip obfuscation
          if (!shouldObfuscate) {
            return { code: args.code };
          }

          const code = await applySubstitutions(build.esbuild, args, substitutions);

          // Obfuscate the JavaScript code with conditional sourcemap generation
          const obfuscatorOptions = {
            ...options,
            sourceMap: shouldGenerateSourceMap
          };

          if (shouldGenerateSourceMap) {
            obfuscatorOptions.sourceMapFileName = args.path + '.map';
          }

          const obfuscationResult = JavaScriptObfuscator.obfuscate(code, obfuscatorOptions);

          const obfuscatedCode = obfuscationResult.getObfuscatedCode();

          if (debug) {
            console.log(
              `[${pluginName}] processed: ${path.relative('', args.path)} ` +
              `(${args.code.length}b => ${obfuscatedCode.length}b)`
            );
          }

          if (shouldGenerateSourceMap) {
            let sourceMap = obfuscationResult.getSourceMap();
            sourceMap = JSON.parse(sourceMap);
            sourceMap.sources = [];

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
