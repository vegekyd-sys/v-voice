// Only the inference worker knows the operator key. Both ends rebuild the
// payload, so clients cannot choose a model, tool, upstream or external URL.
import {flashUnits} from './flash.mjs';
import {writerFrames, lines} from '../lab/realtime-direct-tools/cloud-wire.mjs';

const writers = ['board', 'summary'];
export function writerRequest(kind, input) {
  if (!writers.includes(kind)) throw Error('Unknown writer');
  const summary = kind === 'summary';
  const {messages, maxTokens = summary ? 12000 : 8192} = input ?? {};
  if (
    !Array.isArray(messages) ||
    !messages.length ||
    messages.length > 80 ||
    !Number.isInteger(maxTokens) ||
    maxTokens < 1 ||
    maxTokens > (summary ? 16000 : 8192)
  )
    throw Error('Invalid writer request');
  let chars = 0,
    images = 0;
  const text = value => {
    if (typeof value !== 'string' || (chars += value.length) > 180000) throw Error('Invalid text');
    return value;
  };
  const normalized = messages.map(({role, content}) => {
    if (!['system', 'user', 'assistant'].includes(role)) throw Error('Invalid role');
    if (typeof content === 'string') return {role, content: text(content)};
    if (summary || !Array.isArray(content) || content.length < 1 || content.length > 80)
      throw Error('Invalid content');
    return {
      role,
      content: content.map(part => {
        if (part.type === 'text') return {type: 'text', text: text(part.text)};
        const url = part.image_url?.url;
        if (
          part.type !== 'image_url' ||
          typeof url !== 'string' ||
          ++images > 12 ||
          !/^data:image\/(?:png|jpeg|webp|gif);base64,[\w+/]+=*$/u.test(url)
        )
          throw Error('Invalid inline picture');
        return {type: 'image_url', image_url: {url}};
      }),
    };
  });
  return {
    messages: normalized,
    maxTokens,
    ...(summary && {effort: ['low', 'medium', 'high'].includes(input.effort) ? input.effort : 'low'}),
  };
}

// All quantities are reconstructed from a first-party usage receipt. Never
// forward hidden reasoning, arbitrary response fields or a provider cost.
function terminal(usage, at, finish) {
  const units = flashUnits(usage, at);
  const cached = usage?.prompt_cache_hit_tokens ?? usage?.prompt_tokens_details?.cached_tokens;
  return {
    done: true,
    finish: finish === 'length' ? 'length' : 'stop',
    at,
    usage: units
      ? {
          prompt_tokens: usage.prompt_tokens,
          prompt_cache_hit_tokens: cached,
          completion_tokens: usage.completion_tokens,
        }
      : null,
  };
}

async function* generate(post, kind, {messages, maxTokens, effort}, signal) {
  const at = Date.now(),
    summary = kind === 'summary';
  const response = await post(
    '/chat/completions',
    {
      model: 'deepseek-flash',
      messages,
      max_tokens: maxTokens,
      ...(summary
        ? {
            stream: false,
            thinking: {type: 'enabled'},
            reasoning_effort: effort,
            response_format: {type: 'json_object'},
          }
        : {
            stream: true,
            stream_options: {include_usage: true},
            thinking: {type: 'disabled'},
            temperature: 0.3,
          }),
    },
    signal
  );
  if (summary) {
    const {choices, usage} = await response.json();
    const text = choices?.[0]?.message?.content;
    if (typeof text === 'string' && text) yield {text};
    yield terminal(usage, at, choices?.[0]?.finish_reason);
    return;
  }
  let usage,
    finish,
    ended = false;
  for await (const line of lines(response.body, 4 * 1024 * 1024)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (data === '[DONE]') {
      ended = true;
      break;
    }
    const part = JSON.parse(data),
      choice = part.choices?.[0];
    if (part.usage) usage = part.usage;
    if (choice?.finish_reason) finish = choice.finish_reason;
    if (typeof choice?.delta?.content === 'string' && choice.delta.content)
      yield {text: choice.delta.content};
  }
  if (!ended && !finish) throw Error('Writer stream incomplete');
  yield terminal(usage, at, finish);
}

function proxyUrl(value) {
  try {
    const url = new URL(value);
    if (url.origin === 'https://search-image.deepseeksvc.com' && !url.username && !url.password)
      return url.href;
  } catch {}
}
export function pictures(rows) {
  if (!Array.isArray(rows)) throw Error('Invalid image search response');
  return rows.slice(0, 10).flatMap(row => {
    const full = proxyUrl(row?.image?.url),
      src = proxyUrl(row?.image?.thumbnail_url) ?? full;
    if (!src) return [];
    return [
      {
        title: String(row.title || row.image.image_alt || '').slice(0, 350),
        source: String(row.site_name ?? '').slice(0, 120),
        url: String(row.url ?? '').slice(0, 2048),
        thumbnail: {src},
        properties: {url: full !== src ? full : undefined},
        confidence: row.rerank_score >= 1.5 ? 'high' : 'low',
      },
    ];
  });
}

export function boardProviders(key, fetchImpl = fetch) {
  if (!key) return {};
  async function post(path, payload, signal) {
    const response = await fetchImpl('https://api.deepseek.com' + path, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {authorization: 'Bearer ' + key, 'content-type': 'application/json'},
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(Error('DeepSeek unavailable'), {status: response.status === 429 ? 429 : 502});
    }
    return response;
  }
  return {
    board: (input, signal) => generate(post, 'board', input, signal),
    summary: (input, signal) => generate(post, 'summary', input, signal),
    'deepseek-images': async (query, signal) => {
      const res = await post(
        '/v1/tools/search',
        {type: 'text_to_image', query, count: 10, need_content: false},
        signal
      );
      const data = await res.json();
      if (res.status !== 200 || data.type !== 'text_to_image') throw Error('Unexpected search response');
      // The API charges successful, non-empty result sets, before thumbnail
      // filtering. Downloading multiple returned pictures does not add usage.
      // Advertise a conservative burst below the worker's shared auxiliary cap.
      return {results: pictures(data.results), billable: data.results.length > 0, perSecond: 5};
    },
  };
}

// Only the private worker can send receipts to this relay. It never trusts
// quantities, timestamps or charges supplied by a phone.
export function relayBoard(request, list) {
  return {
    ...Object.fromEntries(
      writers.map(kind => [
        kind,
        !list.includes(kind)
          ? null
          : async function* (input, signal) {
              const r = await request('/v1/' + kind, input, signal);
              if (r.status !== 200 || !r.stream)
                throw Object.assign(Error('Writer unavailable'), {status: r.status});
              yield* writerFrames(r.stream);
            },
      ])
    ),
    'deepseek-images': !list.includes('deepseek-images')
      ? null
      : async (query, signal) => {
          const r = await request('/v1/deepseek-images', {query}, signal);
          if (r.status !== 200 || !Array.isArray(r.data?.results))
            throw Object.assign(Error('Search unavailable'), {status: r.status});
          return r.data;
        },
  };
}
