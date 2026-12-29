# Dylan's Record Shop

A recall trainer for albums, bands, songs and genres.

- `data/catalog.json` is the hand-kept list (bands, albums, years, genres, members). Edit this to add music.
- `scripts/build.py` adds covers, tracklists and band photos from Deezer and writes `data/library.json`.
- Every push to `main` rebuilds and publishes the site (Settings → Pages → Source: **GitHub Actions**).
