// The only place that runs commands. Executed as a different user inside a
// private root and network namespace, never in the Voice service.
import {createServer} from 'node:http';
import {chmod, mkdir, unlink} from 'node:fs/promises';
import {hostBackend, skillDirectory} from '../voice-ai.mjs';

export async function serveWorkspace(socket, root) {
  const jobs = new Map();
  const skills = skillDirectory(root + '/skills');
  const library = skillDirectory(root + '/library');
  await mkdir(root + '/skills', {recursive: true});
  const server = createServer(async (req, res) => {
    const stop = new AbortController();
    res.on('close', () => stop.abort());
    try {
      let input = '';
      for await (const part of req.setEncoding('utf8')) {
        input += part;
        if (input.length > 512 * 1024) throw Error('Request too large');
      }
      const {method, path, data, cwd, timeoutMs, job} = JSON.parse(input);
      const options = {signal: stop.signal};
      let output;
      switch (method) {
        case 'skills':
          output = {
            personal:(await skills.list()).map(({name}) => name),
            shared:(await library.list()).map(({name}) => name),
          };
          break;
        case 'readFile': {
          const stat = await hostBackend.stat(path);
          if (stat?.type !== 'file' || stat.size > 512 * 1024) throw Error('Use bash to read a slice');
          output = Buffer.from(await hostBackend.readFile(path, options)).toString('base64');
          break;
        }
        case 'writeFile':
          await hostBackend.writeFile(path, Buffer.from(data, 'base64'), options);
          break;
        case 'stat': case 'realpath': case 'readdir':
          output = await hostBackend[method](path, options);
          break;
        case 'stop':
          output = jobs.has(job);
          jobs.get(job)?.abort();
          break;
        case 'exec':
          if (!job || jobs.has(job)) throw Error('Invalid job id');
          jobs.set(job, stop);
          try {
            output = await hostBackend.exec(data, {cwd, ...options, timeoutMs: Math.min(timeoutMs || 120000, 600000)});
            if (stop.signal.aborted) output = {stopped:true, exitCode:130, stdout:'', stderr:'Command stopped. Do not retry old instructions.'};
          } finally { jobs.delete(job); }
          break;
        default: throw Error('Unknown workspace operation');
      }
      res.end(JSON.stringify({output}));
    } catch (error) {
      res.end(JSON.stringify({error: String(error.message).slice(0, 250)}));
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(socket, resolve));
  await chmod(socket, 0o660);
  return server;
}

// A service cannot become a command server just by importing this file.
// The launcher supplies a read-only, empty root with only the toolchain.
if (process.argv[2] === '--voice-isolated-worker') {
  if (process.getuid() === 0 || process.cwd() !== '/workspace' || process.env.HOME !== '/workspace')
    throw Error('Missing private workspace');
  const socket = process.env.RUNTIME_DIRECTORY + '/work.sock';
  await unlink(socket).catch(e => { if (e.code !== 'ENOENT') throw e; });
  await serveWorkspace(socket, '/workspace');
}
