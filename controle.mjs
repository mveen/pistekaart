// Test in een echte browser, op de live pagina, of beide doorgeefservers werken. Gebruikt alleen willekeurige testtekst.
import { chromium } from 'playwright';
import tls from 'node:tls';
const URL_ = 'https://mveen.github.io/pistekaart/', br = await chromium.launch(), p = await br.newPage({ bypassCSP: true });
let r; for (let i = 0; i < 20; i++) { r = await p.goto(URL_).catch(() => null); if (r?.ok()) break; await new Promise(s => setTimeout(s, 10000)); }
if (!r?.ok()) throw new Error('pagina niet bereikbaar');
if (!await p.locator('#fout').isVisible()) throw new Error('melding zonder sleutel ontbreekt');
let fout = 0;
const servers = ['wss://broker.hivemq.com:8884/mqtt', 'wss://mqtt.eclipseprojects.io:443/mqtt', 'wss://test.mosquitto.org:8081/mqtt', 'wss://test.mosquitto.org:8081/'];
await Promise.all(servers.map(async url => {
  const uit = await p.evaluate(url => new Promise(klaar => {
    const id = () => 'pk' + Math.random().toString(16).slice(2, 14), o = { protocolVersion: 5, timerVariant: 'native', connectTimeout: 15000 };
    const t = 'pktest/' + id() + id(), tekst = id(), a = mqtt.connect(url, { ...o, clientId: id() }); const t0 = Date.now(); let stap = '';
    setTimeout(() => klaar('FOUT: geen antwoord binnen 45 s ' + stap), 45000);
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
  console.log(url, uit); if (uit.startsWith('FOUT')) fout++;
}));
// OwnTracks gebruikt gewone mqtt met tls op poort 8883
for (const host of ['broker.hivemq.com', 'mqtt.eclipseprojects.io']) await new Promise(k => {
  const s = tls.connect({ host, port: 8883, servername: host, timeout: 15000 }, () => { console.log(host, '8883 tls goed'); s.destroy(); k(); });
  s.on('error', e => { console.log(host, '8883 FOUT', e.message); k(); }); s.on('timeout', () => { console.log(host, '8883 FOUT geen antwoord'); s.destroy(); k(); });
});
await br.close(); process.exit(fout ? 1 : 0);
