import { createServer } from 'node:http';

export function memoryFetch(handler) {
  return async (input, init = {}) => {
    const url = new URL(input);
    init.signal?.throwIfAborted();
    let body;
    let status = 200;
    let headers = {};
    let failure;
    const request = {
      url: url.pathname,
      method: init.method || 'GET',
      headers: Object.fromEntries(new Headers(init.headers)),
      socket: { destroy(error) { failure = error; } },
      async *[Symbol.asyncIterator]() {
        if (init.body !== undefined) yield Buffer.from(init.body);
      },
    };
    const response = {
      writeHead(code, responseHeaders) { status = code; headers = responseHeaders; return this; },
      end(value) { body = value === undefined ? undefined : Buffer.from(value); },
      destroy(error) { failure = error; },
    };
    await handler(request, response);
    if (failure) throw failure;
    init.signal?.throwIfAborted();
    return new Response(body, { status, headers });
  };
}

export async function localServer(t, handler) {
  const handlerWithErrors = async (request, response) => {
    try { await handler(request, response); } catch (error) { response.destroy(error); }
  };
  return new Promise((resolve, reject) => {
    const server = createServer(handlerWithErrors);
    server.once('error', (error) => {
      if (error.code !== 'EPERM') { reject(error); return; }
      resolve({ baseUrl: 'http://127.0.0.1:3000', fetch: memoryFetch(handlerWithErrors) });
    });
    server.listen(0, '127.0.0.1', () => {
      t.after(() => new Promise((done) => server.close(done)));
      resolve({ baseUrl: `http://127.0.0.1:${server.address().port}`, fetch: globalThis.fetch });
    });
  });
}

export function reply(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

export async function jsonBody(request) {
  let body = '';
  for await (const chunk of request) body += chunk;
  return JSON.parse(body);
}
