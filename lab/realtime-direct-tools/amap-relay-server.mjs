// The Shanghai machine's Amap relay (amap-relay.mjs), listening on the loopback only; V reaches it through SSH
// tunnels. AMAP_RELAY_PORT: the port (default 26497).
import {createAmapRelayServer} from './amap-relay.mjs';

const port = Number(process.env.AMAP_RELAY_PORT ?? 26497);
const server = createAmapRelayServer();
server.keepAliveTimeout = 60000;
server.listen(port, '127.0.0.1', () => console.log(`amap relay on 127.0.0.1:${port}`));
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => server.close(() => process.exit(0)));
