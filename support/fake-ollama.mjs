import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

const model = 'fixture:unit:local';
const emit = value => console.log(JSON.stringify(value));
const server = createServer(async (req, res) => {
  if (req.url !== '/api/generate' || req.method !== 'POST') {
    emit({ event: 'unexpected_request' });
    res.writeHead(404).end();
    return;
  }
  let text = '';
  for await (const chunk of req) text += chunk.toString();
  const body = JSON.parse(text);
  if (body.model !== model || Object.keys(body).length !== 5 || body.stream !== true || body.think !== false ||
      body.options?.num_predict !== 128 || body.options?.num_ctx !== 2048 || body.options?.temperature !== 0 ||
      Object.keys(body.options).length !== 3 || req.headers.authorization || req.headers['proxy-authorization']) {
    emit({ event: 'bad_contract' });
    res.writeHead(400).end('invalid local fixture request');
    return;
  }
  emit({ event: 'generate' });
  if (body.prompt === 'redirect') {
    res.writeHead(307, { location: 'http://127.0.0.1:' + server.address().port + '/must-not-follow' }).end();
    return;
  }
  res.writeHead(200, { 'content-type': 'application/x-ndjson' });
  function frame(response, done, frameModel = model) {
    return JSON.stringify({ model: frameModel, response, done }) + '\n';
  }
  if (body.prompt === 'provider error') {
    res.end(JSON.stringify({ error: 'fixture-private-do-not-forward' }) + '\n');
  } else if (body.prompt === 'large result') {
    res.end(frame('x'.repeat(4097), true));
  } else if (body.prompt === 'wrong model') {
    res.end(frame('do not accept this', true, 'fixture:other'));
  } else if (body.prompt === 'truncated') {
    res.end(frame('partial', false));
  } else if (body.prompt === 'cancel') {
    res.on('close', () => emit({ event: 'upstream_cancelled' }));
    res.write(frame('first', false));
  } else if (body.prompt === 'fixture prompt 🦙') {
    const first = Buffer.from(frame('local 🦙 ', false));
    const split = first.indexOf(Buffer.from('🦙')) + 1;
    res.write(first.subarray(0, split));
    await sleep(15);
    res.write(first.subarray(split));
    await sleep(15);
    res.end(frame('reply', true));
  } else {
    res.write(frame('', false));
    res.end(frame('', true));
  }
});
server.listen(0, '127.0.0.1', () => emit({ event: 'ready', port: server.address().port }));
