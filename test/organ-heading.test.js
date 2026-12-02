import assert from 'node:assert/strict';
import test from 'node:test';
import { hasExplicitSedetReferral, publicationHeading } from '../src/organ-heading.js';

test('recognizes SEDET and the following issuer boundaries in the official PDF', () => {
  const lines = [
    'SECRETARIA DE ESTADO DE DESENVOLVIMENTO', 'ECONÔMICO, TRABALHO E RENDA',
    'JUNTA COMERCIAL, INDUSTRIAL', 'E SERVIÇOS DO DISTRITO FEDERAL',
    'CONTROLADORIA-GERAL', 'COMPANHIA IMOBILIÁRIA DE BRASÍLIA'
  ];
  assert.deepEqual(lines.map((_, i) => publicationHeading(lines, i)),
    ['SEDET', null, 'OUTRO', null, 'OUTRO', 'OUTRO']);
});

test('recognizes the council and does not use a mention in the body as a heading', () => {
  const lines = ['CONSELHO DE TRABALHO, EMPREGO E RENDA',
    'da Secretaria de Estado de Desenvolvimento Econômico, Trabalho e Renda',
    'SECRETARIA DE ESTADO DO MEIO AMBIENTE'];
  assert.deepEqual(lines.map((_, i) => publicationHeading(lines, i)), ['CONSELHO_TRABALHO', null, 'OUTRO']);
});

test('tracks an express SEDET referral without attributing the act to SEDET', () => {
  assert.equal(hasExplicitSedetReferral('APRESENTE O PVS A SECRETARIA DE ESTADO DE DESENVOLVIMENTO ECONOMICO, TRABALHO E RENDA'), true);
  assert.equal(hasExplicitSedetReferral('TERRACAP, EMPRESA VINCULADA A SEDET'), false);
});
