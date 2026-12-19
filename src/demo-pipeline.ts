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
      Un formulaire nom, e-mail et message, envoyé à /api/contact.
      Garde le style du site et vérifie l'affichage sur mobile.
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

/** La liste de tâches que le faux manager écrit, en JSON indenté (lisible dans son terminal) sur une seule ligne de
 *  directive: retours à la ligne des « details » en \u000a, \n voulus dans le contenu des fichiers en \u005cn, et les
 *  retours à la ligne du JSON en \n (le faux claude remplace chaque « \n » d'une directive par un vrai retour à la ligne). */
const tasksLine = (tasks: { id: string; title: string; details: string }[]) =>
  `STUB write .hub/tasks.json ${JSON.stringify({ tasks }, null, 2).replace(/\\\\n/g, '\\u005cn').replace(/\\n/g, '\\u000a').replace(/\n/g, '\\n')}`;

const TEAM_TASKS = [
  { id: 'login', title: 'Page de connexion', details: [
    'STUB say Je crée la page de connexion de l\'espace client.',
    'STUB write client/login.html <main class="login">\\n  <h1>Connexion</h1>\\n  <form id="login">\\n    <input name="email" type="email" placeholder="E-mail">\\n    <input name="password" type="password">\\n    <button>Se connecter</button>\\n  </form>\\n</main>',
    'STUB sleep 25',
    'STUB edit client/login.html <button>Se connecter</button>|<button type="submit">Se connecter</button>\\n    <a href="/reset">Mot de passe oublié ?</a>',
    'STUB bash git status --short',
    'STUB sleep 30',
    'STUB commit Page de connexion de l\'espace client',
    'STUB say La page de connexion est prête.',
  ].join('\n') },
  { id: 'dashboard', title: 'Tableau de bord du client', details: [
    'STUB say Je prépare le tableau de bord : commandes et factures.',
    'STUB write client/dashboard.html <main class="dash">\\n  <h1>Mon espace</h1>\\n  <section id="orders"></section>\\n</main>',
    'STUB sleep 20',
    'STUB edit client/dashboard.html <section id="orders"></section>|<section id="orders">\\n    <h2>Mes commandes</h2>\\n    <table class="orders"></table>\\n  </section>\\n  <section id="invoices">\\n    <h2>Factures</h2>\\n  </section>',
    'STUB sleep 35',
    'STUB commit Tableau de bord du client',
    'STUB say Le tableau de bord affiche les commandes et les factures.',
  ].join('\n') },
];

/** Démo d'équipe: un manager découpe, deux devs codent en parallèle (une branche chacun), un testeur vérifie, puis ta relecture. */
export const DEMO_TEAM_PIPELINE = `# Démo: une équipe de faux agents (manager, deux devs, un testeur). Rien n'appelle l'API Anthropic.
name: demo-team
repo: demo
steps:
  - { id: task, type: input, ui: { x: 30, y: 170 } }
  - id: manager
    type: agent
    role: manager
    node_cap: build
    tools: [Read, Write]
    ui: { x: 370, y: 170 }
    prompt: |
      STUB say Je lis la demande et le dépôt, puis je découpe le travail pour l'équipe.
      STUB bash ls
      STUB sleep 8
      ${tasksLine(TEAM_TASKS)}
      STUB say Découpage prêt : deux tâches, une par dev.
  - { id: devs, type: team, role: build, node_cap: build, agents: 2, tools: [Edit, Write, "Bash(git *)"], ui: { x: 710, y: 170 } }
  - id: test
    type: agent
    role: qa
    node_cap: qa
    detach: true
    verdict: .hub/verdict.json
    ui: { x: 1050, y: 170 }
    prompt: |
      STUB say Je teste l'espace client : connexion, tableau de bord, déconnexion.
      STUB bash ls client
      STUB sleep 10
      STUB verdict team pass
  - { id: review, type: gate, ui: { x: 1390, y: 170 } }
edges:
  - { id: e_plan,   from: task,    to: manager, label: "Découpe la demande en tâches pour l'équipe.", handoff: { task: true } }
  - { id: e_team,   from: manager, to: devs,    label: "Réalise ta tâche avec des commits petits et lisibles." }
  - { id: e_test,   from: devs,    to: test,    when: pass, label: "Teste l'ensemble. Ce que l'équipe a fait : {{from.devs.summary}}" }
  - { id: e_review, from: test,    to: review,  when: pass, label: "Relecture humaine avant livraison." }
  - { id: e_rework, from: review,  to: manager, when: fix,  label: "Correction demandée : {{human.comment}}", max: 3, then: stuck }
`;
