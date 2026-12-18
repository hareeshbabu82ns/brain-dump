import httpx

from app import linkmeta

PAGE = """<!doctype html><html><head><title> Fallback  title </title>
<meta property="og:title" content="The real title">
<meta name="description" content="A page about things">
<meta property="og:image" content="/img/card.png">
<meta property="og:site_name" content="Example">
<link rel="shortcut icon" href="/fav.png">
</head><body><p>hi</p></body></html>"""


def client(body, ctype="text/html; charset=utf-8", status=200):
    def handler(req):
        return httpx.Response(status, content=body.encode() if isinstance(body, str) else body,
                              headers={"content-type": ctype})
    return httpx.Client(transport=httpx.MockTransport(handler), follow_redirects=True)


def test_reads_open_graph():
    m = linkmeta.fetch("https://www.example.com/a/b", client=client(PAGE))
    assert m["title"] == "The real title"
    assert m["description"] == "A page about things"
    assert m["image"] == "https://www.example.com/img/card.png"
    assert m["icon"] == "https://www.example.com/fav.png"
    assert m["site"] == "Example"


def test_falls_back_to_title_tag_and_host():
    m = linkmeta.parse("<html><head><title>Only\n a title</title></head></html>", "https://www.foo.org/x")
    assert m["title"] == "Only a title" and m["site"] == "foo.org" and m["image"] is None


def test_non_html_link():
    m = linkmeta.fetch("https://example.com/files/report.pdf", client=client(b"%PDF", "application/pdf"))
    assert m["title"] == "report.pdf" and m["content_type"] == "application/pdf"


def test_rejects_other_schemes():
    try:
        linkmeta.fetch("file:///etc/passwd")
    except ValueError:
        return
    raise AssertionError("file: links must be refused")
