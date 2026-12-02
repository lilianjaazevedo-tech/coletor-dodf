import assert from 'node:assert/strict';
import test from 'node:test';
import { isOfficial, looksLikePdf, officialFetch, portalCatalog, sinjCatalog, validateFirstPage } from '../src/official-dodf.js';

const day = '2026-12-02';
const date = '2 de dezembro de 2026';
const masthead = 'BRASÍLIA - DF, QUARTA-FEIRA, 2 DE DEZEMBRO DE 2026';
const footer = 'Documento assinado digitalmente, original em https://www.dodf.df.gov.br';
const mastheadPdf = title => `${title} ${masthead}\nSUMÁRIO\n${footer}`;
const portalHtml = (dates, files) => `<script>var data = ${JSON.stringify(dates)};var lstLinkPdf = ${JSON.stringify(files)};</script>`;
const portalFile = (edition, type) => ({
  link: `2026|12_Dezembro|DODF ${edition} 02-12-2026|&arquivo=DODF ${edition} 02-12-2026 ${type}.pdf`
});
const portalGet = (dates, files) => async url => {
  assert.equal(new URL(url).searchParams.get('data'), '1796180400');
  assert.equal(new URL(url).hostname, 'www.dodf.df.gov.br');
  return { res: new Response(portalHtml(dates, files)) };
};

test('portal uses the Brasília date and enumerates every edition type', async () => {
  const files = await portalCatalog(day, portalGet(['20261202', 1796180400], {
    INTEGRA: [portalFile(222, 'INTEGRA')], EXTRA: [portalFile(134, 'EXTRA A')],
    ESPECIAL: [portalFile(2, 'ESPECIAL')], SUPLEMENTO: [portalFile(222, 'SUPLEMENTO')]
  }));
  assert.equal(files.length, 4);
  assert.equal(new URL(files[1].urls[0]).searchParams.get('arquivo'), files[1].filename);
});

test('portal distinguishes no listing, a different date and a broken response', async () => {
  assert.deepEqual(await portalCatalog(day, portalGet([], [])), []);
  await assert.rejects(portalCatalog(day, portalGet(['20261201'], {})), /data diferente/);
  await assert.rejects(portalCatalog(day, async () => ({ res: new Response('temporarily unavailable') })), /ausente/);
});

function sinjHit(date, type, filenames) {
  return { fields: { partial: [{ dt_assinatura: date, nm_tipo_fonte: type, ch_diario: 'row',
    arquivos: filenames.map((filename, i) => ({ arquivo_diario: { id_file: `id-${i}`, filename } })) }] } };
}
test('SINJ sends the real directory form and keeps all files for the exact date', async () => {
  const entries = [sinjHit('01/12/2026', 'DODF', ['older.pdf']),
    sinjHit('02/12/2026', 'DODF', ['normal.pdf', 'extra A.pdf']),
    sinjHit('02/12/2026', 'DJe', ['court.pdf'])];
  const files = await sinjCatalog(day, async (url, { body }) => {
    assert.match(url, /DiarioConsulta\.ashx/);
    assert.deepEqual(Object.fromEntries(body), { tipo_pesquisa: 'diretorio_diario', ch_tipo_fonte: '1', ano: '2026', mes: '12' });
    return { res: Response.json({ hits: { total: entries.length, hits: entries } }) };
  });
  assert.deepEqual(files.map(x => x.filename), ['normal.pdf', 'extra A.pdf']);
  assert.match(files[1].urls[0], /\/id-1\/arq\/1\/extra%20A\.pdf$/);
  assert.match(files[1].urls[1], /BaixarArquivoDiario\.aspx\?id_file=id-1$/);
});

test('SINJ distinguishes no record from a truncated, failed or invalid response', async () => {
  const get = value => async () => ({ res: Response.json(value) });
  assert.deepEqual(await sinjCatalog(day, get({ hits: { total: 0, hits: [] } })), []);
  for (const bad of [{ hits: { total: 2, hits: [] } }, { timed_out: true, hits: { total: 0, hits: [] } }, { error_message: 'indisponível' }]) {
    await assert.rejects(sinjCatalog(day, get(bad)));
  }
});

test('download accepts canonical hosts and follows only official HTTPS redirects', async () => {
  assert.ok(isOfficial('https://www.dodf.df.gov.br'));
  for (const target of ['http://www.dodf.df.gov.br/', 'https://bad.example/', 'https://www.dodf.df.gov.br:8443/']) {
    let calls = 0;
    await assert.rejects(officialFetch('https://www.dodf.df.gov.br/', { request: async () => {
      calls++;
      return new Response(null, { status: 302, headers: { location: target } });
    } }), /fora dos canais/);
    assert.equal(calls, 1);
  }
  const { url } = await officialFetch('https://www.dodf.df.gov.br/', { request: async url =>
    url.endsWith('/final') ? new Response('ok') : new Response(null, { status: 302, headers: { location: '/final' } }) });
  assert.equal(url, 'https://www.dodf.df.gov.br/final');
});

test('HTTP errors are separate from a successful listing and non-PDF bytes are rejected', async () => {
  await assert.rejects(officialFetch('https://www.dodf.df.gov.br/', { request: async () => new Response(null, { status: 503 }) }), /HTTP 503/);
  assert.equal(looksLikePdf(Buffer.from('<html>')), false);
  assert.equal(looksLikePdf(Buffer.from('%PDF-1.7')), true);
});

test('validation accepts ordinary, extra with suffix, special and supplemental mastheads', () => {
  for (const [header, edition, type] of [
    ['ANO LV EDIÇÃO Nº 222', '222', 'NORMAL'],
    ['ANO LV EDIÇÃO EXTRA Nº 134-A', '134-A', 'EDIÇÃO EXTRA'],
    ['ANO LV EDIÇÃO ESPECIAL Nº 9', '9', 'ESPECIAL'],
    ['SUPLEMENTO AO DODF Nº 222', '222', 'SUPLEMENTO']
  ]) {
    const actual = validateFirstPage(mastheadPdf(header), date);
    assert.deepEqual([actual.dateOK, actual.headerOK, actual.officialFooterOK, actual.edition, actual.type],
      [true, true, true, edition, type]);
  }
});

test('date in the body and section mentions cannot impersonate a publication date or edition type', () => {
  const wrongDate = mastheadPdf('ANO LV EDIÇÃO Nº 221').replace('2 DE DEZEMBRO', '1 DE DEZEMBRO') + ' Decreto de ' + date;
  assert.equal(validateFirstPage(wrongDate, date).dateOK, false);
  assert.equal(validateFirstPage(mastheadPdf('ANO LV EDIÇÃO Nº 222') + ' ÁREA ESPECIAL SUPLEMENTO', date).type, 'NORMAL');
  assert.equal(validateFirstPage(mastheadPdf('ANO LV EDIÇÃO Nº 222').replace(footer, ''), date).officialFooterOK, false);
});
