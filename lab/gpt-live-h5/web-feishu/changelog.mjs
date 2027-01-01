// Only the hosted connector installs these entries into its customer feed.
const MANAGED_BOARD_UPDATE = {
  version:'voice-cloud.20270102.1',date:'2027-01-02',status:'candidate-validation',
  title:'讲解、搜图和通话总结分别计费',
  items:[
    '实时讲解接入云端图片搜索。找到的照片可以边说边看，重复使用缓存图片不再搜图。',
    '通话总结单独列账。讲解和总结按实际输入、缓存命中和输出计费，搜图只计有结果的成功请求。',
    '在用量明细里可以分别查看这三项服务。管理员可以独立开关和试算费用。',
  ],
};
const LESSON_UPDATE = {
  version:'voice-cloud.20270101.4',date:'2027-01-01',status:'candidate-validation',
  title:'恢复通话中的实时讲解',
  items:[
    '两个试用入口都能边讲边画。挂断后，可以在新通话的记录里查看讲解和总结。',
    '修复 SeedDuplex 开始讲解时可能断线的问题。',
    '未开通专用搜图时，讲解板会直接尝试匹配百科配图，减少等待。',
  ],
};
const TRIAL_PORTAL_UPDATE = {
  version:'voice-cloud.20270101.3',date:'2027-01-01',status:'candidate-validation',
  title:'电话和网站共用同一本账',
  items:[
    '从电话里打开账单，或登录独立网站，都能核对通话模型、用量和剩余积分。个人 V 和 Mirror V 共用同一租户的余额。',
    '试用期间可以模拟支付，也可以申请积分并等待管理员审批。模拟支付只增加试用积分，不会实际扣款。',
    '通话结束后如果结算暂时失败，站点会补交同一笔用量。回执不完整的账单会留给管理员核对。',
  ],
};
const NEXUS_UPDATE = {
  version:'voice-cloud.20270101.2',date:'2027-01-01',status:'candidate-validation',
  title:'Ultra 直连和长通话响应',
  items:[
    'Ultra 可以从云端语音引擎直连 Fireworks 订阅。电话接通后会提前核对可用额度，减少回答前的等待。',
    '刚拨号时，如果云端暂时无法建立连接，电话会在发送语音前再试一次。已经开始的对话不会重播。',
  ],
};
const RUN_UPDATE = {
  version:'voice-cloud.20270101.1',date:'2027-01-01',status:'candidate-validation',
  title:'长通话续接与 Ultra 插话处理',
  items:[
    '使用新版云端引擎时，电话会在连接到期前尝试续接。成功续接后可以继续交谈，不用重新拨号。',
    '续接前后的通话用量合并为一笔账单。连接失败时可以在通话详单核对结算状态。',
    'Ultra 说话时会根据正在识别的插话尝试提前暂停，听完再决定回答或续讲。',
    'Ultra 忽略旁聊且没有对外回答时，账单不会因为缺少这次回答的回执而进入核对。',
    'Ultra 播放预先写好的问候或任务提示时，只计这句话的语音合成用量。普通回答缺少模型回执时仍会暂停扣费。',
  ],
};
const ROLE_UPDATE = {
  version:'voice-cloud.20261231.4',date:'2026-12-31',status:'candidate-validation',
  title:'同一套电话，自选头像与表情',
  items:[
    '站点可以设置助手名称、默认语音和头像。安装表情素材后，可在通话中随对话切换表情。',
    '动态表情由 V Voice Cloud 判断，按用量计入通话详单。使用静态头像不产生表情费用。',
    '已开放体验的站点可以在「电话体验」里切换配置，预览示例不拨号、不扣积分。',
  ],
};
const API_RATES_UPDATE = {
  version:'voice-cloud.20261231.3',date:'2026-12-31',status:'candidate-validation',
  title:'按模型核对语音费用',
  items:[
    '使用公开价表的站点可在「服务与接入」逐项查看通话、合成和讲解搜图的积分单价。',
    '通话详单显示接通时长与计费用量。豆包 SeedRealtime 分开记录语音与视频，视频已含语音。',
    '切换价表只影响新服务，旧账单保留原单价与扣款。部分模型按接入点可见的音视频用量估算。',
  ],
};
const FEISHU_BILLING_UPDATE = {
  version:'voice-cloud.20261231.2',date:'2026-12-31',status:'candidate-validation',
  title:'飞书电话与通话账单',
  items:[
    '已接入语音云的站点可以直接从飞书拨号。打开「用量与账单」可查看进行中的通话，挂断后自动刷新。',
    '展开明细可按本地时间核对通话。已登记的站点直连电话标为「未计费」，不扣积分。',
    '站点切换电话服务后，可以继续从原飞书纪要查看已保留的对话、画板与图片。',
  ],
};
const VOICE_PORTAL_CANDIDATE_UPDATE = {
  version:'voice-cloud.20261231.1',date:'2026-12-31',status:'candidate-validation',
  title:'语音用量与充值',
  items:[
    '已接入的站点可在电话设置里打开「用量与充值」。用客户账号或已获授权的本站飞书身份登录。',
    '按通话查看音频、合成字数和模型用量，按日期与服务导出账单。试用积分可申请充值，管理员确认后到账。',
    '回执不完整的新账单会标为待核对，先预留积分。通话权限、记忆查询和后台任务仍由本站管理。',
  ],
};
// The standalone build displays only updates relevant to installed customers.
export const CLOUD_UPDATES = [MANAGED_BOARD_UPDATE,LESSON_UPDATE,TRIAL_PORTAL_UPDATE,NEXUS_UPDATE,RUN_UPDATE,ROLE_UPDATE,API_RATES_UPDATE,FEISHU_BILLING_UPDATE,VOICE_PORTAL_CANDIDATE_UPDATE,{
  version:'voice-cloud.20261226.1', date:'2026-12-26', title:'语音服务与讲解配图',
  items:[
    '可以在设置里选择本站开通的语音模型。Ultra、豆包、Gemini Live 和 Grok Voice 由语音云提供，GPT Live 使用本站自己的登录。',
    '讲解板能按主题搜索和显示照片。搜图暂不可用时，通话和文字讲解可以继续。',
    '语音用量按本站的试用积分记录。会话身份、记忆查询和后台任务仍由本站管理。',
  ],
}];

export const WEB_FEISHU_UPDATES = [{
  version:'voice-web-feishu.20261220.1', date:'2026-12-20', title:'用自己的助手打电话',
  items:[
    '电话页、通话问候、字幕和飞书通话卡片使用本站助手的名字。',
    '从拨号到挂断都显示同一张头像。管理员可以使用自定义图片，未设置时显示语音图标。',
    'Mac 飞书单聊从右侧打开电话。若已授权仍无法拨号，可在飞书「设置 → 隐私」里检查本站的麦克风权限。',
  ],
},{
  version:'voice-web-feishu.20261219.1', date:'2026-12-19', title:'网页与飞书语音通话',
  items:[
    '点击飞书单聊或群聊里的电话入口，确认身份后接着原来的对话聊。浏览器里的访客通话单独保存。',
    '在设置里选声音。通话时可以看字幕和讲解板，挂断后可以回看通话内容。',
    '在支持的手机浏览器上，Gemini Live 可在本机处理扬声器回声。',
    '语音模型、相机和互动课件取决于本站配置和当前账号的权限。',
  ],
}];
