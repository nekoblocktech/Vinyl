"""Adds covers, tracklists and band photos from Deezer to data/catalog.json -> data/library.json."""
import json, re, time, unicodedata, urllib.parse, urllib.request, pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
API = "https://api.deezer.com"

def get(path):
    url = path if path.startswith("http") else API + path
    for attempt in range(5):
        time.sleep(0.15)
        try:
            with urllib.request.urlopen(url, timeout=30) as r:
                d = json.load(r)
        except Exception as e:
            print("  retry", e); time.sleep(3); continue
        if d.get("error", {}).get("code") == 4:   # rate limit
            time.sleep(5); continue
        return d
    return {}

def norm(s):
    s = unicodedata.normalize("NFKD", s).encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9]", "", s.replace("&", "and"))

def base(s):
    return norm(re.sub(r"\s*[\(\[].*?[\)\]]", "", s))

def pick(results, title):
    """Exact title first, then an edition with a bracketed suffix (shortest, non-live)."""
    exact = [a for a in results if norm(a["title"]) == norm(title)]
    if exact: return exact[0]
    loose = [a for a in results if base(a["title"]) == base(title)
             and not re.search(r"live|karaoke|tribute|instrumental|demo", a["title"], re.I)]
    return min(loose, key=lambda a: len(a["title"])) if loose else None

def main():
    lib = json.loads((ROOT / "data/catalog.json").read_text())
    out = ROOT / "data/library.json"
    old = json.loads(out.read_text()) if out.exists() else {"bands": []}
    oldb = {b["name"]: b for b in old["bands"]}
    missing = []
    for band in lib["bands"]:
        name = band["name"]; print(name)
        prev = oldb.get(name, {})
        found = get("/search/artist?q=" + urllib.parse.quote(name)).get("data", [])
        same = [a for a in found if norm(a["name"]) == norm(name)]
        artist = max(same, key=lambda a: a.get("nb_fan", 0)) if same else None
        band["photo"] = artist["picture_xl"] if artist else prev.get("photo")
        releases, url = [], f"/artist/{artist['id']}/albums?limit=100" if artist else None
        while url:
            page = get(url); releases += page.get("data", []); url = page.get("next")
        prevalbums = {a["title"]: a for a in prev.get("albums", [])}
        for al in band["albums"]:
            hit = pick([r for r in releases if r.get("record_type") == "album"], al["title"]) or pick(releases, al["title"])
            if not hit:
                q = urllib.parse.quote(f'{name} {al["title"]}')
                res = get("/search/album?q=" + q).get("data", [])
                hit = pick([r for r in res if norm(r["artist"]["name"]) == norm(name)], al["title"])
            tracks = []
            if hit:
                tracks = [{"id": t["id"], "title": t["title"], "rank": t.get("rank", 0)}
                          for t in get(f"/album/{hit['id']}/tracks?limit=100").get("data", [])]
            p = prevalbums.get(al["title"], {})
            al["cover"] = (hit or {}).get("cover_big") or p.get("cover")
            al["source"] = (hit or {}).get("title") or p.get("source")
            al["tracks"] = (tracks or p.get("tracks", []))[:al.get("standard")]   # drop bonus tracks
            if not al["cover"] or not al["tracks"]:
                missing.append(f"{name} - {al['title']}")
    lib["missing"] = missing
    out.write_text(json.dumps(lib, indent=1, ensure_ascii=False))
    print("Missing:", missing or "nothing")

main()
