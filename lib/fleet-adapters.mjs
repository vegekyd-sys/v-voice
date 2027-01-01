// Standalone web releases replace this boundary with disabled adapters. Keep
// the fixed personal entry and native device database out of that artifact.
export {createIosBindings,iosAppDownload,IosBindingAuthorizationError} from './ios-bindings.mjs';
export {createConversationEntries,personalSessionKey} from './conversation-entries.mjs';
export {programSound} from '../lab/gpt-live-h5/program-sound.mjs';

export async function createOwnerWorkspace(options) {
  const {ownerWorkspace}=await import('../lab/realtime-direct-tools/openclaw/owner.mjs');
  return ownerWorkspace(options);
}
