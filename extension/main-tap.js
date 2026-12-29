(() => {
  if (window.__AGY_FLOW_MAIN_TAP_INSTALLED__) return;
  window.__AGY_FLOW_MAIN_TAP_INSTALLED__ = true;

  const VIDEO_URL_RE =
    /^https:\/\/(?:storage\.googleapis\.com|[^/]*\.googleusercontent\.com|[^/]*\.googlevideo\.com|flow\.google\.com\/fx\/api\/trpc|labs\.google\/fx\/api)\S+/i;

  function collectVideoUrls(obj, out, depth = 0) {
    if (!obj || depth > 8) return;
    if (typeof obj === 'string') {
      if (
        /^https?:\/\//i.test(obj) &&
        (/\.mp4(\?|$)/i.test(obj) ||
          /video\/mp4|mime=video|fifeUrl|aisandbox|storage\.googleapis\.com\/ai-sandbox|flow\.google\.com\/.*media/i.test(
            obj,
          ))
      ) {
        out.add(obj);
      }
      return;
    }
    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length && i < 60; i += 1) {
        collectVideoUrls(obj[i], out, depth + 1);
      }
      return;
    }
    if (typeof obj === 'object') {
      for (const [k, v] of Object.entries(obj)) {
        if (
          typeof v === 'string' &&
          /^https?:\/\//i.test(v) &&
          (/video|fife|media|download|signed|mp4/i.test(k) || VIDEO_URL_RE.test(v)) &&
          !/\.(png|jpg|jpeg|webp|gif|svg|js|css)(\?|$)/i.test(v)
        ) {
          if (/video|fife|mp4|download|signed/i.test(k) || /\.mp4(\?|$)/i.test(v)) {
            out.add(v);
          }
        } else if (v && typeof v === 'object') {
          collectVideoUrls(v, out, depth + 1);
        }
      }
    }
  }

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = async function (...args) {
      const resp = await origFetch.apply(this, args);
      try {
        const reqUrl = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
        const ct = String(resp.headers?.get('content-type') || '');
        if (
          resp.ok &&
          /json/i.test(ct) &&
          /flow\.google\.com|labs\.google|googleapis\.com/i.test(reqUrl)
        ) {
          const cloned = resp.clone();
          cloned
            .json()
            .then((data) => {
              const urls = new Set();
              collectVideoUrls(data, urls);
              if (urls.size > 0) {
                window.postMessage(
                  {
                    __agyFlowTap: true,
                    kind: 'video_urls',
                    reqUrl,
                    urls: Array.from(urls),
                    ts: Date.now(),
                  },
                  '*',
                );
              }
            })
            .catch(() => {});
        }
      } catch {}
      return resp;
    };
  }
})();
