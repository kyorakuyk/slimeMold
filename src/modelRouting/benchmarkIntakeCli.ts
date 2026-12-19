/** Intentionally offline; input is bounded, stdout is sanitized, no state is written. */
import { readFileSync, statSync } from 'node:fs';
import { evaluateBenchmarkLedger } from './benchmarkIntake';
import { makeSyntheticLedger } from './benchmarkIntakeFixture';

const limit = 4 * 1024 * 1024;
function main(args: string[]) {
  if (args.length !== 1) {
    console.error('Usage: node --import tsx src/modelRouting/benchmarkIntakeCli.ts FILE.json|--example|--emit-example');
    return 1;
  }
  if (args[0] === '--emit-example') {
    console.log(JSON.stringify(makeSyntheticLedger(), null, 2));
    return 0;
  }
  let input: unknown;
  if (args[0] === '--example') input = makeSyntheticLedger();
  else {
    try {
      const stat = statSync(args[0]);
      if (!stat.isFile() || stat.size > limit) throw new Error('not a bounded file');
      const bytes = readFileSync(args[0]);
      if (bytes.length > limit) throw new Error('large file');
      input = JSON.parse(bytes.toString('utf8'));
    } catch {
      // Parser/FS errors may quote input or private paths; never repeat them.
      console.error('Expected a regular Scenario C JSON ledger no larger than 4 MiB.');
      return 1;
    }
  }
  try {
    const output = evaluateBenchmarkLedger(input);
    console.log(JSON.stringify(output, null, 2));
    return output.status === 'incomplete' ? 2 : 0;
  } catch (error) {
    const message = error instanceof RangeError && error.message.startsWith('Invalid Scenario C evidence at ')
      ? error.message : 'Scenario C evidence was invalid or cannot be compared.';
    console.error(message);
    return 1;
  }
}

process.exitCode = main(process.argv.slice(2));
