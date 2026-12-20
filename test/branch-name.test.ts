// Nom lisible de la branche d'un lancement (hub/<début de la tâche>-<suffixe>)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { taskBranch } from '../src/pipeline.ts';
import { okBranch } from '../src/gitview.ts';

test('branche lisible : la clé et le titre de la carte, puis 6 caractères du lancement', () => {
  const b = taskBranch('REME-1 — Change the UI with the same design as the other one\n\nDétails…', 'p_0f8f5b5e08e6');
  assert.equal(b, 'hub/reme-1-change-the-ui-with-the-same-design-as-the-0f8f5b');
  assert.ok(okBranch(b));
});

test('accents retirés, ponctuation remplacée, coupe sur un mot', () => {
  assert.equal(taskBranch('Écran « Paiements » : ajouter l\'export PDF', 'p_abcdef123456'), 'hub/ecran-paiements-ajouter-l-export-pdf-abcdef');
  const long = taskBranch('x'.repeat(30) + ' ' + 'y'.repeat(40), 'p_abcdef123456');
  assert.equal(long, `hub/${'x'.repeat(30)}-abcdef`);
  assert.ok(okBranch(long));
});

test('sans lettre latine ni chiffre : l\'ancien nom court', () => {
  assert.equal(taskBranch('— !!! —\n', 'p_0f8f5b5e08e6'), 'hub/0f8f5b5e');
  assert.equal(taskBranch('   \n', 'p_0f8f5b5e08e6'), 'hub/0f8f5b5e');
});

test('toujours un nom de branche valide, même pour une tâche très longue', () => {
  for (const t of ['a', 'A'.repeat(500), '1-2-3 '.repeat(50), 'Fix: bug #12 (urgent!)']) assert.ok(okBranch(taskBranch(t, 'p_0123456789ab')), t);
});
