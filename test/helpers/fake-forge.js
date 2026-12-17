// Fakes of the GitLab and Forgejo release APIs, fed with the real saved
// answers in test/fixtures (see test/fixtures/SOURCES.md) or with releases
// built in the same form, and of their release file downloads.

import { fixtureText } from "./fake-update.js";

// A saved answer: fixtures <name>.headers (curl -D: status line and headers)
// and the body file. Returns a Response factory.
export function savedAnswer(headersFile, bodyFile) {
  const [statusLine, ...lines] = fixtureText(headersFile).split(/\r?\n/).filter(Boolean);
  const status = Number(statusLine.split(" ")[1]);
  const headers = new Headers();
  for (const l of lines) {
    const i = l.indexOf(":");
    headers.append(l.slice(0, i).trim(), l.slice(i + 1).trim());
  }
  const body = fixtureText(bodyFile);
  return () => new Response(body, { status, headers });
}

// A GitLab release in the API's form (fields as in the saved gitlab fixture).
export function gitlabApiRelease({ tag, releasedAt = "2026-01-01T00:00:00.000Z", upcoming = false, links = [], project = "g/p", host = "gitlab.com", description = "" }) {
  return {
    name: tag, tag_name: tag, description, created_at: releasedAt, released_at: releasedAt, upcoming_release: upcoming,
    assets: {
      count: links.length + 4,
      sources: ["zip", "tar.gz", "tar.bz2", "tar"].map((f) => ({ format: f, url: `https://${host}/${project}/-/archive/${tag}/p-${tag}.${f}` })),
      links: links.map((l, i) => ({
        id: i + 1, name: l.name, url: l.url, link_type: "other",
        direct_asset_url: l.direct || `https://${host}/${project}/-/releases/${tag}/downloads/${encodeURIComponent(l.name)}`,
      })),
    },
    _links: { self: `https://${host}/${project}/-/releases/${tag}` },
  };
}

// A Forgejo release in the API's form (fields as in the saved Codeberg fixture).
export function forgejoApiRelease({ tag, publishedAt = "2026-01-01T00:00:00+01:00", prerelease = false, draft = false, assets = [], repo = "o/r", host = "codeberg.org", body = "" }) {
  return {
    id: 1, tag_name: tag, name: tag, body, draft, prerelease, created_at: publishedAt, published_at: publishedAt,
    html_url: `https://${host}/${repo}/releases/tag/${tag}`,
    assets: assets.map((a, i) => ({
      id: i + 1, name: a.name, size: a.size ?? (a.bytes ? a.bytes.length : 0), download_count: 0, created_at: publishedAt, uuid: "u" + i,
      browser_download_url: a.url || `https://${host}/${repo}/releases/download/${tag}/${a.name}`, type: "attachment",
    })),
  };
}

// Serves an API at api (the releases URL without query, e.g.
// "https://codeberg.org/api/v1/repos/o/r/releases"): pages[i] is page i+1,
// a JSON list (with a Link rel="next" to the next page, as both forges send)
// or a Response factory. files: { [url]: bytes | (url, init) => Response },
// with Range requests answered 206. Other requests go to the fetch installed
// before. Returns { requests: [{ url, headers, credentials }] }.
export function fakeForge({ api, pages = [[]], files = {} }) {
  const prev = globalThis.fetch;
  const log = { requests: [] };
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.startsWith("blob:")) return prev(input, init);
    if (url === api || url.startsWith(api + "?")) {
      log.requests.push({ url, headers: { ...(init.headers || {}) }, credentials: init.credentials });
      const u = new URL(url);
      const page = Number(u.searchParams.get("page") || 1);
      const p = pages[page - 1];
      if (p === undefined) return new Response(JSON.stringify({ message: "404 Not Found" }), { status: 404 });
      if (typeof p === "function") return p(url);
      const headers = { "content-type": "application/json" };
      if (page < pages.length) {
        u.searchParams.set("page", String(page + 1));
        headers.link = `<${u.href}>; rel="next"`;
      }
      return new Response(JSON.stringify(p), { status: 200, headers });
    }
    if (Object.hasOwn(files, url)) {
      log.requests.push({ url, headers: { ...(init.headers || {}) }, credentials: init.credentials });
      const v = files[url];
      if (typeof v === "function") return v(url, init);
      const range = (init.headers || {}).Range;
      if (range) {
        const [, from, to] = range.match(/bytes=(\d+)-(\d+)/);
        return new Response(v.slice(Number(from), Number(to) + 1), { status: 206 });
      }
      return new Response(v, { status: 200 });
    }
    return prev(input, init);
  };
  return log;
}
