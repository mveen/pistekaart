// Test in een echte browser, op de live pagina, of beide doorgeefservers werken. Gebruikt alleen willekeurige testtekst.
import { chromium, firefox } from 'playwright';
import tls from 'node:tls';
import crypto from 'node:crypto';
const URL_ = 'https://mveen.github.io/pistekaart/', br = await chromium.launch(), p = await br.newPage({ bypassCSP: true });
let r; for (let i = 0; i < 20; i++) { r = await p.goto(URL_).catch(() => null); if (r?.ok()) break; await new Promise(s => setTimeout(s, 10000)); }
if (!r?.ok()) throw new Error('pagina niet bereikbaar');
if (!await p.locator('#fout').isVisible()) throw new Error('melding zonder sleutel ontbreekt');
let fout = 0;
// 1. De live app met verzonnen personen en een wegwerpsleutel: twee telefoons via de echte servers
{
  const ikm = crypto.randomBytes(16), aes = Buffer.from(crypto.hkdfSync('sha256', ikm, Buffer.alloc(0), 'aes', 32));
  const enc = (b, l) => { const iv = crypto.randomBytes(12), k = crypto.createCipheriv('aes-256-gcm', aes, iv); k.setAAD(Buffer.from(l)); return Buffer.concat([iv, k.update(b), k.final(), k.getAuthTag()]); };
  const D = { lat0: 47, lon0: 10, X: [[0, 0]], W: [[0, 0], [500, 500], [100, 0], [0, -100]], plekken: [['Testhut', 0, 0]], pistes: [['1', 'Test', 'rood', [0, 0, 900, 900]]], liften: [['Testlift', [0, 0, 900, 0]]],
    breed: 1000, hoog: 1000, straal: 60, einde: Date.now() + 1e8, servers: ['wss://broker.hivemq.com:8884/mqtt', 'wss://test.mosquitto.org:8081/mqtt'], mensen: [{ naam: 'Een', kleur: '#0a6b3d' }, { naam: 'Twee', kleur: '#c2185b' }] };
  const tel = async (i, brw = br) => {
    const c = await brw.newContext({ serviceWorkers: 'block', permissions: ['geolocation'], geolocation: { latitude: 47, longitude: 10, accuracy: 10 } }), q = await c.newPage();
    await q.route('**/gegevens2.bin', r => r.fulfill({ body: enc(Buffer.from(JSON.stringify(D)), 'gegevens2.bin') }));
    await q.route('**/kaart2.bin', r => r.fulfill({ body: enc(Buffer.from('x'), 'kaart2.bin') }));
    await q.goto(URL_ + '#' + ikm.toString('base64url')); await q.click(`#namen button:nth-child(${i + 1})`); return q;
  };
  const a = await tel(0), b = await tel(1), rij = b.locator('#lijst li').first(), t0 = Date.now();
  const wacht = async (tekst) => { for (let i = 0; i < 60; i++) { if ((await rij.innerText()).includes(tekst)) return true; await new Promise(s => setTimeout(s, 500)); } return false; };
  await a.click('#deel'); const komt = await wacht('Bij Testhut'), ms = Date.now() - t0;
  await a.click('#deel'); const weg = await wacht('Deelt nu geen');
  console.log('live app: plek komt aan', komt, ms + ' ms, stoppen werkt', weg); if (!komt || !weg) fout++;
  // het venster Automatisch delen in Firefox: tik op de OwnTracks-link en sluit daarna
  const ff = await firefox.launch(), f = await tel(0, ff);
  await f.click('#autoknop'); await f.click('#otstel', { noWaitAfter: true }); await f.waitForTimeout(1500);
  const vanzelf = !(await f.locator('#auto').isVisible());
  await f.click('#autoknop'); await f.click('#autodicht'); const knop = !(await f.locator('#auto').isVisible());
  console.log('live app Firefox: venster sluit vanzelf', vanzelf, 'en met knop', knop); if (!vanzelf || !knop) fout++;
  await ff.close();
}
// 2. De servers los; alleen de hoofdserver moet werken, de reserve is een extra
const servers = ['wss://broker.hivemq.com:8884/mqtt', 'wss://test.mosquitto.org:8081/mqtt'];
await Promise.all(servers.map(async url => {
  const uit = await p.evaluate(url => new Promise(klaar => {
    const id = () => 'pk' + Math.random().toString(16).slice(2, 14), o = { protocolVersion: 5, timerVariant: 'native', connectTimeout: 15000 };
    const t = 'pktest/' + id() + id(), tekst = id(), a = mqtt.connect(url, { ...o, clientId: id() }); const t0 = Date.now(); let stap = '';
    setTimeout(() => klaar('FOUT: geen antwoord binnen 90 s ' + stap), 90000);
    a.on('error', e => stap += ' ' + e.message); a.on('close', () => stap += ' dicht');
    a.on('connect', () => { stap += ` verbonden ${Date.now() - t0} ms`; a.publish(t, tekst, { qos: 1, retain: true, properties: { messageExpiryInterval: 7 } }, e => {
      if (e) return klaar('FOUT: ' + e.message);
      const b = mqtt.connect(url, { ...o, clientId: id() });          // komt later binnen: krijgt de bewaarde tekst
      b.on('connect', () => b.subscribe(t, { qos: 1 }));
      b.on('message', (_, m) => { const ms = Date.now() - t0; b.end(); if (String(m) !== tekst) return klaar('FOUT: andere tekst');
        setTimeout(() => { const c = mqtt.connect(url, { ...o, clientId: id() }); let nog = false;
          c.on('connect', () => c.subscribe(t, { qos: 1 })); c.on('message', () => nog = true);
          setTimeout(() => klaar(nog ? 'FOUT: bericht niet verwijderd na afloop' : `goed, ${ms} ms, vervalt op tijd,${stap}`), 5000); }, 11000); });
    }); });
  }), url);
  console.log(url, uit); if (uit.startsWith('FOUT') && url.includes('hivemq')) fout++;
}));
// OwnTracks gebruikt gewone mqtt met tls op poort 8883
for (const host of ['broker.hivemq.com']) await new Promise(k => {
  const s = tls.connect({ host, port: 8883, servername: host, timeout: 15000 }, () => { console.log(host, '8883 tls goed'); s.destroy(); k(); });
  s.on('error', e => { console.log(host, '8883 FOUT', e.message); k(); }); s.on('timeout', () => { console.log(host, '8883 FOUT geen antwoord'); s.destroy(); k(); });
});
await br.close(); process.exit(fout ? 1 : 0);
