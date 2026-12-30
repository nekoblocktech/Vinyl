"""Adds covers, tracklists and band photos from Deezer to data/catalog.json -> data/library.json."""
import colorsys, io, json, math, os, re, time, unicodedata, urllib.parse, urllib.request, pathlib
from concurrent.futures import ThreadPoolExecutor

ROOT = pathlib.Path(__file__).resolve().parent.parent
API = "https://api.deezer.com"
RETRY = os.environ.get("RETRY") == "1"   # also retry albums that came up empty before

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
    s = unicodedata.normalize("NFKD", s.replace("ı", "i").replace("Æ", "Ae").replace("æ", "ae")).encode("ascii", "ignore").decode().lower()
    return re.sub(r"[^a-z0-9]", "", s.replace("&", "and"))

def base(s):
    return norm(re.sub(r"\s*[\(\[].*?[\)\]]|\s+-\s+.*(remaster|edition|version).*$", "", s, flags=re.I)) or norm(s)

def pick(results, title):
    """Exact title first, then an edition with a bracketed suffix (shortest, non-live)."""
    exact = [a for a in results if norm(a["title"]) == norm(title)]
    if exact: return exact[0]
    loose = [a for a in results if base(a["title"]) == base(title)
             and not re.search(r"\b(live|karaoke|tribute|instrumental|demos?)\b", a["title"], re.I)]
    return min(loose, key=lambda a: len(a["title"])) if loose else None

EDITION = re.compile(r"deluxe|expanded|anniversary|collector|super|reissue", re.I)

def releases_of(artist):
    out, url = [], f"/artist/{artist['id']}/albums?limit=100"
    while url:
        page = get(url); out += page.get("data", []); url = page.get("next")
    return out

def find_artist(band):
    """Several acts can share a name, so prefer the one whose releases match our titles."""
    names = {norm(n) for n in [band["name"], *band.get("aliases", [])]}
    found = get("/search/artist?q=" + urllib.parse.quote(band["name"])).get("data", [])
    same = sorted((a for a in found if norm(a["name"]) in names), key=lambda a: -a.get("nb_fan", 0))[:4]
    best, best_releases, best_score = None, [], -1
    for a in same:
        rel = releases_of(a)
        score = sum(1 for al in band["albums"] if pick(rel, al["title"]))
        if score > best_score: best, best_releases, best_score = a, rel, score
        if score >= len(band["albums"]) * 0.6: break
    return best, best_releases

def original_cover(artist, title):
    """Front cover of the original release, for albums Deezer only has as a special edition."""
    query = urllib.parse.quote(f'releasegroup:"{title}" AND artist:"{artist}"')
    req = lambda u: urllib.request.urlopen(urllib.request.Request(u, headers={"User-Agent": "record-shop/1.0 (github.com/nekoblocktech/Vinyl)"}), timeout=30)
    for attempt in range(3):
        try:
            time.sleep(1.5 + 4 * attempt)     # MusicBrainz answers 503 when busy
            with req(f"https://musicbrainz.org/ws/2/release-group?fmt=json&limit=5&query={query}") as r:
                groups = json.load(r)["release-groups"]
            gid = next(g["id"] for g in groups if norm(g["title"]) == norm(title))
            url = f"https://coverartarchive.org/release-group/{gid}/front-500"
            with req(url): return url
        except Exception as e:
            print("  no original cover for", title, e)

def itunes(path):
    """Apple's catalogue, the backup for albums Deezer lacks. It allows about 20 calls a minute."""
    time.sleep(3.2)
    try:
        with urllib.request.urlopen("https://itunes.apple.com/" + path, timeout=30) as r:
            return json.load(r).get("results", [])
    except Exception as e:
        print("  itunes", e); return []

def from_itunes(names, title):
    term = urllib.parse.quote(f"{names[0]} {title}")
    res = [{**r, "title": r["collectionName"]} for r in itunes(f"search?entity=album&limit=25&term={term}")
           if norm(r["artistName"]) in {norm(n) for n in names} and r.get("trackCount", 0) >= 4]
    hit = pick(res, title)
    if not hit: return None, []
    tracks = [{"id": t["trackId"], "title": t["trackName"], "rank": 0, "preview": t.get("previewUrl")}
              for t in itunes(f"lookup?entity=song&limit=200&id={hit['collectionId']}") if t.get("wrapperType") == "track"]
    hit["cover_big"] = hit["artworkUrl100"].replace("100x100bb", "600x600bb")
    return hit, tracks

def audiodb(band):
    """Logo and group photo from TheAudioDB (public key, 30 calls a minute)."""
    names = {norm(n) for n in [band["name"], *band.get("aliases", [])]}
    for attempt in range(3):
        time.sleep(2.2 + 20 * attempt)
        try:
            url = "https://www.theaudiodb.com/api/v1/json/123/search.php?s=" + urllib.parse.quote(band["name"])
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "record-shop/1.0"}), timeout=30) as r:
                found = json.load(r).get("artists") or []
            a = next((a for a in found if norm(a["strArtist"]) in names), {})
            return {"logo": a.get("strArtistLogo") or "", "group": a.get("strArtistThumb") or a.get("strArtistWideThumb") or ""}
        except Exception as e:
            print("  audiodb", band["name"], e)
    return {}

def colour_of(image):
    """[hue 0-359, lightness 0-100] of a sleeve; hue is -1 for black, white and grey ones."""
    pixels = [colorsys.rgb_to_hsv(*(c / 255 for c in p)) for p in image.convert("RGB").resize((24, 24)).getdata()]
    vivid = [(h, s * v) for h, s, v in pixels if s > 0.25 and v > 0.2]
    light = round(100 * sum(v for _, _, v in pixels) / len(pixels))
    if len(vivid) < len(pixels) * 0.12: return [-1, light]
    # the most common hue wins; averaging all hues would turn red + blue into purple
    bins = [0] * 36
    for h, w in vivid: bins[int(h * 36) % 36] += w
    top = max(range(36), key=lambda i: bins[i - 1] + bins[i] + bins[(i + 1) % 36])
    x = y = 0
    for h, w in vivid:
        if min((int(h * 36) - top) % 36, (top - int(h * 36)) % 36) <= 1:
            x += w * math.cos(h * 2 * math.pi); y += w * math.sin(h * 2 * math.pi)
    return [round(math.degrees(math.atan2(y, x))) % 360, light]

def add_colour(al):
    from PIL import Image
    small = re.sub(r"1000x1000|600x600", "100x100", al["cover"]).replace("front-500", "front-250")
    try:
        with urllib.request.urlopen(urllib.request.Request(small, headers={"User-Agent": "record-shop/1.0"}), timeout=30) as r:
            al["color"] = colour_of(Image.open(io.BytesIO(r.read())))
    except Exception as e:
        print("  no colour for", al["title"], e)

def main():
    lib = json.loads((ROOT / "data/catalog.json").read_text())
    out = ROOT / "data/library.json"
    old = json.loads(out.read_text()) if out.exists() else {"bands": []}
    oldb = {b["name"]: b for b in old["bands"]}
    missing = []
    for band in lib["bands"]:
        name = band["name"]; print(name, flush=True)
        prev = oldb.get(name, {})
        prevalbums = {a["title"]: a for a in prev.get("albums", [])}
        done = lambda t: t in prevalbums and (not RETRY or (bool(prevalbums[t].get("cover"))
                                             and len(prevalbums[t].get("tracks", [])) >= 4))   # fewer means a single
        artist, releases = None, []
        if not prev.get("photo") or not all(done(a["title"]) for a in band["albums"]):
            artist, releases = find_artist(band)
        band["photo"] = prev.get("photo") or (artist or {}).get("picture_xl")
        art = {k: prev[k] for k in ("logo", "group") if k in prev} or audiodb(band)
        band.update(art)
        band["photo"] = art.get("group") or band["photo"]
        for al in band["albums"]:
            p = prevalbums.get(al["title"], {}) if done(al["title"]) else {}
            fresh = not done(al["title"])
            hit, tracks = None, []
            if not done(al["title"]):
                hit = pick([r for r in releases if r.get("record_type") == "album"], al["title"]) or pick(releases, al["title"])
                if not hit and al.get("search"):
                    hit = pick(releases, al["search"])
                if not hit:
                    who = al.get("artist", name)
                    res = get("/search/album?q=" + urllib.parse.quote(f'{who} {al["title"]}')).get("data", [])
                    ok = {norm(n) for n in [name, who, *band.get("aliases", [])]}
                    hit = pick([r for r in res if norm(r["artist"]["name"]) in ok], al["title"])
                if hit:
                    tracks = [{"id": t["id"], "title": t["title"], "rank": t.get("rank", 0)}
                              for t in get(f"/album/{hit['id']}/tracks?limit=100").get("data", [])]
                if len(tracks) < 4:
                    hit, tracks = from_itunes([al.get("artist", name), name, *band.get("aliases", [])], al["title"])
            before = prevalbums.get(al["title"], {})
            al["source"] = (hit or {}).get("title") or p.get("source")
            al["cover"] = (hit or {}).get("cover_big") or p.get("cover")
            al["tracks"] = (tracks or p.get("tracks", []))[:al.get("standard")]   # drop bonus tracks
            if not al["cover"] and fresh:     # not on either service: get at least the sleeve
                al["cover"] = prevalbums.get(al["title"], {}).get("cover") or original_cover(al.get("artist", name), al["title"])
            if (fresh or RETRY) and al["cover"] and EDITION.search((al["source"] or "").lower().replace(al["title"].lower(), "")) and "coverartarchive" not in al["cover"]:
                al["cover"] = original_cover(al.get("artist", name), al["title"]) or al["cover"]
            if not al["cover"]:
                al["cover"] = prevalbums.get(al["title"], {}).get("cover")
            if al["cover"] == before.get("cover") and before.get("color"):
                al["color"] = before["color"]
            if not al["cover"] or not al["tracks"]:
                missing.append(f"{name} - {al['title']}")
    with ThreadPoolExecutor(8) as pool:
        list(pool.map(add_colour, [a for b in lib["bands"] for a in b["albums"] if a["cover"] and not a.get("color")]))
    lib["missing"] = missing
    out.write_text(json.dumps(lib, separators=(",", ":"), ensure_ascii=False))
    print("Missing:", missing or "nothing")

main()
