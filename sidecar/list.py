"""List video links from a site's search/listing page.

Usage: python3 -I list.py <page_url> <href_regex> <limit>
Fetches the page the way a browser would (curl_cffi impersonation) and prints a JSON array of
{url, title, thumbnail}. The regex must match the href of video pages. Exits non-zero with a
message on stderr when the page cannot be fetched or no links match.
"""
import html
import json
import re
import sys
from urllib.parse import urljoin

from curl_cffi import requests


def words(slug: str) -> str:
    return re.sub(r"[_\-+]+", " ", slug).strip()


def main() -> int:
    if len(sys.argv) != 4:
        print("usage: list.py <page_url> <href_regex> <limit>", file=sys.stderr)
        return 2
    page, pattern, limit = sys.argv[1], sys.argv[2], int(sys.argv[3])
    r = requests.get(page, impersonate="chrome", timeout=25)
    if r.status_code != 200:
        print(f"{page} returned HTTP {r.status_code}", file=sys.stderr)
        return 3
    body = r.text
    href_re = re.compile(pattern)
    seen, out = set(), []
    for m in re.finditer(r'<a\b([^>]*?)href="([^"#]+)"([^>]*)>(.*?)</a>', body, re.S):
        href = html.unescape(m.group(2))
        if not href_re.search(href):
            continue
        url = urljoin(page, href)
        key = url.split("?")[0]
        if key in seen:
            continue
        seen.add(key)
        attrs, inner = m.group(1) + " " + m.group(3), m.group(4)
        t = re.search(r'title="([^"]+)"', attrs) or re.search(r'alt="([^"]+)"', inner)
        title = html.unescape(t.group(1)) if t else re.sub(r"<[^>]+>", " ", inner).strip()
        if not title:
            title = words(href.rstrip("/").rsplit("/", 1)[-1])
        img = re.search(r'<img[^>]+(?:data-src|data-original|src)="(https?:[^"]+)"', inner)
        out.append({"url": url, "title": " ".join(title.split()), "thumbnail": img.group(1) if img else None})
        if len(out) >= limit:
            break
    if not out:
        print(f"no video links matching {pattern!r} on {page}", file=sys.stderr)
        return 4
    print(json.dumps(out))
    return 0


sys.exit(main())
