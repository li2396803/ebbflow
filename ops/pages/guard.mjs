// Used both by the static Pages package and the HTTP response wrapper.
// The trusted, SHA-256-checked HTML is the only input to this allowlist.
export async function securityHeaders(html) {
  const sources = new Set();
  for (const [, attrs, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (/\ssrc\s*=/i.test(attrs) || !body.trim()) continue;
    if (sources.size >= 16) throw Error('too-many-inline-scripts');
    // CSP uses the HTML parser's newline normalization, not the raw file hash.
    const bytes = new TextEncoder().encode(body.replace(/\r\n?/g,'\n'));
    const hash = await crypto.subtle.digest('SHA-256',bytes);
    sources.add("'sha256-" + btoa(String.fromCharCode(...new Uint8Array(hash))) + "'");
  }
  return {
    'Content-Security-Policy': [
      "default-src 'none'", "base-uri 'none'", "object-src 'none'", "frame-ancestors 'none'",
      "form-action 'none'", ["script-src 'self'",...sources].join(" "), "script-src-attr 'none'",
      // ECharts and the dashboard set inline style properties; no inline JS exception.
      "style-src 'self' 'unsafe-inline'", "font-src 'self' data:", "img-src 'self' data: blob:",
      "worker-src 'self'", "manifest-src 'self'", "connect-src 'self'"
    ].join('; '),
    'X-Frame-Options':'DENY',
    'X-Content-Type-Options':'nosniff',
    'Referrer-Policy':'no-referrer',
    'Permissions-Policy':'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    'Strict-Transport-Security':'max-age=15552000'
  };
}

// Only read the small index on a previously unseen, verified shell revision.
// Stream all asset and JSON bodies as supplied. Keep the digest and bytes intact.
export function protectPages(handler, baseline, baselineId) {
  let previous;
  async function newIndex(response) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8',{fatal:true});
    let text = '', size = 0;
    for (;;) {
      const {value,done} = await reader.read();
      if (done) break;
      if ((size += value.byteLength) > 262144) {
        reader.cancel().catch(()=>{});
        throw Error('index-size');
      }
      text += decoder.decode(value,{stream:true});
    }
    return securityHeaders(text + decoder.decode());
  }
  function finish(response, headers, head) {
    const outgoing = new Headers(response.headers);
    for (const [name, value] of Object.entries(headers)) outgoing.set(name, value);
    if (response.status >= 400) outgoing.set('Cache-Control','no-store');
    if (head && response.body) response.body.cancel().catch(()=>{});
    return new Response(head ? null : response.body, {
      status:response.status, statusText:response.statusText, headers:outgoing
    });
  }
  return {
    async fetch(req, env, ctx) {
      const head = req.method === 'HEAD';
      const denied = (status, headers) => finish(new Response(null,{status,headers}),baseline,head);
      if (!head && req.method !== 'GET') return denied(405,{Allow:'GET, HEAD'});
      const url = new URL(req.url);
      const index = url.pathname === '/' || url.pathname === '/index.html';
      const data = url.pathname.startsWith('/data/');
      if (data) {
        const versions = url.searchParams.getAll('v');
        if (versions.length > 1 || (versions.length && !/^[0-9a-f]{64}$/.test(versions[0]))) return denied(400);
        if (/%2f|%5c|%00/i.test(url.pathname)) return denied(400);
      }
      // Return the same CSP on HEAD as on GET, even immediately after a shell change.
      const response = await handler.fetch(index && head ? new Request(req.url) : req, env, ctx);
      const html = /^text\/html\b/i.test(response.headers.get('Content-Type') || '');
      if (response.ok && html && (data || url.pathname.startsWith('/assets/'))) {
        // Pages can turn a missing asset into the SPA entry point with status 200.
        response.body?.cancel().catch(()=>{});
        return denied(404);
      }
      const id = response.headers.get('X-Ebbflow-Shell');
      if (!index || !html || response.status !== 200 || !id || id === baselineId)
        return finish(response,baseline,head);
      if (id === previous?.id) return finish(response,previous.headers,head);
      try {
        const headers = await newIndex(response.clone());
        previous = {id, headers};
        return finish(response,headers,head);
      } catch {
        response.body?.cancel().catch(()=>{});
        return finish(await env.ASSETS.fetch(req),baseline,head);
      }
    }
  };
}
