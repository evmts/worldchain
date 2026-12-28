// The ASSETS binding for tools/workerd.mjs. The Worker only asks for `/` and the files stage.mjs listed.
const types = { css: 'text/css; charset=utf-8', html: 'text/html; charset=utf-8', mjs: 'text/javascript; charset=utf-8', wasm: 'application/wasm' };

export default {
  async fetch(request, { FILES }) {
    const name = new URL(request.url).pathname.slice(1) || 'index.html';
    const { status, body, headers } = await FILES.fetch('http://files/' + name);
    if (status !== 200) return new Response(null, { status });
    return new Response(body, { headers: { 'content-type': types[name.split('.').pop()], 'content-length': headers.get('content-length') } });
  },
};
