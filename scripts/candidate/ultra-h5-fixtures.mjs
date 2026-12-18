// Test fixtures only. No production gateway, account, location, commands or
// background workers. A request with no fixture invalidates the run.
import {setTimeout as wait} from 'node:timers/promises';
import {createBoardDirector} from '../../lab/gpt-live-h5/board-director.mjs';

// A spoken explanation can still produce partial and final board notes.
// Keep the real local notes/presentation methods without an illustrator,
// a network completion callback, or a second assistant.
export function replayBoard(streaming) {
  return createBoardDirector({stream: streaming ? {} : null, complete:null});
}

export function isolatedTools(plan, onBlocked) {
  const tasks = new Map();
  const catalog = ['web_search', 'web_fetch', 'memory_search', 'memory_get'];
  const blocked = () => { onBlocked(); throw Error('No fixture in isolated replay'); };
  async function use(key) {
    if (!Object.hasOwn(plan, key)) return blocked();
    const fixture = plan[key];
    await wait(fixture.delayMs ?? 0);
    return structuredClone(fixture.output);
  }
  const gateway = {
    ready: true,
    async request(method, args = {}) {
      if (method === 'tools.catalog') return {groups: [{tools: catalog.map(id => ({id}))}]};
      if (method === 'chat.history') return {messages: []};
      if (method === 'tools.invoke' && catalog.includes(args.name))
        return {ok: true, output: await use(args.name)};
      if (method === 'voice.product.task.start' && plan.background) {
        const taskId = 'fixture-' + tasks.size;
        tasks.set(taskId, {taskId, runId: taskId, status: 'running', progress: [], runs: [taskId],
          ready: Date.now() + (plan.background.delayMs ?? 0)});
        return {runId: taskId, taskId};
      }
      const task = tasks.get(args.taskId);
      if (task && method === 'voice.product.task.cancel') {
        task.status = 'cancelled';
        return {taskId: task.taskId, cancelled: true};
      }
      if (task && method === 'voice.product.task.read') {
        if (task.status === 'running' && Date.now() >= task.ready)
          Object.assign(task, {status: 'ok', text: plan.background.output});
        return {...task};
      }
      return blocked();
    },
  };
  const places = {
    search: {available: true, async search({near, here}) {
      if (!near && !here) return {from: 'none', missing: true, places: []};
      return {from: near ? 'named' : 'here', anchor: near, places: await use('places')};
    }},
    recommender: {available: true, async recommend({found}) {
      return {cards: [], say: await use(found.missing ? 'locationUnavailable' : 'recommendation')};
    }},
  };
  return {gateway, places, blocked};
}
