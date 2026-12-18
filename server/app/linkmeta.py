"""Link previews: the page's title, description, image and site name, read from its HTML head.

The full-page archive (Playwright, readable text) is still milestone 4; this is the quick card.
"""
from html.parser import HTMLParser
from urllib.parse import urljoin, urlparse

import httpx

MAX_BYTES = 1_000_000          # the head is near the top; don't download whole videos
USER_AGENT = "Mozilla/5.0 (compatible; BrainDump/0.1; link preview)"


class _Head(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.meta: dict[str, str] = {}
        self.title = ""
        self.icon = ""
        self._in_title = False
        self.done = False

    def handle_starttag(self, tag, attrs):
        a = {k.lower(): (v or "") for k, v in attrs}
        if tag == "title":
            self._in_title = True
        elif tag == "meta":
            key = (a.get("property") or a.get("name") or "").lower()
            if key and a.get("content") and key not in self.meta:
                self.meta[key] = a["content"].strip()
        elif tag == "link" and not self.icon and "icon" in a.get("rel", "").lower().split():
            self.icon = a.get("href", "")
        elif tag == "body":
            self.done = True

    def handle_endtag(self, tag):
        if tag == "title":
            self._in_title = False
        elif tag == "head":
            self.done = True

    def handle_data(self, data):
        if self._in_title and len(self.title) < 500:
            self.title += data


def parse(html: str, url: str) -> dict:
    p = _Head()
    try:
        p.feed(html)
    except Exception:   # broken HTML: keep what was read
        pass
    m = p.meta
    title = m.get("og:title") or m.get("twitter:title") or " ".join(p.title.split())
    description = m.get("og:description") or m.get("twitter:description") or m.get("description") or ""
    image = m.get("og:image") or m.get("og:image:url") or m.get("twitter:image") or ""
    site = m.get("og:site_name") or urlparse(url).hostname or ""
    meta = {
        "title": title[:300] or None,
        "description": description[:600] or None,
        "image": urljoin(url, image) if image else None,
        "icon": urljoin(url, p.icon or "/favicon.ico"),
        "site": site.removeprefix("www.")[:100] or None,
        "url": url,
    }
    return meta


def fetch(url: str, client: httpx.Client | None = None, timeout: float = 15) -> dict:
    """Fetch a page and read its preview. Raises httpx errors (the job retries)."""
    if urlparse(url).scheme not in ("http", "https"):
        raise ValueError("only http and https links")
    own = client is None
    client = client or httpx.Client(follow_redirects=True, timeout=timeout,
                                    headers={"user-agent": USER_AGENT, "accept": "text/html,*/*;q=0.5"})
    try:
        with client.stream("GET", url) as res:
            res.raise_for_status()
            final = str(res.url)
            ctype = res.headers.get("content-type", "")
            if "html" not in ctype:
                name = urlparse(final).path.rsplit("/", 1)[-1] or urlparse(final).hostname
                return {"title": name, "description": None, "image": final if ctype.startswith("image/") else None,
                        "icon": urljoin(final, "/favicon.ico"), "site": urlparse(final).hostname, "url": final,
                        "content_type": ctype.split(";")[0] or None}
            body = b""
            for chunk in res.iter_bytes():
                body += chunk
                if len(body) >= MAX_BYTES or b"</head>" in body.lower():
                    break
            text = body.decode(res.encoding or "utf-8", errors="replace")
            return parse(text, final)
    finally:
        if own:
            client.close()
