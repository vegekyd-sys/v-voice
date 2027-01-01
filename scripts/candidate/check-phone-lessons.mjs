// For signed-in trial phones with lessons enabled. Run against the private
// release socket after each deployment. No call, model request or caller ID.
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

export function checkPhoneLessons(status) {
  const features = status?.gateway?.voiceCloud;
  if (status?.ready !== true || status.gateway?.admitting !== true ||
      status.gateway?.feishu !== 'per-conversation' || status.admission?.held !== false)
    throw Error('Phone is not accepting verified calls');
  for (const name of ['board', 'liveBoard', 'summary', 'managedBoard', 'managedSummary', 'images'])
    if (features?.[name] !== true) throw Error('Missing phone feature: ' + name);
  if (features.imageService !== 'deepseek-images') throw Error('Missing managed DeepSeek image service');
  return {liveBoard:true, summary:true, managedImages:true, imageService:features.imageService};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(checkPhoneLessons(JSON.parse(readFileSync(0, 'utf8')))));
