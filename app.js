'use strict';
// Gezinspistekaart. De sleutel staat alleen in de gezinslink (achter #) en op de telefoons zelf.
// Kaart, namen en locaties zijn versleuteld met AES-GCM; de doorgeefservers zien alleen onleesbare tekst.
const $ = id => document.getElementById(id);
const MIN = 60e3, OUD = 10 * MIN, BEWAAR_S = 2 * 3600;
const opslag = {
  lees(k) { try { return localStorage.getItem('pk.' + k); } catch { return null; } },
  zet(k, v) { try { v === null ? localStorage.removeItem('pk.' + k) : localStorage.setItem('pk.' + k, v); return true; } catch { return false; } }
};
const b64 = {
  uit: s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))
};
let D, aes, kamer, otSleutel, sleutelTekst, ik = null, klanten = [];
const OT_VERS = 15 * MIN; // zo lang geldt een OwnTracks-bericht als 'staat aan'
const ot = {};             // laatste OwnTracks-plek per persoon
const stand = {};          // laatste bericht per persoon
let delen = false, wacht = null, slot = null, laatst = null, verzonden = 0, gpsFout = '';

/* ---------- sleutel en versleuteling ---------- */
function haalSleutel() {
  const h = location.hash.slice(1);
  if (/^[\w-]{22}$/.test(h)) {
    if (opslag.zet('sleutel', h)) history.replaceState(null, '', location.pathname);
    return h;
  }
  return opslag.lees('sleutel');
}
async function maakSleutels(tekst) {
  const basis = await crypto.subtle.importKey('raw', b64.uit(tekst), 'HKDF', false, ['deriveBits', 'deriveKey']);
  const p = info => ({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: new TextEncoder().encode(info) });
  aes = await crypto.subtle.deriveKey(p('aes'), basis, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const k = new Uint8Array(await crypto.subtle.deriveBits(p('kamer'), basis, 128));
  // eigen sleutel voor OwnTracks: precies 32 tekens
  otSleutel = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.deriveBits(p('owntracks'), basis, 192)))).replace(/\+/g, '-').replace(/\//g, '_');
  kamer = [...k].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function ontsleutel(buf, label) {
  const u = new Uint8Array(buf);
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv: u.slice(0, 12), additionalData: new TextEncoder().encode(label) }, aes, u.slice(12));
}
async function versleutel(obj, label) {
  const iv = crypto.getRandomValues(new Uint8Array(12)), enc = new TextEncoder();
  const c = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(label) }, aes, enc.encode(JSON.stringify(obj))));
  const uit = new Uint8Array(12 + c.length); uit.set(iv); uit.set(c, 12); return uit;
}
async function haal(naam) {
  const r = await fetch(naam);
  if (!r.ok) throw new Error(naam + ' ' + r.status);
  return ontsleutel(await r.arrayBuffer(), naam);
}

/* ---------- van gps naar tekening ---------- */
const naarMeter = (la, lo) => [(lo - D.lon0) * 111320 * Math.cos(D.lat0 * Math.PI / 180), (la - D.lat0) * 110574];
function naarKaart(x, y) {            // thin-plate spline door bekende liften, hutten en pistes
  x /= 1000; y /= 1000;
  const n = D.X.length, W = D.W, uit = [0, 0];
  for (let i = 0; i < n; i++) {
    const r2 = (x - D.X[i][0]) ** 2 + (y - D.X[i][1]) ** 2, k = r2 > 0 ? r2 * Math.log(r2) / 2 : 0;
    uit[0] += k * W[i][0]; uit[1] += k * W[i][1];
  }
  for (const a of [0, 1]) uit[a] += W[n][a] + x * W[n + 1][a] + y * W[n + 2][a];
  return uit;
}
function afstandLijn(x, y, c) {
  let best = Infinity;
  for (let i = 0; i + 3 < c.length; i += 2) {
    const dx = c[i + 2] - c[i], dy = c[i + 3] - c[i + 1], l = dx * dx + dy * dy;
    const t = l ? Math.max(0, Math.min(1, ((x - c[i]) * dx + (y - c[i + 1]) * dy) / l)) : 0;
    best = Math.min(best, Math.hypot(x - c[i] - t * dx, y - c[i + 1] - t * dy));
  }
  return best;
}
const rond = m => m < 1000 ? Math.round(m / 50) * 50 + ' m' : (m / 1000).toFixed(1).replace('.', ',') + ' km';
function plaats(la, lo) {
  const [x, y] = naarMeter(la, lo);
  const beste = (rij, f) => rij.reduce((b, r) => { const d = f(r); return d < b.d ? { d, r } : b; }, { d: Infinity });
  const p = beste(D.pistes, r => afstandLijn(x, y, r[3]));
  const l = beste(D.liften, r => afstandLijn(x, y, r[1]));
  const h = beste(D.plekken, r => Math.hypot(x - r[1], y - r[2]));
  const d = Math.min(p.d, l.d, h.d);
  if (d > 1200) return { tekst: `Buiten de kaart, ${rond(d)} van het skigebied`, xy: null };
  const piste = 'piste ' + [p.r[0], p.r[1]].filter(Boolean).join(' ') + (p.r[2] ? ` (${p.r[2]})` : '');
  let tekst;
  if (h.d <= 60) tekst = 'Bij ' + h.r[0];
  else if (p.d <= 50) tekst = 'Bij ' + piste + (l.d <= 30 ? ` of ${l.r[0]}` : '');
  else if (l.d <= 50) tekst = 'Bij ' + l.r[0];
  else tekst = `Ongeveer ${rond(Math.max(d, 50))} van ` + (d === h.d ? h.r[0] : d === l.d ? l.r[0] : piste);
  const xy = naarKaart(x, y);
  const binnen = xy[0] >= 0 && xy[1] >= 0 && xy[0] <= D.breed && xy[1] <= D.hoog;
  return { tekst, xy: binnen ? xy : null };
}

/* ---------- kaart slepen en zoomen ---------- */
const v = { s: 1, x: 0, y: 0 };
function grens() {
  const K = $('kaart'), b = K.clientWidth, h = K.clientHeight;
  const minS = Math.min(b / D.breed, h / D.hoog);
  v.s = Math.max(minS, Math.min(4, v.s));
  const w = D.breed * v.s, g = D.hoog * v.s;
  v.x = w <= b ? (b - w) / 2 : Math.min(0, Math.max(b - w, v.x));
  v.y = g <= h ? (h - g) / 2 : Math.min(0, Math.max(h - g, v.y));
}
let gepland = false, zelfBewogen = false;
function teken() { if (!gepland) { gepland = true; requestAnimationFrame(() => { gepland = false; tekenNu(); }); } }
function zoom(f, cx, cy) {
  const oud = v.s; v.s *= f; grens(); const e = v.s / oud;
  v.x = cx - (cx - v.x) * e; v.y = cy - (cy - v.y) * e; grens();
  teken();
}
function naar(xy, s) {
  const K = $('kaart'); v.s = s; grens(); v.x = K.clientWidth / 2 - xy[0] * v.s; v.y = K.clientHeight / 2 - xy[1] * v.s; grens(); teken();
}
function toonAllen() {
  const p = Object.values(stand).filter(s => s.xy).map(s => s.xy), K = $('kaart');
  if (!p.length) { v.s = K.clientHeight / D.hoog; grens(); v.x = (K.clientWidth - D.breed * v.s) / 2; v.y = 0; grens(); return teken(); }
  const xs = p.map(q => q[0]), ys = p.map(q => q[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  naar([(x0 + x1) / 2, (y0 + y1) / 2], Math.min(1, (K.clientWidth - 130) / Math.max(1, x1 - x0), (K.clientHeight - 130) / Math.max(1, y1 - y0)));
}
function bediening() {
  const K = $('kaart'), vingers = new Map(); let vorig = null;
  const maat = () => {
    const p = [...vingers.values()], r = K.getBoundingClientRect();
    return p.length > 1
      ? { x: (p[0].x + p[1].x) / 2 - r.left, y: (p[0].y + p[1].y) / 2 - r.top, d: Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y) }
      : p.length ? { x: p[0].x - r.left, y: p[0].y - r.top, d: 0 } : null;
  };
  K.addEventListener('pointerdown', e => {
    if (e.target.closest('button')) return; zelfBewogen = true;
    vingers.set(e.pointerId, { x: e.clientX, y: e.clientY }); try { K.setPointerCapture(e.pointerId); } catch {} vorig = maat();
  });
  K.addEventListener('pointermove', e => {
    if (!vingers.has(e.pointerId)) return;
    vingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const n = maat(); v.x += n.x - vorig.x; v.y += n.y - vorig.y;
    if (n.d && vorig.d) zoom(n.d / vorig.d, n.x, n.y); else { grens(); teken(); }
    vorig = n;
  });
  for (const t of ['pointerup', 'pointercancel']) K.addEventListener(t, e => { vingers.delete(e.pointerId); vorig = maat(); });
  K.addEventListener('wheel', e => { e.preventDefault(); zelfBewogen = true; const r = K.getBoundingClientRect(); zoom(Math.exp(-e.deltaY / 400), e.clientX - r.left, e.clientY - r.top); }, { passive: false });
  const mid = f => () => { zelfBewogen = true; zoom(f, K.clientWidth / 2, K.clientHeight / 2); };
  $('plus').onclick = mid(1.6); $('min').onclick = mid(1 / 1.6); $('allen').onclick = () => { zelfBewogen = false; toonAllen(); };
  // verandert de ruimte (paneel open of dicht), houd dan hetzelfde stuk kaart in het midden
  let b = K.clientWidth, h = K.clientHeight;
  new ResizeObserver(() => {
    v.x += (K.clientWidth - b) / 2; v.y += (K.clientHeight - h) / 2; b = K.clientWidth; h = K.clientHeight;
    if (zelfBewogen) { grens(); teken(); } else toonAllen();
  }).observe(K);
}

/* ---------- paneel open en dicht schuiven ---------- */
function zetPaneel(open) {
  const I = $('inhoud'); I.classList.remove('sleept');
  I.style.visibility = open ? '' : 'hidden'; I.style.height = open ? '' : '0'; I.style.paddingBlock = open ? '' : '0';
  $('greep').setAttribute('aria-expanded', open); $('greep').setAttribute('aria-label', open ? 'Paneel sluiten' : 'Paneel openen');
  opslag.zet('dicht', open ? null : '1');
}
function paneel() {
  const G = $('greep'), I = $('inhoud'); let s = null, gesleept = false;
  const open = () => G.getAttribute('aria-expanded') === 'true';
  G.addEventListener('pointerdown', e => { s = { y: e.clientY, h: I.offsetHeight, open: open() }; gesleept = false; try { G.setPointerCapture(e.pointerId); } catch {} });
  G.addEventListener('pointermove', e => {
    if (!s) return; const d = e.clientY - s.y; if (!gesleept && Math.abs(d) < 8) return;
    gesleept = true; I.classList.add('sleept'); I.style.visibility = ''; I.style.paddingBlock = '0'; I.style.height = Math.max(0, s.h - d) + 'px';
  });
  const los = e => { if (!s) return; const d = e.clientY - s.y, was = s.open; s = null; if (gesleept) zetPaneel(Math.abs(d) < 40 ? was : d < 0); };
  G.addEventListener('pointerup', los);
  G.addEventListener('pointercancel', () => { if (s && gesleept) zetPaneel(s.open); s = null; });
  G.addEventListener('click', () => { if (gesleept) { gesleept = false; return; } zetPaneel(!open()); });
  zetPaneel(!opslag.lees('dicht'));
}

/* ---------- volledig scherm ---------- */
// Verbergt het paneel en, waar de browser dat kan, ook de adresbalk en statusbalk.
function volledig() {
  const R = document.documentElement, zet = aan => {
    document.body.classList.toggle('vol', aan); $('vol').setAttribute('aria-pressed', aan);
    $('vol').setAttribute('aria-label', aan ? 'Volledig scherm sluiten' : 'Volledig scherm');
  };
  $('vol').onclick = async () => {
    const aan = !document.body.classList.contains('vol'); zet(aan);
    try {
      if (aan) await R.requestFullscreen?.({ navigationUI: 'hide' });
      else if (document.fullscreenElement) await document.exitFullscreen();
    } catch { /* browser staat het niet toe: dan alleen zonder paneel */ }
  };
  // ook sluiten met de terugknop of het terugveeggebaar
  document.addEventListener('fullscreenchange', () => zet(!!document.fullscreenElement));
}

/* ---------- scherm ---------- */
function leeftijd(t) {
  const m = Math.floor((Date.now() - t) / MIN);
  return m < 1 ? 'zojuist' : m < 60 ? `${m} min geleden` : `${Math.floor(m / 60)} u ${m % 60} min geleden`;
}
function el(tag, klasse, tekst) { const e = document.createElement(tag); if (klasse) e.className = klasse; if (tekst !== undefined) e.textContent = tekst; return e; }
function tekenNu() {
  $('vlak').style.transform = `translate(${v.x}px,${v.y}px) scale(${v.s})`;
  const laag = $('punten'); laag.replaceChildren();
  const zicht = D.mensen.map((p, i) => ({ p, i, s: stand[i] })).filter(o => o.s && o.s.xy)
    .map(o => ({ ...o, x: v.x + o.s.xy[0] * v.s, y: v.y + o.s.xy[1] * v.s }));
  const ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg'); svg.setAttribute('class', 'draad'); laag.append(svg);
  const spelden = [];
  for (const o of zicht) {
    const r = Math.max(14, D.straal * v.s), halo = el('div', 'halo'), stip = el('div', 'stip');
    halo.style.cssText = `--k:${o.p.kleur};width:${2 * r}px;height:${2 * r}px;transform:translate(${o.x - r}px,${o.y - r}px)`;
    stip.style.cssText = `--k:${o.p.kleur};transform:translate(${o.x}px,${o.y}px)`;
    const sp = el('button', 'speld' + (Date.now() - o.s.t > OUD ? ' oud' : ''), o.p.naam);
    sp.style.setProperty('--k', o.p.kleur);
    const m = Math.floor((Date.now() - o.s.t) / MIN); if (m >= 2) sp.append(el('small', '', m < 60 ? m + ' min' : Math.floor(m / 60) + ' u'));
    sp.onclick = () => { zelfBewogen = true; naar(o.s.xy, Math.max(1, v.s)); };
    laag.append(halo, stip, sp); spelden.push({ o, sp });
  }
  // namen boven de stip; schuif omhoog zolang ze een andere naam raken
  const gezet = [], B = $('kaart').clientWidth;
  for (const { o, sp } of spelden.sort((a, b) => b.o.y - a.o.y)) {
    const w = sp.offsetWidth, h = sp.offsetHeight;
    const buiten = o.x < -20 || o.x > B + 20 || o.y < -20 || o.y > $('kaart').clientHeight + 20;
    const x = buiten ? o.x - w / 2 : Math.max(4, Math.min(B - w - 4, o.x - w / 2)); let y = o.y - h - 18;
    for (let raak = true; raak;) { raak = false; for (const g of gezet) if (x < g.x + g.w + 3 && g.x < x + w + 3 && y < g.y + g.h + 3 && g.y < y + h + 3) { y = g.y - h - 4; raak = true; } }
    if (!buiten && y < 4) { // geen ruimte boven: zet hem eronder
      y = o.y + 18; for (let raak = true; raak;) { raak = false; for (const g of gezet) if (x < g.x + g.w + 3 && g.x < x + w + 3 && y < g.y + g.h + 3 && g.y < y + h + 3) { y = g.y + g.h + 4; raak = true; } }
    }
    gezet.push({ x, y, w, h }); sp.style.transform = `translate(${x}px,${y}px)`;
    const l = document.createElementNS(ns, 'line');
    for (const [k, w2] of Object.entries({ x1: o.x, y1: o.y, x2: x + w / 2, y2: y + h / 2, stroke: o.p.kleur, 'stroke-width': 3 })) l.setAttribute(k, w2);
    svg.append(l);
  }
}
function lijst() {
  const ul = $('lijst'), focus = document.activeElement?.dataset?.i; ul.replaceChildren();
  D.mensen.forEach((p, i) => {
    const s = stand[i], li = el('li'), b = el('button'); b.dataset.i = i; b.style.setProperty('--k', p.kleur);
    const naam = el('b', '', p.naam); if (i === ik) naam.append(el('em', '', ' (jij)'));
    const heeft = s && s.la !== undefined;
    b.append(el('i'), naam, el('span', 'tijd' + (heeft && Date.now() - s.t > OUD ? ' oud' : ''), heeft ? leeftijd(s.t) : ''));
    let waar = 'Deelt nu geen locatie';
    if (heeft) waar = s.tekst + (s.ac > 100 ? `, gps onnauwkeurig (±${rond(s.ac)})` : '') + (s.uit ? '. Gestopt met delen' : '');
    b.append(el('span', 'waar', waar));
    b.disabled = !(s && s.xy); if (!b.disabled) b.onclick = () => { zelfBewogen = true; naar(s.xy, Math.max(1.15, v.s)); };
    li.append(b); ul.append(li);
    if (focus === String(i)) b.focus();
  });
  $('deel').textContent = delen ? 'Stop met delen' : 'Deel mijn locatie';
  $('deel').classList.toggle('aan', delen);
  const aan = klanten.filter(k => k.werkt).length;
  $('net').textContent = aan ? 'Verbonden.' : navigator.onLine === false ? 'Geen internet.' : 'Verbinden…';
  const deelt = D.mensen.filter((_, i) => stand[i]?.la !== undefined).length, n = D.mensen.filter((_, i) => stand[i]?.xy).length;
  $('kort').textContent = gpsFout ? 'Je locatie delen lukt niet' : (deelt ? `${n} van ${D.mensen.length} op de kaart` + (deelt > n ? ` · ${deelt - n} erbuiten` : '') : 'Niemand deelt nu') + (delen || (ik !== null && otAan(ik)) ? ' · jij deelt' : '');
  let m = gpsFout;
  if (!m && delen && !laatst) m = 'Gps zoeken. Dit lukt het best buiten.';
  const app = ik !== null && otAan(ik), A = $('autoknop');
  A.textContent = app ? `✓ Automatisch delen staat aan (${leeftijd(ot[ik].t)})`
    : ot[ik] ? `Automatisch delen: laatste bericht ${leeftijd(ot[ik].t)}`
    : opslag.lees('ot') === String(ik) ? 'Automatisch delen: wacht op OwnTracks…' : 'Automatisch delen, ook met scherm uit';
  A.classList.toggle('aan', app);
  if (!m && app) m = delen ? 'OwnTracks deelt je locatie, ook met het scherm uit. Je kunt hier op Stop met delen tikken.' : 'OwnTracks deelt je locatie, ook met het scherm uit. Stoppen doe je in die app.';
  if (!m && delen) m = 'Je locatie wordt gedeeld zolang deze pagina open is en het scherm aan blijft. Scherm uit? Kies Automatisch delen.';
  $('melding').hidden = !m; $('melding').textContent = m;
}
function ververs() { lijst(); teken(); }

/* ---------- uitwisselen ---------- */
const topic = i => `pk/${kamer}/${i}`, otTopic = i => `pk/${kamer}/o${i}`;
const otAan = i => !!ot[i] && Date.now() - ot[i].t < OT_VERS;
// Bericht van de OwnTracks-app: base64(nonce + secretbox)
function ontvangOt(i, bericht, k) {
  let o; const enc = new TextEncoder();
  try {
    const b = b64.uit(JSON.parse(new TextDecoder().decode(bericht)).data);
    o = JSON.parse(new TextDecoder().decode(nacl.secretbox.open(b.slice(24), b.slice(0, 24), enc.encode(otSleutel))));
  } catch { return; }
  if (o._type !== 'location' || !Number.isFinite(o.tst)) return;
  // OwnTracks laat berichten niet zelf vervallen; wis ze daarom na 2 uur
  if (Date.now() - o.tst * 1000 > BEWAAR_S * 1000) return k?.publish(otTopic(i), '', { qos: 1, retain: true });
  const p = { t: o.tst * 1000, la: o.lat, lo: o.lon, ac: Number.isFinite(o.acc) ? o.acc : 0 };
  if (!Number.isFinite(p.la) || !Number.isFinite(p.lo) || p.t > Date.now() + 5 * MIN) return;
  if (!ot[i] || p.t > ot[i].t) ot[i] = p;
  if (stand[i]?.stop && otAan(i)) delete stand[i];   // op de pagina gestopt, maar OwnTracks deelt nog
  verwerk(i, p); ververs();
}
async function ontvang(t, bericht) {
  const n = /\/o(\d)$/.exec(t);
  if (n && D.mensen[n[1]] && t === otTopic(n[1]) && bericht.length) return ontvangOt(Number(n[1]), bericht, this);
  const i = Number(t.split('/')[2]);
  if (!D.mensen[i] || t !== topic(i) || !bericht.length) return;
  let o; try { o = JSON.parse(new TextDecoder().decode(await ontsleutel(bericht, t))); } catch { return; }
  verwerk(i, o);
}
function verwerk(i, o) {
  if (!Number.isFinite(o.t) || o.t > Date.now() + 5 * MIN || Date.now() - o.t > BEWAAR_S * 1000) return;
  if (stand[i] && stand[i].t >= o.t) return;
  if (o.stop) stand[i] = otAan(i) ? { ...ot[i], ...plaats(ot[i].la, ot[i].lo) } : { t: o.t, stop: 1 };
  else {
    if (!Number.isFinite(o.la) || !Number.isFinite(o.lo)) return;
    stand[i] = { ...o, ...plaats(o.la, o.lo) };
  }
  if (!zelfBewogen && stand[i].xy) toonAllen();   // tot je zelf schuift, past de kaart zich aan
  ververs();
}
function verbind() {
  klanten = D.servers.map(url => {
    const k = mqtt.connect(url, { protocolVersion: 5, clean: true, timerVariant: 'native', keepalive: 45, reconnectPeriod: 5000, connectTimeout: 15000, queueQoSZero: false,
      clientId: 'pk' + [...crypto.getRandomValues(new Uint8Array(9))].map(b => b.toString(16).padStart(2, '0')).join('') });
    k.on('connect', () => { k.subscribe(`pk/${kamer}/+`, { qos: 1 }, e => { k.werkt = !e; lijst(); }); if (laatsteBericht) stuurNaar(k); });
    k.on('message', ontvang); k.on('close', () => { k.werkt = false; lijst(); }); k.on('error', () => {});
    return k;
  });
}
let laatsteBericht = null;
async function stuurNaar(k) {
  const b = laatsteBericht; if (!b || !k.connected) return;
  const rest = BEWAAR_S - Math.floor((Date.now() - b.t) / 1000); if (rest <= 0) return;
  k.publish(topic(b.i), await versleutel(b.o, topic(b.i)), { qos: 1, retain: true, properties: { messageExpiryInterval: rest } }, () => {});
}
function stuur(o) { laatsteBericht = { i: ik, o, t: o.t }; klanten.forEach(stuurNaar); verwerk(ik, o); }

/* ---------- eigen gps ---------- */
function positie(p) {
  gpsFout = '';
  const c = p.coords, nu = Date.now(), t = Math.min(nu, p.timestamp || nu);
  const o = { t, la: +c.latitude.toFixed(5), lo: +c.longitude.toFixed(5), ac: Math.round(c.accuracy) };
  const ver = laatst ? Math.hypot(...naarMeter(o.la, o.lo).map((q, j) => q - naarMeter(laatst.la, laatst.lo)[j])) : Infinity;
  // hooguit elke 15 s als je beweegt, anders elke minuut
  if (nu - verzonden >= (ver > 25 ? 15e3 : 60e3) || !laatst) { laatst = o; verzonden = nu; stuur(o); } else lijst();
}
function gpsMis(e) {
  gpsFout = e.code === 1
    ? 'Je telefoon geeft geen toestemming voor je locatie. Tik op het slotje naast het webadres, kies Machtigingen en zet Locatie aan.'
    : 'Geen gps-signaal. Ik blijf zoeken; controleer of Locatie op je telefoon aan staat.';
  if (e.code === 1) stopDelen(false); else ververs();
}
async function schermAan() {
  try { if (delen && document.visibilityState === 'visible' && navigator.wakeLock) slot = await navigator.wakeLock.request('screen'); } catch { slot = null; }
}
function volg() {
  if (wacht !== null) navigator.geolocation.clearWatch(wacht);
  wacht = navigator.geolocation.watchPosition(positie, gpsMis, { enableHighAccuracy: true, maximumAge: 5000, timeout: 60000 });
}
function startDelen() {
  if (Date.now() > D.einde) { gpsFout = 'De vakantie is voorbij, delen staat uit.'; return ververs(); }
  if (!navigator.geolocation) { gpsFout = 'Deze browser kan je locatie niet bepalen. Open de link in Chrome of Safari.'; return ververs(); }
  delen = true; gpsFout = ''; laatst = null; verzonden = 0; opslag.zet('delen', '1'); volg(); schermAan(); ververs();
}
function stopDelen(wis = true) {
  delen = false; opslag.zet('delen', null);
  if (wacht !== null) navigator.geolocation.clearWatch(wacht); wacht = null;
  slot?.release?.().catch(() => {}); slot = null;
  // "stop" overschrijft de bewaarde locatie op de doorgeefservers
  if (wis || laatst) stuur({ t: Math.max(Date.now(), (stand[ik]?.t || 0) + 1), stop: 1 });
  laatst = null; ververs();
}
/* ---------- delen met het scherm uit, via OwnTracks ---------- */
function otLink() {
  const c = { _type: 'configuration', mode: 0, host: new URL(D.servers[0]).hostname, port: 8883, tls: true, ws: false, auth: false,
    username: '', password: '', deviceId: 'pk' + ik, clientId: 'pk' + ik + kamer.slice(0, 16), tid: D.mensen[ik].naam.slice(0, 2), mqttProtocolLevel: 4,
    cleanSession: true, keepalive: 300, pubTopicBase: otTopic(ik), pubQos: 1, pubRetain: true, sub: false, cmd: false, encryptionKey: otSleutel,
    monitoring: 2, moveModeLocatorInterval: 120, locatorInterval: 120, locatorDisplacement: 50, pegLocatorFastestIntervalToInterval: true, extendedData: false };
  return 'owntracks:///config?inline=' + encodeURIComponent(btoa(JSON.stringify(c)));
}
function toonAuto() { $('otnaam').textContent = D.mensen[ik].naam; $('otstel').href = otLink(); $('auto').showModal(); }
function kiesWie() {
  $('namen').replaceChildren(...D.mensen.map((p, i) => {
    const b = el('button', '', p.naam); b.style.setProperty('--k', p.kleur);
    b.onclick = () => { if (delen && i !== ik) stopDelen(); ik = i; opslag.zet('ik', String(i)); $('wie').close(); ververs(); };
    return b;
  }));
  $('wie').showModal();
}
async function deelLink() {
  const url = location.origin + location.pathname + '#' + sleutelTekst;
  try {
    if (navigator.share) await navigator.share({ title: 'Pistekaart', url });
    else { await navigator.clipboard.writeText(url); $('link').textContent = 'Gekopieerd'; setTimeout(() => $('link').textContent = 'Gezinslink', 2000); }
  } catch {}
}

/* ---------- start ---------- */
function fout(tekst) { $('laden').hidden = true; if (tekst) $('fouttekst').textContent = tekst; $('fout').showModal(); }
$('fout').addEventListener('cancel', e => e.preventDefault());
$('wie').addEventListener('cancel', e => { if (ik === null) e.preventDefault(); });
async function start() {
  if ('serviceWorker' in navigator) {
    // nieuwe versie klaar: één keer verversen; delen gaat daarna vanzelf verder
    if (navigator.serviceWorker.controller) navigator.serviceWorker.addEventListener('controllerchange', () => location.reload(), { once: true });
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  sleutelTekst = haalSleutel();
  if (!sleutelTekst) return fout();
  await maakSleutels(sleutelTekst);
  try { D = JSON.parse(new TextDecoder().decode(await haal('gegevens2.bin'))); }
  catch (e) {
    if (e.name === 'OperationError') { opslag.zet('sleutel', null); return fout('Deze link klopt niet helemaal. Vraag de gezinslink opnieuw en open hem in zijn geheel.'); }
    return fout('De kaart kon niet laden. Controleer je internet en open de pagina opnieuw.');
  }
  const w = opslag.lees('ik'); ik = w !== null && D.mensen[w] ? Number(w) : null;
  $('paneel').hidden = false;
  paneel(); bediening(); volledig(); ververs(); verbind();
  $('deel').onclick = () => delen ? stopDelen() : startDelen();
  $('link').onclick = deelLink; $('wissel').onclick = kiesWie;
  $('autoknop').onclick = toonAuto; // Sluiten gaat via de browser zelf (method=dialog), dus ook als het script even stilstaat na het wisselen van app
  $('auto').addEventListener('click', e => { if (e.target === $('auto')) $('auto').close(); });
  $('otstel').addEventListener('click', () => { opslag.zet('ot', String(ik)); lijst(); setTimeout(() => $('auto').close(), 300); });
  if (ik === null) kiesWie();
  if (opslag.lees('delen') && ik !== null) startDelen();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (delen) { volg(); schermAan(); }
    klanten.forEach(k => { if (!k.connected) k.reconnect(); }); ververs();
  });
  addEventListener('online', () => klanten.forEach(k => { if (!k.connected) k.reconnect(); }));
  setInterval(() => {
    for (const i in ot) if (Date.now() - ot[i].t > BEWAAR_S * 1000) delete ot[i];
    for (const i in stand) if (Date.now() - stand[i].t > BEWAAR_S * 1000) delete stand[i];
    if (delen && Date.now() > D.einde) stopDelen();
    ververs();
  }, 15000);
  try {
    const img = $('plaat'); img.src = URL.createObjectURL(new Blob([await haal('kaart2.bin')], { type: 'image/webp' }));
    await img.decode(); $('laden').hidden = true;
  } catch { $('laden').textContent = 'De tekening kon niet laden. De lijst hieronder werkt wel.'; }
}
D = null;
start().catch(() => fout('Er ging iets mis. Open de pagina opnieuw, het liefst in Chrome of Safari.'));
