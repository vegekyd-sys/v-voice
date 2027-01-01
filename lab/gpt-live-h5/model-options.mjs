// Server catalog is authoritative. Never restore a model omitted by the service.
export function phoneModelOptions(status, previous = 'seeduplex', requested) {
  const models = (Array.isArray(status.models) ? status.models : [{id:'gpt-live',label:'GPT Live',available:true}])
    .filter(m => (m.nativeTransport === 'gateway-relay' || ['gpt-live','seeduplex','seedrealtime','grok','gpt-live-11','gpt-live-12'].includes(m.id)) && (!status.unidentified || m.id !== 'gpt-live'))
    .map(m => ({...m,available:Boolean(m.available)}));
  const usable = id => models.some(m => m.id === id && m.available);
  const model = requested === 'x' && usable(requested) && !status.unidentified ? requested : [status.defaultModel, previous, 'seeduplex','gpt-live','grok','gpt-live-11','gpt-live-12','seedrealtime',...models.map(m => m.id)].find(id=>id!=='x' && usable(id)) ?? null;
  return {models, model};
}
