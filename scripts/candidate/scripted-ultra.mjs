// Feed invented model responses to the real adapter and the real tool loop.
// No network, including for parallel calls or interrupted generations.
export function scriptedUltra(createUltraChat, script) {
  if (!createUltraChat) return script; // pre-harness comparison tree
  return createUltraChat({apiKey: 'offline', fetchImpl: async (_, {body, signal}) => {
    const {messages, tools = [], max_tokens: maxTokens} = JSON.parse(body);
    return new Response(new ReadableStream({
      async start(controller) {
        const write = value => controller.enqueue(Buffer.from('data: ' + JSON.stringify(value) + '\n\n'));
        let finish_reason = 'stop';
        for await (const item of script({messages, tools, maxTokens, signal})) {
          if (signal.aborted) break;
          if (item.type === 'usage') {
            write({choices:[], usage:{prompt_tokens:item.usage.promptTokens, completion_tokens:item.usage.completionTokens}});
            continue;
          }
          let delta = item.type === 'reasoning' ? {reasoning:'想'} : {content:item.text};
          if (item.type === 'tools') {
            finish_reason = 'tool_calls';
            delta = {tool_calls:item.calls.map(({id, name, args, arguments:raw}, index) =>
              ({index, id, type:'function', function:{name, arguments:raw ?? JSON.stringify(args)}}))};
          }
          write({choices:[{index:0, delta, finish_reason:null}]});
        }
        write({choices:[{index:0, delta:{}, finish_reason}]});
        controller.close();
      },
    }), {headers:{'Content-Type':'text/event-stream'}});
  }});
}
