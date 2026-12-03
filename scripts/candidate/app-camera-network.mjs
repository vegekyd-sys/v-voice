import net from 'node:net';

// A single serial uplink shared by the App's relay and its separate HTTP uploads.
// Charge the HTTP headers, actual JPEG body and masked WS frames. Downlink is free.
export async function shapeAppUplink(destination, kbps) {
  const target = new URL(destination);
  if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || !target.port || kbps <= 0)
    throw Error('Camera shaping requires a loopback Candidate and a positive bitrate');
  const queue = [], peers = new Set(), perSecond = [];
  let budget = 0, previous = performance.now(), origin = previous, bytesWaiting = 0, maxQueuedBytes = 0, maxRelayQueueMs = 0;
  const timer = setInterval(() => {
    const current = performance.now();
    budget = Math.min(budget + (current-previous)*kbps/8, kbps*10);
    previous = current;
    while (budget >= 1 && queue.length) {
      const item = queue[0];
      const size = Math.min(Math.floor(budget),item.body.length-item.offset);
      if (item.target.destroyed) {
        bytesWaiting -= item.body.length-item.offset;
        queue.shift();
        continue;
      }
      item.target.write(item.body.subarray(item.offset,item.offset+size));
      const second = Math.floor((current-origin)/1000);
      perSecond[second] ??= {relay:0,http:0,relayMaxMs:0};
      if (item.peer.relay) {
        maxRelayQueueMs = Math.max(maxRelayQueueMs,current-item.at);
        perSecond[second].relayMaxMs=Math.max(perSecond[second].relayMaxMs,Math.round(current-item.at));
      }
      perSecond[second][item.peer.relay ? 'relay' : 'http'] += size;
      budget -= size;
      bytesWaiting -= size;
      item.offset += size;
      if (item.offset === item.body.length) queue.shift();
    }
  },5);
  const server = net.createServer(client => {
    const upstream = net.connect({host:target.hostname,port:Number(target.port)});
    const peer = {client,upstream,relay:null};
    peers.add(peer);
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    client.on('data',body => {
      peer.relay ??= body.subarray(0,64).toString('ascii').startsWith('GET /voice/api/dial?');
      queue.push({peer,target:upstream,body,offset:0,at:performance.now()});
      bytesWaiting += body.length;
      maxQueuedBytes = Math.max(maxQueuedBytes,bytesWaiting);
    });
    upstream.on('data',body => { if (!client.destroyed) client.write(body); });
    const forget = () => { client.destroy(); upstream.destroy(); peers.delete(peer); };
    client.on('error',forget); client.on('close',forget);
    upstream.on('error',forget); upstream.on('close',forget);
  });
  await new Promise((resolve,reject) => { server.once('error',reject); server.listen(0,'127.0.0.1',resolve); });
  return {
    base:`http://127.0.0.1:${server.address().port}`,
    reset() { origin=performance.now(); perSecond.length=0; maxQueuedBytes=0; maxRelayQueueMs=0; },
    metrics() {return {maxQueuedBytes,maxRelayQueueMs:Math.round(maxRelayQueueMs),perSecond:[...perSecond]};},
    close() {clearInterval(timer); for (const peer of peers) { peer.client.destroy(); peer.upstream.destroy(); } server.close();},
  };
}
