// Phone-wide write guidance. Actual tool admission stays with the Gateway.
export const DEFAULT_WRITE_POLICY = '写操作需用户明确授权后交 delegate_to_v，由已登记的后端任务执行。';
export const writePolicy = (_catalog,{mediaCliAvailable=false}={}) =>
  mediaCliAvailable?'用户已授权的简单图片和短视频按前台快速创作规则直接执行；其他写操作需用户明确授权后交 delegate_to_v。':DEFAULT_WRITE_POLICY;
