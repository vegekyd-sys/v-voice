// Standalone V Voice has one picture and no reaction/telemetry clients. The
// task list still consumes all the original work events (avatar-state.mjs).
// Fail the export on drift in a shared source boundary.
export function omit(text,start,end) {
  const i=text.indexOf(start), j=text.indexOf(end,i+start.length);
  if(i<0 || j<0 || text.lastIndexOf(start)!==i || text.lastIndexOf(end)!==j)
    throw Error('Review web-only build section '+start);
  return text.slice(0,i)+text.slice(j);
}

export function singlePortraitApp(js) {
  js=omit(js,'const avatar = typeof window.Image','const screenWakeLock =');
  js=omit(js,"document.addEventListener?.('visibilitychange',()=>{call?.avatarReactions","function taskState()");
  js=omit(js,"    const diagnosticOwner=avatarDiagnosticOwner=",'    active.startBoard =');
  js=omit(js,'    if (avatar) active.avatarReactions =','    if(reservation.nativeDeviceActions)');
  js=js.replace(/^import .* from "\.\/avatar(?:-reactions|-telemetry)?\.mjs";\n/gmu,'')
    .replace(/^ *(?:let avatarDiagnosticOwner|active\.avatar(?:Reactions|Telemetry)\?\.|avatarContext\(|void avatar\?\.show\().*\n/gmu,'')
    .replaceAll(/avatar\?\.(?:entryReaction|expression)(?:\?\.)?\([^;]+;/gu,'');
  if (/(?:avatarDiagnosticOwner|mountAvatar|avatarContext|avatarReactions|avatarTelemetry|avatar\?\.|avatar-events)/u.test(js))
    throw Error('Review web-only avatar client');
  return js;
}

export function singlePortraitServer(js) {
  // The web profile rejects device endpoints at startup. Device reactions
  // depend on the same catalogue as fleet so do not link them here either.
  js=omit(js,'    // Robot faces reuse','    bridge = createLiveH5Server({ web, gateway, deviceEndpoint,');
  js=js.replace('createLiveH5Server({ web, gateway, deviceEndpoint,','createLiveH5Server({ web, gateway,');
  js=omit(js,'  const rememberAvatarCall = ','  // A relay can finish cleanup');
  js=omit(js,'    avatarLog=createAvatarTelemetryLog(','    productionSpeaker=await ');
  js=omit(js,"      if(pathname==='/api/avatar-events'){",'      // (Hung up after');
  js=omit(js,"      if (pathname === '/api/avatar') {","      if (pathname === '/api/board') {");
  js=omit(js,'        ["/assets/v-voice-icon.svg",','      ]);\n      // A lesson');
  js=js.replace(/^ +\/\/ .*VOICE_SELF_IMAGE.*\n/mu,'')
    .replace(/^import .* from (?:'|")\.\/avatar-(?:decision|telemetry|telemetry-log)\.mjs['"];\n/gmu,'')
    .replace('AVATAR_FILES, taskActivity','taskActivity')
    .replace('avatarEvaluate = avatarEvaluatorFromEnv(), avatarLog, ','')
    .replace("'/api/avatar','/api/avatar-events',",'')
    .replaceAll(/, "avatar(?:-catalog|-approved-reactions|-reactions|-telemetry)?\.mjs"/gu,'')
    .replace(/^ *(?:(?:if \(old\) )?visual\.forget|rememberAvatarCall|const visual = createAvatarReactionSelector).*\n/gmu,'')
    .replaceAll(/const owner=context\.avatarOwners\?\.get\([^;]+;if\(owner\)owner\.endedAt=Date\.now\(\);/gu,'')
    .replace('transcriptLog, avatarLog,','transcriptLog,')
    .replace('speakerRouting, avatarLog,','speakerRouting,')
    .replace(' await avatarLog?.close();','')
    .replace('pathname.startsWith("/assets/v-operator-") ? "public, max-age=86400" : ','')
    .replace('  let agentControl = null;','  const portrait = readAgentAvatar();\n  let agentControl = null;')
    .replace('      const staticFiles = new Map([', `      if (req.method === 'GET' && pathname === '/assets/agent-avatar') return serveAgentAvatar(res,portrait);
      const staticFiles = new Map([`)
    .replace('let html = contents.toString("utf8")','let html = renderAgentPage(contents.toString("utf8"))')
    .replace("process.env.VOICE_SELF_IMAGE==='0'",'!process.env.VOICE_AGENT_AVATAR')
    .replaceAll('SELF_IMAGE,SELF_IMAGE_FILE,','SELF_IMAGE,')
    .replace("readFile(process.env.VOICE_SELF_IMAGE || new URL('./assets/' + SELF_IMAGE_FILE, import.meta.url)).then(bytes => ({bytes, type: pictureType(bytes), title: SELF_IMAGE.name, source: 'V'}), () => null)",
      "Promise.resolve(process.env.VOICE_AGENT_AVATAR ? {...portrait, title: SELF_IMAGE.name, source: 'Agent'} : null)");
  if (/(?:avatarEvaluate|rememberAvatar|avatarLog|avatarOwners|AVATAR_FILES|avatar-decision|\.\/avatar-telemetry|visual\.forget|v-operator-|v-voice-icon|SELF_IMAGE_FILE|VOICE_SELF_IMAGE|\/api\/avatar)/u.test(js) ||
      !js.includes('serveAgentAvatar(res,portrait)') || !js.includes('const portrait = readAgentAvatar()') || !js.includes('renderAgentPage(contents'))
    throw Error('Review web-only avatar routes');
  return js.replace('import {customerWeb, nativeOnlyPath}', "import {renderAgentPage, readAgentAvatar, serveAgentAvatar} from './web-feishu/agent.mjs';\nimport {customerWeb, nativeOnlyPath}");
}

export function singlePortraitBoard(js) {
  js=omit(js,"/**\n * V's own image as the shelf","export const SELF_IMAGE = {");
  const board=js.replace(/see: '银白长发[^']+'/u, "see: '本站配置的助手头像。人物、物品和画风以参考图片为准。'")
    .replace('/(?:你自己|你的|小何的|V的)(?:的)?(?:形象|头像|照片|图片)/iu.test(words)',
      "/(?:你自己|你的)(?:的)?(?:形象|头像|照片|图片)/iu.test(words) || ['形象','头像','照片','图片'].some(what=>words.toLowerCase().includes(('V的'+what).toLowerCase()))");
  if (/银白长发|小何的\|V的/u.test(board)) throw Error('Review the installed board identity');
  return board;
}
