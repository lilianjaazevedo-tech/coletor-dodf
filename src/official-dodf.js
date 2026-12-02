const portal = 'https://www.dodf.df.gov.br/dodf/jornal/diario';
const sinj = 'https://www.sinj.df.gov.br/sinj/';
const officialHosts = new Set(['www.dodf.df.gov.br', 'dodf.df.gov.br', 'www.sinj.df.gov.br', 'sinj.df.gov.br']);

export function isOfficial(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && officialHosts.has(url.hostname);
  } catch {
    return false;
  }
}

export async function officialFetch(url, { timeout = 20000, body, request = fetch } = {}) {
  const signal = AbortSignal.timeout(timeout);
  for (let i = 0; i <= 4; i++) {
    if (!isOfficial(url)) throw new Error('Destino HTTPS fora dos canais oficiais permitidos');
    const res = await request(url, {
      body, method: body ? 'POST' : 'GET', signal, redirect: 'manual',
      headers: { 'user-agent': 'Mozilla/5.0 DODF-Collector/1.3' }
    });
    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.has('location')) {
      url = new URL(res.headers.get('location'), url).href;
      await res.body?.cancel();
      if ([301, 302, 303].includes(res.status)) body = undefined;
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status}`);
    }
    return { res, url };
  }
  throw new Error('Limite de redirecionamentos');
}

export function describeError(error) {
  return [error.name, error.message, error.cause?.code, error.cause?.message].filter(Boolean).join(' | ');
}

function portalVariable(html, name) {
  const match = html.match(new RegExp(`\\bvar\\s+${name}\\s*=\\s*(.*?)\\s*;`, 's'));
  if (!match) throw new Error(`Variável ${name} ausente no catálogo do DODF`);
  return JSON.parse(match[1]);
}

export async function portalCatalog(day, get = officialFetch) {
  const timestamp = Date.parse(`${day}T00:00:00-03:00`) / 1000;
  const url = `${portal}?data=${timestamp}`;
  const { res } = await get(url);
  const html = await res.text();
  const date = portalVariable(html, 'data');
  const files = portalVariable(html, 'lstLinkPdf');
  if (!Array.isArray(date) || !files || typeof files !== 'object') throw new Error('Formato inesperado do catálogo DODF');
  if (!date.length && !Object.keys(files).length) return [];
  if (String(date[0]) !== day.replaceAll('-', '')) throw new Error('Catálogo DODF retornou data diferente da solicitada');
  return Object.values(files).flat().map(file => {
    const parts = file?.link?.split('&arquivo=');
    if (parts?.length !== 2 || !parts.every(Boolean)) throw new Error('Link incompleto no catálogo DODF');
    const [pasta, filename] = parts;
    const target = new URL('/dodf/jornal/visualizar-pdf', portal);
    target.search = new URLSearchParams({ pasta, arquivo: filename });
    return { filename, urls: [target.href] };
  });
}

export async function sinjCatalog(day, get = officialFetch) {
  const [ano, mm, dd] = day.split('-');
  const query = new URL('ashx/Consulta/DiarioConsulta.ashx?iDisplayStart=0&iDisplayLength=300', sinj);
  const body = new URLSearchParams({ tipo_pesquisa: 'diretorio_diario', ch_tipo_fonte: '1', ano, mes: String(Number(mm)) });
  const { res } = await get(query.href, { body });
  const data = await res.json();
  const hits = data.hits?.hits;
  if (!Array.isArray(hits) || Number(data.hits?.total) !== hits.length || data.timed_out || data._shards?.failed) {
    throw new Error(data.error_message || 'Resposta incompleta do diretório SINJ');
  }
  return hits.flatMap(hit => {
    const row = hit.fields?.partial?.[0];
    if (!row?.dt_assinatura || !row.nm_tipo_fonte) throw new Error('Registro sem data ou tipo no diretório SINJ');
    if (row.dt_assinatura !== `${dd}/${mm}/${ano}` || row.nm_tipo_fonte !== 'DODF') return [];
    const files = row.arquivos?.length ? row.arquivos.map(item => item.arquivo_diario) : [row.ar_diario];
    return files.map((file, i) => {
      if (!file?.id_file || !file.filename || !row.ch_diario) throw new Error('Registro do SINJ sem identificação completa do arquivo');
      const parts = [row.ch_diario, file.id_file, 'arq', i, file.filename].map(encodeURIComponent);
      const urls = [new URL(`Diario/${parts.join('/')}`, sinj).href];
      const download = new URL('BaixarArquivoDiario.aspx', sinj);
      download.searchParams.set('id_file', file.id_file);
      urls.push(download.href);
      return { filename: file.filename, urls };
    });
  });
}

export function looksLikePdf(buf) {
  return buf.subarray(0, 5).toString() === '%PDF-';
}
function ascii(s) {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toUpperCase();
}

export function validateFirstPage(text, expectedDate) {
  const raw = text.replace(/\s+/g, ' ').trim();
  const header = ascii(raw).slice(0, 1400);
  const masthead = header.match(/\bBRASILIA\s*[-–—]\s*DF,\s*(?:[A-Z -]{2,40},\s*)?(\d{1,2}\s+DE\s+[A-Z]+\s+DE\s+\d{4})\b/);
  const beforeDate = masthead ? header.slice(0, masthead.index) : '';
  const edition = beforeDate.match(/\bEDICAO\s+(?:(EXTRA|ESPECIAL|SUPLEMENTO)\s+)?(?:N\s*[Oº°.]?\s*)?(\d{1,4}(?:\s*-\s*[A-Z])?)(?=\s|$)/)
    || beforeDate.match(/\b(SUPLEMENTO)\s+(?:AO\s+DODF\s+)?(?:N\s*[Oº°.]?\s*)?(\d{1,4}(?:\s*-\s*[A-Z])?)(?=\s|$)/);
  const headerDate = masthead?.[1].replace(/^0(?=\d)/, '') || null;
  const dateOK = headerDate === ascii(expectedDate);
  const officialFooterOK = /DOCUMENTO ASSINADO DIGITALMENTE.{0,180}(?:WWW\.)?DODF\.DF\.GOV\.BR/.test(ascii(raw));
  const type = { EXTRA: 'EDIÇÃO EXTRA', ESPECIAL: 'ESPECIAL', SUPLEMENTO: 'SUPLEMENTO' }[edition?.[1]] || 'NORMAL';
  return {
    dateOK, headerOK: Boolean(edition), officialFooterOK, type,
    edition: edition?.[2].replace(/\s/g, '') || null,
    evidence: { requestedDate: expectedDate, headerDate, headerEdition: edition?.[0] || null,
      locationOK: Boolean(masthead), officialFooterOK, firstPageStart: raw.slice(0, 500) }
  };
}
