import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { chromium } from 'playwright';
import pdf from 'pdf-parse';
import { load } from 'cheerio';
import { describeError, isOfficial, looksLikePdf, officialFetch, portalCatalog, sinjCatalog, validateFirstPage } from './official-dodf.js';

const TZ = 'America/Sao_Paulo';
const BASE_OUT = path.resolve('output');
const DAY = process.env.DODF_DATE || new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const [yyyy, mm, dd] = DAY.split('-');
const BR = `${dd}/${mm}/${yyyy}`;
const PT = new Intl.DateTimeFormat('pt-BR', { timeZone: TZ, day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(`${DAY}T12:00:00-03:00`));
const outDir = path.join(BASE_OUT, DAY);
await fs.mkdir(outDir, { recursive: true });

const report = {
  date: DAY,
  timezone: TZ,
  startedAt: new Date().toISOString(),
  routes: [],
  candidates: [],
  rejected: [],
  validated: [],
  status: 'COLETA AUTOMÁTICA NÃO VALIDADA — não foi possível obter o arquivo pelos canais acessíveis nesta execução'
};

const inventory = new Set();
const recovered = new Set();
const recoveredGroups = new Set();
const seen = new Set();
const validatedHashes = new Set();

function addRoute(name, url, result, detail = '') {
  report.routes.push({ name, url, result, detail, at: new Date().toISOString() });
}
function abs(base, href) {
  try { return new URL(href, base).href; } catch { return null; }
}
function isPotentialDocument(url) {
  try {
    const u = new URL(url);
    const s = `${u.pathname}${u.search}`;
    if (/id_file=$/i.test(s)) return false;
    return /\.pdf(?:$|\?)/i.test(s) || /TextoArquivoDiario|BaixarArquivoDiario|visualizar-pdf|\/Diario\//i.test(s);
  } catch { return false; }
}
function addCandidate(url, source, filename, group) {
  if (!url || !isOfficial(url) || !isPotentialDocument(url)) return;
  const normalized = new URL(url);
  normalized.hash = '';
  url = normalized.href;
  if (seen.has(url)) return;
  seen.add(url);
  if (!filename) {
    try {
      const listed = normalized.searchParams.get('arquivo') || decodeURIComponent(normalized.pathname.split('/').at(-1));
      if (inventory.has(listed)) filename = listed;
    } catch { /* Ignore a malformed percent escape in the URL path. */ }
  }
  report.candidates.push({ url, source, ...(filename && { filename }), ...(group && { group }) });
}
const catalogResults = await Promise.allSettled([portalCatalog(DAY), sinjCatalog(DAY)]);
const catalogs = [
  ['Portal DODF por data', 'https://www.dodf.df.gov.br/dodf/jornal/diario'],
  ['Diretório SINJ por ano/mês', 'https://www.sinj.df.gov.br/sinj/PesquisarDiretorioDiario.aspx']
];
report.coverage = { catalogs: [], pendingFiles: [], scope: 'Edições disponibilizadas pelos catálogos na hora da consulta' };
for (const [i, [name, url]] of catalogs.entries()) {
  const result = catalogResults[i];
  if (result.status === 'rejected') {
    addRoute(name, url, 'FALHA_DO_CANAL', describeError(result.reason));
    report.coverage.catalogs.push({ name, consulted: false });
    continue;
  }
  const files = result.value.map(record => record.filename);
  report.coverage.catalogs.push({ name, consulted: true, files });
  addRoute(name, url, files.length ? 'ARQUIVOS LISTADOS' : 'SEM ARQUIVO LISTADO PARA A DATA', `data-alvo=${BR}; arquivos=${files.length}`);
  for (const file of result.value) {
    inventory.add(file.filename);
    for (const candidate of file.urls) addCandidate(candidate, name, file.filename, file.urls[0]);
  }
}

// Trata o mesmo nome como espelho só quando cada catálogo lista um único registro.
const mirroredFiles = new Set([...inventory].filter(filename =>
  report.coverage.catalogs.every(catalog => catalog.files?.filter(file => file === filename).length === 1)
));
let nextCandidate = 0;
async function validateCandidates() {
  while (nextCandidate < report.candidates.length && nextCandidate < 160) {
    const c = report.candidates[nextCandidate++];
    // O endereço alternativo do mesmo registro só é necessário se o original falhar.
    if (c.group && recoveredGroups.has(c.group)) continue;
    if (mirroredFiles.has(c.filename) && recovered.has(c.filename)) {
      c.skipped = 'ARQUIVO COM O MESMO NOME VALIDADO NO OUTRO CATÁLOGO';
      continue;
    }
    try {
      const { res, url } = await officialFetch(c.url, { timeout: 30000 });
      const buf = Buffer.from(await res.arrayBuffer());
      if (!looksLikePdf(buf)) {
        if (/text\/html/i.test(res.headers.get('content-type') || '')) {
          for (const match of buf.toString('utf8').matchAll(/(?:href|src)=["']([^"']+)["']/gi)) {
            addCandidate(abs(url, match[1]), `expanded:${c.source}`, c.filename, c.group);
          }
        }
        report.rejected.push({ url, source: c.source, reason: 'RESPOSTA SEM PDF VÁLIDO' });
        continue;
      }
      const firstPage = await pdf(buf, { max: 1 });
      const validation = validateFirstPage(firstPage.text || '', PT);
      const listedEdition = c.filename?.match(/^DODF\s+(\d{1,4})(?=\s|[-.])/i)?.[1];
      const editionMatches = !listedEdition || (validation.edition && Number(validation.edition.split('-')[0]) === Number(listedEdition));
      if (!(editionMatches && validation.dateOK && validation.headerOK && validation.officialFooterOK && firstPage.numpages > 0 && firstPage.numrender === 1)) {
        report.rejected.push({ url, source: c.source, pages: firstPage.numpages,
          reason: 'PRIMEIRA PÁGINA NÃO CONFIRMA POSITIVAMENTE DATA/CABEÇALHO/EDIÇÃO/ORIGEM', validation });
        continue;
      }
      const digest = crypto.createHash('sha256').update(buf).digest('hex');
      if (!validatedHashes.has(digest)) {
        const safeType = validation.type.replace(/[^A-Z0-9À-Ú]+/gi, '_');
        const stem = `DODF_${validation.edition}_${DAY}_${safeType}`;
        const sameName = report.validated.some(item => path.basename(item.file) === `${stem}.pdf`);
        const file = path.join(outDir, sameName ? `${stem}_${digest}.pdf` : `${stem}.pdf`);
        await fs.writeFile(file, buf);
        validatedHashes.add(digest);
        report.validated.push({ url, source: c.source, pages: firstPage.numpages,
          edition: validation.edition, type: validation.type, sha256: digest, evidence: validation.evidence, file });
      }
      if (c.filename) recovered.add(c.filename);
      if (c.group) recoveredGroups.add(c.group);
    } catch (error) {
      c.error = describeError(error);
    }
  }
}
await validateCandidates();

 // Contingência de DESCOBERTA de URLs: índice independente, nunca fonte de validação.
 // Não é enviado nenhum nome monitorado ao índice; apenas a página pública é consultada.
async function discoverIndependentIndex() {
  const indexUrl = 'https://changelogbrasil.com/df/diario-oficial';
  const months = ['jan','fev','mar','abr','mai','jun','jul','ago','set','out','nov','dez'];
  const month = months[Number(mm)-1];
  const datePattern = new RegExp('0?' + Number(dd) + '\\s+de\\s+' + month + '[a-z.]*\\s+de\\s+' + yyyy, 'i');
  try {
    const response = await fetch(indexUrl, { signal: AbortSignal.timeout(20000), redirect: 'error' });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const $ = load(await response.text());
    let count = 0;
    $('a[href]').each((_, el) => {
      const u = abs(indexUrl, $(el).attr('href'));
      if (!u || !isOfficial(u) || !isPotentialDocument(u)) return;
      const row = $(el).closest('li');
      const context = row.length ? row.text() : $(el).parent().text();
      if (!datePattern.test(context.normalize('NFD').replace(/[\\u0300-\\u036f]/g, ''))) return;
      const before = report.candidates.length;
      addCandidate(u, 'indice-independente-apenas-descoberta');
      count += report.candidates.length - before;
    });
    addRoute('Índice independente — apenas descoberta', indexUrl, count ? 'URLS OFICIAIS CANDIDATAS' : 'SEM URL NOVA PARA A DATA', 'candidatos-novos=' + count);
  } catch (e) {
    addRoute('Índice independente — apenas descoberta', indexUrl, 'FALHA_DO_CANAL', describeError(e));
  }
}

// Consultar também quando um catálogo oficial falhar ou não listar arquivos.
if (!report.validated.length || report.coverage.catalogs.some(c => !c.consulted || !c.files?.length) || [...inventory].some(f => !recovered.has(f))) {
  await discoverIndependentIndex();
  await validateCandidates();
}

async function discoverFallbacks() {
  const portal = 'https://www.dodf.df.gov.br/dodf/jornal/diario?data=' + Date.parse(`${DAY}T00:00:00-03:00`) / 1000;
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ locale: 'pt-BR', timezoneId: TZ });
    page.setDefaultTimeout(25000);
    const before = report.candidates.length;
    const responses = [];
    page.on('response', r => {
      const u = r.url();
      if (isOfficial(u) && isPotentialDocument(u)) responses.push(u);
    });
    await page.goto(portal, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(8000);
    for (const u of responses) addCandidate(u, 'portal-browser-response');
    for (const href of await page.locator('a').evaluateAll(as => as.map(a => a.href))) addCandidate(href, 'portal-browser-link');
    const count = report.candidates.length - before;
    addRoute('Portal DODF navegador', portal, count ? 'URLS ENCONTRADAS' : 'SEM URL NOVA', `candidatos-novos=${count}`);
  } catch (e) { addRoute('Portal DODF navegador', portal, 'PAYLOAD DINÂMICO NÃO ACESSÍVEL', describeError(e)); }

  // A página inicial do SINJ só fornece links candidatos para validação posterior.
  const sinjPages = [
    'https://www.sinj.df.gov.br/sinj/PesquisarDiretorioDiario.aspx',
    'https://www.sinj.df.gov.br/sinj/PesquisarTextoDiario.aspx'
  ];
  if (browser) {
    for (const url of sinjPages) {
      try {
        const p = await browser.newPage({ locale: 'pt-BR', timezoneId: TZ });
        const before = report.candidates.length;
        const responses = [];
        p.on('response', r => { const u = r.url(); if (isOfficial(u) && isPotentialDocument(u)) responses.push(u); });
        await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await p.waitForTimeout(4000);
        for (const u of responses) addCandidate(u, 'sinj-browser-response');
        for (const href of await p.locator('a').evaluateAll(as => as.map(a => a.href))) addCandidate(href, 'sinj-browser-link');
        const count = report.candidates.length - before;
        addRoute('SINJ navegador', url, count ? 'URLS ENCONTRADAS' : 'SEM URL NOVA', `candidatos-novos=${count}`);
        await p.close();
      } catch (e) { addRoute('SINJ navegador', url, 'PAYLOAD DINÂMICO NÃO ACESSÍVEL', describeError(e)); }
    }
  }

  // Camada 3 — busca indexada para LOCALIZAR URL oficial, nunca para validar conteúdo.
  const queries = [
    `site:dodf.df.gov.br "Diário Oficial do Distrito Federal" "${BR}"`,
    `site:sinj.df.gov.br "Diário Oficial do Distrito Federal" "${BR}"`,
    `site:sinj.df.gov.br "${PT}" "PÁGINA"`,
    `site:sinj.df.gov.br "${BR}" "TextoArquivoDiario"`,
    `site:dodf.df.gov.br "${BR}" "visualizar-pdf"`,
    `site:sinj.df.gov.br "${BR}" "Diario/"`
  ];
  if (browser) {
    for (const q of queries) {
      try {
        const p = await browser.newPage({ locale: 'pt-BR', timezoneId: TZ });
        await p.goto(`https://www.google.com/search?q=${encodeURIComponent(q)}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await p.waitForTimeout(1500);
        const links = await p.locator('a').evaluateAll(as => as.map(a => a.href));
        let count = 0;
        for (const href of links) {
          let u = href;
          try {
            const parsed = new URL(href);
            if (parsed.hostname.includes('google.') && parsed.searchParams.get('q')) u = parsed.searchParams.get('q');
          } catch {}
          if (isOfficial(u) && isPotentialDocument(u)) { addCandidate(u, 'indexed-search'); count++; }
        }
        addRoute('Busca indexada', q, count ? 'URLS ENCONTRADAS' : 'SEM URL OFICIAL ENCONTRADA', `urls-oficiais-potenciais=${count}`);
        await p.close();
      } catch (e) { addRoute('Busca indexada', q, 'FALHA_DO_CANAL', describeError(e)); }
    }
  }

  if (browser) await browser.close().catch(() => {});
}
if (!report.validated.length || [...inventory].some(file => !recovered.has(file))) {
  await discoverFallbacks();
  await validateCandidates();
}
report.coverage.pendingFiles = [...inventory].filter(file => !recovered.has(file));
report.coverage.catalogsComplete = report.coverage.catalogs.every(c => c.consulted && c.files?.length > 0);
report.coverage.complete = report.coverage.catalogsComplete && !report.coverage.pendingFiles.length && report.validated.length > 0;
if (report.validated.length) {
  report.status = report.coverage.complete
    ? 'OBTIDO E VALIDADO'
    : 'COLETA PARCIAL — PDF oficial recuperado; abrangência dos catálogos ou arquivos pendente';
}
report.finishedAt = new Date().toISOString();
await fs.writeFile(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
await fs.writeFile(path.join(outDir, 'status.txt'), `${report.status}\n`);
console.log(JSON.stringify({ date: DAY, status: report.status, validated: report.validated, coverage: report.coverage, routes: report.routes }, null, 2));
if (report.status !== 'OBTIDO E VALIDADO') process.exitCode = 2;
