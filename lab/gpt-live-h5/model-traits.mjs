// What differs between voice models lives in one file for the service and the page
// (lab/realtime-direct-tools/capabilities.mjs). The page fetches /model-traits.mjs, which the service
// serves from that file; this re-export lets Node, the bundler and the tests resolve the same path.
export {MODEL_TRAITS,modelTraits,RELAY_MODELS} from '../realtime-direct-tools/capabilities.mjs';
