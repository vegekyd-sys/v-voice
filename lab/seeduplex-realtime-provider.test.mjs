import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { rub, vowel, floor, pcm, reseed } from "../scripts/candidate/noise-sounds.mjs";
import {
  Pcm24To16Resampler,
  nativeListeningAside,
  SeeduplexRealtimeVoiceBridge,
  SEEDUPLEX_MODEL,
  SEEDUPLEX_RESOURCE_ID,
  SEEDUPLEX_VOICE,
  SEEDUPLEX_VOICE_CHOICES,
  SEEDUPLEX_VOICES,
  seeduplexVoice,
  buildSeeduplexAgentConsultPrompt,
  buildSeeduplexRealtimeVoiceProvider,
  buildSeeduplexSession,
  SEEDUPLEX_WORKING_SPEECH_VARIANTS,
  decodeSeeduplexFloat32Pcm,
  resolveSeeduplexApiKey,
  resolveSeeduplexVoice,
  stripEnglishLeadIn,
  SEED_REALTIME_PROFILE,
  SEED_REALTIME_UPSTREAM,
} from "./seeduplex-realtime-provider.mjs";

class FakeSocket extends EventEmitter {
  readyState = 0;
  sent = [];
  send(value) {
    this.sent.push(JSON.parse(value));
  }
  open() {
    this.readyState = 1;
    this.emit("open");
  }
  message(value) {
    this.emit("message", Buffer.from(JSON.stringify(value)), false);
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close");
  }
}

function audio24k(samples) {
  const value = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, index) => value.writeInt16LE(sample, index * 2));
  return value;
}

function floatAudio(samples) {
  const value = Buffer.alloc(samples.length * 4);
  samples.forEach((sample, index) => value.writeFloatLE(sample, index * 4));
  return value.toString("base64");
}

test("provider exposes one model and its named voice profiles", () => {
  const provider = buildSeeduplexRealtimeVoiceProvider({
    env: { VOLCENGINE_REALTIME_API_KEY: "configured" },
  });
  assert.equal(provider.id, "seeduplex");
  assert.deepEqual(provider.models, [SEEDUPLEX_MODEL]);
  assert.deepEqual(provider.voices, ["xiaohe", "companion", "vv", "taozi", "linjia", "shunv", "yunzhou"]);
  assert.deepEqual(provider.capabilities.transports, ["gateway-relay"]);
  assert.equal(provider.capabilities.supportsToolCalls, true);
  assert.equal(provider.isConfigured({ providerConfig: {} }), true);
  assert.equal(
    buildSeeduplexRealtimeVoiceProvider({ env: {} }).isConfigured({ providerConfig: {} }),
    false,
  );
});

test("credential resolution is explicit and voice aliases map to pinned speakers", () => {
  assert.equal(resolveSeeduplexApiKey({ apiKey: " direct " }, {}), "direct");
  assert.equal(
    resolveSeeduplexApiKey({}, { DOUBAO_SPEECH_API_KEY: " fallback " }),
    "fallback",
  );
  assert.deepEqual(resolveSeeduplexVoice("companion"), {
    id: "companion",
    speaker: SEEDUPLEX_VOICES.companion,
  });
  assert.throws(() => resolveSeeduplexVoice("unknown"), /Unsupported/);
});

test("session request preserves Talk instructions and native tools", () => {
  const session = buildSeeduplexSession(
    { model: SEEDUPLEX_MODEL, voice: "companion" },
    {
      instructions: "Use the full V agent when needed.",
      language: "zh",
      tools: [
        {
          type: "function",
          name: "openclaw_agent_consult",
          description: "Delegate to V",
          parameters: { type: "object", properties: {} },
        },
      ],
    },
  );
  assert.equal(session.session.audio.input.format.rate, 16_000);
  assert.equal(session.session.audio.output.format.rate, 24_000);
  assert.equal(session.session.audio.output.voice, SEEDUPLEX_VOICES.companion);
  assert.equal(session.session.tools[0].name, "openclaw_agent_consult");
  assert.match(session.session.instructions, /full V agent/);
  assert.match(session.session.instructions, /整个会话只能使用中文/);
  assert.match(session.session.instructions, /禁止使用英文开场白/);
});

test("session request keeps Chinese replies consistent when the browser omits language", () => {
  const session = buildSeeduplexSession(
    { model: SEEDUPLEX_MODEL, voice: "xiaohe" },
    { tools: [] },
  );
  assert.match(session.session.instructions, /用户说中文时，所有回复都必须使用中文/);
  assert.match(session.session.instructions, /不要在中文请求后默认使用英文开场白/);
});

test("agent consult prompt preserves the concrete voice request and constraints", () => {
  const prompt = buildSeeduplexAgentConsultPrompt({
    question: "检查项目状态",
    context: "当前项目是 VLab",
    responseStyle: "简短中文",
  });
  assert.match(prompt, /检查项目状态/);
  assert.match(prompt, /当前项目是 VLab/);
  assert.match(prompt, /简短中文/);
  assert.match(prompt, /same language/);
  assert.match(prompt, /must be Chinese/);
  assert.throws(() => buildSeeduplexAgentConsultPrompt({}), /requires a question/);
});

test("Chinese Agent results cannot retain an English spoken preamble", () => {
  assert.equal(
    stripEnglishLeadIn(
      "I have a clear picture now. Here's what I found:\n\n**查询结果：** 当前没有项目。",
      '{"question":"查询项目"}',
    ),
    "**查询结果：** 当前没有项目。",
  );
  assert.equal(
    stripEnglishLeadIn("All systems are operational.", '{"question":"status"}'),
    "All systems are operational.",
  );
  assert.equal(
    stripEnglishLeadIn("All systems are operational.", '{"question":"检查状态"}'),
    "处理已完成，但没有返回可播报的中文结果，请再试一次。",
  );
  assert.equal(
    stripEnglishLeadIn(
      `最近的项目 doesn't map cleanly. Let me report back truthfully.

The request asked me to 调用 OpenClaw. I should answer honestly in Chinese.

当前环境里没有项目列表。OpenClaw 查询失败，请稍后重试。`,
      '{"question":"查询最近的项目"}',
    ),
    "当前环境里没有项目列表。OpenClaw 查询失败，请稍后重试。",
  );
});

test("24 kHz PCM16 input is statefully converted to 16 kHz", () => {
  const resampler = new Pcm24To16Resampler();
  assert.deepEqual([...resampler.push(audio24k([0, 3]))], []);
  const first = resampler.push(audio24k([6, 9, 12, 15]));
  assert.equal(first.length, 8);
  assert.deepEqual(
    [first.readInt16LE(0), first.readInt16LE(2), first.readInt16LE(4), first.readInt16LE(6)],
    [0, 5, 9, 14],
  );
});

test("float32 upstream output becomes bounded 24 kHz PCM16", () => {
  const decoded = decodeSeeduplexFloat32Pcm(floatAudio([-2, -1, -0.5, 0, 0.5, 1, 2]));
  assert.deepEqual(
    Array.from({ length: 7 }, (_, index) => decoded.readInt16LE(index * 2)),
    [-32768, -32768, -16384, 0, 16384, 32767, 32767],
  );
  assert.throws(() => decodeSeeduplexFloat32Pcm(Buffer.alloc(3).toString("base64")), /Invalid/);
});

test("barge-in drains locally when Seeduplex omits its cancellation acknowledgement", async () => {
  const socket = new FakeSocket();
  const audio = [];
  const clears = [];
  const responses = [];
  const provider = buildSeeduplexRealtimeVoiceProvider({
    env: { VOLCENGINE_REALTIME_API_KEY: "secret-value" },
    createWebSocket: async () => socket,
  });
  const bridge = provider.createBridge({
    providerConfig: { voice: "xiaohe" },
    onAudio: (value) => audio.push(value),
    onClearAudio: (reason) => clears.push(reason),
    onResponseDone: (outcome) => responses.push(outcome),
    onError(error) {
      assert.fail(error.message);
    },
    onClose() {},
  });

  const connecting = bridge.connect();
  await new Promise((resolve) => setImmediate(resolve));
  socket.open();
  socket.message({ type: "session.created" });
  await connecting;
  socket.message({ type: "response.created", response_id: "response-1" });
  bridge.handleBargeIn();
  // A barge-in signal alone only flushes local playback, matching GPT Live One.
  // Input VAD raises it on silence during a long Agent consult, so tearing the
  // upstream generation down here is what loses the turn.
  assert.notEqual(socket.sent.at(-1).type, "response.cancel");
  assert.deepEqual(clears, ["barge-in"]);
  assert.deepEqual(responses, []);

  // Confirming that the user really spoke is what earns the cancellation.
  socket.message({
    type: "conversation.item.input_audio_transcription.completed",
    transcript: "等一下",
  });
  assert.equal(socket.sent.at(-1).type, "response.cancel");
  assert.match(socket.sent.at(-1).event_id, /^event_/u);

  socket.message({ type: "response.output_audio.delta", delta: floatAudio([0.5]) });
  socket.message({ type: "response.output_audio.done", response_id: "response-1" });
  socket.message({ type: "response.done", response_id: "response-1" });
  assert.equal(audio.length, 0, "late cancelled audio must stay suppressed");
  assert.equal(responses.length, 0, "late cancelled completion must stay suppressed");

  socket.message({ type: "conversation.item.input_audio_transcription.started" });
  socket.message({ type: "response.created", response_id: "response-2" });
  socket.message({ type: "response.output_audio.delta", delta: floatAudio([0.25]) });
  socket.message({ type: "response.output_audio.done", response_id: "response-2" });
  assert.equal(audio.length, 1, "the next provider generation must remain usable");
  assert.deepEqual(responses.at(-1), { status: "completed", responseId: "response-2" });
  const cancelCount = socket.sent.filter((event) => event.type === "response.cancel").length;
  bridge.handleBargeIn();
  assert.equal(
    socket.sent.filter((event) => event.type === "response.cancel").length,
    cancelCount,
    "completed upstream output must not receive a stale response.cancel",
  );
  assert.equal(
    responses.filter((outcome) => outcome.status === "cancelled").length,
    0,
    "local cancellation completion is owned by the Gateway drain",
  );
  bridge.close();
});

test("bridge owns auth, audio conversion, transcripts and exactly-once tool results", async () => {
  const socket = new FakeSocket();
  let socketOptions;
  const events = [];
  const audio = [];
  const calls = [];
  const responses = [];
  const provider = buildSeeduplexRealtimeVoiceProvider({
    env: { VOLCENGINE_REALTIME_API_KEY: "secret-value" },
    createWebSocket: async (_url, options) => {
      socketOptions = options;
      return socket;
    },
  });
  const bridge = provider.createBridge({
    providerConfig: { voice: "xiaohe" },
    instructions: "Talk naturally.",
    tools: [
      {
        type: "function",
        name: "openclaw_agent_consult",
        description: "Delegate",
        parameters: { type: "object", properties: {} },
      },
    ],
    onAudio: (value) => audio.push(value),
    onClearAudio: (reason) => events.push(["clear", reason]),
    onTranscript: (...args) => events.push(["transcript", ...args]),
    onToolCall: (call) => calls.push(call),
    onResponseDone: (outcome) => responses.push(outcome),
    onReady: () => events.push(["ready"]),
    onError: (error) => events.push(["error", error.message]),
    onClose: (reason) => events.push(["close", reason]),
  });

  const connecting = bridge.connect();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(socketOptions.headers["X-Api-Key"], "secret-value");
  assert.equal(socketOptions.headers["X-Api-Resource-Id"], SEEDUPLEX_RESOURCE_ID);
  socket.open();
  assert.equal(socket.sent[0].type, "session.create");
  assert.equal(socket.sent[0].session.audio.output.voice, SEEDUPLEX_VOICES.xiaohe);
  socket.message({ type: "session.created" });
  await connecting;
  assert.equal(bridge.isConnected(), true);

  bridge.sendAudio(Buffer.alloc(960));
  assert.equal(socket.sent[1].type, "input_audio_buffer.append");
  assert.equal(Buffer.from(socket.sent[1].audio, "base64").length, 640);
  socket.message({
    type: "conversation.item.input_audio_transcription.completed",
    text: "帮我看看项目",
  });
  socket.message({ type: "response.output_audio.delta", delta: floatAudio([0.25, -0.25]) });
  assert.deepEqual(events.find((event) => event[0] === "transcript"), [
    "transcript",
    "user",
    "帮我看看项目",
    true,
    undefined, {turnId: undefined},
  ]);
  assert.deepEqual([audio[0].readInt16LE(0), audio[0].readInt16LE(2)], [8192, -8192]);
  socket.message({ type: "response.output_audio.done", response_id: "response-1" });
  socket.message({ type: "response.done", response_id: "response-1" });
  assert.deepEqual(responses, [{ status: "completed", responseId: "response-1" }]);

  socket.message({
    type: "response.function_call_arguments.done",
    items: [
      {
        call_id: "call-1",
        name: "openclaw_agent_consult",
        arguments: JSON.stringify({ request: "检查项目" }),
      },
    ],
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.request, "检查项目");
  bridge.submitToolResult("call-1", { text: "项目正常" });
  bridge.submitToolResult("call-1", { text: "duplicate ignored" });
  assert.equal(
    socket.sent.filter((event) => event.type === "conversation.item.create").length,
    1,
  );
  assert.equal(socket.sent.at(-1).items[0].content[0].text, '{"text":"项目正常"}');

  bridge.close();
  assert.equal(socket.sent.at(-1).type, "session.close");
  socket.close();
  assert.equal(events.filter((event) => event[0] === "close").length, 1);
});

test("upstream rejection never relays vendor diagnostics or credentials", async () => {
  const socket = new FakeSocket();
  const errors = [];
  const provider = buildSeeduplexRealtimeVoiceProvider({
    env: { VOLCENGINE_REALTIME_API_KEY: "do-not-leak" },
    createWebSocket: async () => socket,
  });
  const bridge = provider.createBridge({
    providerConfig: {},
    onAudio() {},
    onClearAudio() {},
    onError: (error) => errors.push(error.message),
    onClose() {},
  });
  const connecting = bridge.connect();
  await new Promise((resolve) => setImmediate(resolve));
  socket.emit("unexpected-response", {}, { statusCode: 403, resume() {} });
  await assert.rejects(connecting, /not enabled/);
  assert.equal(errors.join(" ").includes("do-not-leak"), false);
});

test("a record upstream keeps refusing is dropped before V has spoken", async () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
  const start = async (extra = {}) => {
    const sockets = [], stages = [], errors = [];
    const bridge = new SeeduplexRealtimeVoiceBridge({
      providerConfig: { apiKey: "k" }, instructions: "规则\n记录：有问题的消息",
      withoutContext: (text) => text.replace("有问题的消息", "暂无"), greetingText: "你好",
      onAudio() {}, onClearAudio() {}, onClose() {},
      onDiagnostic: (event) => stages.push(event.stage), onError: (error) => errors.push(error.message), ...extra,
    }, { createWebSocket: async () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }, reconnectDelayMs: 0 });
    const connecting = bridge.connect().catch(() => {});
    await tick();
    const refuse = async () => {
      const socket = sockets.at(-1);
      socket.open();
      socket.message({ type: "session.created", session: { id: "s1" } });
      await connecting;
      socket.message({ type: "error", error: { code: "55000000" } });
      await tick();
    };
    return { bridge, sockets, stages, errors, refuse };
  };

  const call = await start();
  await call.refuse();
  // Refused before V has spoken: the record goes at once, not after two more refusals (11/14).
  assert.deepEqual(call.stages.filter((stage) => stage === "context-dropped").length, 1);
  call.bridge.triggerGreeting();
  // Without the record, ordinary retries still apply.
  await call.refuse();await call.refuse();
  assert.deepEqual(call.errors, []);
  assert.equal(call.stages.filter((stage) => stage === "context-dropped").length, 1);
  const socket = call.sockets.at(-1);
  socket.open();
  const created = socket.sent.find((event) => event.type === "session.create");
  assert.match(created.session.instructions, /记录：暂无/);
  const firstWithout = call.sockets[1].sent.find((event) => event.type === "session.create");
  assert.equal(firstWithout.session.id, undefined, "a resumed session would keep the refused record");
  assert.match(firstWithout.session.instructions, /记录：暂无/);
  socket.message({ type: "session.created", session: { id: created.session.id ?? "s2" } });
  assert.equal(socket.sent.filter((event) => event.type === "speech_text_buffer.commit").length, 1, "the greeting still plays");
  assert.equal(call.stages.at(-1), "recovered");
  call.bridge.close();

  const spoken = await start();
  spoken.bridge.producedAudio = true;
  for (let i = 0; i < 4; i += 1) await spoken.refuse();
  assert.deepEqual(spoken.errors, ["语音连接暂时无法恢复，请重新拨号。"], "mid-call failures keep the existing behaviour");

  const plain = await start({ withoutContext: undefined });
  for (let i = 0; i < 4; i += 1) await plain.refuse();
  assert.equal(plain.errors.length, 1);
  assert.equal(plain.stages.includes("context-dropped"), false);
});

test("Gateway-owned consults return one ordered Seeduplex tool-result batch", async () => {
  const socket = new FakeSocket();
  const prompts = [];
  const browserCalls = [];
  const pending = [];
  let activeConsults = 0;
  let maxActiveConsults = 0;
  const serverEvents = [];
  const responses = [];
  const provider = buildSeeduplexRealtimeVoiceProvider({
    env: { VOLCENGINE_REALTIME_API_KEY: "secret-value" },
    createWebSocket: async () => socket,
  });
  const bridge = provider.createBridge({
    providerConfig: { voice: "xiaohe" },
    instructions: "Use the agent.",
    tools: [
      {
        type: "function",
        name: "openclaw_agent_consult",
        description: "Delegate",
        parameters: { type: "object", properties: {} },
      },
    ],
    runAgentConsult: async ({ prompt, signal }) => {
      assert.equal(signal.aborted, false);
      prompts.push(prompt);
      activeConsults += 1;
      maxActiveConsults = Math.max(maxActiveConsults, activeConsults);
      return await new Promise((resolve) => {
        pending.push((text) => {
          activeConsults -= 1;
          resolve({ text });
        });
      });
    },
    onAudio() {},
    onClearAudio() {},
    onToolCall: (call) => browserCalls.push(call),
    onTranscript() {},
    onResponseDone: (outcome) => responses.push(outcome),
    onEvent: (event) => serverEvents.push(event.type),
    onError(error) {
      assert.fail(error.message);
    },
    onClose() {},
  });

  const connecting = bridge.connect();
  await new Promise((resolve) => setImmediate(resolve));
  socket.open();
  socket.message({ type: "session.created" });
  await connecting;
  socket.message({ type: "response.created", response_id: "initial-response" });
  // Volcengine can deliver the final transcription after response.created.
  // That ordering must not reopen Gateway ownership for internal TTS responses.
  socket.message({
    type: "conversation.item.input_audio_transcription.completed",
    text: "请查询项目",
  });
  socket.message({
    type: "response.function_call_arguments.done",
    items: [
      {
        call_id: "call-1",
        name: "openclaw_agent_consult",
        arguments: JSON.stringify({ question: "第一个问题" }),
      },
      {
        call_id: "call-2",
        name: "openclaw_agent_consult",
        arguments: JSON.stringify({ question: "第二个问题" }),
      },
    ],
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(browserCalls.length, 0, "Gateway-owned calls must not reach the browser");
  assert.equal(pending.length, 1, "only the first Agent consult starts immediately");
  assert.equal(maxActiveConsults, 1);
  const workingEvents = socket.sent.filter(
    (event) => event.type === "conversation.item.create",
  );
  assert.equal(workingEvents.length, 1);
  const workingPayloads = workingEvents[0].items.map((item) => [
    item.call_id,
    JSON.parse(item.content[0].text),
  ]);
  assert.deepEqual(workingPayloads.map(([callId]) => callId), ["call-1", "call-2"]);
  for (const [, payload] of workingPayloads) {
    assert.equal(payload.status, "working");
    assert.equal(payload.language, "zh-CN");
    assert.equal(payload.instruction, "只使用中文播报 message 字段，不要说任何英文。");
    // The wait phrase must come from the rotation, never a single hard-coded
    // sentence: speaking the identical line on every delegated turn is what
    // made the assistant sound canned.
    assert.ok(
      SEEDUPLEX_WORKING_SPEECH_VARIANTS.includes(payload.message),
      `unexpected wait phrase: ${payload.message}`,
    );
  }
  assert.notEqual(
    workingPayloads[0][1].message,
    workingPayloads[1][1].message,
    "consecutive consults spoke the same wait phrase",
  );
  pending[0]("结果一");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(pending.length, 2, "the second consult starts after the first settles");
  assert.equal(maxActiveConsults, 1, "same-session Agent consults are serialized");
  pending[1]("结果二");
  await new Promise((resolve) => setImmediate(resolve));
  socket.message({ type: "response.created", response_id: "working-generated" });
  socket.message({ type: "response.created", response_id: "working-generated-duplicate" });
  socket.message({ type: "response.output_audio.delta", delta: floatAudio([0.5]) });
  socket.message({ type: "response.output_audio.done", response_id: "working-response" });
  assert.equal(prompts.filter((entry) => typeof entry === "string").length, 2);
  let speechEvents = socket.sent.filter(
    (event) => event.type === "speech_text_buffer.commit",
  );
  assert.equal(speechEvents.length, 1);
  // The spoken announcement reuses the phrase chosen for this batch rather than
  // drawing a third one.
  assert.equal(speechEvents[0].text, workingPayloads.at(-1)[1].message);
  socket.message({ type: "response.created", response_id: "working-tts" });
  socket.message({ type: "response.output_audio.done", response_id: "working-tts" });
  speechEvents = socket.sent.filter(
    (event) => event.type === "speech_text_buffer.commit",
  );
  assert.equal(speechEvents.length, 2);
  assert.equal(speechEvents[1].text, "结果一\n结果二");
  bridge.submitToolResult("call-1", { result: "duplicate ignored" });
  assert.equal(
    socket.sent.filter((event) => event.type === "speech_text_buffer.commit").length,
    2,
  );
  socket.message({ type: "response.created", response_id: "final-response" });
  socket.message({ type: "response.output_audio.done", response_id: "final-response" });
  socket.message({
    type: "response.done",
    response: { id: "final-response", status: "completed" },
  });
  assert.equal(serverEvents.includes("response.output_audio.done"), false);
  assert.equal(serverEvents.includes("response.done"), false);
  assert.deepEqual(
    serverEvents.filter((type) => type === "response.created"),
    ["response.created"],
    "every provider-internal continuation must retain the original Gateway output owner",
  );
  assert.deepEqual(responses, [
    { status: "completed", responseId: "initial-response" },
  ]);
  bridge.close();
});

test('Seeduplex greeting uses native SayHello rather than injecting unpaired history', async () => {
  const socket = new FakeSocket();
  const bridge = buildSeeduplexRealtimeVoiceProvider({env:{VOLCENGINE_REALTIME_API_KEY:'test'},createWebSocket:async()=>socket}).createBridge({providerConfig:{voice:'xiaohe'},onAudio(){},onError:error=>assert.fail(error.message),onClose(){}});
  const connecting=bridge.connect();await new Promise(resolve=>setImmediate(resolve));socket.open();socket.message({type:'session.created'});await connecting;
  bridge.triggerGreeting('请向天懿问候');
  assert.equal(socket.sent.at(-1).type,'speech_text_buffer.commit');
  assert.equal(socket.sent.at(-1).text,'天懿，你好，我是 V，在呢。');
  assert(!socket.sent.some(event=>event.type==='conversation.item.create'));
  bridge.close();
});

test('greeting caption is the exact requested speech, emitted once at its first valid audio frame', async () => {
 const socket = new FakeSocket(), events = [];
 const bridge = new SeeduplexRealtimeVoiceBridge({providerConfig:{apiKey:'fixture-key'},greetingText:'你好，天懿，我在呢。',
  onTranscript:(...args)=>events.push(['text',...args]), onAudio:()=>events.push(['audio']),
  onError:error=>assert.fail(error.message),onClose(){}},{createWebSocket:async()=>socket});
 bridge.triggerGreeting();assert.equal(socket.sent.length,0);
 const connecting=bridge.connect();await new Promise(resolve=>setImmediate(resolve));socket.open();socket.message({type:'session.created'});await connecting;
 bridge.triggerGreeting();bridge.triggerGreeting();
 assert.equal(socket.sent.filter(e=>e.type==='speech_text_buffer.commit').length,1);
 assert.equal(events.length,0,'Submitting speech does not manufacture an audible greeting');
 socket.message({type:'response.output_audio.started',response_id:'hello',tts_type:'chat_tts_text'});
 assert.equal(events.length,0,'Sentence-start without PCM does not display the greeting');
 socket.message({type:'response.output_audio.delta',response_id:'hello',delta:floatAudio([.1,.2])});
 socket.message({type:'response.output_audio.delta',response_id:'hello',delta:floatAudio([.3])});
 socket.message({type:'response.output_audio.done',response_id:'hello'});
 assert.deepEqual(events,[['text','assistant','你好，天懿，我在呢。',true,'greeting'],['audio'],['audio']]);
 socket.message({type:'response.output_text.done',response_id:'next',text:'听得见，你说吧。'});
 assert.deepEqual(events.at(-1),['text','assistant','听得见，你说吧。',true,undefined,{responseId:'next'}]);
 bridge.close();
});

for (const ending of ['close','barge-in','no-audio','superseded']) test(`unplayed greeting is never shown after ${ending}`,async()=>{
 const socket=new FakeSocket(),texts=[];
 const bridge=new SeeduplexRealtimeVoiceBridge({providerConfig:{apiKey:'fixture-key'},onTranscript:(...args)=>texts.push(args),onAudio(){},onError:e=>assert.fail(e.message),onClose(){}},{createWebSocket:async()=>socket});
 const connecting=bridge.connect();await new Promise(resolve=>setImmediate(resolve));socket.open();socket.message({type:'session.created'});await connecting;
 bridge.triggerGreeting();socket.message({type:'response.output_audio.started',response_id:'hello',tts_type:'chat_tts_text'});
 if(ending==='close')bridge.close();
 if(ending==='barge-in')bridge.handleBargeIn();
 if(ending==='no-audio')socket.message({type:'response.output_audio.done',response_id:'hello'});
 if(ending==='superseded')socket.message({type:'response.output_audio.started',response_id:'next',tts_type:'default'});
 socket.message({type:'response.output_audio.delta',response_id:ending==='superseded'?'next':'hello',delta:floatAudio([.1])});
 assert.equal(texts.length,0);bridge.close();
});

test('async background tool releases the native call, accepts chat, and adds actual final paired context once',async()=>{
 const socket=new FakeSocket(),texts=[];
 const bridge=buildSeeduplexRealtimeVoiceProvider({env:{VOLCENGINE_REALTIME_API_KEY:'test'},createWebSocket:async()=>socket}).createBridge({providerConfig:{voice:'xiaohe'},tools:[{type:'function',name:'delegate_to_v',parameters:{type:'object',properties:{}}}],onAudio(){},onToolCall:call=>bridge.beginBackgroundTool(call.callId,'完整真实任务'),onTranscript:(...args)=>texts.push(args),onError:e=>assert.fail(e.message),onClose(){}});
 const connecting=bridge.connect();await new Promise(resolve=>setImmediate(resolve));socket.open();socket.message({type:'session.created'});await connecting;
 socket.message({type:'response.function_call_arguments.done',items:[{call_id:'owned-background',name:'delegate_to_v',arguments:'{}'}]});
 const ack=socket.sent.find(x=>x.type==='conversation.item.create');assert.equal(JSON.parse(ack.items[0].content[0].text).accepted,true);assert.equal(bridge.toolBatches.length,0);
 socket.message({type:'response.output_text.done',text:'小汽车笑话'});assert(texts.some(x=>x[1]==='小汽车笑话'));
 bridge.completeBackgroundTool('owned-background',{result:'已完成全部步骤。'});bridge.completeBackgroundTool('owned-background',{result:'不得重复播报。'});
 const history=socket.sent.find(x=>x.items?.length===2);assert.equal(history.items[0].content[0].text,'完整真实任务');assert.equal(history.items[1].content[0].text,'已完成全部步骤。');
 assert.equal(socket.sent.filter(x=>x.type==='speech_text_buffer.commit'&&x.text==='已完成全部步骤。').length,1);assert(texts.some(x=>x[3]==='V-backend'));bridge.close();
});

test('host notice leaves the native function turn intact and never holds a completed tool result',async()=>{
 const socket=new FakeSocket(),calls=[],notices=[];
 const bridge=new SeeduplexRealtimeVoiceBridge({providerConfig:{apiKey:'fixture'},tools:['memory_search','web_search'].map(name=>({type:'function',name,parameters:{type:'object'}})),toolStartNotice:()=> '我查一下记录。',onToolStartNotice:(text,call)=>notices.push({text,call}),onAudio(){},onToolCall:call=>{calls.push(call);bridge.submitToolResult(call.callId,{answer:'真实工具结果'});},onError:e=>assert.fail(e.message),onClose(){}},{createWebSocket:async()=>socket});
 const opening=bridge.connect();await new Promise(r=>setImmediate(r));socket.open();socket.message({type:'session.created'});await opening;
 const call=id=>socket.message({type:'response.function_call_arguments.done',items:[{call_id:id,name:'memory_search',arguments:'{}'}]});
 call('first');assert.equal(calls.length,1);assert.equal(notices.length,1);assert.equal(notices[0].call.callId,'first');assert.equal(socket.sent.filter(e=>e.items?.[0]?.role==='tool').length,1);
 assert(!socket.sent.some(e=>['speech_text_buffer.commit','response.cancel','response.create'].includes(e.type)));
 call('same-goal-second-step');assert.equal(notices.length,1);assert.equal(socket.sent.filter(e=>e.items?.[0]?.role==='tool').length,2);
 socket.message({type:'conversation.item.input_audio_transcription.completed',text:'查另外一件事'});call('next-user');assert.equal(notices.length,2);assert.equal(socket.sent.filter(e=>e.items?.[0]?.role==='tool').length,3);
 bridge.close();
});

test('parallel function results aggregate independently of host notice playback',async()=>{
 const socket=new FakeSocket(),calls=[];
 const bridge=new SeeduplexRealtimeVoiceBridge({providerConfig:{apiKey:'fixture'},tools:['memory_search','web_search'].map(name=>({type:'function',name,parameters:{type:'object'}})),toolStartNotice:()=> '我查一下。',onToolStartNotice(){},onAudio(){},onToolCall:call=>calls.push(call),onError:e=>assert.fail(e.message),onClose(){}},{createWebSocket:async()=>socket});
 const opening=bridge.connect();await new Promise(r=>setImmediate(r));socket.open();socket.message({type:'session.created'});await opening;
 socket.message({type:'response.function_call_arguments.done',items:[{call_id:'memory',name:'memory_search',arguments:'{}'},{call_id:'web',name:'web_search',arguments:'{}'}]});
 bridge.submitToolResult('web',{actual:'web'});assert(!socket.sent.some(e=>e.items?.[0]?.role==='tool'));
 bridge.submitToolResult('memory',{actual:'memory'});const output=socket.sent.find(e=>e.items?.[0]?.role==='tool');assert.deepEqual(output.items.map(e=>e.call_id),['memory','web']);assert(!socket.sent.some(e=>e.type==='speech_text_buffer.commit'));bridge.close();
});
test('Seeduplex repeats only a new audio event, never a replay of the same event identity',async()=>{
 const socket=new FakeSocket(),audio=[];const bridge=new SeeduplexRealtimeVoiceBridge({providerConfig:{apiKey:'fixture'},onAudio:b=>audio.push(b),onError:e=>assert.fail(e.message),onClose(){}},{createWebSocket:async()=>socket});
 const opening=bridge.connect();await new Promise(r=>setImmediate(r));socket.open();socket.message({type:'session.created'});await opening;
 const e={type:'response.output_audio.delta',event_id:'native-audio',delta:floatAudio([.25,-.25])};socket.message(e);socket.message(e);socket.message({...e,event_id:'native-audio-next'});assert.equal(audio.length,2);bridge.close();
});

test('fixed backend TTS cancels without response.created or delayed ASR, suppresses its tail, and accepts the next real boundary',async()=>{
 const socket=new FakeSocket(),audio=[],done=[],clears=[];
 const bridge=new SeeduplexRealtimeVoiceBridge({providerConfig:{apiKey:'fixture'},onAudio:(b,m)=>audio.push({b,m}),onClearAudio:r=>clears.push(r),onResponseDone:e=>done.push(e),onError:e=>assert.fail(e.message),onClose(){}},{createWebSocket:async()=>socket});
 const connect=bridge.connect();await new Promise(r=>setImmediate(r));socket.open();socket.message({type:'session.created'});await connect;
 bridge.speakProgress('后台已经查完，下面是完整结果。');
 socket.message({type:'response.output_audio.started',response_id:'backend-final',tts_type:'chat_tts_text'});
 socket.message({type:'response.output_audio.delta',delta:floatAudio([.5])});
 assert.deepEqual(audio[0].m,{source:'injected-speech',responseId:'backend-final'});
 bridge.handleBargeIn();bridge.handleBargeIn();
 assert.equal(socket.sent.filter(e=>e.type==='response.cancel').length,1);assert.equal(done.length,0);
 // Already-in-flight sentence start and unlabelled deltas cannot revive it.
 socket.message({type:'response.output_audio.started',response_id:'backend-final',tts_type:'chat_tts_text'});
 socket.message({type:'response.output_audio.delta',delta:floatAudio([.5])});
 socket.message({type:'response.output_audio.done',response_id:'backend-final'});
 assert.equal(audio.length,1);assert.equal(done.length,0);
 socket.message({type:'response.output_audio.started',response_id:'new-question',tts_type:'default'});
 socket.message({type:'response.output_audio.delta',delta:floatAudio([-.5])});
 socket.message({type:'response.output_audio.done',response_id:'new-question'});
 assert.equal(audio.length,2);assert.deepEqual(audio[1].m,{responseId:'new-question'});
 assert.equal(done.at(-1).responseId,'new-question');assert(clears.length>=1);bridge.close();
});

test('long backend document keeps full paired history but commits only short speech, not a fabricated full spoken caption',async()=>{
 const socket=new FakeSocket(),texts=[];
 const bridge=buildSeeduplexRealtimeVoiceProvider({env:{VOLCENGINE_REALTIME_API_KEY:'test'},createWebSocket:async()=>socket}).createBridge({providerConfig:{voice:'xiaohe'},tools:[{type:'function',name:'delegate_to_v',parameters:{type:'object',properties:{}}}],onAudio(){},onToolCall:call=>bridge.beginBackgroundTool(call.callId,'原始任务'),onTranscript:(...args)=>texts.push(args),onError:e=>assert.fail(e.message),onClose(){}});
 const connecting=bridge.connect();await new Promise(resolve=>setImmediate(resolve));socket.open();socket.message({type:'session.created'});await connecting;
 socket.message({type:'response.function_call_arguments.done',items:[{call_id:'doc',name:'delegate_to_v',arguments:'{}'}]});
 const text='## 全文\n'+'日期和限定。'.repeat(100),spokenText='结果在屏幕上，可以整理成文档发给你。';
 bridge.completeBackgroundTool('doc',{result:text},{spokenText,displayedFullResult:true});bridge.completeBackgroundTool('doc',{result:text},{spokenText,displayedFullResult:true});
 const history=socket.sent.find(x=>x.items?.length===2);assert.equal(history.items[1].content[0].text,text);
 assert.deepEqual(socket.sent.filter(x=>x.type==='speech_text_buffer.commit').map(x=>x.text),[spokenText]);assert(!texts.some(x=>x[1]===text));
 assert.equal(texts.length,0,'Submitting the summary is not proof it played');
 socket.message({type:'response.output_audio.started',response_id:'summary',tts_type:'chat_tts_text'});
 assert.equal(texts.length,0);
 socket.message({type:'response.output_audio.delta',response_id:'summary',delta:floatAudio([.1])});
 socket.message({type:'response.output_audio.delta',response_id:'summary',delta:floatAudio([.2])});
 assert.deepEqual(texts,[['assistant',spokenText,true,'V-backend-summary']]);bridge.close();
});

test('a confirmed device barge-in cancels a reply mid-generation and the next utterance is still heard',async()=>{
 const socket=new FakeSocket(),audio=[],texts=[],events=[];
 const bridge=new SeeduplexRealtimeVoiceBridge({providerConfig:{apiKey:'fixture'},onAudio:b=>audio.push(b),onTranscript:(role,text,final)=>final&&texts.push([role,text]),onEvent:e=>events.push(e.type),onClearAudio(){},onResponseDone(){},onError:e=>assert.fail(e.message),onClose(){}},{createWebSocket:async()=>socket});
 const connect=bridge.connect();await new Promise(r=>setImmediate(r));socket.open();socket.message({type:'session.created'});await connect;
 // A long story: Seeduplex sends no transcription while it is still generating.
 socket.message({type:'response.output_audio.started',response_id:'story'});
 socket.message({type:'response.output_audio.delta',response_id:'story',delta:floatAudio([.5])});
 bridge.handleBargeIn({confirmed:true});
 assert.equal(socket.sent.filter(e=>e.type==='response.cancel').length,1);
 socket.message({type:'response.output_audio.started',response_id:'story'});
 socket.message({type:'response.output_audio.delta',response_id:'story',delta:floatAudio([.5])});
 assert.equal(audio.length,1,'the cancelled story does not resume');
 socket.message({type:'conversation.item.input_audio_transcription.started'});
 socket.message({type:'conversation.item.input_audio_transcription.completed',transcript:'停一下，换个故事'});
 assert.deepEqual(texts.at(-1),['user','停一下，换个故事']);
 socket.message({type:'response.output_audio.started',response_id:'answer'});
 socket.message({type:'response.output_audio.delta',response_id:'answer',delta:floatAudio([.25])});
 assert.equal(audio.length,2,'the reply to the interruption plays');
 // Once generation has finished a confirmed barge-in only flushes locally:
 // Seeduplex hears the talk-over itself, and a cancel then broke its ASR.
 socket.message({type:'response.output_audio.done',response_id:'answer'});
 bridge.handleBargeIn({confirmed:true});
 assert.equal(socket.sent.filter(e=>e.type==='response.cancel').length,1);
 assert.deepEqual(events.filter(e=>e==='client.response.cancel').length,1);
 bridge.close();
});

test('a reply V stops itself is dropped here without response.cancel; what V reads next waits until it is made (12-11)',async()=>{
 const socket=new FakeSocket(),audio=[],cleared=[],stages=[];
 const bridge=new SeeduplexRealtimeVoiceBridge({providerConfig:{apiKey:'fixture'},onAudio:(b,m)=>audio.push(m?.responseId),onTranscript(){},onEvent(){},onDiagnostic:d=>stages.push(d.stage),onClearAudio:(reason,m)=>cleared.push([reason,m?.retiredResponseId]),onResponseDone(){},onError:e=>assert.fail(e.message),onClose(){}},{createWebSocket:async()=>socket,retiredSettleMs:30});
 const connect=bridge.connect();await new Promise(r=>setImmediate(r));socket.open();socket.message({type:'session.created'});await connect;
 const reads=()=>socket.sent.filter(e=>e.type==='speech_text_buffer.commit').length;
 socket.message({type:'response.created',response_id:'own'});
 socket.message({type:'response.output_audio.started',response_id:'own',tts_type:'default'});
 socket.message({type:'response.output_audio.delta',response_id:'own',delta:floatAudio([.5])});
 bridge.retireReply();
 // (Mid-answer, the service takes a cancel for the caller cutting in and opens a caller turn that never ends.)
 assert.equal(socket.sent.filter(e=>e.type==='response.cancel').length,0,'nothing is cancelled upstream');
 assert.deepEqual(cleared,[['reply-retired','own']]);
 socket.message({type:'response.output_audio.delta',response_id:'own',delta:floatAudio([.5])});
 assert.deepEqual(audio,['own'],'the rest of it, still being made, is not played');
 // Read out while the service still makes the dropped answer, it would replace it and be closed unsaid.
 bridge.speakProgress('好，我们一条一条来看。');
 assert.equal(reads(),0,'held while the answer is still being made');
 socket.message({type:'response.output_audio.done',response_id:'own'});
 // SeedRealtime makes one answer in pieces: a next piece within the settle keeps it held.
 await new Promise(r=>setTimeout(r,10));
 socket.message({type:'response.output_audio.started',response_id:'own',tts_type:'default'});
 await new Promise(r=>setTimeout(r,150));
 assert.equal(reads(),0,'a next piece of the same answer keeps it held');
 socket.message({type:'response.output_audio.done',response_id:'own'});
 await new Promise(r=>setTimeout(r,200));
 assert.equal(reads(),1,'read once the answer is made');
 assert(stages.includes('speech-held-for-retired-reply'));
 socket.message({type:'response.canceled',response_id:'own'});
 socket.message({type:'response.created',response_id:'read'});
 socket.message({type:'response.output_audio.started',response_id:'read',tts_type:'chat_tts_text'});
 socket.message({type:'response.output_audio.delta',response_id:'read',delta:floatAudio([.25])});
 assert.deepEqual(audio,['own','read'],'what V reads next plays');
 bridge.close();
});

test('speech held for a dropped reply goes out once the hold runs out, at once when nothing is being made',async()=>{
 const socket=new FakeSocket(),stages=[];
 const bridge=new SeeduplexRealtimeVoiceBridge({providerConfig:{apiKey:'fixture'},onAudio(){},onTranscript(){},onEvent(){},onDiagnostic:d=>stages.push(d.stage),onClearAudio(){},onResponseDone(){},onError:e=>assert.fail(e.message),onClose(){}},{createWebSocket:async()=>socket,retiredHoldMs:120});
 const connect=bridge.connect();await new Promise(r=>setImmediate(r));socket.open();socket.message({type:'session.created'});await connect;
 const reads=()=>socket.sent.filter(e=>e.type==='speech_text_buffer.commit').length;
 socket.message({type:'response.output_audio.started',response_id:'made',tts_type:'default'});
 socket.message({type:'response.output_audio.done',response_id:'made'});
 bridge.retireReply();bridge.speakProgress('已经做完的回答不用等。');
 assert.equal(reads(),1,'a reply already made does not hold anything');
 socket.message({type:'response.output_audio.started',response_id:'long',tts_type:'default'});
 bridge.retireReply();bridge.speakProgress('等不到就照说。');
 assert.equal(reads(),1);
 await new Promise(r=>setTimeout(r,300));
 assert.equal(reads(),2,'said once the hold has run out');
 assert(stages.includes('retired-reply-hold-expired'));
 bridge.close();
});

test('after a cancel, the next turn keeps the reply text that precedes its first audio',async()=>{
 const socket=new FakeSocket(),texts=[],audio=[];
 const bridge=new SeeduplexRealtimeVoiceBridge({providerConfig:{apiKey:'fixture'},onAudio:b=>audio.push(b),onTranscript:(role,text,final)=>final&&texts.push([role,text]),onClearAudio(){},onResponseDone(){},onError:e=>assert.fail(e.message),onClose(){}},{createWebSocket:async()=>socket});
 const connect=bridge.connect();await new Promise(r=>setImmediate(r));socket.open();socket.message({type:'session.created'});await connect;
 socket.message({type:'response.output_audio.started',response_id:'story'});
 bridge.handleBargeIn({confirmed:true});
 // A refused cancel never ends the session.
 const cancel=socket.sent.find(e=>e.type==='response.cancel');
 socket.message({type:'error',error:{event_id:cancel.event_id,message:'unexpected'}});
 socket.message({type:'response.output_text.done',response_id:'story',text:'旧故事的尾巴'});
 socket.message({type:'conversation.item.input_audio_transcription.started'});
 socket.message({type:'conversation.item.input_audio_transcription.completed',transcript:'今天星期几'});
 socket.message({type:'response.output_text.done',text:'今天是星期日。'});
 socket.message({type:'response.output_audio.started',response_id:'weekday'});
 socket.message({type:'response.output_audio.delta',response_id:'weekday',delta:floatAudio([.25])});
 assert.deepEqual(texts,[['user','今天星期几'],['assistant','今天是星期日。']]);
 assert.equal(audio.length,1);
 bridge.close();
});

test('host task narration is captioned with its own source, only once its audio actually plays',async()=>{
 const socket=new FakeSocket(),texts=[];
 const bridge=buildSeeduplexRealtimeVoiceProvider({env:{VOLCENGINE_REALTIME_API_KEY:'test'},createWebSocket:async()=>socket}).createBridge({providerConfig:{voice:'xiaohe'},tools:[],onAudio(){},onToolCall(){},onTranscript:(...args)=>texts.push(args),onError:e=>assert.fail(e.message),onClose(){}});
 const connecting=bridge.connect();await new Promise(resolve=>setImmediate(resolve));socket.open();socket.message({type:'session.created'});await connecting;
 bridge.speakProgress('后台正在读网页。',{caption:true,source:'task-progress'});
 assert.deepEqual(socket.sent.filter(x=>x.type==='speech_text_buffer.commit').map(x=>x.text),['后台正在读网页。']);assert.equal(texts.length,0);
 socket.message({type:'response.output_audio.started',response_id:'stage',tts_type:'chat_tts_text'});
 socket.message({type:'response.output_audio.delta',response_id:'stage',delta:floatAudio([.1])});
 assert.deepEqual(texts,[['assistant','后台正在读网页。',true,'task-progress']]);bridge.close();
});

test('native full-duplex recognition can yield reversibly without cancelling an answer or backend work',async()=>{
 const socket=new FakeSocket(),speech=[],details=[],clears=[],audio=[];
 const bridge=new SeeduplexRealtimeVoiceBridge({providerConfig:{apiKey:'fixture-key'},nativeDuplex:true,
  onInputSpeech:(active,detail)=>{speech.push(active);if(!active)details.push(detail);},onClearAudio:reason=>clears.push(reason),onAudio:bytes=>audio.push(bytes),onError:error=>assert.fail(error.message)},
  {createWebSocket:async()=>socket});
 const ready=bridge.connect();await new Promise(resolve=>setImmediate(resolve));socket.open();socket.message({type:'session.created'});await ready;
 socket.message({type:'response.output_audio.started',response_id:'old',tts_type:'default'});
 socket.message({type:'conversation.item.input_audio_transcription.started'});
 assert.deepEqual(speech,[true]);assert.deepEqual(clears,[]);assert(!socket.sent.some(e=>e.type==='response.cancel'));
 socket.message({type:'conversation.item.input_audio_transcription.completed',text:'嗯。'});
 socket.message({type:'response.output_audio.delta',response_id:'old',delta:floatAudio([.5])});
 assert.equal(audio.length,1,'the paused answer is retained when there is no replacement answer');assert.deepEqual(speech,[true,false]);
 socket.message({type:'conversation.item.input_audio_transcription.started'});
 socket.message({type:'conversation.item.input_audio_transcription.failed'});assert.deepEqual(speech,[true,false,true,false]);
 socket.message({type:'conversation.item.input_audio_transcription.completed',text:'  '});
 assert.deepEqual(details,[{recognized:true},{recognized:false},{recognized:false}]);
 socket.message({type:'response.canceled',response_id:'old'});assert.deepEqual(clears,['barge-in'],'a real upstream cancel still clears playback');
 bridge.close();
});

async function listeningAsideFixture(nativeDuplex=true){
 const socket=new FakeSocket(),audio=[],texts=[],events=[],clears=[];
 const bridge=new SeeduplexRealtimeVoiceBridge({providerConfig:{apiKey:'fixture'},nativeDuplex,
  onAudio:(b,m)=>audio.push({b,m}),onTranscript:(...t)=>texts.push(t),onClearAudio:()=>clears.push(true),onEvent:e=>events.push(e),onError:e=>assert.fail(e.message),onClose(){}},{createWebSocket:async()=>socket});
 const connect=bridge.connect();await new Promise(r=>setImmediate(r));socket.open();socket.message({type:'session.created'});await connect;
 return {socket,bridge,audio,texts,events,clears};
}
test('a native listening aside is not spoken and cannot displace the ongoing story or its response owner',async t=>{
 const f=await listeningAsideFixture();t.after(()=>f.bridge.close());const e=x=>f.socket.message(x);
 e({type:'response.output_audio.started',response_id:'story'});e({type:'response.output_audio.delta',response_id:'story',delta:floatAudio([.25])});
 e({type:'response.output_text.delta',response_id:'aside',delta:'（安静等候，'});
 e({type:'response.output_audio.started',response_id:'aside'});e({type:'response.output_audio.delta',response_id:'aside',delta:floatAudio([.9])});
 assert.equal(f.audio.length,1,'uncertain parenthesized PCM waits for disposition');
 e({type:'response.output_text.done',response_id:'aside',text:'（安静等候，不插话、不回应背景广播）'});
 e({type:'response.output_audio.delta',response_id:'aside',delta:floatAudio([.9])});
 e({type:'response.output_audio.delta',response_id:'story',delta:floatAudio([.2])});
 assert.deepEqual(f.audio.map(a=>a.m.responseId),['story','story']);assert.equal(f.bridge.audioResponseId,'story');assert.equal(f.texts.length,0);assert.equal(f.clears.length,0);
 assert(f.events.some(e=>e.type==='native.listening-aside'));
 e({type:'conversation.item.input_audio_transcription.completed',text:'现在说话的是谁？'});
 e({type:'response.output_text.done',response_id:'next',text:'小周'});e({type:'response.output_audio.started',response_id:'next'});e({type:'response.output_audio.delta',response_id:'next',delta:floatAudio([.4])});
 assert.equal(f.audio.at(-1).m.responseId,'next');assert(f.texts.some(t=>t[1]==='小周'));assert.equal(f.socket.sent.filter(e=>e.type==='session.create').length,1);
});
for(const text of ['（2+3）等于5。','（轻声）答案是五。','（安静的森林里有一只小鸟。）'])test('ordinary parenthesized content remains audible: '+text,async t=>{
 const f=await listeningAsideFixture();t.after(()=>f.bridge.close());f.socket.message({type:'response.output_text.delta',response_id:'normal',delta:text.slice(0,3)});
 f.socket.message({type:'response.output_audio.started',response_id:'normal'});f.socket.message({type:'response.output_audio.delta',response_id:'normal',delta:floatAudio([.25])});
 f.socket.message({type:'response.output_text.done',response_id:'normal',text});assert.equal(f.audio.length,1);assert(f.texts.some(t=>t[1]===text&&t[2]));
});
test('a requested verbatim aside and a non-native route are not treated as background decisions',async t=>{
 for(const native of [true,false]){
  const f=await listeningAsideFixture(native);t.after(()=>f.bridge.close());f.socket.message({type:'conversation.item.input_audio_transcription.completed',text:'请逐字朗读括号里的安静等候。'});
  f.socket.message({type:'response.output_text.done',response_id:'read',text:'（安静等候，不插话）'});f.socket.message({type:'response.output_audio.started',response_id:'read'});f.socket.message({type:'response.output_audio.delta',response_id:'read',delta:floatAudio([.25])});
  assert.equal(f.audio.length,1);assert(!f.events.some(e=>e.type==='native.listening-aside'));
 }
});

test('listening aside variants are bounded to an entire quiet disposition',()=>{
 for(const value of ['（安静等着，不插话，等需要回应时再开口）','（安静等待）'])assert.equal(nativeListeningAside(value),true);
 for(const value of ['我先不说话','听起来像电视里的播报声呀','（安静等着）答案是五'])assert.equal(nativeListeningAside(value),false);
});

test('native replacement text retires playback before new PCM and cannot relabel an old tail',async()=>{
 const socket=new FakeSocket(),audio=[],clears=[],done=[];
 const bridge=new SeeduplexRealtimeVoiceBridge({providerConfig:{apiKey:'fixture'},nativeDuplex:true,
  onAudio:(bytes,metadata)=>audio.push({bytes,metadata}),onClearAudio:(reason,metadata)=>clears.push({reason,...metadata}),onResponseDone:e=>done.push(e),onError:e=>assert.fail(e.message)},
  {createWebSocket:async()=>socket});
 const ready=bridge.connect();await new Promise(resolve=>setImmediate(resolve));socket.open();socket.message({type:'session.created'});await ready;
 socket.message({type:'response.output_audio.started',response_id:'old',tts_type:'default'});
 socket.message({type:'response.output_audio.delta',response_id:'old',delta:floatAudio([.5])});
 socket.message({type:'response.output_audio.done',response_id:'old'});
 socket.message({type:'conversation.item.input_audio_transcription.started'});
 socket.message({type:'conversation.item.input_audio_transcription.completed',text:'换个问题。'});
 socket.message({type:'response.output_text.delta',response_id:'next',delta:'新问题的回答。'});
 assert.deepEqual(clears,[{reason:'response-replaced',retiredResponseId:'old'}],'accepted new response must clear the generated old queue before its PCM');
 socket.message({type:'response.output_audio.delta',response_id:'old',delta:floatAudio([.5])});
 socket.message({type:'response.output_audio.delta',delta:floatAudio([.5])});
 assert.equal(audio.length,1,'identified and anonymous tails of the retired TTS may not leak');
 socket.message({type:'response.output_audio.delta',response_id:'next',delta:floatAudio([-.5])});
 assert.equal(audio.at(-1).metadata.responseId,'next','a packet identity must not inherit the previous TTS start');
 socket.message({type:'response.output_audio.started',response_id:'next',tts_type:'default'});
 socket.message({type:'response.output_audio.started',response_id:'old',tts_type:'default'});
 socket.message({type:'response.output_audio.done',response_id:'old'});
 assert.equal(bridge.audioResponseId,'next');assert.equal(bridge.responseActive,true);assert.equal(done.length,1);
 socket.message({type:'response.output_audio.delta',delta:floatAudio([-.25])});
 assert.equal(audio.at(-1).metadata.responseId,'next');assert.equal(clears.length,1);
 assert(!socket.sent.some(e=>e.type==='response.cancel'),'replacement never cancels a background task or the new model reply');
 bridge.close();
});

test('native TTS start without response.created replaces a queue before its first PCM',async()=>{
 const socket=new FakeSocket(),clears=[],audio=[];
 const bridge=new SeeduplexRealtimeVoiceBridge({providerConfig:{apiKey:'fixture'},nativeDuplex:true,onClearAudio:(reason,metadata)=>clears.push({reason,...metadata}),onAudio:(_b,m)=>audio.push(m),onError:e=>assert.fail(e.message)}, {createWebSocket:async()=>socket});
 const ready=bridge.connect();await new Promise(resolve=>setImmediate(resolve));socket.open();socket.message({type:'session.created'});await ready;
 socket.message({type:'response.output_audio.started',response_id:'old',tts_type:'default'});
 socket.message({type:'response.output_audio.delta',response_id:'old',delta:floatAudio([.5])});
 socket.message({type:'response.output_audio.started',response_id:'next',tts_type:'default'});
 assert.deepEqual(clears,[{reason:'response-replaced',retiredResponseId:'old'}]);
 socket.message({type:'response.output_audio.delta',response_id:'old',delta:floatAudio([.5])});
 socket.message({type:'response.output_audio.delta',response_id:'next',delta:floatAudio([-.5])});
 assert.deepEqual(audio.map(x=>x.responseId),['old','next']);bridge.close();
});

test('an explicit old PCM packet can never acquire the newer TTS identity',async()=>{
 const socket=new FakeSocket(),audio=[];
 const bridge=new SeeduplexRealtimeVoiceBridge({providerConfig:{apiKey:'fixture'},nativeDuplex:true,onAudio:(_b,m)=>audio.push(m),onError:e=>assert.fail(e.message)}, {createWebSocket:async()=>socket});
 const ready=bridge.connect();await new Promise(resolve=>setImmediate(resolve));socket.open();socket.message({type:'session.created'});await ready;
 for(const id of ['old','next']){socket.message({type:'response.output_audio.started',response_id:id,tts_type:'default'});socket.message({type:'response.output_audio.delta',response_id:id,delta:floatAudio([.25])});}
 socket.message({type:'response.output_audio.delta',response_id:'old',delta:floatAudio([.5])});
 assert.deepEqual(audio.map(x=>x.responseId),['old','next'],'the late old PCM must be dropped, never relabelled next');bridge.close();
});

test('native old anonymous usage or cancel receipt cannot finish or clear a newer reply',async()=>{
 const socket=new FakeSocket(),clears=[],done=[];
 const bridge=new SeeduplexRealtimeVoiceBridge({providerConfig:{apiKey:'fixture'},nativeDuplex:true,onClearAudio:(reason,metadata)=>clears.push({reason,...metadata}),onResponseDone:e=>done.push(e),onError:e=>assert.fail(e.message)}, {createWebSocket:async()=>socket});
 const ready=bridge.connect();await new Promise(resolve=>setImmediate(resolve));socket.open();socket.message({type:'session.created'});await ready;
 socket.message({type:'response.output_audio.started',response_id:'old',tts_type:'default'});
 socket.message({type:'response.output_audio.done',response_id:'old'});
 socket.message({type:'response.output_text.delta',response_id:'next',delta:'新的回答'});
 socket.message({type:'response.done'});socket.message({type:'response.canceled'});socket.message({type:'response.output_audio.done'});
 assert.equal(done.length,1);assert.equal(clears.length,1);
 socket.message({type:'response.output_audio.started',response_id:'next',tts_type:'default'});
 socket.message({type:'response.done'});socket.message({type:'response.canceled'});
 assert.equal(bridge.responseActive,true);
 socket.message({type:'response.output_audio.done'});
 assert.equal(done.at(-1).responseId,'next');assert.equal(clears.length,1);bridge.close();
});

test("call e4ce15bb: late timers do not leave the caller's audio further and further behind", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const socket = new FakeSocket();
  const errors = [];
  const bridge = buildSeeduplexRealtimeVoiceProvider({ env: { VOLCENGINE_REALTIME_API_KEY: "k" }, createWebSocket: async () => socket })
    .createBridge({ providerConfig: { voice: "xiaohe" }, instructions: "", tools: [], onError: (error) => errors.push(error.message) });
  const connecting = bridge.connect();
  await Promise.resolve(); await Promise.resolve();
  socket.open(); socket.message({ type: "session.created" });
  await connecting;
  const frames = () => socket.sent.filter((event) => event.type === "input_audio_buffer.append").length;
  // Six minutes of microphone, 20 ms at a time (24 kHz in, 16 kHz out), on a process whose
  // timers fire in steps of 27 ms: every frame's timer is 7 ms late.
  const chunk = Buffer.alloc(960);
  let fed = 0;
  for (let now = 0; now < 360_000; now += 27) {
    while (fed * 20 <= now) { bridge.sendAudio(chunk); fed++; }
    t.mock.timers.tick(27);
  }
  assert.deepEqual(errors, []);
  assert.ok(fed - frames() < 25, `${fed - frames()} frames (20 ms each) are still waiting`);
});

test('the service ending the session itself is told apart from our own close, with what it said', async () => {
 const socket = new FakeSocket(), closes = [], diagnostics = [];
 const bridge = new SeeduplexRealtimeVoiceBridge({providerConfig: {apiKey: 'fixture-key'}, onAudio() {}, onError: e => assert.fail(e.message), onClose: reason => closes.push(reason), onDiagnostic: e => diagnostics.push(e)}, {createWebSocket: async () => socket});
 const connecting = bridge.connect(); await new Promise(resolve => setImmediate(resolve)); socket.open(); socket.message({type: 'session.created'}); await connecting;
 socket.message({type: 'session.closed', reason: 'max_duration', error: {code: 'E1001', message: 'limit'}, audio: 'x'.repeat(50)});
 assert.deepEqual(closes, ['upstream-closed']);
 const said = diagnostics.find(e => e.stage === 'upstream-closed');
 assert.deepEqual([said.reason, said['error.code'], said['error.message'], 'audio' in said], ['max_duration', 'E1001', 'limit', false]);
});

test('a session.closed answering our own close is an ordinary end', async () => {
 const socket = new FakeSocket(), closes = [], diagnostics = [];
 const bridge = new SeeduplexRealtimeVoiceBridge({providerConfig: {apiKey: 'fixture-key'}, onAudio() {}, onError: e => assert.fail(e.message), onClose: reason => closes.push(reason), onDiagnostic: e => diagnostics.push(e)}, {createWebSocket: async () => socket});
 const connecting = bridge.connect(); await new Promise(resolve => setImmediate(resolve)); socket.open(); socket.message({type: 'session.created'}); await connecting;
 bridge.close(); socket.message({type: 'session.closed'});
 assert.equal(closes.includes('upstream-closed'), false);
 assert.equal(diagnostics.some(e => e.stage === 'upstream-closed'), false);
});

async function playbackEchoFixture(isPlaybackEcho){
 const socket=new FakeSocket(),audio=[],texts=[],events=[],clears=[],speech=[];
 const bridge=new SeeduplexRealtimeVoiceBridge({providerConfig:{apiKey:'fixture'},nativeDuplex:true,isPlaybackEcho,
  onAudio:(b,m)=>audio.push(m.responseId),onTranscript:(...t)=>texts.push(t),onClearAudio:(reason,m)=>clears.push({reason,...m}),onEvent:e=>events.push(e),
  onInputSpeech:(active,detail)=>speech.push(active?'started':detail.recognized?'recognized':'stopped'),onError:e=>assert.fail(e.message),onClose(){}},{createWebSocket:async()=>socket});
 const connect=bridge.connect();await new Promise(r=>setImmediate(r));socket.open();socket.message({type:'session.created'});await connect;
 const e=x=>socket.message(x);
 // V's reply has been generated in full and is still playing on the phone.
 e({type:'response.output_text.delta',response_id:'story',delta:'海边的灯塔晚上会一闪一闪地亮。'});
 e({type:'response.output_audio.started',response_id:'story'});e({type:'response.output_audio.delta',response_id:'story',delta:floatAudio([.25])});
 e({type:'response.done',response:{id:'story',status:'completed'}});
 return {socket,bridge,audio,texts,events,clears,speech,e};
}

test('V\'s own voice heard back while its reply still plays neither replaces nor clears that reply',async t=>{
 const heard=[];const f=await playbackEchoFixture(text=>{heard.push(text);return text==='一闪一闪';});t.after(()=>f.bridge.close());
 f.e({type:'conversation.item.input_audio_transcription.started'});
 f.e({type:'conversation.item.input_audio_transcription.completed',transcript:'一闪一闪'});
 assert.deepEqual(heard,['一闪一闪']);assert.deepEqual(f.speech,['started','recognized']);
 assert.deepEqual(f.events.filter(x=>x.type==='native.playback-echo').map(x=>x.preservedResponseId),['story']);
 // The model answers the echo at once; that answer is never played and the story is not cleared.
 f.e({type:'response.output_text.delta',response_id:'echo-answer',delta:'对，一闪一闪的。'});
 f.e({type:'response.output_audio.started',response_id:'echo-answer'});f.e({type:'response.output_audio.delta',response_id:'echo-answer',delta:floatAudio([.5])});
 f.e({type:'response.output_text.done',response_id:'echo-answer',text:'对，一闪一闪的。'});
 assert.deepEqual(f.clears,[]);assert.deepEqual(f.audio,['story']);assert.equal(f.bridge.audioResponseId,'story');
 assert(f.events.some(x=>x.type==='native.playback-echo-reply'&&x.responseId==='echo-answer'));
 assert.deepEqual(f.texts.filter(([role])=>role==='user').map(([,text,,,meta])=>[text,meta.playbackEcho]),[['一闪一闪',true]]);
 assert(!f.texts.some(([role,text])=>role==='assistant'&&text.includes('对，')),'the answer to the echo is not captioned');
 assert(!f.socket.sent.some(x=>x.type==='response.cancel'));
 // The next real utterance replaces the story as before.
 f.e({type:'conversation.item.input_audio_transcription.started'});
 f.e({type:'conversation.item.input_audio_transcription.completed',transcript:'灯塔是谁修的'});
 f.e({type:'response.output_text.delta',response_id:'answer',delta:'是很久以前的人修的。'});
 assert.deepEqual(f.clears,[{reason:'response-replaced',retiredResponseId:'story'}]);
});

test('an utterance that is not echo interrupts the reply exactly as before',async t=>{
 const f=await playbackEchoFixture(()=>false);t.after(()=>f.bridge.close());
 f.e({type:'conversation.item.input_audio_transcription.started'});
 f.e({type:'conversation.item.input_audio_transcription.completed',transcript:'换个故事'});
 f.e({type:'response.output_text.delta',response_id:'next',delta:'好，讲一个新的。'});
 assert.deepEqual(f.clears,[{reason:'response-replaced',retiredResponseId:'story'}]);
 assert(!f.events.some(x=>x.type.startsWith('native.playback-echo')));
 assert.equal(f.texts.find(([role])=>role==='user')[4].playbackEcho,undefined);
});

test('a later answer is not mistaken for the answer to an earlier echo',async t=>{
 t.mock.timers.enable({apis:['Date','setInterval','setTimeout']});
 const f=await playbackEchoFixture(()=>true);t.after(()=>f.bridge.close());
 f.e({type:'conversation.item.input_audio_transcription.started'});
 f.e({type:'conversation.item.input_audio_transcription.completed',transcript:'灯塔'});
 t.mock.timers.tick(5_000); // the model said nothing back to the echo
 f.e({type:'response.output_text.delta',response_id:'later',delta:'还有一件事。'});
 assert.deepEqual(f.clears,[{reason:'response-replaced',retiredResponseId:'story'}]);
});

test('a burst after an uplink stall is fed without pausing the input on and off, and stale audio is dropped instead of ending the call',async t=>{
 t.mock.timers.enable({apis:['Date','setInterval','setTimeout']});
 const socket=new FakeSocket(),diagnostics=[],errors=[];
 const bridge=new SeeduplexRealtimeVoiceBridge({providerConfig:{apiKey:'fixture'},onAudio(){},onDiagnostic:e=>diagnostics.push(e),onError:e=>errors.push(e.message)},{createWebSocket:async()=>socket});
 const connect=bridge.connect();await Promise.resolve();await Promise.resolve();socket.open();socket.message({type:'session.created'});await connect;
 const frame=Buffer.alloc(960); // 20 ms of 24 kHz PCM16
 for(let i=0;i<50;i++){bridge.sendAudio(frame);t.mock.timers.tick(20);}
 // The phone's connection stalls for 13 s, then everything it recorded arrives at once.
 t.mock.timers.tick(13_000);
 assert.deepEqual(diagnostics.map(d=>d.stage),['input-paused']);
 for(let i=0;i<650;i++)bridge.sendAudio(frame);
 assert.deepEqual(errors,[],'the call goes on');
 assert(diagnostics.some(d=>d.stage==='input-resumed'));
 // While the kept backlog is fed, the input is not paused again; afterwards the stall is reported.
 for(let ms=0;ms<6_000;ms+=20)t.mock.timers.tick(20);
 bridge.sendAudio(frame);t.mock.timers.tick(1_000);bridge.sendAudio(frame);
 // Paused once for the stall, resumed for the burst, paused once more only when the kept
 // backlog had been fed and nothing new came (before: on and off four times a second).
 assert.deepEqual(diagnostics.map(d=>d.stage).slice(0,4),['input-paused','input-resumed','input-paused','input-burst']);
 const burst=diagnostics.find(d=>d.stage==='input-burst');
 assert(burst.stalledMs>=13_000,'how long the uplink was silent');
 assert(burst.arrivedMs>=12_000,'about as much audio as the silence arrived at once: recorded on the phone, held by the network');
 assert(burst.droppedMs>=8_000,'audio older than the kept backlog was dropped');
 const appended=socket.sent.filter(x=>x.type==='input_audio_buffer.append').length;
 assert(appended<50+260,'the model was not fed the whole stale burst');
});

async function lessonFixture(nativeDuplex,isPlaybackEcho=()=>false){
 const socket=new FakeSocket(),audio=[];
 const bridge=new SeeduplexRealtimeVoiceBridge({providerConfig:{apiKey:'fixture'},nativeDuplex,isPlaybackEcho,onAudio:(b,m)=>audio.push(m.responseId),onInputSpeech(){},onError:e=>assert.fail(e.message),onClose(){}},{createWebSocket:async()=>socket});
 const connect=bridge.connect();await new Promise(r=>setImmediate(r));socket.open();socket.message({type:'session.created'});await connect;
 bridge.speakProgress('灯塔每晚把光扫过海面，一圈又一圈。');
 socket.message({type:'response.output_audio.started',response_id:'lesson',tts_type:'chat_tts_text'});
 socket.message({type:'response.output_audio.delta',response_id:'lesson',delta:floatAudio([.5])});
 const cancels=()=>socket.sent.filter(e=>e.type==='response.cancel').length;
 const more=()=>socket.message({type:'response.output_audio.delta',response_id:'lesson',delta:floatAudio([.4])});
 return {socket,bridge,audio,cancels,more,e:x=>socket.message(x)};
}

test('on a native duplex call a lesson is not cut off when recognition starts, only by a recognised utterance',async t=>{
 const f=await lessonFixture(true);t.after(()=>f.bridge.close());
 f.e({type:'conversation.item.input_audio_transcription.started'});
 assert.equal(f.cancels(),0,'the first sound does not cancel the lesson');f.more();assert.equal(f.audio.length,2);
 f.e({type:'conversation.item.input_audio_transcription.completed',transcript:'  '});
 assert.equal(f.cancels(),0,'nothing recognised: the lesson goes on');f.more();assert.equal(f.audio.length,3);
 f.e({type:'conversation.item.input_audio_transcription.started'});f.e({type:'conversation.item.input_audio_transcription.failed'});
 assert.equal(f.cancels(),0);
 f.e({type:'conversation.item.input_audio_transcription.started'});
 f.e({type:'conversation.item.input_audio_transcription.completed',transcript:'等一下，那灯塔是谁修的？'});
 assert.equal(f.cancels(),1,'a real utterance stops the lesson');f.more();assert.equal(f.audio.length,3,'and its tail');
});

test('V\'s own voice coming back during a lesson does not cancel it',async t=>{
 const f=await lessonFixture(true,()=>true);t.after(()=>f.bridge.close());
 f.e({type:'conversation.item.input_audio_transcription.started'});
 f.e({type:'conversation.item.input_audio_transcription.completed',transcript:'一圈'});
 assert.equal(f.cancels(),0);f.more();assert.equal(f.audio.length,2);
});

test('without native duplex a lesson still stops at the first sound, as before',async t=>{
 const f=await lessonFixture(false);t.after(()=>f.bridge.close());
 f.e({type:'conversation.item.input_audio_transcription.started'});
 assert.equal(f.cancels(),1);
});

test("SeedRealtime: a lesson its recognizer stopped before any of it was made is all still to be said, unless another answer is heard first; SeedDuplex's is left as before", async () => {
  const run = async ({ forcedTurnEnd = true, overtaken = false } = {}) => {
    const socket = new FakeSocket();
    const bridge = new SeeduplexRealtimeVoiceBridge({ providerConfig: { apiKey: "fixture" }, nativeDuplex: true, forcedTurnEnd,
      onAudio() {}, onInputSpeech() {}, onError: (e) => assert.fail(e.message), onClose() {} }, { createWebSocket: async () => socket });
    const connect = bridge.connect(); await new Promise((r) => setImmediate(r)); socket.open(); socket.message({ type: "session.created" }); await connect;
    const lesson = "灯塔每晚把光扫过海面，一圈又一圈。守灯的人记下每艘经过的船，听着海浪声，天亮了才回屋去睡觉。";
    bridge.speakProgress(lesson);
    socket.message({ type: "response.output_audio.started", response_id: "lesson", tts_type: "chat_tts_text" });
    socket.message({ type: "conversation.item.input_audio_transcription.started" });
    if (overtaken) {
      socket.message({ type: "response.output_audio.started", response_id: "answer", tts_type: "default" });
      socket.message({ type: "response.output_audio.delta", response_id: "answer", delta: floatAudio([.5]) });
    }
    const early = bridge.haltedSpeech();
    await new Promise((r) => setTimeout(r, 1_600));
    try { return { early, halted: bridge.haltedSpeech() }; } finally { bridge.close(); }
  };
  const stopped = await run();
  assert.equal(stopped.early, null, "not yet: it may still begin");
  assert.equal(stopped.halted?.unheard, true);
  assert.equal(stopped.halted?.remaining, "灯塔每晚把光扫过海面，一圈又一圈。守灯的人记下每艘经过的船，听着海浪声，天亮了才回屋去睡觉。");
  assert.equal((await run({ overtaken: true })).halted, null, "V went on to another answer");
  assert.equal((await run({ forcedTurnEnd: false })).halted, null, "SeedDuplex: as before");
});

test("the page's voice choices are speakers this provider maps, the default first, and nothing else is a caller's choice", () => {
  assert.equal(SEEDUPLEX_VOICE_CHOICES[0].id, SEEDUPLEX_VOICE);
  assert.equal(seeduplexVoice(), "xiaohe");
  for (const { id, label } of SEEDUPLEX_VOICE_CHOICES) {
    assert.match(SEEDUPLEX_VOICES[id], /^zh_(?:female|male)_[a-z0-9]+_uranus_bigtts$/);
    // "name · trait": Settings shows the two parts apart.
    assert.match(label, /^\S+ · \S+$/u);
    assert.equal(seeduplexVoice(id), id);
    assert.equal(buildSeeduplexSession({ model: SEEDUPLEX_MODEL, voice: id }, { tools: [] }).session.audio.output.voice, SEEDUPLEX_VOICES[id]);
  }
  assert.equal(new Set(SEEDUPLEX_VOICE_CHOICES.map(choice => SEEDUPLEX_VOICES[choice.id])).size, SEEDUPLEX_VOICE_CHOICES.length);
  // Mapped for the provider but not offered, another model's voice, a raw speaker id, nothing at all.
  for (const voice of ["companion", "sol", "zh_female_vv_uranus_bigtts", "", null]) assert.throws(() => seeduplexVoice(voice), /豆包音色/u);
});

// Seeduplex answers speech only (a text item is history; `response.create` ends the session), and reads
// history added mid-call from the turn after next. A typed message goes as the caller's own turn, said
// aloud, after an empty turn that lets it read its exact words (and the screen) as history.
test('a typed message is the caller\'s committed speech turn, after an empty turn that lets it read its exact words',async t=>{
 const f=await listeningAsideFixture();t.after(()=>f.bridge.close());
 const speech=[],captions=[];f.bridge.request.onInputSpeech=(active,detail)=>speech.push([active,detail]);f.bridge.request.onInputCaption=text=>captions.push(text);
 f.bridge.request.isPlaybackEcho=()=>true;
 const sent=()=>f.socket.sent.slice(f.socket.sent.findIndex(e=>e.type==='session.create')+1);
 const audio=Buffer.alloc(640*3+322,1);
 assert.equal(await f.bridge.sendTypedSpeech('  ',audio),false);
 const giving=f.bridge.sendTypedSpeech('看一下 https://example.test/a',Promise.resolve(audio));
 let events=sent();
 assert.equal(events[0].type,'conversation.item.create');assert.deepEqual(events[0].items.map(item=>item.role),['user','assistant']);
 assert(events[0].items[0].content[0].text.endsWith('看一下 https://example.test/a'));
 assert.deepEqual(events.slice(1).map(e=>e.type),['input_audio_buffer.commit'],'the empty turn first, and nothing of the message yet');
 f.socket.message({type:'response.done'});assert.equal(sent().length,2,'a reply that ended before the empty turn was taken is not its answer');
 f.socket.message({type:'input_audio_buffer.committed'});f.socket.message({type:'response.done'});
 assert.equal(await giving,true);
 events=sent().slice(2);
 const appended=events.filter(e=>e.type==='input_audio_buffer.append');
 assert.equal(appended.length,4);assert.equal(Buffer.concat(appended.map(e=>Buffer.from(e.audio,'base64'))).length,audio.length);
 assert.equal(events.at(-1).type,'input_audio_buffer.commit');
 assert(!f.socket.sent.some(e=>e.type==='response.create'),'never sent: an unknown event that ends the session');
 f.socket.message({type:'conversation.item.input_audio_transcription.started',item_id:'typed'});
 f.socket.message({type:'conversation.item.input_audio_transcription.delta',item_id:'typed',delta:'看一下 HTTPS'});
 f.socket.message({type:'conversation.item.input_audio_transcription.completed',item_id:'typed',text:'看一下 HTTPS example 点 test'});
 assert.deepEqual(speech,[[true,{typed:true}],[false,{recognized:true,typed:true}]]);
 assert.deepEqual(captions,[],'no live caption of the recognised words: it is shown as typed');
 assert.equal(f.texts.filter(t=>t[0]==='user').length,0,'the typed words are the caption; the recognised ones are not reported');
 assert(!f.events.some(e=>e.type==='native.playback-echo'),'the caller\'s typed words are never V\'s echo');
 f.socket.message({type:'conversation.item.input_audio_transcription.completed',text:'接着说的话'});
 assert.deepEqual(f.texts.filter(t=>t[0]==='user').map(t=>t[1]),['接着说的话']);
});

test('an empty turn that is never answered does not hold a typed message for long',async t=>{
 const socket=new FakeSocket(),texts=[];
 const bridge=new SeeduplexRealtimeVoiceBridge({providerConfig:{apiKey:'fixture'},nativeDuplex:true,onAudio(){},onTranscript:(...x)=>texts.push(x),onError:e=>assert.fail(e.message),onClose(){}},{createWebSocket:async()=>socket,typedFlushMs:20});
 t.after(()=>bridge.close());
 const connect=bridge.connect();await new Promise(r=>setImmediate(r));socket.open();socket.message({type:'session.created'});await connect;
 assert.equal(await bridge.sendTypedSpeech('你好',Buffer.alloc(1280,1)),true);
 assert.deepEqual(socket.sent.filter(e=>e.type==='input_audio_buffer.commit').length,2);
 // Speech that came out too short, or not at all, is not given.
 assert.equal(await bridge.sendTypedSpeech('你好',Buffer.alloc(10)),false);
 const refused=Promise.reject(Error('refused'));refused.catch(()=>{});
 await assert.rejects(bridge.sendTypedSpeech('你好',refused),/refused/u);
 assert.equal(socket.sent.filter(e=>e.type==='input_audio_buffer.append').length,2);
});

test('typing while V speaks stops V, and a reconnect forgets a typed turn that was never recognised',async t=>{
 const f=await listeningAsideFixture();t.after(()=>f.bridge.close());
 f.socket.message({type:'response.created',response_id:'talking'});
 const giving=f.bridge.sendTypedSpeech('停一下',Buffer.alloc(1280,1));
 assert.equal(f.clears.length,1);assert(f.socket.sent.some(e=>e.type==='response.cancel'));
 f.socket.message({type:'input_audio_buffer.committed'});f.socket.message({type:'response.done'});await giving;
 f.socket.message({type:'session.created'});assert.equal(f.bridge.typedTurns,0);
 f.socket.message({type:'conversation.item.input_audio_transcription.completed',text:'真的说出来的话'});
 assert.deepEqual(f.texts.filter(t=>t[0]==='user').map(t=>t[1]),['真的说出来的话']);
});

// SeedRealtime is SeedDuplex's dialogue with pictures (raw API 12/06): the same adapter with its profile.
async function seedRealtimeBridge(request = {}) {
  const sockets = [], urls = [], headers = [];
  const bridge = new SeeduplexRealtimeVoiceBridge({providerConfig: {model: "1.3.0.0", apiKey: "k"}, instructions: "你是 V。", onError: error => assert.fail(error.message), onClose() {}, ...request},
    {profile: {...SEED_REALTIME_PROFILE, speaker: "zh_female_vv_jupiter_bigtts"}, reconnectDelayMs: 0,
      createWebSocket: async (url, options) => { const socket = new FakeSocket(); sockets.push(socket); urls.push(url); headers.push(options.headers); return socket; }});
  const connecting = bridge.connect();
  await new Promise(resolve => setImmediate(resolve));
  sockets[0].open();
  sockets[0].message({type: "session.created", session: {id: "dialog-1"}});
  await connecting;
  return {bridge, sockets, urls, headers};
}

test("SeedRealtime goes through SeedDuplex's adapter: its address, model, voice and the camera's video", async () => {
  const {sockets, urls, headers} = await seedRealtimeBridge();
  assert.deepEqual(urls, [SEED_REALTIME_UPSTREAM]);
  assert.equal(headers[0]["X-Api-Key"], "k");
  assert.equal(headers[0]["X-Api-Resource-Id"], undefined);
  const create = sockets[0].sent.find(event => event.type === "session.create");
  assert.equal(create.session.model, "1.3.0.0");
  assert.equal(create.session.audio.output.voice, "zh_female_vv_jupiter_bigtts");
  // The output asked for as SeedDuplex asks: the same float32 frames come back.
  assert.equal(create.session.audio.output.format.type, "pcm");
  assert.deepEqual(create.extension, {video: {frame_format: "JPEG", frame_rate: 2}, extra: {enable_proactive_speak: false}});
  // SeedDuplex itself is unchanged: no video, its own model.
  const duplex = buildSeeduplexSession({voice: "xiaohe"}, {instructions: "x"});
  assert.equal(duplex.extension, undefined);
  assert.equal(duplex.session.model, SEEDUPLEX_MODEL);
  assert.throws(() => buildSeeduplexSession({model: "1.3.0.0"}, {}), /Unsupported Seeduplex model/);
});

test("SeedRealtime on SeedDuplex's adapter: live frames at most two a second, a photo chosen while V answers waits for the caller", async () => {
  const {bridge, sockets} = await seedRealtimeBridge();
  const images = () => sockets[0].sent.filter(event => event.type === "input_image_buffer.append");
  assert.equal(bridge.sendImage(Buffer.from("frame-1")), true);
  assert.equal(bridge.sendImage(Buffer.from("frame-2")), false);
  assert.deepEqual(images().map(event => Buffer.from(event.image, "base64").toString()), ["frame-1"]);
  // V is answering: the photo is the next question's.
  sockets[0].message({type: "response.output_audio.started", response_id: "r1", tts_type: "default"});
  assert.equal(bridge.sendImage(Buffer.from("photo"), {still: true}), true);
  assert.equal(images().length, 1);
  sockets[0].message({type: "conversation.item.input_audio_transcription.started", item_id: "u1"});
  assert.equal(Buffer.from(images().at(-1).image, "base64").toString(), "photo");
  // A frame held back while the caller's audio was late is shown when they start to speak.
  bridge.holdFrame(Buffer.from("held"));
  sockets[0].message({type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "这是什么"});
  sockets[0].message({type: "conversation.item.input_audio_transcription.started", item_id: "u2"});
  assert.equal(Buffer.from(images().at(-1).image, "base64").toString(), "held");
  // SeedDuplex itself takes no pictures.
  const plain = new SeeduplexRealtimeVoiceBridge({providerConfig: {voice: "xiaohe"}}, {});
  assert.equal(plain.sendImage(Buffer.from("x")), false);
});

test("SeedRealtime on SeedDuplex's adapter: 主动说话 on opens a new dialog with what was said; off goes back to the same", async () => {
  const transcripts = [];
  const {bridge, sockets} = await seedRealtimeBridge({onTranscript: (...args) => transcripts.push(args)});
  sockets[0].message({type: "conversation.item.input_audio_transcription.started", item_id: "u1"});
  sockets[0].message({type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "看看我的桌子"});
  assert.equal(transcripts.length, 1);
  const switching = bridge.setProactive(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sockets.length, 2);
  sockets[1].open();
  const create = sockets[1].sent.find(event => event.type === "session.create");
  assert.equal(create.session.id, undefined);
  assert.equal(create.extension.extra.enable_proactive_speak, true);
  assert.match(create.session.instructions, /用户：看看我的桌子/);
  sockets[1].message({type: "session.created", session: {id: "dialog-2"}});
  assert.equal(await switching, true);
  const off = bridge.setProactive(false);
  await new Promise(resolve => setImmediate(resolve));
  sockets[2].open();
  const again = sockets[2].sent.find(event => event.type === "session.create");
  assert.equal(again.session.id, "dialog-2");
  assert.equal(again.extension.extra.enable_proactive_speak, false);
  sockets[2].message({type: "session.created", session: {id: "dialog-2"}});
  assert.equal(await off, false);
});

test("SeedRealtime on SeedDuplex's adapter with 主动说话 on: a steady two frames a second, a photo kept until its question is in, and the model's own turns told from the caller's", async t => {
  const transcripts = [], captions = [];
  const {bridge, sockets} = await seedRealtimeBridge({onTranscript: (...args) => transcripts.push(args), onInputCaption: text => captions.push(text)});
  const realNow = Date.now; let now = realNow(); Date.now = () => now; t.after(() => { Date.now = realNow; });
  const switching = bridge.setProactive(true);
  await new Promise(resolve => setImmediate(resolve));
  sockets[1].open(); sockets[1].message({type: "session.created", session: {id: "dialog-2"}});
  assert.equal(await switching, true);
  const socket = sockets[1];
  const images = () => socket.sent.filter(event => event.type === "input_image_buffer.append").map(event => Buffer.from(event.image, "base64").toString());
  // One 20 ms frame of the caller's line (24 kHz PCM16), quiet or loud, with the clock moved on.
  const frame = (ms, loud = false) => { now += ms; const pcm = Buffer.alloc(960); if (loud) for (let i = 0; i < 480; i++) pcm.writeInt16LE(i % 2 ? 8000 : -8000, i * 2); bridge.sendAudio(pcm); };
  // The phone's one frame a second is shown again in between.
  assert.equal(bridge.sendImage(Buffer.from("live-1")), true);
  frame(250); assert.deepEqual(images(), ["live-1"]);
  frame(260); assert.deepEqual(images(), ["live-1", "live-1"]);
  frame(510); assert.deepEqual(images(), ["live-1", "live-1", "live-1"]);
  // A camera that stopped is not shown on.
  frame(7_000); frame(510); assert.equal(images().length, 3);
  // A chosen photo goes again, for ten seconds.
  assert.equal(bridge.sendImage(Buffer.from("photo"), {still: true}), true);
  frame(510); frame(510); assert.deepEqual(images().slice(-3), ["photo", "photo", "photo"]);
  frame(10_000); const sent = images().length; frame(510); assert.equal(images().length, sent);
  // A turn on a silent line is the model's own: no draft, kept apart from the caller's words.
  socket.message({type: "conversation.item.input_audio_transcription.started", item_id: "own-1"});
  socket.message({type: "conversation.item.input_audio_transcription.delta", item_id: "own-1", delta: "你"});
  socket.message({type: "conversation.item.input_audio_transcription.completed", item_id: "own-1", transcript: "你"});
  assert.deepEqual(captions.filter(Boolean), []);
  assert.deepEqual(transcripts.at(-1).slice(0, 2), ["user", "你"]);
  assert.equal(transcripts.at(-1)[4].own, true);
  // The caller's own voice makes it theirs.
  for (let i = 0; i < 8; i++) frame(20, true);
  socket.message({type: "conversation.item.input_audio_transcription.started", item_id: "u-2"});
  socket.message({type: "conversation.item.input_audio_transcription.delta", item_id: "u-2", delta: "这是几"});
  socket.message({type: "conversation.item.input_audio_transcription.completed", item_id: "u-2", transcript: "这是几"});
  assert.deepEqual(captions.filter(Boolean), ["这是几"]);
  assert.equal(transcripts.at(-1)[4].own, undefined);
});

test("an answer the service begins and then abandons, sending nothing more, is reconnected to the same conversation (call 15376af1)", async () => {
  const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
  const sockets = [], stages = [];
  const bridge = new SeeduplexRealtimeVoiceBridge({
    providerConfig: { apiKey: "k" }, instructions: "规则", nativeDuplex: true,
    onAudio() {}, onClearAudio() {}, onClose() {}, onError() {},
    onDiagnostic: (event) => stages.push(event.category ?? event.stage),
  }, { createWebSocket: async () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }, reconnectDelayMs: 0, speechStallMs: 150 });
  const connecting = bridge.connect();
  await tick();
  sockets[0].open();sockets[0].message({ type: "session.created", session: { id: "s1" } });
  await connecting;
  const frames = setInterval(() => bridge.sendAudio(Buffer.alloc(640)), 20);
  try {
    // A healthy answer that ends is never touched, however long the quiet after it.
    sockets[0].message({ type: "response.created", response_id: "a" });
    sockets[0].message({ type: "response.output_audio.started", response_id: "a", tts_type: "default" });
    sockets[0].message({ type: "response.output_audio.done", response_id: "a" });
    await tick(400);
    assert.equal(sockets.length, 1);
    // The phone still plays V: no reconnect would clear it.
    bridge.playbackState(true);
    sockets[0].message({ type: "response.created", response_id: "b" });
    sockets[0].message({ type: "response.output_audio.started", response_id: "b", tts_type: "default" });
    await tick(400);
    assert.equal(sockets.length, 1);
    // Played out, and the service still sends nothing: reconnected, resuming the same session.
    bridge.playbackState(false);
    assert.ok(await (async () => { for (let i = 0; i < 100 && sockets.length < 2; i++) await tick(10); return sockets.length === 2; })(), "reconnected");
    assert.ok(stages.includes("upstream-stall"));
    sockets[1].open();
    assert.equal(sockets[1].sent.find((event) => event.type === "session.create").session.id, "s1", "the same conversation");
  } finally { clearInterval(frames); bridge.close(); }
});

test("a reply opened for each caller turn does not keep a stopped answer from being taken for stalled (candidate ff23aaa5)", async () => {
  const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
  const sockets = [], stages = [];
  const bridge = new SeeduplexRealtimeVoiceBridge({
    providerConfig: { apiKey: "k" }, instructions: "规则", nativeDuplex: true,
    onAudio() {}, onClearAudio() {}, onClose() {}, onError() {},
    onDiagnostic: (event) => stages.push(event.category ?? event.stage),
  }, { createWebSocket: async () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }, reconnectDelayMs: 0, speechStallMs: 300, replyStallMs: 60_000, stuckTurnMs: 60_000 });
  const connecting = bridge.connect();
  await tick();
  sockets[0].open();sockets[0].message({ type: "session.created", session: { id: "s1" } });
  await connecting;
  const frames = setInterval(() => bridge.sendAudio(Buffer.alloc(640)), 20);
  try {
    sockets[0].message({ type: "response.created", response_id: "a" });
    sockets[0].message({ type: "response.output_audio.started", response_id: "a", tts_type: "default" });
    // Then only replies opened, every 100 ms, none of them saying anything: the answer still stands still.
    for (let i = 0; i < 20 && sockets.length === 1; i++) { await tick(100); sockets.at(-1).message({ type: "response.created", response_id: `r${i}` }); }
    assert.equal(sockets.length, 2, "reconnected while the replies kept being opened");
    assert.ok(stages.includes("upstream-stall"));
  } finally { clearInterval(frames); bridge.close(); }
});

test("a reply the service opens and never says a word of, on a quiet line, is reconnected to the same conversation (candidate ff23aaa5, production d1b04a4d)", async () => {
  const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
  const sockets = [], stages = [];
  const bridge = new SeeduplexRealtimeVoiceBridge({
    providerConfig: { apiKey: "k" }, instructions: "规则", nativeDuplex: true,
    onAudio() {}, onClearAudio() {}, onClose() {}, onError() {},
    onDiagnostic: (event) => stages.push(event.category ?? event.stage),
  }, { createWebSocket: async () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }, reconnectDelayMs: 0, replyStallMs: 200, stuckQuietMs: 100, speechStallMs: 60_000, stuckTurnMs: 60_000 });
  const connecting = bridge.connect();
  await tick();
  sockets[0].open();sockets[0].message({ type: "session.created", session: { id: "s1" } });
  await connecting;
  let loud = false;
  const frames = setInterval(() => bridge.sendAudio(audio24k(Array.from({length: 480}, (_, i) => loud ? (i % 2 ? 9000 : -9000) : 0))), 20);
  try {
    // A reply that answers, however late its done, is never touched.
    sockets[0].message({ type: "response.created", response_id: "a" });
    await tick(100);
    sockets[0].message({ type: "response.output_text.delta", response_id: "a", delta: "好" });
    await tick(400);
    assert.equal(sockets.length, 1);
    sockets[0].message({ type: "response.done", response_id: "a" });
    // The caller still talking after a reply opened: the service is waiting for them, not stalled.
    loud = true;
    sockets[0].message({ type: "response.created", response_id: "b" });
    await tick(400);
    assert.equal(sockets.length, 1, "a caller still speaking is never cut off");
    // The caller stops, and the reply still says nothing: reconnected, resuming the same session.
    loud = false;
    assert.ok(await (async () => { for (let i = 0; i < 100 && sockets.length < 2; i++) await tick(10); return sockets.length === 2; })(), "reconnected");
    assert.ok(stages.includes("reply-stall"));
    sockets[1].open();
    assert.equal(sockets[1].sent.find((event) => event.type === "session.create").session.id, "s1", "the same conversation");
  } finally { clearInterval(frames); bridge.close(); }
});

test("caller turns that keep coming, each reply opened and cancelled without a word, are reconnected; one empty reply is not (candidate d0a8a370)", async () => {
  const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
  const sockets = [], stages = [];
  const bridge = new SeeduplexRealtimeVoiceBridge({
    providerConfig: { apiKey: "k" }, instructions: "规则", nativeDuplex: true,
    onAudio() {}, onClearAudio() {}, onClose() {}, onError() {},
    onDiagnostic: (event) => stages.push(event.category ?? event.stage),
  }, { createWebSocket: async () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }, reconnectDelayMs: 0, replyStallMs: 300, stuckQuietMs: 50, speechStallMs: 60_000, stuckTurnMs: 60_000 });
  const connecting = bridge.connect();
  await tick();
  sockets[0].open();sockets[0].message({ type: "session.created", session: { id: "s1" } });
  await connecting;
  const frames = setInterval(() => bridge.sendAudio(Buffer.alloc(640)), 20);
  try {
    // One reply the service closes without a word (a typed turn's empty answer): left alone.
    sockets[0].message({ type: "response.created", response_id: "e" });
    sockets[0].message({ type: "response.done", response_id: "e" });
    await tick(600);
    assert.equal(sockets.length, 1, "one empty reply is the service's own choice");
    sockets[0].message({ type: "response.output_text.delta", response_id: "x", delta: "好" });
    // Then a caller turn every 100 ms, each reply cancelled by the next, none saying a word.
    for (let i = 0; i < 20 && sockets.length === 1; i++) {
      sockets[0].message({ type: "conversation.item.input_audio_transcription.completed", item_id: `u${i}`, transcript: "我爸血压高" });
      sockets[0].message({ type: "response.created", response_id: `r${i}` });
      await tick(50);
      sockets[0].message({ type: "response.canceled", response_id: `r${i}` });
      await tick(50);
    }
    assert.equal(sockets.length, 2, "reconnected while the turns kept coming");
    assert.ok(stages.includes("reply-stall"));
  } finally { clearInterval(frames); bridge.close(); }
});

test("a caller turn opened over a reply the service still holds open, and never finished, is reconnected to the same conversation (calls e1f64384, 15376af1)", async () => {
  const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
  const sockets = [], stages = [], speech = [], closed = [], events = [];
  const bridge = new SeeduplexRealtimeVoiceBridge({
    providerConfig: { apiKey: "k" }, instructions: "规则", nativeDuplex: true,
    onAudio() {}, onClearAudio() {}, onClose() {}, onError() {},
    onInputSpeech: (active, detail) => speech.push([active, detail?.recognized]),
    onReplyClosed: () => closed.push(Date.now()),
    onEvent: (event) => events.push(event.type),
    onDiagnostic: (event) => stages.push(event.category ?? event.stage),
  }, { createWebSocket: async () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }, reconnectDelayMs: 0, stuckTurnMs: 150, speechStallMs: 60_000 });
  const connecting = bridge.connect();
  await tick();
  sockets[0].open();sockets[0].message({ type: "session.created", session: { id: "s1" } });
  await connecting;
  const frames = setInterval(() => bridge.sendAudio(Buffer.alloc(640)), 20);
  const started = (id) => sockets.at(-1).message({ type: "conversation.item.input_audio_transcription.started", item_id: id });
  try {
    // People talking on while V is quiet are waited for, however long (f07c7da7: 44 s, answered when they stopped).
    started("u-1");
    await tick(400);
    sockets[0].message({ type: "conversation.item.input_audio_transcription.completed", item_id: "u-1", transcript: "我来讲" });
    assert.equal(sockets.length, 1);
    // A turn over V's reply that the service cancels at once (what it does on the raw API) is a healthy one.
    sockets[0].message({ type: "response.created", response_id: "a" });
    sockets[0].message({ type: "response.output_audio.started", response_id: "a", tts_type: "default" });
    sockets[0].message({ type: "response.canceled", response_id: "a" });
    started("u-2");
    await tick(400);
    sockets[0].message({ type: "conversation.item.input_audio_transcription.failed", item_id: "u-2" });
    assert.equal(sockets.length, 1);
    // A turn over a reply still open, while the phone still plays V: nothing that would clear it.
    bridge.playbackState(true);
    sockets[0].message({ type: "response.created", response_id: "b" });
    sockets[0].message({ type: "response.output_audio.started", response_id: "b", tts_type: "chat_tts_text" });
    started("u-3");
    await tick(400);
    assert.equal(sockets.length, 1);
    // Played out, the turn still open and the reply never closed: reconnected to the same conversation.
    bridge.playbackState(false);
    assert.ok(await (async () => { for (let i = 0; i < 100 && sockets.length < 2; i++) await tick(10); return sockets.length === 2; })(), "reconnected");
    assert.ok(stages.includes("turn-stuck"));
    // The turn and the reply went with the old connection: the call no longer counts the caller as speaking.
    assert.deepEqual(speech.at(-1), [false, false]);
    assert.ok(events.includes("input_audio_buffer.speech_stopped"));
    assert.equal(bridge.replyOpen(), false);
    assert.ok(closed.length >= 1);
    sockets[1].open();
    assert.equal(sockets[1].sent.find((event) => event.type === "session.create").session.id, "s1", "the same conversation");
    sockets[1].message({ type: "session.created", session: { id: "s1" } });
    // A reply begun within the first second of a turn counts as open when it began (15376af1: 0.1 s apart).
    started("u-4");
    sockets[1].message({ type: "response.created", response_id: "c" });
    assert.ok(await (async () => { for (let i = 0; i < 100 && sockets.length < 3; i++) await tick(10); return sockets.length === 3; })(), "reconnected again");
  } finally { clearInterval(frames); bridge.close(); }
});

test("a stuck caller turn never uses the last reconnect: the call is not ended for it", async () => {
  const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
  const sockets = [], errors = [];
  const bridge = new SeeduplexRealtimeVoiceBridge({
    providerConfig: { apiKey: "k" }, instructions: "规则", nativeDuplex: true,
    onAudio() {}, onClearAudio() {}, onClose() {}, onError: (error) => errors.push(error),
  }, { createWebSocket: async () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }, reconnectDelayMs: 0, stuckTurnMs: 100, speechStallMs: 60_000, maxReconnectAttempts: 1 });
  const connecting = bridge.connect();
  await tick();
  sockets[0].open();sockets[0].message({ type: "session.created", session: { id: "s1" } });
  await connecting;
  const frames = setInterval(() => bridge.sendAudio(Buffer.alloc(640)), 20);
  try {
    sockets[0].message({ type: "response.created", response_id: "a" });
    sockets[0].message({ type: "conversation.item.input_audio_transcription.started", item_id: "u-1" });
    assert.ok(await (async () => { for (let i = 0; i < 100 && sockets.length < 2; i++) await tick(10); return sockets.length === 2; })(), "reconnected once");
    sockets[1].open();sockets[1].message({ type: "session.created", session: { id: "s1" } });
    sockets[1].message({ type: "response.created", response_id: "b" });
    sockets[1].message({ type: "conversation.item.input_audio_transcription.started", item_id: "u-2" });
    await tick(500);
    assert.equal(sockets.length, 2);
    assert.deepEqual(errors, []);
  } finally { clearInterval(frames); bridge.close(); }
});

test("the late done of an answer that was replaced leaves the new answer watched: stopped, it is reconnected (call fa27bd3b)", async () => {
  const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
  const run = async (watch) => {
    const sockets = [], stages = [];
    let bridge;
    bridge = new SeeduplexRealtimeVoiceBridge({
      providerConfig: { apiKey: "k" }, instructions: "规则", nativeDuplex: true,
      tools: [{ name: "process", description: "p", parameters: { type: "object", properties: {} } }],
      onAudio() {}, onClearAudio() {}, onClose() {}, onError() {},
      // A tool refused at once: its result is back before the answer to it has begun.
      onToolCall: (call) => bridge.submitToolResult(call.callId, { error: "只能管理本次电话发起的执行会话" }),
      onDiagnostic: (event) => stages.push(event.category ?? event.stage),
    }, { createWebSocket: async () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }, reconnectDelayMs: 0, ...watch });
    const connecting = bridge.connect();
    await tick();
    sockets[0].open(); sockets[0].message({ type: "session.created", session: { id: "s1" } });
    await connecting;
    const frames = setInterval(() => bridge.sendAudio(Buffer.alloc(640)), 20);
    try {
      const s = sockets[0];
      s.message({ type: "response.created", response_id: "a" });
      s.message({ type: "response.output_audio.started", response_id: "a", tts_type: "default" });
      s.message({ type: "conversation.item.input_audio_transcription.started", item_id: "u-1" });
      s.message({ type: "conversation.item.input_audio_transcription.completed", item_id: "u-1", transcript: "你看一下这个" });
      s.message({ type: "response.created", response_id: "t" });
      s.message({ type: "response.function_call_arguments.done", response_id: "t", items: [{ call_id: "p1", name: "process", arguments: "{}" }] });
      s.message({ type: "response.output_audio.started", response_id: "ans", tts_type: "default" });
      // The answer it replaced finishes now, after the new one began.
      s.message({ type: "response.output_audio.done", response_id: "a" });
      s.message({ type: "response.done", response_id: "a" });
      // The caller talks over the new answer, and the service sends nothing more.
      s.message({ type: "conversation.item.input_audio_transcription.started", item_id: "u-2" });
      for (let i = 0; i < 150 && sockets.length < 2; i++) await tick(10);
      return { reconnected: sockets.length === 2, stages };
    } finally { clearInterval(frames); bridge.close(); }
  };
  // Each watch on its own catches it: the answer that stopped, and the caller turn opened over it.
  const stall = await run({ speechStallMs: 150, stuckTurnMs: 60_000 });
  assert.ok(stall.reconnected, "the stalled answer is reconnected");
  assert.ok(stall.stages.includes("upstream-stall"));
  const turn = await run({ speechStallMs: 60_000, stuckTurnMs: 150 });
  assert.ok(turn.reconnected, "the turn over it is reconnected");
  assert.ok(turn.stages.includes("turn-stuck"));
});

test("a caller turn the service opens again every few hundred ms, while V's answer stands still, no longer keeps either watch from firing (call b293cddc)", async () => {
  const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
  const run = async (watch) => {
    const sockets = [], stages = [];
    const bridge = new SeeduplexRealtimeVoiceBridge({
      providerConfig: { apiKey: "k" }, instructions: "规则", nativeDuplex: true,
      onAudio() {}, onClearAudio() {}, onClose() {}, onError() {},
      onDiagnostic: (event) => stages.push(event.category ?? event.stage),
    }, { createWebSocket: async () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }, reconnectDelayMs: 0, ...watch });
    const connecting = bridge.connect();
    await tick();
    sockets[0].open(); sockets[0].message({ type: "session.created", session: { id: "s1" } });
    await connecting;
    const frames = setInterval(() => bridge.sendAudio(Buffer.alloc(640)), 20);
    // The same unfinished turn, opened again and again (b293cddc: every 0.4 s for 15 s).
    const reopen = setInterval(() => sockets[0].message({ type: "conversation.item.input_audio_transcription.started", item_id: "u" }), 30);
    try {
      sockets[0].message({ type: "response.created", response_id: "a" });
      sockets[0].message({ type: "response.output_audio.started", response_id: "a", tts_type: "default" });
      for (let i = 0; i < 150 && sockets.length < 2; i++) await tick(10);
      return { reconnected: sockets.length === 2, stages };
    } finally { clearInterval(reopen); clearInterval(frames); bridge.close(); }
  };
  const stall = await run({ speechStallMs: 200, stuckTurnMs: 60_000 });
  assert.ok(stall.reconnected && stall.stages.includes("upstream-stall"), "the answer that stopped is reconnected");
  const turn = await run({ speechStallMs: 60_000, stuckTurnMs: 200 });
  assert.ok(turn.reconnected && turn.stages.includes("turn-stuck"), "the turn that never finishes is reconnected");
});

test("a caller turn opened while V's line still plays on the phone, finished upstream, is reconnected once it never ends (call eb6f1e4b)", async () => {
  const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
  const run = async (playing) => {
    const sockets = [], stages = [];
    const bridge = new SeeduplexRealtimeVoiceBridge({
      providerConfig: { apiKey: "k" }, instructions: "规则", nativeDuplex: true,
      onAudio() {}, onClearAudio() {}, onClose() {}, onError() {},
      onDiagnostic: (event) => stages.push(event.category ?? event.stage),
    }, { createWebSocket: async () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }, reconnectDelayMs: 0, stuckTurnMs: 150, speechStallMs: 60_000 });
    const connecting = bridge.connect();
    await tick();
    sockets[0].open(); sockets[0].message({ type: "session.created", session: { id: "s1" } });
    await connecting;
    const frames = setInterval(() => bridge.sendAudio(Buffer.alloc(640)), 20);
    try {
      // A progress line: made upstream in a moment and closed there, still playing on a slow link.
      bridge.speakProgress("我再看下当时的上下文。");
      const s = sockets[0];
      s.message({ type: "response.created", response_id: "p" });
      s.message({ type: "response.output_audio.started", response_id: "p", tts_type: "chat_tts_text" });
      s.message({ type: "response.output_audio.done", response_id: "p" });
      s.message({ type: "response.done", response_id: "p" });
      bridge.playbackState(playing);
      s.message({ type: "conversation.item.input_audio_transcription.started", item_id: "u" });
      // The page stops playing for a moment, as it did between chunks.
      await tick(200); bridge.playbackState(false);
      for (let i = 0; i < 60 && sockets.length < 2; i++) await tick(10);
      return { reconnected: sockets.length === 2, stages };
    } finally { clearInterval(frames); bridge.close(); }
  };
  const heard = await run(true);
  assert.ok(heard.reconnected && heard.stages.includes("turn-stuck"), "the turn opened over V's voice on the phone is reconnected");
  // With nothing playing it is an ordinary long turn (someone talking at length): left alone.
  const quiet = await run(false);
  assert.equal(quiet.reconnected, false);
});

test("a caller still speaking is never cut as a stuck turn; once they stop and the turn stays open, it is (synthetic call ff9ca87b)", async () => {
  const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
  // A voiced frame (a tone well above the speech floor) and a silent one, 20 ms each.
  const voiced = Buffer.alloc(640); for (let i = 0; i < 320; i++) voiced.writeInt16LE(i % 20 < 10 ? 4000 : -4000, i * 2);
  const run = async ({ speakMs, completeAfterMs }) => {
    const sockets = [], stages = [];
    const bridge = new SeeduplexRealtimeVoiceBridge({
      providerConfig: { apiKey: "k" }, instructions: "规则", nativeDuplex: true,
      onAudio() {}, onClearAudio() {}, onClose() {}, onError() {},
      onDiagnostic: (event) => stages.push(event.category ?? event.stage),
    }, { createWebSocket: async () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }, reconnectDelayMs: 0, stuckTurnMs: 150, stuckQuietMs: 150, speechStallMs: 60_000 });
    const connecting = bridge.connect();
    await tick();
    sockets[0].open();sockets[0].message({ type: "session.created", session: { id: "s1" } });
    await connecting;
    const begun = Date.now();
    const frames = setInterval(() => bridge.sendAudio(Date.now() - begun < speakMs ? voiced : Buffer.alloc(640)), 20);
    try {
      // The service opens a reply in the first second of the caller's turn, as SeedRealtime does: the turn counts as over a reply.
      sockets[0].message({ type: "conversation.item.input_audio_transcription.started", item_id: "u" });
      sockets[0].message({ type: "response.created", response_id: "r" });
      await tick(completeAfterMs ?? 0);
      if (completeAfterMs != null) sockets[0].message({ type: "conversation.item.input_audio_transcription.completed", item_id: "u", transcript: "一段很长的话" });
      for (let i = 0; i < 100 && sockets.length < 2; i++) await tick(10);
      return { reconnected: sockets.length === 2, stages };
    } finally { clearInterval(frames); bridge.close(); }
  };
  // Talking well past the stuck time, then the service ends the turn soon after they stop: left alone.
  const long = await run({ speakMs: 600, completeAfterMs: 650 });
  assert.equal(long.reconnected, false, "a long sentence is not cut");
  // They stop, and the turn stays open: reconnected.
  const stuck = await run({ speakMs: 300 });
  assert.ok(stuck.reconnected && stuck.stages.includes("turn-stuck"));
});

test("a call dialled again after its link was cut starts knowing the call so far and says no greeting (call 87de3f98)", async () => {
  const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
  const open = async (options) => {
    const sockets = [], transcripts = [];
    const bridge = new SeeduplexRealtimeVoiceBridge({
      providerConfig: { apiKey: "k" }, instructions: "规则", nativeDuplex: true,
      onAudio() {}, onClearAudio() {}, onClose() {}, onError() {},
      onTranscript: (...args) => transcripts.push(args),
    }, { createWebSocket: async () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }, ...options });
    const connecting = bridge.connect();
    await tick();
    sockets[0].open(); sockets[0].message({ type: "session.created", session: { id: "s" + Math.random() } });
    await connecting;
    return { bridge, socket: sockets[0], transcripts };
  };
  // The first call: a few made-up lines, then the link is cut.
  const first = await open({ profile: { ...SEED_REALTIME_PROFILE } });
  first.socket.message({ type: "conversation.item.input_audio_transcription.completed", item_id: "u1", transcript: "帮我看看那台机器跑得怎么样" });
  first.socket.message({ type: "response.output_audio_transcript.done", response_id: "r1", transcript: "好，我去看一下那台机器。" });
  first.bridge.close();
  const words = first.bridge.lastWords();
  assert.ok(words.callLog.some((line) => line.text === "帮我看看那台机器跑得怎么样"));
  // The redial: its dialog is told the lines before the cut, and it does not greet.
  const second = await open({ profile: { ...SEED_REALTIME_PROFILE }, resume: words });
  const created = second.socket.sent.find((event) => event.type === "session.create");
  assert.match(JSON.stringify(created), /断线前说过的话/);
  assert.match(JSON.stringify(created), /帮我看看那台机器跑得怎么样/);
  second.bridge.triggerGreeting();
  assert.equal(second.socket.sent.filter((event) => event.type === "speech_text_buffer.commit").length, 0);
  // An ordinary call still greets.
  const fresh = await open({ profile: { ...SEED_REALTIME_PROFILE } });
  fresh.bridge.triggerGreeting();
  assert.equal(fresh.socket.sent.filter((event) => event.type === "speech_text_buffer.commit").length, 1);
  second.bridge.close(); fresh.bridge.close();
});

test("a turn not opened over a reply is reconnected once the caller has been quiet long with it still open; a held one says why (synthetic call 5abfd240)", async () => {
  const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
  const run = async ({ playing = false } = {}) => {
    const sockets = [], stages = [];
    const bridge = new SeeduplexRealtimeVoiceBridge({
      providerConfig: { apiKey: "k" }, instructions: "规则", nativeDuplex: true,
      onAudio() {}, onClearAudio() {}, onClose() {}, onError() {},
      onDiagnostic: (event) => stages.push(event),
    }, { createWebSocket: async () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }, reconnectDelayMs: 0, stuckTurnMs: 150, stuckIdleMs: 250, speechStallMs: 60_000 });
    const connecting = bridge.connect();
    await tick();
    sockets[0].open();sockets[0].message({ type: "session.created", session: { id: "s1" } });
    await connecting;
    const frames = setInterval(() => bridge.sendAudio(Buffer.alloc(640)), 20);
    try {
      if (playing) bridge.playbackState(true);
      // Nothing of V's open: the caller asks, and the service never ends the turn.
      sockets[0].message({ type: "conversation.item.input_audio_transcription.started", item_id: "u" });
      for (let i = 0; i < 80 && sockets.length < 2; i++) await tick(10);
      return { reconnected: sockets.length === 2, stages };
    } finally { clearInterval(frames); bridge.close(); }
  };
  const idle = await run();
  assert.ok(idle.reconnected);
  assert.equal(idle.stages.find((event) => event.stage === "turn-stuck")?.overReply, false);
  // V still heard on the phone: left alone, and the hold is written down once.
  const held = await run({ playing: true });
  assert.equal(held.reconnected, false);
  assert.equal(held.stages.filter((event) => event.stage === "turn-stuck-held").length, 1);
  assert.equal(held.stages.find((event) => event.stage === "turn-stuck-held").phonePlaying, true);
});

test("a model that leaves the caller's turn open gets it ended once the line is quiet, once, never over V or a speaking caller; SeedDuplex is left to end its own", async () => {
  const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
  const voiced = Buffer.alloc(640); for (let i = 0; i < 320; i++) voiced.writeInt16LE(i % 20 < 10 ? 4000 : -4000, i * 2);
  const run = async ({ forcedTurnEnd = true, speakMs = 0, playing = false, complete = false, tool = false, checkAt = speakMs + 500 } = {}) => {
    const sockets = [], stages = [];
    const bridge = new SeeduplexRealtimeVoiceBridge({
      providerConfig: { apiKey: "k" }, instructions: "规则", nativeDuplex: true, forcedTurnEnd,
      onAudio() {}, onClearAudio() {}, onClose() {}, onError() {}, onToolCall() {},
      onDiagnostic: (event) => stages.push(event),
    }, { createWebSocket: async () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }, reconnectDelayMs: 0,
      turnEndQuietMs: 120, turnEndSpeechMs: 120, stuckTurnMs: 60_000, speechStallMs: 60_000, replyStallMs: 60_000 });
    const connecting = bridge.connect();
    await tick();
    sockets[0].open(); sockets[0].message({ type: "session.created", session: { id: "s1" } });
    await connecting;
    const begun = Date.now();
    const frames = setInterval(() => bridge.sendAudio(Date.now() - begun < speakMs ? voiced : Buffer.alloc(640)), 20);
    const commits = () => sockets[0].sent.filter((event) => event.type === "input_audio_buffer.commit").length;
    try {
      if (playing) bridge.playbackState(true);
      if (tool) sockets[0].message({ type: "response.function_call_arguments.done", items: [{ call_id: "t1", name: "web_search", arguments: "{\"query\":\"示例\"}" }] });
      sockets[0].message({ type: "conversation.item.input_audio_transcription.started", item_id: "u" });
      await tick(checkAt);
      const first = commits();
      if (complete) sockets[0].message({ type: "conversation.item.input_audio_transcription.completed", item_id: "u", transcript: "帮我看一下现在几点" });
      await tick(400);
      return { first, total: commits(), stages, reconnected: sockets.length > 1 };
    } finally { clearInterval(frames); bridge.close(); }
  };
  // The caller spoke, stopped, and the service kept the turn open: ended with one commit, no reconnect.
  const quiet = await run({ speakMs: 200 });
  assert.equal(quiet.first, 1);
  assert.equal(quiet.total, 1, "sent once per turn");
  assert.ok(quiet.stages.some((event) => event.stage === "turn-committed"));
  assert.equal(quiet.reconnected, false);
  // Still speaking, well past the quiet time from the turn's start: not ended.
  const speaking = await run({ speakMs: 2_000, checkAt: 1_200 });
  assert.equal(speaking.first, 0);
  // V still heard on the phone, or a tool still out: not ended.
  assert.equal((await run({ playing: true })).total, 0);
  assert.equal((await run({ tool: true })).total, 0);
  // SeedDuplex (no forced end): the service's own end of turn is waited for.
  assert.equal((await run({ forcedTurnEnd: false, speakMs: 200 })).total, 0);
});

test("a turn we end that opened over V and brings back V's own line is V's echo: never the caller's, never answered", async () => {
  const { playbackEchoAfterLike } = await import("./realtime-direct-tools/playback-echo.mjs");
  const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
  const line = "蜜蜂采回来的不是蜜，是花蜜，主要成分是水和糖。";
  const run = async ({ overV, heard }) => {
    const sockets = [], events = [], transcripts = [];
    const bridge = new SeeduplexRealtimeVoiceBridge({
      providerConfig: { apiKey: "k" }, instructions: "规则", nativeDuplex: true, forcedTurnEnd: true,
      isPlaybackEcho: (text, { after = false } = {}) => after && playbackEchoAfterLike(text, line),
      onAudio() {}, onClearAudio() {}, onClose() {}, onError() {}, onToolCall() {},
      onEvent: (event) => events.push(event), onTranscript: (role, text, final, _id, metadata) => transcripts.push({ role, text, final, ...metadata }),
    }, { createWebSocket: async () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }, reconnectDelayMs: 0,
      turnEndQuietMs: 120, turnEndSpeechMs: 120, stuckTurnMs: 60_000, speechStallMs: 60_000, replyStallMs: 60_000 });
    const connecting = bridge.connect();
    await tick();
    sockets[0].open(); sockets[0].message({ type: "session.created", session: { id: "s1" } });
    await connecting;
    const frames = setInterval(() => bridge.sendAudio(Buffer.alloc(640)), 20);
    try {
      if (overV) bridge.playbackState(true);
      sockets[0].message({ type: "conversation.item.input_audio_transcription.started", item_id: "u" });
      if (overV) { await tick(50); bridge.playbackState(false); }
      await tick(500);
      assert.equal(sockets[0].sent.filter((event) => event.type === "input_audio_buffer.commit").length, 1);
      sockets[0].message({ type: "conversation.item.input_audio_transcription.completed", item_id: "u", transcript: heard });
      await tick(20);
      return { echo: events.some((event) => event.type === "native.playback-echo"), transcript: transcripts.find((t) => t.role === "user") };
    } finally { clearInterval(frames); bridge.close(); }
  };
  // Opened over V, V's line heard back whole (as recognised, punctuation lost): echo.
  const echo = await run({ overV: true, heard: "蜜蜂采回来的不是蜜是花蜜主要成分是水和糖" });
  assert.equal(echo.echo, true);
  assert.equal(echo.transcript?.playbackEcho, true);
  // Opened over V, but the caller's own words (one word of V's in them): the caller's.
  const caller = await run({ overV: true, heard: "那蜜蜂冬天吃什么呢" });
  assert.equal(caller.echo, false);
  assert.equal(caller.transcript?.playbackEcho, undefined);
  // Opened with V quiet: whatever it holds is the caller's, even words like V's.
  assert.equal((await run({ overV: false, heard: "蜜蜂采回来的不是蜜是花蜜主要成分是水和糖" })).echo, false);
});

test("SeedRealtime: its answer to V's echo is not played even though its audio carries no response id; a turn it closes itself over V is checked too", async () => {
  const { playbackEchoAfterLike } = await import("./realtime-direct-tools/playback-echo.mjs");
  const run = async (forcedTurnEnd) => {
    const socket = new FakeSocket(), audio = [], events = [], texts = [];
    const line = "海边的灯塔晚上会一闪一闪地亮，船看见它就知道离岸不远了。";
    const bridge = new SeeduplexRealtimeVoiceBridge({ providerConfig: { apiKey: "fixture" }, nativeDuplex: true, forcedTurnEnd,
      isPlaybackEcho: (text, { after = false } = {}) => after && playbackEchoAfterLike(text, line),
      onAudio: (b, m) => audio.push(m.responseId ?? "none"), onTranscript: (...t) => texts.push(t), onClearAudio() {}, onEvent: (e) => events.push(e),
      onError: (e) => assert.fail(e.message), onClose() {} }, { createWebSocket: async () => socket, stuckTurnMs: 60_000, speechStallMs: 60_000, replyStallMs: 60_000 });
    const connect = bridge.connect(); await new Promise((r) => setImmediate(r)); socket.open(); socket.message({ type: "session.created" }); await connect;
    const e = (x) => socket.message(x);
    // V's line, then the phone plays it; a turn opens while it plays and the model closes it itself with V's words.
    e({ type: "response.output_text.delta", response_id: "story", delta: line });
    e({ type: "response.output_audio.started", response_id: "story" }); e({ type: "response.output_audio.delta", response_id: "story", delta: floatAudio([0.25]) });
    e({ type: "response.done", response: { id: "story", status: "completed" } });
    bridge.playbackState(true);
    e({ type: "conversation.item.input_audio_transcription.started" });
    bridge.playbackState(false);
    e({ type: "conversation.item.input_audio_transcription.completed", transcript: "海边的灯塔晚上会一闪一闪地亮船看见它就知道离岸不远了" });
    // The model answers it; its audio comes without a response id, as SeedRealtime's does.
    e({ type: "response.created", response_id: "echo-answer" });
    e({ type: "response.output_audio.started", response_id: "echo-answer" });
    e({ type: "response.output_audio.delta", delta: floatAudio([0.5]) });
    bridge.close();
    return { audio, echo: texts.find(([role]) => role === "user")?.[4]?.playbackEcho === true, retired: events.some((x) => x.type === "native.playback-echo-reply") };
  };
  const sr = await run(true);
  assert.equal(sr.echo, true);
  assert.equal(sr.retired, true);
  assert.deepEqual(sr.audio, ["story"], "the answer to the echo is not played");
  // SeedDuplex (no forced end): as before, a turn it closes itself after V stopped is the caller's.
  assert.equal((await run(false)).echo, false);
});

test("V's recent lines are kept for an echo heard after V stopped", async () => {
  const { createPlaybackText } = await import("./realtime-direct-tools/playback-echo.mjs");
  const text = createPlaybackText();
  text.observe("好，我讲讲。", { final: true, responseId: "a" });
  text.observe("蜜蜂采回来的不是蜜，", { responseId: "b" }); text.observe("是花蜜。", { responseId: "b" });
  assert.equal(text.text, "蜜蜂采回来的不是蜜，是花蜜。");
  assert.equal(text.recent, "好，我讲讲。蜜蜂采回来的不是蜜，是花蜜。");
});

test("SeedRealtime: a tool call is taken for the echo's answer only until the caller starts speaking or the call reconnects", async () => {
  const { playbackEchoAfterLike } = await import("./realtime-direct-tools/playback-echo.mjs");
  const sockets = [], tools = [], stages = [];
  const line = "好像没人在说话了，我先挂了，有事再叫我。";
  const bridge = new SeeduplexRealtimeVoiceBridge({ providerConfig: { apiKey: "fixture" }, nativeDuplex: true, forcedTurnEnd: true,
    tools: [{ type: "function", name: "end_call", parameters: { type: "object" } }],
    isPlaybackEcho: (text, { after = false } = {}) => after && playbackEchoAfterLike(text, line),
    onAudio() {}, onTranscript() {}, onClearAudio() {}, onEvent() {}, onDiagnostic: (d) => stages.push(d.stage),
    onToolCall: (call) => tools.push(call.name), onError() {}, onClose() {} },
    { createWebSocket: async () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }, reconnectDelayMs: 0, stuckTurnMs: 60_000, speechStallMs: 60_000, replyStallMs: 60_000 });
  const open = async () => { await new Promise((r) => setImmediate(r)); sockets.at(-1).open(); sockets.at(-1).message({ type: "session.created" }); };
  const connect = bridge.connect(); await open(); await connect;
  const e = (x) => sockets.at(-1).message(x);
  const echo = () => {
    e({ type: "response.output_audio.started", response_id: "bye" }); e({ type: "response.done", response: { id: "bye", status: "completed" } });
    bridge.playbackState(true); e({ type: "conversation.item.input_audio_transcription.started" }); bridge.playbackState(false);
    e({ type: "conversation.item.input_audio_transcription.completed", transcript: "好像没人在说话了我先挂了有事再叫我" });
  };
  const endCall = async (id) => { e({ type: "response.function_call_arguments.done", items: [{ call_id: id, name: "end_call", arguments: "{}" }] }); await new Promise((r) => setImmediate(r)); };
  // The caller starts speaking right after the echo, and says goodbye: their end_call is run.
  echo();
  e({ type: "conversation.item.input_audio_transcription.started" });
  await endCall("c1");
  assert.deepEqual(tools, ["end_call"]);
  e({ type: "conversation.item.input_audio_transcription.completed", transcript: "拜拜" });
  // The call reconnects right after an echo: a call on the new connection is not the echo's answer.
  echo();
  sockets.at(-1).close();
  await new Promise((r) => setTimeout(r, 20)); await open();
  await endCall("c2");
  assert.deepEqual(tools, ["end_call", "end_call"]);
  assert.ok(!stages.includes("echo-answer-tool-dropped"));
  bridge.close();
});

test("SeedRealtime: a tool its answer to V's echo calls before carrying an id is not run; the caller's next words are answered as usual", async () => {
  const { playbackEchoAfterLike } = await import("./realtime-direct-tools/playback-echo.mjs");
  const socket = new FakeSocket(), tools = [], stages = [];
  const line = "好像没人在说话了，我先挂了，有事再叫我。";
  const bridge = new SeeduplexRealtimeVoiceBridge({ providerConfig: { apiKey: "fixture" }, nativeDuplex: true, forcedTurnEnd: true,
    tools: [{ type: "function", name: "end_call", parameters: { type: "object" } }, { type: "function", name: "web_search", parameters: { type: "object" } }],
    isPlaybackEcho: (text, { after = false } = {}) => after && playbackEchoAfterLike(text, line),
    onAudio() {}, onTranscript() {}, onClearAudio() {}, onEvent() {}, onDiagnostic: (d) => stages.push(d.stage),
    onToolCall: (call) => tools.push(call.name), onError: (e) => assert.fail(e.message), onClose() {} },
    { createWebSocket: async () => socket, stuckTurnMs: 60_000, speechStallMs: 60_000, replyStallMs: 60_000 });
  const connect = bridge.connect(); await new Promise((r) => setImmediate(r)); socket.open(); socket.message({ type: "session.created" }); await connect;
  const e = (x) => socket.message(x);
  e({ type: "response.output_audio.started", response_id: "bye" }); e({ type: "response.done", response: { id: "bye", status: "completed" } });
  bridge.playbackState(true);
  e({ type: "conversation.item.input_audio_transcription.started" });
  bridge.playbackState(false);
  e({ type: "conversation.item.input_audio_transcription.completed", transcript: "好像没人在说话了我先挂了有事再叫我" });
  e({ type: "response.created" });
  e({ type: "response.function_call_arguments.done", items: [{ call_id: "c1", name: "end_call", arguments: "{}" }] });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(tools, []);
  assert.ok(stages.includes("echo-answer-tool-dropped"));
  // The caller then really speaks: what the model calls for it runs.
  e({ type: "conversation.item.input_audio_transcription.started" });
  e({ type: "conversation.item.input_audio_transcription.completed", transcript: "等等，帮我查一下明天的天气" });
  e({ type: "response.function_call_arguments.done", items: [{ call_id: "c2", name: "web_search", arguments: "{\"query\":\"明天天气\"}" }] });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(tools, ["web_search"]);
  bridge.close();
});

test("a noisy line that holds V's lesson back is gated, and the model's answer to that noise is dropped like an echo's (noise-storm-gate.mjs)", async () => {
  const run = async noiseGate => {
    const socket = new FakeSocket(), stages = [], users = [], events = [];
    const bridge = new SeeduplexRealtimeVoiceBridge({ providerConfig: { apiKey: "fixture" }, nativeDuplex: true, forcedTurnEnd: true, noiseGate, inputSampleRate: 16_000,
      isPlaybackEcho: () => false, onDiagnostic: (e) => stages.push(e), onEvent: (e) => events.push(e), onTranscript: (role, text, final, _source, meta) => { if (role === "user" && final) users.push({ text, echo: meta?.playbackEcho === true }); },
      onAudio() {}, onInputSpeech() {}, onError: (e) => assert.fail(e.message), onClose() {} }, { createWebSocket: async () => socket });
    const connect = bridge.connect(); await new Promise((r) => setImmediate(r)); socket.open(); socket.message({ type: "session.created" }); await connect;
    const tone = (amplitude) => { const b = Buffer.alloc(640); for (let i = 0; i < 320; i++) b.writeInt16LE(Math.round(Math.sin(i / 3) * amplitude), i * 2); return b; };
    try {
      // The caller asks something at their own voice, and V answers it.
      socket.message({ type: "conversation.item.input_audio_transcription.started", item_id: "q" });
      for (let i = 0; i < 60; i++) bridge.sendAudio(tone(6000));
      socket.message({ type: "conversation.item.input_audio_transcription.completed", item_id: "q", transcript: "帮我看看明天的安排" });
      socket.message({ type: "response.created", response_id: "a" });
      socket.message({ type: "response.output_audio.started", response_id: "a", tts_type: "default" });
      socket.message({ type: "response.output_audio.delta", response_id: "a", delta: floatAudio([.5]) });
      socket.message({ type: "response.done", response_id: "a" });
      // A lesson is read out; a radio, 12 dB under the caller, opens a turn over it and never pauses.
      bridge.speakProgress("灯塔每晚把光扫过海面，一圈又一圈。守灯的人记下每艘经过的船，听着海浪声，天亮了才回屋去睡觉。");
      socket.message({ type: "response.created", response_id: "lesson" });
      socket.message({ type: "conversation.item.input_audio_transcription.started", item_id: "radio" });
      // In real time, as a phone sends it: the gate counts what it hears from when V is held back.
      for (let i = 0; i < 400 && !stages.some((e) => e.stage === "noise-gate-on"); i++) { bridge.sendAudio(tone(1500)); await new Promise((r) => setTimeout(r, 20)); }
      socket.message({ type: "conversation.item.input_audio_transcription.completed", item_id: "radio", transcript: "各位听众早上好，现在是交通广播时间" });
      socket.message({ type: "response.created", response_id: "to-the-radio" });
      const dropped = events.find((e) => e.type === "native.playback-echo-reply");
      return { on: stages.find((e) => e.stage === "noise-gate-on"), noiseTurn: stages.some((e) => e.stage === "noise-turn"), users, dropped };
    } finally { bridge.close(); }
  };
  const gated = await run(true);
  assert.equal(gated.on?.why, "blocked");
  assert.ok(gated.on.callerDb > gated.on.thresholdDb);
  assert.equal(gated.noiseTurn, true);
  assert.deepEqual(gated.users.map((u) => u.echo), [false, true], "the caller's question is theirs; the radio's words are not");
  assert.deepEqual([gated.dropped?.responseId, gated.dropped?.noise], ["to-the-radio", true], "the answer to the radio is dropped, marked as noise for the session");
  const plain = await run(false);
  assert.equal(plain.on, undefined);
  assert.deepEqual(plain.users.map((u) => u.echo), [false, false], "without the gate, as before");
  assert.equal(plain.dropped, undefined);
});

test("words with no voice under them (a phone rubbing on clothes) are logged with their voice evidence; with wordless:'drop' they are not the caller's and their answer is dropped (speech-evidence.mjs)", async () => {
  const run = async wordless => {
    reseed(21);
    const socket = new FakeSocket(), stages = [], users = [], events = [], speech = [];
    const bridge = new SeeduplexRealtimeVoiceBridge({ providerConfig: { apiKey: "fixture" }, nativeDuplex: true, forcedTurnEnd: true, inputSampleRate: 16_000, ...(wordless ? { wordless } : {}),
      isPlaybackEcho: () => false, onDiagnostic: (e) => stages.push(e), onEvent: (e) => events.push(e), onTranscript: (role, text, final, _source, meta) => { if (role === "user" && final) users.push({ text, ...meta }); },
      onAudio() {}, onInputSpeech: (active, detail) => { if (!active) speech.push(detail?.recognized); }, onError: (e) => assert.fail(e.message), onClose() {} }, { createWebSocket: async () => socket });
    const connect = bridge.connect(); await new Promise((r) => setImmediate(r)); socket.open(); socket.message({ type: "session.created" }); await connect;
    const send = (samples) => { const bytes = pcm(samples); for (let at = 0; at < bytes.length; at += 640) bridge.sendAudio(bytes.subarray(at, at + 640)); };
    try {
      // The caller asks something: a voice under the words.
      send(floor(0.5)); socket.message({ type: "conversation.item.input_audio_transcription.started", item_id: "q" });
      send(vowel(1.2, -24, 140)); send(floor(0.3));
      socket.message({ type: "conversation.item.input_audio_transcription.completed", item_id: "q", transcript: "帮我看看明天的安排" });
      socket.message({ type: "response.created", response_id: "a" });
      socket.message({ type: "response.output_audio.delta", response_id: "a", delta: floatAudio([.5]) });
      socket.message({ type: "response.done", response_id: "a" });
      // The phone rubs on clothes, and the service recognises a sentence in it.
      socket.message({ type: "conversation.item.input_audio_transcription.started", item_id: "rub" });
      send(rub(1.6, -14));
      socket.message({ type: "conversation.item.input_audio_transcription.completed", item_id: "rub", transcript: "我们去河边捡贝壳吧" });
      socket.message({ type: "response.created", response_id: "to-the-rubbing" });
      return { users, stages, speech, dropped: events.find((e) => e.type === "native.playback-echo-reply") };
    } finally { bridge.close(); }
  };
  const logged = await run(undefined);
  assert.deepEqual(logged.users.map((u) => [u.text, u.wordless === true, u.playbackEcho === true]), [["帮我看看明天的安排", false, false], ["我们去河边捡贝壳吧", false, false]], "as before: both are the caller's");
  assert.ok(logged.users[0].voice.voicedMs >= 800, JSON.stringify(logged.users[0].voice));
  assert.ok(logged.users[1].voice.voicedMs < 100, JSON.stringify(logged.users[1].voice));
  assert.equal(logged.dropped, undefined);
  assert.equal(logged.stages.some((e) => e.stage === "wordless-turn"), false);
  const dropped = await run("drop");
  assert.deepEqual(dropped.users.map((u) => [u.text, u.wordless === true, u.playbackEcho === true]), [["帮我看看明天的安排", false, false], ["我们去河边捡贝壳吧", true, false]], "the rubbing's words are not the caller's");
  assert.deepEqual(dropped.speech, [true, false], "the session is told nothing was recognised");
  assert.deepEqual([dropped.dropped?.responseId, dropped.dropped?.noise], ["to-the-rubbing", true], "the answer to it is dropped, as for a noise turn");
  const stage = dropped.stages.find((e) => e.stage === "wordless-turn");
  assert.equal(stage.chars, 9);
  assert.ok(stage.voicedMs < 100 && stage.frames >= 25, JSON.stringify(stage));
});

test("with wordless:'drop', a caller who speaks softly or briefly is still the caller; a turn the line did not carry is not judged", async () => {
  reseed(22);
  const socket = new FakeSocket(), users = [];
  const bridge = new SeeduplexRealtimeVoiceBridge({ providerConfig: { apiKey: "fixture" }, nativeDuplex: true, forcedTurnEnd: true, inputSampleRate: 16_000, wordless: "drop",
    isPlaybackEcho: () => false, onDiagnostic() {}, onTranscript: (role, text, final, _source, meta) => { if (role === "user" && final) users.push({ text, ...meta }); },
    onAudio() {}, onInputSpeech() {}, onError: (e) => assert.fail(e.message), onClose() {} }, { createWebSocket: async () => socket });
  const connect = bridge.connect(); await new Promise((r) => setImmediate(r)); socket.open(); socket.message({ type: "session.created" }); await connect;
  const send = (samples) => { const bytes = pcm(samples); for (let at = 0; at < bytes.length; at += 640) bridge.sendAudio(bytes.subarray(at, at + 640)); };
  try {
    socket.message({ type: "conversation.item.input_audio_transcription.started", item_id: "soft" });
    send(vowel(0.8, -48, 130)); send(floor(0.3));
    socket.message({ type: "conversation.item.input_audio_transcription.completed", item_id: "soft", transcript: "你好" });
    socket.message({ type: "conversation.item.input_audio_transcription.started", item_id: "hm" });
    send(rub(0.6, -20)); send(vowel(0.25, -26, 200));
    socket.message({ type: "conversation.item.input_audio_transcription.completed", item_id: "hm", transcript: "嗯" });
    // No audio came for this one (a stalled uplink): nothing to judge by, so it stays the caller's.
    socket.message({ type: "conversation.item.input_audio_transcription.started", item_id: "gap" });
    socket.message({ type: "conversation.item.input_audio_transcription.completed", item_id: "gap", transcript: "继续" });
    assert.deepEqual(users.map((u) => [u.text, u.wordless === true]), [["你好", false], ["嗯", false], ["继续", false]]);
  } finally { bridge.close(); }
});

test("a reply the service opened and never voiced, held back by a quieter turn, starts the noise gate (taxi call 16450357)", async () => {
  const socket = new FakeSocket(), stages = [];
  const bridge = new SeeduplexRealtimeVoiceBridge({ providerConfig: { apiKey: "fixture" }, nativeDuplex: true, forcedTurnEnd: true, noiseGate: true, inputSampleRate: 16_000,
    isPlaybackEcho: () => false, onDiagnostic: (e) => stages.push(e), onTranscript() {},
    onAudio() {}, onInputSpeech() {}, onError: (e) => assert.fail(e.message), onClose() {} }, { createWebSocket: async () => socket });
  const connect = bridge.connect(); await new Promise((r) => setImmediate(r)); socket.open(); socket.message({ type: "session.created" }); await connect;
  const tone = (amplitude) => { const b = Buffer.alloc(640); for (let i = 0; i < 320; i++) b.writeInt16LE(Math.round(Math.sin(i / 3) * amplitude), i * 2); return b; };
  try {
    socket.message({ type: "conversation.item.input_audio_transcription.started", item_id: "q" });
    for (let i = 0; i < 60; i++) bridge.sendAudio(tone(6000));
    socket.message({ type: "conversation.item.input_audio_transcription.completed", item_id: "q", transcript: "帮我看看明天的安排" });
    socket.message({ type: "response.created", response_id: "a" });
    socket.message({ type: "response.output_audio.delta", response_id: "a", delta: floatAudio([.5]) });
    socket.message({ type: "response.done", response_id: "a" });
    // The lesson's reply opens and starts, no sound comes; a radio keeps a turn open.
    socket.message({ type: "response.created", response_id: "lesson" });
    socket.message({ type: "response.output_audio.started", response_id: "lesson", tts_type: "default" });
    socket.message({ type: "conversation.item.input_audio_transcription.started", item_id: "radio" });
    for (let i = 0; i < 400 && !stages.some((e) => e.stage === "noise-gate-on"); i++) { bridge.sendAudio(tone(1500)); await new Promise((r) => setTimeout(r, 20)); }
    assert.equal(stages.find((e) => e.stage === "noise-gate-on")?.why, "blocked");
  } finally { bridge.close(); }
});

test("a turn opened over V's line is ended with a commit once V stops, before it is taken for stuck; only one the commit does not end is reconnected", async () => {
  const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
  const run = async ({ complete }) => {
    const sockets = [], stages = [];
    const bridge = new SeeduplexRealtimeVoiceBridge({
      providerConfig: { apiKey: "k" }, instructions: "规则", nativeDuplex: true, forcedTurnEnd: true,
      onAudio() {}, onClearAudio() {}, onClose() {}, onError() {}, onToolCall() {},
      onDiagnostic: (event) => stages.push({ ...event, at: Date.now() }),
    }, { createWebSocket: async () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }, reconnectDelayMs: 0,
      turnEndQuietMs: 120, turnEndSpeechMs: 120, stuckTurnMs: 150, stuckQuietMs: 150, stuckAfterCommitMs: 250,
      speechStallMs: 60_000, replyStallMs: 60_000 });
    const connecting = bridge.connect();
    await tick();
    sockets[0].open(); sockets[0].message({ type: "session.created", session: { id: "s1" } });
    await connecting;
    const frames = setInterval(() => bridge.sendAudio(Buffer.alloc(640)), 20);
    const commits = () => sockets[0].sent.filter((event) => event.type === "input_audio_buffer.commit").length;
    try {
      // V's long answer plays on the phone; the service opens a caller turn on it and keeps it open past the stuck time.
      bridge.playbackState(true);
      sockets[0].message({ type: "conversation.item.input_audio_transcription.started", item_id: "u" });
      await tick(400);
      const stoppedAt = Date.now();
      bridge.playbackState(false);
      for (let i = 0; i < 100 && !commits(); i++) await tick(10);
      const committed = commits();
      if (complete) sockets[0].message({ type: "conversation.item.input_audio_transcription.completed", item_id: "u", transcript: "" });
      for (let i = 0; i < 80 && sockets.length < 2; i++) await tick(10);
      const commitAt = stages.find((event) => event.stage === "turn-committed")?.at;
      const stuckAt = stages.find((event) => event.stage === "turn-stuck")?.at;
      return { committed, reconnected: sockets.length > 1, stoppedAt, commitAt, stuckAt };
    } finally { clearInterval(frames); bridge.close(); }
  };
  // The commit ends it: no reconnect.
  const ended = await run({ complete: true });
  assert.equal(ended.committed, 1, "ended with a commit once V stopped");
  assert.ok(ended.commitAt - ended.stoppedAt >= 100, "only once V has been quiet the turn-end time");
  assert.equal(ended.reconnected, false);
  // The commit does not end it: reconnected, but only after the commit had its time (was: the moment the phone stopped).
  const stuck = await run({ complete: false });
  assert.equal(stuck.committed, 1);
  assert.ok(stuck.reconnected, "a turn the commit does not end is still reconnected");
  assert.ok(stuck.stuckAt - stuck.commitAt >= 240, `reconnected ${stuck.stuckAt - stuck.commitAt} ms after the commit`);
});

test("a turn left open while V speaks on longer than the hard limit is still ended with a commit first (call 67f6f929: a lesson made again over it)", async () => {
  const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
  const sockets = [], stages = [];
  const bridge = new SeeduplexRealtimeVoiceBridge({
    providerConfig: { apiKey: "k" }, instructions: "规则", nativeDuplex: true, forcedTurnEnd: true,
    onAudio() {}, onClearAudio() {}, onClose() {}, onError() {}, onToolCall() {},
    onDiagnostic: (event) => stages.push(event),
  }, { createWebSocket: async () => { const socket = new FakeSocket(); sockets.push(socket); return socket; }, reconnectDelayMs: 0,
    turnEndQuietMs: 120, turnEndSpeechMs: 120, stuckTurnMs: 150, stuckQuietMs: 150, stuckAfterCommitMs: 250, stuckHardMs: 300,
    speechStallMs: 60_000, replyStallMs: 60_000 });
  const connecting = bridge.connect();
  await tick();
  sockets[0].open(); sockets[0].message({ type: "session.created", session: { id: "s1" } });
  await connecting;
  const frames = setInterval(() => bridge.sendAudio(Buffer.alloc(640)), 20);
  try {
    // The turn opens on nothing and V speaks on over it for longer than the hard limit (a lesson made again over it).
    bridge.playbackState(true);
    sockets[0].message({ type: "conversation.item.input_audio_transcription.started", item_id: "u" });
    await tick(600);
    bridge.playbackState(false);
    for (let i = 0; i < 100 && !stages.some((e) => e.stage === "turn-committed") && sockets.length < 2; i++) await tick(10);
    assert.equal(sockets.length, 1, "not reconnected the moment V stops");
    assert.ok(stages.some((e) => e.stage === "turn-committed"), "the commit comes first");
    sockets[0].message({ type: "conversation.item.input_audio_transcription.completed", item_id: "u", transcript: "" });
    await tick(400);
    assert.equal(sockets.length, 1, "and ends it");
  } finally { clearInterval(frames); bridge.close(); }
});
