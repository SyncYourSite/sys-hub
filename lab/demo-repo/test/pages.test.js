const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

test('index.html existe et a un titre', () => {
  assert.match(fs.readFileSync('index.html', 'utf8'), /<h1>/);
});

test('contact.html, si présente, contient un formulaire avec un champ email', () => {
  if (!fs.existsSync('contact.html')) return;
  const html = fs.readFileSync('contact.html', 'utf8');
  assert.match(html, /<form/);
  assert.match(html, /type="email"/);
});
