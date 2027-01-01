import {writePolicy as phonePolicy} from './tool-write-policy.mjs';
export {DEFAULT_WRITE_POLICY} from './tool-write-policy.mjs';
// Presentation/routing guidance only. The Gateway catalog and invoke checks
// remain the authorization boundary; a TV host or query parameter grants nothing.
export const hasTvControls = catalog => catalog.some(tool => /^xiaomi-tv_tv_[a-z_]+$/u.test(tool.id ?? ''));
export const TV_CONTROL_POLICY = '电视控制：仅在用户明确要求时交 delegate_to_v，不能通过 exec、ADB 或设备桥绕过限制。命令被接受不代表画面或播放已经改变，状态未知时不自动重试。';
export const writePolicy = (catalog,options) => (hasTvControls(catalog)?TV_CONTROL_POLICY:'')+phonePolicy(catalog,options);
