'use strict';
const $ = (s, el = document) => el.querySelector(s);
const app = $('#app');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const shuffle = a => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.random() * (i + 1) | 0; [a[i], a[j]] = [a[j], a[i]]; } return a; };
const slug = s => s.replace(/ı/g, 'i').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const DAY = 864e5;

/* ---------- saved state (stays in this browser) ---------- */
const KEY = 'recordshop.v1';
let S = { heard: {}, srs: {}, stars: {}, notes: {}, genres: {}, skip: {}, favs: {}, cols: 0, ratings: {}, flat: false };
try { Object.assign(S, JSON.parse(localStorage.getItem(KEY)) || {}); } catch (e) {}
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) {} };

let BANDS = [], ALBUMS = [];
const heard = a => S.heard[a.id] ?? a.heard;
const baseGenre = a => a.genre || a.band.genre;
const genreOf = a => S.genres[a.id] || baseGenre(a);
const tagsOf = a => genreOf(a) === a.band.genre ? a.band.subgenres : [];   // band sub-styles only fit its main style
const myAlbums = () => ALBUMS.filter(heard);
const myBands = () => BANDS.filter(b => b.albums.some(heard));
const inPlay = () => myAlbums().filter(a => !S.skip[a.band.name]);
const bandsInPlay = () => myBands().filter(b => !S.skip[b.name]);
const boxOf = (id, skill) => S.srs[id + ':' + skill]?.box || 0;

/* ---------- answer checking ---------- */
const norm = s => String(s).replace(/ı/g, 'i').replace(/Æ/g, 'Ae').replace(/æ/g, 'ae').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').trim().replace(/^the /, '').replace(/ /g, '');
const plain = t => t.replace(/\s*[\(\[].*?[\)\]]/g, '').replace(/\s+-\s+.*(remaster|version|mix|edit).*$/i, '') || t;
function dist(a, b) {
  let row = [...Array(b.length + 1).keys()];
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]; row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const t = row[j]; row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = t;
    }
  }
  return row[b.length];
}
function matches(input, answers) {
  const x = norm(input);
  const num = s => String(s).toLowerCase().match(/(\d+|\b[ivx]+)\W*$/)?.[1] || '';
  return !!x && answers.some(ans => { const y = norm(ans); return x === y || (num(input) === num(ans) && y.length > 3 && !/^\d+$/.test(y) && dist(x, y) <= (y.length > 9 ? 2 : 1)); });
}
const titleAnswers = a => {
  const t = a.title, short = t.split(':')[0];
  return [t, short, plain(t), ...(a.alt || [])].concat(t === 'Hardwired... to Self-Destruct' ? ['Hardwired'] : [], t.startsWith('I Brought') ? ['Bullets'] : []);
};
const bandAnswers = b => [b.name, ...b.aliases];

/* ---------- spaced repetition ---------- */
const GAPS = [0, 1, 3, 7, 16, 35];
function grade(key, result) {           // 'good' | 'close' | 'bad'
  const c = S.srs[key] || { box: 0, seen: 0, right: 0 };
  c.seen++;
  if (result === 'good') { c.box = Math.min(c.box + 1, 5); c.right++; }
  else if (result === 'bad') c.box = 0;
  c.due = Date.now() + (result === 'good' ? GAPS[c.box] * DAY - DAY / 4 : 0);
  S.srs[key] = c; save();
}
function schedule(items, n) {
  const score = q => ({ due: 0, new: 1, later: 2 })[status(q)];
  return shuffle(items).sort((a, b) => score(a) - score(b)).slice(0, n);
}

/* ---------- audio: preview links are fetched fresh because they expire ---------- */
const audio = new Audio();
const PREVIEWS = {}, TRACKS = {};
let nowPlaying = null, jsonp = 0, wanted = 0;
const SILENCE = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=';
function fetchJsonp(url) {
  return new Promise((ok, no) => {
    const cb = 'cb' + (++jsonp), s = document.createElement('script');
    const done = () => { window[cb] = () => {}; s.remove(); clearTimeout(t); };
    const t = setTimeout(() => { done(); no(new Error('timeout')); }, 8000);
    window[cb] = d => { done(); ok(d); };
    s.onerror = () => { done(); no(new Error('blocked')); };
    s.src = url + (url.includes('?') ? '&' : '?') + 'callback=' + cb;
    document.body.append(s);
  });
}
async function preview(id) {
  if (PREVIEWS[id]) return PREVIEWS[id];
  try {
    const d = await fetchJsonp(`https://api.deezer.com/track/${id}?output=jsonp`);
    if (d.preview) return d.preview;            // these links expire, so they are never cached
  } catch (e) {}
  const t = TRACKS[id];
  const term = encodeURIComponent(t.band + ' ' + plain(t.title));
  const d = await fetchJsonp(`https://itunes.apple.com/search?media=music&entity=song&limit=10&country=se&term=${term}`);
  const hit = d.results.find(r => r.previewUrl && norm(r.artistName) === norm(t.band) && norm(plain(r.trackName)) === norm(plain(t.title)));
  if (!hit) throw new Error('none');
  return PREVIEWS[id] = hit.previewUrl;
}
function stop() { wanted++; audio.pause(); nowPlaying = null; paintPlayer(); }
async function play(id) {
  if (nowPlaying === id) return stop();
  stop(); const mine = wanted;
  audio.src = SILENCE; audio.play().catch(() => {});   // Safari only lets sound start directly from a click
  try {
    const url = await preview(id);
    if (mine !== wanted) return;
    audio.src = url; await audio.play(); nowPlaying = id; paintPlayer();
  } catch (e) {
    if (mine !== wanted) return;
    alert(e.name === 'NotAllowedError' ? 'Your browser blocked the sound. Press play again.' : 'No clip found for this track.');
  }
}
function paintPlayer() {
  document.querySelectorAll('[data-deck]').forEach(d => d.classList.toggle('playing', !!nowPlaying));
  document.querySelectorAll('[data-play]').forEach(b => b.textContent = +b.dataset.play === nowPlaying ? (b.dataset.on || '■') : (b.dataset.off || '▶'));
}
audio.onended = () => { if (!nowPlaying) return; nowPlaying = null; paintPlayer(); };

/* ---------- shared pieces ---------- */
const art = a => a.cover ? `<img class="art" src="${esc(a.cover)}" alt="" loading="lazy">` : `<div class="art blank">${esc(a.title)}</div>`;
function favourites(a) {
  const picked = a.tracks.filter(t => S.stars[t.id]);
  return picked.length ? picked : [...a.tracks].sort((x, y) => y.rank - x.rank).slice(0, 2);
}

/* ---------- views ---------- */

const badge = a => S.ratings[a.id] ? `<span class="score">${S.ratings[a.id]}/10</span>` : '';
const gold = a => S.ratings[a.id] >= 9 ? `gold${S.ratings[a.id]}` : '';
const starRow = a => `<div class="rate"><div class="stars" style="--v:${S.ratings[a.id] || 0}">★★★★★<i>★★★★★</i>${[1,2,3,4,5,6,7,8,9,10].map(n =>
  `<button data-v="${n}" style="left:${(n - 1) * 10}%" title="${n}/10" aria-label="Rate ${n} out of 10"></button>`).join('')}</div></div>`;
const filters = { q: '', genre: '', only: 'all', sort: 'genre' };
const sortName = b => b.name.replace(/^(The|A) /, '');
function library() {
  const genres = [...new Set(ALBUMS.map(genreOf))].sort();
  app.innerHTML = `<h1>Library</h1><p class="lead">Grey sleeves are ones you haven't heard. Hover (or tap) for details. The + there marks an album as listened, and ☆ adds it to your favourites.</p>
  <div class="row"><input type="search" id="q" placeholder="Search band or album" value="${esc(filters.q)}">
  <select id="g"><option value="">All genres</option>${genres.map(g => `<option ${g === filters.genre ? 'selected' : ''}>${esc(g)}</option>`).join('')}</select>
  <select id="o">${[['all', 'Everything'], ['heard', 'Heard'], ['new', 'Not heard yet'], ['fav', '★ Favourites']].map(([v, l]) => `<option value="${v}" ${v === filters.only ? 'selected' : ''}>${l}</option>`).join('')}</select>
  <select id="s" aria-label="Sort"><option value="genre">By genre</option><option value="az" ${filters.sort === 'az' ? 'selected' : ''}>Artist A–Z</option><option value="colour" ${filters.sort === 'colour' ? 'selected' : ''}>By colour</option></select></div>
  <div class="zoom"><button id="flat" title="Show or hide the subheadings"></button><button id="out" title="Zoom out" aria-label="Zoom out">−</button><button id="in" title="Zoom in" aria-label="Zoom in">+</button></div>
  <div id="shelves"></div>`;
  const draw = () => {
    const list = ALBUMS.filter(a => (!filters.genre || genreOf(a) === filters.genre)
      && (filters.only === 'all' || (filters.only === 'fav' ? !!S.favs[a.id] : (filters.only === 'heard') === heard(a)))
      && norm(a.title + a.band.name + a.band.aliases.join()).includes(norm(filters.q)));
    const colour = filters.sort === 'colour', az = filters.sort === 'az', flat = colour || S.flat;
    const shelf = a => az ? sortName(a.band)[0].toUpperCase() : genreOf(a);
    const byName = (x, y) => sortName(x.band).localeCompare(sortName(y.band)) || x.year - y.year;
    // red round to pink, then black-and-white sleeves from light to dark
    const hue = a => !a.color ? 2000 : a.color[0] < 0 ? 1100 - a.color[1] : (a.color[0] + 15) % 360;
    const sorted = [...list].sort(colour ? (x, y) => hue(x) - hue(y) || byName(x, y)
      : az ? byName : (x, y) => genreOf(x).localeCompare(genreOf(y)) || byName(x, y));
    const shelves = !list.length ? [] : flat ? [''] : az ? [...new Set(sorted.map(shelf))] : genres.filter(g => list.some(a => genreOf(a) === g));
    $('#flat').hidden = colour;
    $('#flat').textContent = S.flat ? 'Show headings' : 'Hide headings';
    $('#shelves').classList.toggle('bycolour', colour);
    $('#shelves').innerHTML = shelves.map(g => `${g ? `<h2>${esc(g)}</h2>` : ''}<div class="crate grid">${sorted.filter(a => flat || shelf(a) === g).map(a => `
      <div class="sleeve ${heard(a) ? '' : 'unheard'} ${gold(a)}" tabindex="0" data-id="${a.id}">${art(a)}${badge(a)}
        <div class="info"><b>${esc(a.title)}</b><span>${esc(a.band.name)}</span><span>${a.year} · ${esc(genreOf(a))}</span><span>${esc(tagsOf(a).join(', '))}</span>
        <button class="fav ${S.favs[a.id] ? 'on' : ''}" title="${S.favs[a.id] ? 'Remove from favourites' : 'Add to favourites'}" aria-label="Toggle favourite">${S.favs[a.id] ? '★' : '☆'}</button>
        <button class="tick ${heard(a) ? 'done' : ''}" title="${heard(a) ? 'Heard (click to undo)' : 'Mark as listened'}" aria-label="Toggle listened">${heard(a) ? '✓' : '+'}</button>${starRow(a)}</div>
      </div>`).join('')}</div>`).join('') || '<p class="lead">Nothing on these shelves.</p>';
    $('#shelves').querySelectorAll('.sleeve').forEach(el => {
      const a = ALBUMS.find(x => x.id === el.dataset.id);
      const stars = el.querySelector('.stars');
      stars.querySelectorAll('button').forEach(b => b.onmouseenter = () => stars.style.setProperty('--v', b.dataset.v));
      stars.onmouseleave = () => stars.style.setProperty('--v', S.ratings[a.id] || 0);
      el.onclick = e => {
        if (e.target.closest('.rate')) {
          const v = +e.target.dataset.v; if (!v) return;
          if (S.ratings[a.id] === v) delete S.ratings[a.id]; else S.ratings[a.id] = v;   // click the same score to clear
          save(); stars.style.setProperty('--v', S.ratings[a.id] || 0);
          el.classList.remove('gold9', 'gold10'); if (gold(a)) el.classList.add(gold(a));
          el.querySelector('.score')?.remove(); el.querySelector('.art').insertAdjacentHTML('afterend', badge(a));
          return;
        }
        if (e.target.closest('.fav')) { if (S.favs[a.id]) delete S.favs[a.id]; else S.favs[a.id] = true; save(); draw(); return; }
        if (e.target.closest('.tick')) { S.heard[a.id] = !heard(a); save(); draw(); return; }
        if (matchMedia('(hover: none)').matches && !el.classList.contains('show')) {
          document.querySelectorAll('.show').forEach(x => x.classList.remove('show')); el.classList.add('show'); return;
        }
        location.hash = 'album-' + a.id;
      };
      el.onkeydown = e => { if (e.key === 'Enter' && e.target === el) location.hash = 'album-' + a.id; };
    });
  };
  const phone = matchMedia('(max-width: 700px)').matches;
  const zoom = step => {
    const min = phone ? 1 : 2, max = phone ? 5 : 10;
    const n = Math.max(min, Math.min(max, (S.cols || (phone ? 2 : 4)) + step));
    if (step) { S.cols = n; save(); }
    if (S.cols) $('#shelves').style.setProperty('--cols', n);
    $('#in').disabled = n <= min; $('#out').disabled = n >= max;
  };
  $('#flat').onclick = () => { S.flat = !S.flat; save(); draw(); };
  $('#in').onclick = () => zoom(-1); $('#out').onclick = () => zoom(1); zoom(0);
  $('#q').oninput = e => { filters.q = e.target.value; draw(); };
  $('#g').onchange = e => { filters.genre = e.target.value; draw(); };
  $('#o').onchange = e => { filters.only = e.target.value; draw(); };
  $('#s').onchange = e => { filters.sort = e.target.value; draw(); };
  draw();
}

function album(id) {
  const a = ALBUMS.find(x => x.id === id); if (!a) return library();
  const fav = new Set(favourites(a).map(t => t.id));
  app.innerHTML = `<div class="album"><div>
    <div class="deck" data-deck><div class="disc"><i></i></div><div class="cover">${art(a)}</div></div>
    <h1>${esc(a.title)}</h1>
    <p class="lead"><a href="#band-${slug(a.band.name)}"><u>${esc(a.band.name)}</u></a> · ${a.year} · ${esc([genreOf(a), ...tagsOf(a)].join(' / '))}</p>
    <div class="row"><button id="heard" class="${heard(a) ? '' : 'ghost'}">${heard(a) ? '✓ Listened' : 'Mark as listened'}</button>
    <input id="genre" style="max-width:220px" aria-label="Main genre" value="${esc(genreOf(a))}"></div><br>
    <textarea id="note" rows="3" placeholder="Your own memory hook…">${esc(S.notes[a.id] || '')}</textarea></div>
    <div class="paper"><p class="lead" style="color:#7b6a4d">▶ plays a 30-second clip. ★ marks the songs you're quizzed on.</p>
    <ol class="tracks">${a.tracks.map((t, i) => `<li><span class="n">${i + 1}</span><span>${esc(t.title)}</span>
      <button data-star="${t.id}" class="ghost" style="color:inherit" aria-label="Favourite">${fav.has(t.id) ? '★' : '☆'}</button>
      <button data-play="${t.id}" aria-label="Play clip">▶</button></li>`).join('') || '<li>Tracklist not fetched yet.</li>'}</ol></div></div>`;
  $('#heard').onclick = () => { S.heard[a.id] = !heard(a); save(); album(id); paintPlayer(); };
  $('#genre').onchange = e => { const v = e.target.value.trim(); if (v && v !== baseGenre(a)) S.genres[a.id] = v; else delete S.genres[a.id]; save(); };
  $('#note').oninput = e => { S.notes[a.id] = e.target.value; save(); };
  app.querySelectorAll('[data-play]').forEach(b => b.onclick = () => play(+b.dataset.play));
  app.querySelectorAll('[data-star]').forEach(b => b.onclick = () => {
    if (!a.tracks.some(t => S.stars[t.id])) favourites(a).forEach(t => S.stars[t.id] = true);
    const k = b.dataset.star; if (S.stars[k]) delete S.stars[k]; else S.stars[k] = true; save(); album(id); paintPlayer();
  });
}

const photo = b => b.photo ? `<img class="photo" src="${esc(b.photo)}" alt="" loading="lazy">` : `<div class="photo blank">${esc(b.name)}</div>`;
const logo = b => b.logo ? `<img class="logo" src="${esc(b.logo)}" alt="${esc(b.name)}" loading="lazy">` : `<span class="logo">${esc(b.name)}</span>`;
const credit = '<p class="lead credit">Logos and group photos: TheAudioDB.</p>';
let bandQuery = '';
function bands() {
  const list = [...BANDS].sort((x, y) => sortName(x).localeCompare(sortName(y)));
  app.innerHTML = `<h1>Bands</h1><p class="lead">Who's who behind the sleeves, A to Z.</p>
    <div class="row"><input type="search" id="bq" placeholder="Search bands" aria-label="Search bands" value="${esc(bandQuery)}"></div>
    <div class="grid bandgrid">${list.map(b => `
    <a class="sleeve ${b.albums.some(heard) ? '' : 'unheard'}" href="#band-${slug(b.name)}" data-find="${esc([b.name, ...b.aliases].map(norm).join(' '))}">${photo(b).replace('class="photo', 'class="art photo')}${logo(b)}
    <div class="info"><b>${esc(b.name)}</b><span>${esc(b.genre)}</span><span>${esc(b.city)}, ${b.formed}</span></div></a>`).join('')}</div>
    <p class="lead" id="nobands" hidden>No band by that name.</p>${credit}`;
  const find = () => {
    const q = norm(bandQuery), cards = [...app.querySelectorAll('.bandgrid > a')];
    cards.forEach(c => c.hidden = !c.dataset.find.includes(q));
    $('#nobands').hidden = cards.some(c => !c.hidden);
  };
  $('#bq').oninput = e => { bandQuery = e.target.value; find(); };
  find();
}
function band(s) {
  const b = BANDS.find(x => slug(x.name) === s); if (!b) return bands();
  app.innerHTML = `<div class="album"><div>${photo(b)}</div><div><h1 class="mark">${logo(b)}</h1>
    <p class="lead">${esc([b.genre, ...b.subgenres].join(' / '))}<br>${b.solo ? 'Born' : 'Formed'} ${b.formed} in ${esc(b.city)}, ${esc(b.country)}</p>
    <div class="paper"><ul class="tracks">${b.members.map(m => `<li><span>${esc(m.name)}</span>${esc(m.role)}</li>`).join('')}</ul></div>
    <p class="lead">${esc(b.note)}${b.solo ? '' : ' Members shown are the best-known line-up.'}</p></div></div>
    <h2>Discography</h2><div class="grid">${b.albums.map(a => `<a class="sleeve ${heard(a) ? '' : 'unheard'}" href="#album-${a.id}">${art(a)}
    <div class="info"><b>${esc(a.title)}</b><span>${a.year}</span></div></a>`).join('')}</div>${credit}`;
}

/* ---------- questions ---------- */
const frame = a => a.cover ? `<div class="frame"><img src="${esc(a.cover)}" alt="Album cover"></div>` : '<div class="frame blank">No cover yet</div>';
function closeUp(a) {            // a new random spot and zoom every time it is drawn
  const spot = () => Math.round(5 + Math.random() * 90), s = (5 + Math.random() * 2).toFixed(1);
  return `<div class="frame"><img src="${esc(a.cover)}" alt="Close-up of a cover" style="transform:scale(${s});transform-origin:${spot()}% ${spot()}%"></div>
    <button type="button" class="ghost" data-zoom="${s}">Zoom out a bit</button>`;
}
const one = (key, label, answers, shown) => ({ label, answers, shown: shown || answers[0], key });
const Q = {
  zoom: a => ({ key: a.id + ':zoom', html: () => closeUp(a), reveal: a, fields: [
    one(a.id + ':zoom', 'Which album?', titleAnswers(a), a.title),
    one(a.id + ':zoomband', 'Band', bandAnswers(a.band))] }),
  cover: a => ({ key: a.id + ':title', html: () => frame(a), reveal: a, fields: [
    one(a.id + ':title', 'Album title', titleAnswers(a), a.title),
    one(a.id + ':band', 'Band', bandAnswers(a.band)),
    { ...one(a.id + ':year', 'Release year', [String(a.year)]), near: 1, numeric: true },
    one(a.id + ':genre', 'Genre', [genreOf(a), ...tagsOf(a)], genreOf(a))] }),
  tracklist: a => ({ key: a.id + ':tracklist', reveal: a,
    html: () => `<div class="paper"><ol class="tracks">${a.tracks.map((t, i) => `<li><span class="n">${i + 1}</span><span>${esc(norm(plain(t.title)) === norm(a.title) ? '— title track —' : t.title)}</span></li>`).join('')}</ol></div>`,
    fields: [one(a.id + ':tracklist', 'Which album is this?', titleAnswers(a), a.title)] }),
  band: b => {
    const id = slug(b.name), used = {};
    const places = [b.city, b.country].concat(b.country === 'USA' ? ['United States', 'US', 'America'] : ['England', 'Scotland', 'Wales'].includes(b.country) ? ['UK', 'United Kingdom'] : []);
    const members = b.solo ? [] : b.members.map(m => {
      const total = b.members.filter(x => x.role === m.role).length, n = used[m.role] = (used[m.role] || 0) + 1;
      return { key: `${id}:m:${m.name}`, label: m.role + (total > 1 ? ` (${n} of ${total})` : ''), role: m.role, member: m.name, answers: [m.name], shown: m.name };
    });
    return { key: id + ':photo', band: b, html: () => `<div class="frame">${photo(b)}</div>`, fields: [
      one(id + ':photo', b.solo ? 'Who is this?' : 'Band name', bandAnswers(b)),
      { ...one(id + ':formed', (b.solo ? 'Born' : 'Formed') + ' (within 2 years is fine)', [String(b.formed)]), ok: 2, numeric: true },
      one(id + ':origin', 'Home town or country', places, `${b.city}, ${b.country}`),
      ...members] };
  },
};
// members who share a role can be named in either order
function markMembers(fields, values, results) {
  const hits = (v, name) => matches(v, [name, name.split(' ').pop()]);
  [...new Set(fields.filter(f => f.role).map(f => f.role))].forEach(role => {
    const slots = fields.map((f, n) => ({ f, n })).filter(x => x.f.role === role), left = slots.map(x => x.f.member);
    const found = slots.map(({ n }) => { const i = left.findIndex(name => hits(values[n], name)); return i < 0 ? null : left.splice(i, 1)[0]; });
    slots.forEach(({ f, n }, k) => { results[n] = found[k] ? 'good' : 'bad'; const name = found[k] || left.shift(); f.member = f.shown = name; f.key = f.key.replace(/:m:.*/, ':m:' + name); });
  });
}
const playable = a => a.tracks.length > 0;
const pool = {
  cover: () => inPlay().filter(a => a.cover).map(Q.cover),
  zoom: () => inPlay().filter(a => a.cover).map(Q.zoom),
  tracklist: () => inPlay().filter(playable).map(Q.tracklist),
  band: () => bandsInPlay().filter(b => b.photo).map(Q.band),
};
const KINDS = { cover: 'Cover', zoom: 'Guess the album', tracklist: 'Tracklist', band: 'Band' };
const cards = q => q.fields.map(f => S.srs[f.key]).filter(Boolean);
const status = q => { const c = cards(q); return !c.length ? 'new' : c.some(x => x.due <= Date.now()) ? 'due' : 'later'; };
const nextDue = q => Math.min(...cards(q).map(c => c.due));
const everything = () => Object.entries(pool).flatMap(([kind, make]) => make().map(q => ({ ...q, kind })));
const SESSION = 15, MAX_DUE = 20;
function plan() {                // today's session: everything due (oldest first), topped up with new cards
  const all = everything();
  const due = all.filter(q => status(q) === 'due').sort((a, b) => nextDue(a) - nextDue(b));
  const fresh = Object.keys(pool).map(k => shuffle(all.filter(q => q.kind === k && status(q) === 'new')));
  const mixed = [];
  while (fresh.some(l => l.length)) fresh.forEach(l => l.length && mixed.push(l.pop()));
  const reviews = due.slice(0, MAX_DUE);
  return { all, due, reviews, extra: mixed.slice(0, Math.max(0, SESSION - reviews.length)), unseen: mixed.length };
}
function board() {
  const p = plan(), count = (list, k) => list.filter(q => q.kind === k).length;
  const today = [...p.reviews, ...p.extra];
  const end = new Date(); end.setHours(23, 59, 59, 999);
  const week = [0, 1, 2, 3, 4, 5, 6].map(i => {
    const day = new Date(Date.now() + i * DAY);
    const n = p.all.filter(q => cards(q).length && (i ? nextDue(q) > +end + (i - 1) * DAY && nextDue(q) <= +end + i * DAY : nextDue(q) <= +end)).length;
    return { n, name: i ? day.toLocaleDateString('en-GB', { weekday: 'short' }) : 'Today' };
  });
  const top = Math.max(1, ...week.map(d => d.n));
  const level = q => !cards(q).length ? 0 : 1 + Math.min(...q.fields.map(f => S.srs[f.key]?.box || 0));
  const crates = ['Not tried', 'Again today', '1 day', '3 days', '1 week', '2 weeks', '5 weeks'].map((name, i) => ({ name, n: p.all.filter(q => level(q) === i).length }));
  const tricky = p.all.map(q => ({ q, miss: cards(q).reduce((s, c) => s + c.seen - c.right, 0) })).filter(x => x.miss).sort((a, b) => b.miss - a.miss).slice(0, 5);
  const label = q => q.reveal ? `${q.reveal.title} · ${q.reveal.band.name}` : q.band.name;
  return `<section class="board"><h2>Up next</h2>
  <p class="lead">Today's session is <b>${today.length}</b> cards: <b>${p.reviews.length}</b> to revise and <b>${p.extra.length}</b> new.${p.due.length > MAX_DUE ? ` ${p.due.length - MAX_DUE} more are waiting after that.` : ''}</p>
  <table><tr><th>Game</th><th>To revise</th><th>New today</th><th>Never tried</th></tr>${Object.entries(KINDS).map(([k, name]) =>
    `<tr><td>${name}</td><td>${count(p.due, k)}</td><td>${count(p.extra, k)}</td><td>${p.all.filter(q => q.kind === k && status(q) === 'new').length}</td></tr>`).join('')}</table>
  <h2>The week ahead</h2><div class="week">${week.map(d => `<div><span>${d.n}</span><i style="height:${Math.round(90 * d.n / top)}px"></i><small>${d.name}</small></div>`).join('')}</div>
  <h2>Your crates</h2><p class="lead">A right answer moves a card one crate along, so it comes back less often. A miss sends it back to "Again today".</p>
  <div class="crates">${crates.map(c => `<div><b>${c.n}</b><small>${c.name}</small></div>`).join('')}</div>
  ${tricky.length ? `<details class="pick"><summary>Show your trickiest cards (gives away answers)</summary><ol class="tracks">${tricky.map(x => `<li><span>${esc(label(x.q))}</span>${KINDS[x.q.kind]} · missed ${x.miss}×</li>`).join('')}</ol></details>` : ''}</section>`;
}
const MODES = [
  ['daily', "Today's session", 'What is due for revision, plus a few new cards.'],
  ['cover', 'Cover', 'See the sleeve: album, band, year and genre.'],
  ['zoom', 'Guess the album', 'One random close-up of the cover.'],
  ['tracklist', 'Tracklist → album', 'The whole back cover, no title.'],
  ['recall', 'Tracklist from memory', 'Type every song on one album.'],
  ['band', 'Band', 'Name them, their home, year and line-up.'],
  ['timeline', 'Timeline', 'Put albums in release order.'],
];
function practice() {
  app.innerHTML = `<h1>Practice</h1><p class="lead">Small spelling slips are forgiven. Only albums you've heard are quizzed.</p>
  <details class="pick"><summary>Choose bands (${bandsInPlay().length} of ${myBands().length})</summary>
  <div class="row"><button class="ghost" id="all">All</button><button class="ghost" id="none">None</button></div>
  <div class="checks">${myBands().sort((a, b) => sortName(a).localeCompare(sortName(b))).map(b => `<label><input type="checkbox" data-band="${esc(b.name)}" ${S.skip[b.name] ? '' : 'checked'}> ${esc(b.name)}</label>`).join('')}</div></details>
  <div class="modes">${MODES.map(([k, t, d]) => `<button class="mode" data-m="${k}"><b>${t}</b><span>${d}</span></button>`).join('')}</div><div id="board">${board()}</div>`;
  const count = () => { $('summary').textContent = `Choose bands (${bandsInPlay().length} of ${myBands().length})`; };
  const boxes = app.querySelectorAll('[data-band]');
  const tick = c => { if (c.checked) delete S.skip[c.dataset.band]; else S.skip[c.dataset.band] = true; };
  const refresh = () => { save(); count(); $('#board').innerHTML = board(); };
  boxes.forEach(c => c.onchange = () => { tick(c); refresh(); });
  for (const [id, on] of [['all', true], ['none', false]]) $('#' + id).onclick = () => { boxes.forEach(c => { c.checked = on; tick(c); }); refresh(); };
  app.querySelectorAll('[data-m]').forEach(b => b.onclick = () => startQuiz(b.dataset.m));
}
function startQuiz(mode) {
  if (mode === 'timeline') return timeline();
  if (mode === 'recall') return recallPicker();
  let items;
  if (mode === 'daily') { const p = plan(); items = shuffle([...p.reviews, ...p.extra]); }
  else items = schedule(pool[mode](), mode === 'band' ? 5 : 10);
  run(items, mode);
}
function run(queue, mode) {
  let i = 0, right = 0;
  const total = queue.length, retried = new Set();
  if (!total) { app.innerHTML = '<p class="lead">Nothing to quiz here yet. Check that some bands are selected under Practice.</p>'; return; }
  const next = () => {
    stop();
    if (i >= queue.length) {
      app.innerHTML = `<div class="card"><h1>Side ${right === total ? 'A' : 'B'} finished</h1><p class="lead">${right} of ${total} right first time.</p>
        <div class="row"><button id="again">Go again</button><button class="ghost" id="back">Back</button></div></div>`;
      $('#again').onclick = () => startQuiz(mode);
      $('#back').onclick = () => practice();
      return;
    }
    const q = queue[i];
    app.innerHTML = `<form class="card" autocomplete="off"><p class="lead">${i + 1} / ${queue.length}</p>${q.html()}
      ${q.fields.map((f, n) => `<label>${esc(f.label)}<input name="f${n}" ${f.numeric ? 'inputmode="numeric"' : ''} autocapitalize="off" spellcheck="false"></label>`).join('')}
      <div id="result"></div><div class="row"><button id="submit">Check</button><button type="button" class="ghost" id="quit">Quit</button></div></form>`;
    const form = $('form');
    form.querySelector('input')?.focus();
    form.querySelectorAll('input').forEach((el, n, all) => el.onkeydown = e => {
      if (e.key === 'Enter' && !el.readOnly && n < all.length - 1) { e.preventDefault(); all[n + 1].focus(); }
    });
    form.querySelectorAll('[data-play]').forEach(b => b.onclick = () => play(+b.dataset.play));
    form.querySelectorAll('[data-zoom]').forEach(b => b.onclick = () => {
      const s = +b.dataset.zoom - 1.2; b.dataset.zoom = s; $('.frame img', form).style.transform = `scale(${Math.max(1, s)})`;
    });
    $('#quit').onclick = () => { stop(); practice(); };
    let checked = false, results;
    const commit = () => {
      q.fields.forEach((f, n) => grade(f.key, results[n]));
      const ok = results.every(r => r === 'good');
      if (ok && !retried.has(q)) right++;
      if (results.includes('bad') && !retried.has(q)) { retried.add(q); queue.push(q); }
      i++; next();
    };
    form.onsubmit = e => {
      e.preventDefault();
      if (checked) return commit();
      checked = true;
      results = q.fields.map((f, n) => {
        const v = form['f' + n].value; form['f' + n].readOnly = true;
        if (f.numeric) { const d = Math.abs(+v - +f.answers[0]); return v.trim() && d <= (f.ok || 0) ? 'good' : v.trim() && d <= (f.near || 0) ? 'close' : 'bad'; }
        return matches(v, f.answers) ? 'good' : 'bad';
      });
      markMembers(q.fields, q.fields.map((f, n) => form['f' + n].value), results);
      const img = $('.frame img', form); if (img) img.style.transform = '';
      const a = q.reveal;
      $('#result').innerHTML = q.fields.map((f, n) => `<p class="verdict ${results[n]}">${{ good: 'Correct', close: 'So close', bad: 'Not quite' }[results[n]]}: ${esc(f.shown)}${results[n] === 'good' ? '' : ` <button type="button" class="ghost" data-right="${n}">I was right</button>`}</p>`).join('')
        + (a ? `<p class="lead">${esc(a.title)} · ${esc(a.band.name)} · ${a.year}${S.notes[a.id] ? '<br>Your note: ' + esc(S.notes[a.id]) : ''}</p>` : '')
;
      form.querySelectorAll('[data-right]').forEach(b => b.onclick = () => {
        results[+b.dataset.right] = 'good'; b.parentElement.className = 'verdict good';
        b.parentElement.firstChild.textContent = 'Counted: ' + q.fields[+b.dataset.right].shown; b.remove();
      });
      $('#submit').textContent = 'Next'; $('#submit').focus();
    };
  };
  next();
}
function recallPicker() {
  const list = inPlay().filter(playable);
  app.innerHTML = `<h1>Tracklist from memory</h1><p class="lead">Pick an album.</p><div class="grid">${list.map(a => `<div class="sleeve" tabindex="0" data-id="${a.id}">${art(a)}<div class="info"><b>${esc(a.title)}</b><span>${esc(a.band.name)}</span></div></div>`).join('')}</div>`;
  app.querySelectorAll('[data-id]').forEach(el => el.onclick = () => recall(list.find(a => a.id === el.dataset.id)));
}
function recall(a) {
  const got = new Set(); let over = false;
  app.innerHTML = `<div class="card"><h2 style="margin:0">${esc(a.title)}</h2><p class="lead">${esc(a.band.name)}</p>
    <form autocomplete="off"><input id="g" placeholder="Type a song and press Enter" spellcheck="false"></form><p id="count" class="lead"></p>
    <div class="paper"><ol class="tracks" id="list"></ol></div><button class="ghost" id="end">Give up</button></div>`;
  const draw = () => {
    $('#count').textContent = `${got.size} of ${a.tracks.length}`;
    $('#list').innerHTML = a.tracks.map((t, n) => `<li><span class="n">${n + 1}</span><span>${got.has(t.id) ? esc(t.title) : over ? `<i style="color:var(--rust)">${esc(t.title)}</i>` : '……'}</span>${over ? `<button type="button" data-play="${t.id}" aria-label="Play clip">▶</button>` : ''}</li>`).join('');
    $('#list').querySelectorAll('[data-play]').forEach(b => b.onclick = () => play(+b.dataset.play));
    paintPlayer();
  };
  const end = () => { if (over) return; over = true; grade(a.id + ':recall', got.size === a.tracks.length ? 'good' : got.size >= a.tracks.length * .6 ? 'close' : 'bad'); $('#end').textContent = 'Pick another'; $('#end').onclick = recallPicker; draw(); };
  $('form').onsubmit = e => {
    e.preventDefault(); if (over) return;
    const hit = a.tracks.find(t => !got.has(t.id) && matches($('#g').value, [plain(t.title), t.title]));
    if (hit) { got.add(hit.id); $('#g').value = ''; draw(); if (got.size === a.tracks.length) end(); }
    else $('#g').select();
  };
  $('#end').onclick = end; draw(); $('#g').focus();
}
function timeline() {
  stop();
  const size = S.timeline || 4, years = new Set();
  const set = shuffle(inPlay()).filter(a => !years.has(a.year) && years.add(a.year)).slice(0, size);
  if (set.length < 2) { app.innerHTML = '<p class="lead">You need albums from at least two different years.</p>'; return; }
  let picked = [];
  app.innerHTML = `<h1>Timeline</h1><p class="lead">Click the sleeves from oldest to newest. Click one again to unselect it.</p>
  <label class="count">Albums <select id="size">${[3, 4, 5, 6, 8, 10, 12].map(n => `<option ${n === size ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
  <div class="time">${set.map(a => `<div class="sleeve" tabindex="0" data-id="${a.id}">${art(a)}</div>`).join('')}</div><div id="result"></div>`;
  $('#size').onchange = e => { S.timeline = +e.target.value; save(); timeline(); };
  let done = false;
  $('#result').innerHTML = '<br><button id="check" disabled>Check order</button>';
  const number = () => {
    app.querySelectorAll('.time .sleeve').forEach(el => { el.querySelector('b')?.remove(); const n = picked.indexOf(el.dataset.id); if (n >= 0) el.insertAdjacentHTML('beforeend', `<b>${n + 1}</b>`); });
    $('#check').disabled = picked.length < set.length;
  };
  app.querySelectorAll('[data-id]').forEach(el => el.onclick = () => {
    if (done) return;
    const at = picked.indexOf(el.dataset.id);
    if (at < 0) picked.push(el.dataset.id); else picked.splice(at, 1);    // click again to unselect
    number();
  });
  $('#check').onclick = () => {
    done = true;
    const order = [...set].sort((x, y) => x.year - y.year);
    const ok = order.every((a, n) => a.id === picked[n]);
    $('#result').innerHTML = `<br><p class="verdict ${ok ? 'good' : 'bad'}">${ok ? 'Perfect order' : 'Not quite'}</p><ol class="tracks">${order.map(a => `<li><span>${esc(a.title)} · ${esc(a.band.name)}</span>${a.year}</li>`).join('')}</ol><br><button id="again">Next round</button>`;
    $('#again').onclick = timeline;
  };
}

function ledger() {
  const skills = [['band', 'Band from cover'], ['title', 'Title from cover'], ['zoom', 'Close-ups'], ['year', 'Release year'], ['genre', 'Genre'], ['tracklist', 'Tracklist']];
  const list = myAlbums();
  const score = b => { const al = b.albums.filter(heard); return al.reduce((s, a) => s + skills.reduce((t, [k]) => t + Math.min(boxOf(a.id, k), 3), 0), 0) / (al.length * skills.length * 3); };
  const bar = v => `<div class="bar"><i style="width:${Math.round(v * 100)}%"></i></div>`;
  app.innerHTML = `<h1>Ledger</h1><h2>By skill</h2>${skills.map(([k, l]) => { const v = list.reduce((s, a) => s + Math.min(boxOf(a.id, k), 3), 0) / (3 * list.length || 1); return `<p>${l} · ${Math.round(v * 100)}%</p>${bar(v)}<br>`; }).join('')}
  <h2>By band, weakest first</h2>${myBands().sort((a, b) => score(a) - score(b)).map(b => `<p>${esc(b.name)} · ${Math.round(score(b) * 100)}%</p>${bar(score(b))}<br>`).join('')}
  <h2>Move your progress</h2><p class="lead">Progress stays in this browser. To move it to your phone, copy this text there and press Load.</p>
  <textarea id="data" rows="4">${esc(JSON.stringify(S))}</textarea><br><br><button id="load">Load</button>`;
  $('#load').onclick = () => {
    try { const d = JSON.parse($('#data').value); if (!d.srs || !d.heard) throw 0; Object.assign(S, d); save(); ledger(); }
    catch (e) { alert("That doesn't look like saved progress."); }
  };
}

function route() {
  stop();
  const h = location.hash.slice(1) || 'library';
  document.querySelectorAll('nav a').forEach(a => a.classList.toggle('on', a.hash === '#' + h));
  if (h.startsWith('album-')) album(h.slice(6));
  else if (h.startsWith('band-')) band(h.slice(5));
  else ({ library, bands, practice, ledger }[h] || library)();
  scrollTo(0, 0);
}

(async () => {
  const load = f => fetch(f, { cache: 'no-cache' }).then(r => r.ok ? r.json() : null).catch(() => null);
  const data = await load('data/library.json') || await load('data/catalog.json');
  if (!data) { app.innerHTML = '<p class="lead">Could not load the music data.</p>'; return; }
  BANDS = data.bands;
  BANDS.forEach(b => b.albums.forEach(a => { a.band = b; a.id = slug(b.name + ' ' + a.title); a.tracks = a.tracks || []; a.tracks.forEach(t => { TRACKS[t.id] = { title: t.title, band: b.name }; if (t.preview) PREVIEWS[t.id] = t.preview; }); ALBUMS.push(a); }));
  addEventListener('hashchange', route); route();
})();
