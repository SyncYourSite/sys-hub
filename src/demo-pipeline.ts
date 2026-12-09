// Pipeline de démonstration piloté par de faux agents (directives STUB). Utilisé par `hubctl demo` et les tests d'interface.
export const DEMO_PIPELINE = `# Démo: faux agents pilotés par des directives STUB. Rien n'appelle l'API Anthropic.
name: demo-live
repo: demo
steps:
  - { id: task,   type: input,  ui: { x: 30,  y: 170 } }
  - id: build
    role: build
    node_cap: build
    push: true
    tools: [Edit, "Bash(git *)"]
    ui: { x: 370, y: 170 }
    prompt: |
      STUB say Je lis la tâche et je prépare la page.
      STUB write contact.html <h1>Contact</h1>
      STUB commit Ajoute la page contact
      STUB ask Quelle couleur pour le bouton d'envoi ?|bleu|vert
  - id: test
    role: qa
    node_cap: qa
    detach: true
    verdict: .hub/verdict.json
    ui: { x: 710, y: 60 }
    prompt: |
      STUB require contact.html
      STUB say Je teste le parcours: le formulaire s'affiche et envoie.
      STUB sleep 2
      STUB verdict demo pass
  - { id: scan,   type: script, script: scan, node_cap: qa, detach: true, ui: { x: 710, y: 290 } }
  - { id: review, type: gate,   ui: { x: 1050, y: 170 } }
  - { id: ship,   type: command, command: ship, ui: { x: 1390, y: 170 } }
edges:
  - { id: e_start,  from: task,   to: build,  label: "Implémente la page contact demandée.", handoff: { task: true } }
  - { id: e_build,  from: build,  to: test,   label: "Teste le parcours modifié puis écris .hub/verdict.json.", handoff: { summary: true } }
  - { id: e_fix,    from: test,   to: build,  when: fail, label: "Les tests échouent: {{from.test.summary}}", max: 3, then: stuck }
  - { id: e_scan,   from: test,   to: scan,   when: pass, label: "Cherche des secrets dans le diff." }
  - { id: e_leak,   from: scan,   to: build,  when: fail, label: "Le scan a trouvé un problème: {{from.scan.summary}}", max: 2, then: stuck }
  - { id: e_review, from: scan,   to: review, when: pass, label: "Relecture humaine avant livraison." }
  - { id: e_ship,   from: review, to: ship,   when: ok }
  - { id: e_rework, from: review, to: build,  when: fix, label: "Correction demandée: {{human.comment}}", max: 2, then: stuck }
`;
