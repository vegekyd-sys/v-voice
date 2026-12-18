// Local review only. No provider, gateway, transcript output or files written.
import {readFile} from 'node:fs/promises';
import {reviewControls, reviewRun} from './ultra-h5-evidence.mjs';
import {reviewSuite} from './ultra-h5-suite.mjs';
import {compareEndpoints} from './ultra-h5-endpoints.mjs';

const args = process.argv.slice(2);
const controls = args[0] === '--controls';
const quietReception = args[0] === '--speaker-suite';
const suite = quietReception || args[0] === '--suite';
const timing = args[0] === '--timing';
if (controls || suite || timing) args.shift();
try {
  const read = async file => JSON.parse(await readFile(file, 'utf8'));
  const plan = suite ? await read(args.shift()) : null;
  if (suite ? !args.length || args.length % 2 : args.length !== (controls ? 6 : timing ? 4 : 2))
    throw Error('Missing report and review');
  const files = await Promise.all(args.map(read));
  const pairs = Array.from({length: files.length / 2}, (_, i) => ({report:files[2*i], review:files[2*i+1]}));
  const result = timing ? compareEndpoints(...pairs) :
    suite ? reviewSuite(plan, pairs, {quietReception}) : controls ? reviewControls(pairs) : reviewRun(files[0], files[1]);
  console.log(JSON.stringify(result));
  if (!timing && !result.pass) process.exitCode = 1;
} catch {
  console.error('Invalid evidence, review, or run identifier.');
  process.exitCode = 2;
}
