// Liste des messages (données de démo servies par demo/serve.mjs). Texte seulement: jamais de HTML venant des données.
fetch('/api/messages').then((r) => r.json()).then((list) => {
  const ul = document.getElementById('msgs'); ul.replaceChildren();
  for (const m of list) { const li = document.createElement('li'); li.textContent = `${m.from}: ${m.text}`; ul.append(li); }
}).catch(() => { document.getElementById('msgs').textContent = 'API de démo indisponible (site statique ?)'; });
