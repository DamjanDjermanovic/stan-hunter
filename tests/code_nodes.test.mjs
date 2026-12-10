// Unit tests for the Code nodes that carry the pipeline's rules. Run: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { runCodeNode, bqResponse, claude } from './n8n_code.mjs';

const djb2 = s => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0; return h.toString(16); };

// ---------- FB post to listing: Claude's JSON is validated before it reaches BigQuery and Telegram ----------

const fbText = async (answer, post = { text: 'Izdajem stan na Zvezdari', url: '', grupa: 'fb', slika: '' }) => {
  const [out] = await runCodeNode('fb-post-to-listing.json', 'NormalizeFbListing', {
    input: [claude(typeof answer === 'string' ? answer : JSON.stringify(answer))],
    nodes: { PostInput: [{ json: post }] },
  });
  return out.json;
};

test('FB post: a clean answer becomes a normalised listing with a stable id', async () => {
  const j = await fbText({ jeste_ponuda: true, naslov: 'Dvosoban stan, Zvezdara', cena: 480, m2: 52, sobe: 2, opstina: 'Zvezdara',
    naselje: 'Vukov spomenik', namesten: 'da', depozit_eur: 480, kucni_ljubimci: 'ne', provizija: '50% prve kirije',
    rezije_eur: 90, min_period_meseci: 12, sumnjiv_oglas: false, sumnjiv_razlog: null });
  assert.equal(j.id, 'fb_' + djb2('Izdajem stan na Zvezdari'));
  assert.equal(j.izvor, 'fb');
  assert.deepEqual([j.cena, j.m2, j.sobe, j.namesten, j.depozit_eur, j.min_period_meseci], [480, 52, 2, 'da', 480, 12]);
  assert.equal(j.prosao_filter, true);
  assert.equal(j.sumnjiv_razlog, null);
});

test('FB post: odd values become null / nepoznato instead of breaking the load job', async () => {
  const j = await fbText({ jeste_ponuda: true, naslov: 'x'.repeat(300), cena: '500 evra', m2: 'oko 40', sobe: 99, opstina: 12,
    namesten: 'delimično', depozit_eur: 'jedna kirija', kucni_ljubimci: true, provizija: 'p'.repeat(200),
    rezije_eur: -5, min_period_meseci: 12.4, sumnjiv_oglas: 'da', sumnjiv_razlog: 'tekst' });
  assert.deepEqual([j.cena, j.m2, j.sobe, j.depozit_eur, j.rezije_eur], [null, null, null, null, null]);
  assert.equal(j.min_period_meseci, 12);
  assert.equal(j.namesten, 'nepoznato');
  assert.equal(j.kucni_ljubimci, 'nepoznato');
  assert.equal(j.opstina, '');
  assert.equal(j.naslov.length, 120);
  assert.equal(j.provizija.length, 80);
  assert.equal(j.sumnjiv_oglas, false);
  assert.equal(j.sumnjiv_razlog, null);
});

test('FB post: a decimal price is rounded (the column is INT64) and the filter uses the validated values', async () => {
  const j = await fbText({ jeste_ponuda: true, cena: 427.35, m2: 25, sobe: 1.5, namesten: 'da' });
  assert.equal(j.cena, 427);
  assert.equal(j.prosao_filter, false); // 25 m² is below the 30 m² limit
  assert.equal(j.naslov, 'FB oglas');
});

test('FB post: an unreadable answer is reported, not thrown', async () => {
  const j = await fbText('Nisam siguran šta je ovo.');
  assert.deepEqual([j.id, j.parse_error], ['', true]);
});

test('FB screenshot: id comes from the extracted fields and the photo rating is the mean of both scores', async () => {
  const [out] = await runCodeNode('fb-post-to-listing.json', 'NormalizeFbListing', {
    input: [claude(JSON.stringify({ jeste_ponuda: true, naslov: 'Stan', cena: 500, m2: 40, sobe: 2, opstina: 'Vračar', naselje: null,
      namesten: 'da', stanje_slike: 4, opremljenost_slike: 3, slike_opis: 'Svetao, namešten' }))],
    nodes: { ReadScreenshot: [{ json: {} }], IsScreenshot: [{ json: { text: '', url: '', grupa: 'fb', image: true } }] },
  });
  assert.equal(out.json.id, 'fb_img_' + djb2('img|500|40|2|vračar||stan'));
  assert.equal(out.json.izvor, 'fb:screenshot');
  assert.equal(out.json.kvalitet, 3.5);
});

// ---------- Cleanup: an incomplete BigQuery answer must stop the run ----------

const listingRows = [
  { id: '4zida_aaa', url: 'u', izvor: '4zida', starost: '3', razlog_pre: null },
  { id: '4zida_bbb', url: 'u', izvor: '4zida', starost: '9', razlog_pre: null },
  { id: '4zida_ccc', url: 'u', izvor: '4zida', starost: '20', razlog_pre: '404' },
];
const FIELDS = ['id', 'url', 'izvor', 'starost', 'razlog_pre'];
const search = ids => ids.map(id => ({ json: { id } }));

test('Cleanup plan: listings missing from the full search are checked one by one, known 404s are not', async () => {
  const inSearch = ['4zida_aaa', '4zida_x1', '4zida_x2', '4zida_x3', '4zida_x4'];
  const [out] = await runCodeNode('cleanup-inactive-listings.json', 'Plan4zida', {
    nodes: { GetListings: [{ json: bqResponse(FIELDS, listingRows) }], RunFourZida: search(inSearch) },
  });
  assert.equal(out.json.search_ok, true);
  assert.deepEqual(out.json.check, [{ id: '4zida_bbb', url: 'https://api.4zida.rs/v6/eds/bbb' }]);
});

test('Cleanup plan: an incomplete BigQuery answer fails the run instead of emptying listings_inactive', async () => {
  const run = extra => runCodeNode('cleanup-inactive-listings.json', 'Plan4zida', {
    nodes: { GetListings: [{ json: bqResponse(FIELDS, listingRows, extra) }], RunFourZida: [] },
  });
  await assert.rejects(run({ jobComplete: false }), /nepotpun odgovor/);
  await assert.rejects(run({ totalRows: '5000' }), /nepotpun odgovor/);
});

// ---------- Orchestrator ----------

test('New listings: only ids that are not in BigQuery, each once; an incomplete answer fails the run', async () => {
  const listings = ['4zida_1', '4zida_2', '4zida_2', 'cityexpert_3'].map(id => ({ json: { id } }));
  const out = await runCodeNode('orchestrator.json', 'OnlyNewFlats', {
    input: [{ json: bqResponse(['id'], [{ id: '4zida_1' }]) }], nodes: { KeepValidListings: listings },
  });
  assert.deepEqual(out.map(i => i.json.id), ['4zida_2', 'cityexpert_3']);
  await assert.rejects(runCodeNode('orchestrator.json', 'OnlyNewFlats', {
    input: [{ json: bqResponse(['id'], [], { jobComplete: false }) }], nodes: { KeepValidListings: listings },
  }), /nepotpun odgovor/);
});

test('Same flat: the fingerprint proposes candidates, also between listings of one run, and keeps three per key', async () => {
  const flat = (id, extra = {}) => ({ json: { id, izvor: id.split('_')[0], url: 'u/' + id, slika: 'https://img/' + id, cena: 500, m2: 45, sobe: 2,
    opstina: 'Vračar', naselje: 'Čubura', ...extra } });
  const staticData = {};
  const out = await runCodeNode('orchestrator.json', 'MarkSameFlat', { staticData, input: [
    flat('4zida_a'),
    flat('nekretnine_b', { opstina: 'Opština Vracar', naselje: 'Hram Svetog Save' }), // same municipality, other spelling
    flat('cityexpert_c', { opstina: 'Zvezdara' }),                                     // other municipality
    flat('4zida_d', { m2: null }),                                                      // no size → no fingerprint
  ] });
  assert.deepEqual(out.map(i => i.json.route), ['new', 'check', 'new', 'new']);
  assert.deepEqual(out[1].json.dup_candidates.map(c => c.id), ['4zida_a']);
  for (const id of ['4zida_e', '4zida_f', '4zida_g']) await runCodeNode('orchestrator.json', 'MarkSameFlat', { staticData, input: [flat(id)] });
  const kept = staticData.sentFingerprints['500|45|2|o:vracar'];
  assert.deepEqual(kept.map(e => e.id), ['4zida_g', '4zida_f', '4zida_e']);
});

// ---------- Claude answers ----------

test('Same-flat verdict: "same" needs confidence 0.7; anything unreadable is unknown (fail-open)', async () => {
  const verdict = async text => (await runCodeNode('dedup-same-flat-check-claude-vision.json', 'ParseCompare', {
    input: [claude(text)], nodes: { PrepareCompare: [{ json: { novi: { id: 'a' }, postojeci: { id: 'b' } } }] },
  }))[0].json.isti;
  assert.equal(await verdict('{"isti": true, "sigurnost": 0.9, "razlog": "isti kauč"}'), true);
  assert.equal(await verdict('{"isti": true, "sigurnost": 0.65, "razlog": "sličan kauč"}'), false);
  assert.equal(await verdict('{"isti": false, "sigurnost": 0.95, "razlog": "drugi stan"}'), false);
  assert.equal(await verdict('ne mogu da uporedim'), null);
});

test('Photo rating: a truncated answer still yields both scores', async () => {
  const [out] = await runCodeNode('enrich-photo-quality-claude-vision.json', 'ParsePhoto', {
    input: [claude('{"stanje": 4, "opremljenost": 3, "opis": "svetao stan sa nov')],
    nodes: { SelectForPhoto: [{ json: { id: '4zida_1', slika: 'https://x/y.jpg' } }] },
  });
  assert.deepEqual([out.json.photo_ok, out.json.kvalitet, out.json.kvalitet_opis], [true, 3.5, null]);
});

test('Description extraction: values outside the allowed ranges are dropped', async () => {
  const [out] = await runCodeNode('enrich-listing-description-claude.json', 'ParseExtraction', {
    input: [claude('```json\n{"provizija": "50% prve kirije", "rezije_eur": 5000, "min_period_meseci": 12, "depozit_eur": "500",'
      + ' "namesten": "možda", "kucni_ljubimci": "da", "sumnjiv_oglas": false, "sumnjiv_razlog": "nema"}\n```')],
    nodes: { ExtractDescription: [{ json: { id: '4zida_1' } }] },
  });
  assert.deepEqual(out.json, { id: '4zida_1', enrich_ok: true, provizija: '50% prve kirije', rezije_eur: null, min_period_meseci: 12,
    depozit_eur: 500, namesten: 'nepoznato', kucni_ljubimci: 'da', sumnjiv_oglas: false, sumnjiv_razlog: null });
});

test('Questions: Claude only supplies parameters; they are clamped and never become part of the SQL text', async () => {
  const evil = "x') OR 1=1; DROP TABLE listings; --";
  const [out] = await runCodeNode('telegram-query.json', 'BuildQuery', {
    input: [claude(JSON.stringify({ tip: 'upit', broj: 999, max_cena: 'puno', min_m2: -3, min_sobe: 2, opstine: ['Vračar', evil],
      sortiraj: 'DROP', dana: 1000 }))],
    nodes: { QueryInput: [{ json: { text: 'najbolji stanovi' } }] },
  });
  const { request } = out.json;
  const param = name => request.queryParameters.find(p => p.name === name).parameterValue;
  assert.equal(out.json.broj, 10);
  assert.equal(out.json.sortiraj, 'vrednost');
  assert.equal(param('max_cena').value, '100000');
  assert.equal(param('min_m2').value, '0');
  assert.equal(param('dana').value, '60');
  assert.deepEqual(param('opstine').arrayValues.map(v => v.value), ['vracar', evil.toLowerCase()]);
  assert.ok(!request.query.includes('DROP') && !request.query.includes('1=1'));
  assert.equal(request.parameterMode, 'NAMED');
});
