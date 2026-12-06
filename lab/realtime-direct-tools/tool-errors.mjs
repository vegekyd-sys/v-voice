import {UNANSWERED_CODES} from './media-authorization.mjs';

/** The category a failed tool call is audited with (session.mjs; transcript-log.mjs keeps it): where it failed, never
 * what was said. An error the service throws names its own (`kind`); a Gateway client error is told by its code. */
export const TOOL_ERROR_KINDS=Object.freeze(['cancelled','authorization-unanswered','authorization-revoked','authorization-refused','tool-not-allowed','tool-error','gateway-unanswered','gateway-error','invalid-arguments','execution-failed','other']);
export function toolErrorKind(error,{aborted=false}={}){
  if(aborted)return 'cancelled';
  if(TOOL_ERROR_KINDS.includes(error?.kind))return error.kind;
  if(UNANSWERED_CODES.has(error?.code))return 'gateway-unanswered';
  if(typeof error?.code==='string')return 'gateway-error';
  return 'other';
}
