const sedet = 'SECRETARIADEESTADODEDESENVOLVIMENTOECONOMICOTRABALHOERENDA';
const otherHeadings = new Set([
  'SERVICODELIMPEZAURBANA', 'CONTROLADORIA', 'CONTROLADORIAGERAL',
  'DEFENSORIAPUBLICA', 'PROCURADORIAGERAL', 'TRIBUNALDECONTAS',
  'COMPANHIAIMOBILIARIA', 'COMPANHIAIMOBILIARIADEBRASILIA',
  'COMPANHIAIMOBILIARIADEBRASILIATERRACAP', 'CAMARALEGISLATIVA',
  'POLICIACIVIL', 'CORPODEBOMBEIROS', 'INEDITORIAL',
  'JUNTACOMERCIALINDUSTRIALESERVICOSDODISTRITOFEDERAL'
]);

function headingKey(line = '') {
  if (line !== line.toUpperCase()) return '';
  return line.normalize('NFD').replace(/[^A-Z0-9]/g, '');
}

export function publicationHeading(lines, i) {
  const first = headingKey(lines[i]);
  const pair = first + headingKey(lines[i + 1]);
  if (first === sedet || pair === sedet && first.startsWith('SECRETARIADEESTADO')) return 'SEDET';
  if (first === 'CONSELHODETRABALHOEMPREGOERENDA') return 'CONSELHO_TRABALHO';
  if (first.startsWith('SECRETARIADEESTADO') || otherHeadings.has(first)) return 'OUTRO';
  if (first === 'JUNTACOMERCIALINDUSTRIAL' && otherHeadings.has(pair)) return 'OUTRO';
  return null;
}

export function hasExplicitSedetReferral(text) {
  return /\b(?:APRESENTE\s+O\s+PVS|ENCAMINH(?:E|AR)|REMET(?:A|ER))\s+A\s+(?:SEDET\b|SECRETARIA\s+DE\s+ESTADO\s+DE\s+DESENVOLVIMENTO\s+ECONOMICO,?\s+TRABALHO\s+E\s+RENDA\b)/.test(text);
}
