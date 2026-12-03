import fs from 'node:fs/promises';
import path from 'node:path';
import pdf from 'pdf-parse';
import crypto from 'node:crypto';
import { isOfficial, looksLikePdf, validateFirstPage } from './official-dodf.js';

const TZ = 'America/Sao_Paulo';
const DAY = process.env.DODF_DATE || new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit'
}).format(new Date());

const outDir = path.resolve('output', DAY);
const reportPath = path.join(outDir, 'report.json');
const statusPath = path.join(outDir, 'status.txt');

const expectedDate = new Intl.DateTimeFormat('pt-BR', {
  timeZone: TZ, day: 'numeric', month: 'long', year: 'numeric'
}).format(new Date(`${DAY}T12:00:00-03:00`));
const report = JSON.parse(await fs.readFile(reportPath, 'utf8'));
const byName = new Map((report.validated || []).map(entry => [path.basename(entry.file), entry]));

let names = [];
try {
  names = await fs.readdir(outDir);
} catch {
  await fs.mkdir(outDir, { recursive: true });
}

const pdfNames = names.filter(n => n.toLowerCase().endsWith('.pdf'));
const kept = [];
const removed = [];

for (const name of pdfNames) {
  const full = path.join(outDir, name);
  try {
    const buf = await fs.readFile(full);
    const logged = byName.get(name);
    const digest = crypto.createHash('sha256').update(buf).digest('hex');
    if (!looksLikePdf(buf) || !isOfficial(logged?.url) || digest !== logged.sha256) {
      throw new Error('PDF sem correspondência com o arquivo oficial registrado na coleta');
    }
    const parsed = await pdf(buf, { max: 1 });
    const result = validateFirstPage(parsed.text || '', expectedDate);
    if (result.dateOK && result.headerOK && result.officialFooterOK && result.edition === logged.edition &&
        result.type === logged.type && parsed.numpages > 0 && parsed.numrender === 1) {
      kept.push({ name, pages: parsed.numpages, edition: result.edition, ...result.evidence });
    } else {
      removed.push({ name, ...result.evidence, edition: result.edition });
      await fs.unlink(full);
    }
  } catch (e) {
    removed.push({ name, error: String(e) });
    await fs.unlink(full).catch(() => {});
  }
}

const keptSet = new Set(kept.map(x => x.name));
if (Array.isArray(report.validated)) {
  report.validated = report.validated.filter(v => keptSet.has(path.basename(v.file || '')));
}
report.postValidation = {
  rule: 'DATA EXATA EXTRAÍDA DO CABEÇALHO DA PRIMEIRA PÁGINA',
  expectedDate,
  kept,
  removed
};
const complete = kept.length > 0 && kept.length === byName.size && report.coverage?.complete === true && !report.coverage?.pendingFiles?.length;
report.status = complete
  ? 'OBTIDO E VALIDADO'
  : kept.length ? 'COLETA PARCIAL — há PDFs pendentes na pós-validação'
  : 'COLETA AUTOMÁTICA NÃO VALIDADA — não foi possível obter o arquivo pelos canais acessíveis nesta execução';

await fs.writeFile(reportPath, JSON.stringify(report, null, 2));
await fs.writeFile(statusPath, `${report.status}\n`);

console.log(JSON.stringify({ date: DAY, expectedDate, status: report.status, kept, removed }, null, 2));
if (!complete) process.exitCode = 2;
