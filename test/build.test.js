import { fileURLToPath } from 'node:url';
import { build, execute, getOutput } from './helpers.js';

const entry = fileURLToPath(new URL('./src/main.js', import.meta.url));

// Runs the sample project, and returns what it logs
const run = (code) => {
  const logs = [];
  execute(code, { console: { log: (value) => { logs.push(value); } } });
  return logs;
};
const expected = ['2,00 €', '- €', '5-2', [10, NaN, 2, 3, 4], 'foo 11'];

const heavyOptions = {
  compact: true,
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 1,
  deadCodeInjection: true,
  deadCodeInjectionThreshold: 1,
  numbersToExpressions: true,
  splitStrings: true,
  stringArrayEncoding: ['rc4'],
  stringArrayThreshold: 1,
};

describe('sample project', () => {
  test('only obfuscates the selected file', async () => {
    const result = await build({ filter: ['**/sanitize.js'] }, { entryPoints: [entry], write: false });
    const code = getOutput(result, '');
    expect(run(code)).toEqual(expected);
    expect(code).toContain('formattedIntegerPart');
    expect(code).not.toMatch(/function sanitize\(input\)/);
  });

  test('works without options', async () => {
    const result = await build(undefined, { entryPoints: [entry], write: false });
    const code = getOutput(result, '');
    expect(run(code)).toEqual(expected);
    expect(code).toMatch(/function sanitize\(input\)/);
  });

  test.each([
    ['source files', { filter: ['**/*.js'] }],
    ['output files', { shouldObfuscateOutput: true }],
  ])('behaves the same with heavily obfuscated %s', async (_, options) => {
    for (let seed = 1; seed <= 5; seed++) {
      const result = await build(
        { ...options, ...heavyOptions, seed },
        { entryPoints: [entry], write: false },
      );
      const code = getOutput(result, '');
      expect(run(code)).toEqual(expected);
      expect(code).not.toContain('formattedIntegerPart');
    }
  });
});
