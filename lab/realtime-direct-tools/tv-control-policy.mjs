// Presentation/routing guidance only. The Gateway catalog and invoke checks
// remain the authorization boundary; a TV host or query parameter grants nothing.
export const hasTvControls = catalog => catalog.some(tool => /^xiaomi-tv_tv_[a-z_]+$/u.test(tool.id ?? ''));
export const TV_CONTROL_POLICY = '电视控制：仅在用户明确要求时交 delegate_to_v，不能通过 exec、ADB 或设备桥绕过限制。命令被接受不代表画面或播放已经改变，状态未知时不自动重试。';
export const DEFAULT_WRITE_POLICY = '写操作需用户明确授权后交 delegate_to_v，由已登记的后端任务执行。';
export const writePolicy = (catalog,{mediaCliAvailable=false}={}) => [hasTvControls(catalog)?TV_CONTROL_POLICY:'',mediaCliAvailable?'用户已授权的简单图片和短视频按前台快速创作规则直接执行；其他写操作需用户明确授权后交 delegate_to_v。':DEFAULT_WRITE_POLICY].filter(Boolean).join('');
