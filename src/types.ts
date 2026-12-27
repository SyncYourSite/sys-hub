export type RunState =
  | 'pending' | 'starting' | 'running' | 'done' | 'failed' | 'lost' | 'cancelled' | 'waiting_human';

export interface LocalNodeConf {
  hub_home: string; work_home: string; brains_home: string;
  path_prepend?: string; env?: Record<string, string>;
}

export interface NodeConf {
  id: string;
  host?: string; ssh_port?: number; user?: string; key?: string; admin_user?: string;
  caps: string[];
  max_parallel: number;
  local?: LocalNodeConf;            // transport local (tests, démo): exécute entry.sh sur cette machine
  /** VM Docker: l'application d'une relecture est publiée sur l'adresse de cette machine (port choisi par Docker), lien
   *  direct sans jeton; sinon relayée par le hub. */
  publish_previews?: boolean;
}

export interface TaskSpec {
  kind?: 'agent' | 'script';
  /** base: d'où part une branche absente d'origin (branche du workflow pour les devs d'une équipe, base choisie pour la
   *  tâche), pris dans chaque dépôt qui l'a; sinon la branche de base du dépôt. bases: la branche de base de chaque dépôt
   *  (réglages du projet, base de la tâche pour son dépôt, sinon la branche par défaut que la machine a dite), par nom de
   *  dépôt; un dépôt absent: sa branche par défaut sur la machine (origin/HEAD). */
  repo: string; branch: string; base?: string; bases?: Record<string, string>;
  role?: string; script?: string;
  prompt?: string;
  allowedTools?: string[]; mcp?: string[];
  /** auto: l'agent lance ses commandes lui-même, Claude Code bloque ce qui est dangereux (src/automode.ts). list: seulement
   *  allowedTools. Absent: le réglage du projet, si la machine sait faire (le hub écrit alors « auto » ici). denyTools (refusés d'office), hubFilesOnly
   *  (n'écrit que dans .hub/) et auto_mode (les règles lues par la vérification) sont ajoutés par le hub au démarrage. */
  permission?: 'auto' | 'list'; denyTools?: string[]; hubFilesOnly?: boolean; auto_mode?: { environment: string[]; hard_deny: string[] };
  resume?: string; wt_of?: string; detach?: boolean;
  /** Arguments d'un script (ex: branches à fusionner), validés sur la machine. */
  args?: string[];
  /** Propriétaire des conteneurs Docker de la session (VM partagée): l'id du workflow, sinon celui de la session. */
  owner?: string;
  /** Navigateur de test demandé par l'étape; le hub le démarre sur la VM Docker et donne son conteneur (browser_container). */
  browser?: boolean; browser_container?: string;
  /** Application d'une relecture (script preview): son nom (étiquette syshub.app du conteneur) et la VM Docker du projet qui
   *  l'héberge (docker_host, lu par le hub seulement). Absent: aperçu sur la machine, comme un bloc « preview » du workflow. */
  app?: string; docker_host?: string;
  /** script preview: une session du mode debug, jamais lancée sans ses réglages (simulateurs, variables). */
  debug?: boolean;
  /** Dépôts liés du projet (noms des dossiers sur la machine, ex. le front d'un back): la machine crée pour chacun un
   *  worktree sur la même branche, à côté de celui du dépôt (commit, push, fusion et nettoyage les suivent). */
  links?: string[];
  /** Modèle Claude de la session (alias « sonnet », « opus », « haiku »… ou nom complet). Absent: celui du compte. */
  model?: string;
  /** Niveau d'effort de la session (claude --effort: low, medium, high, xhigh, max). Absent: celui du compte. */
  effort?: string;
  /** Reprise du même passage (autorisation, réponse, discussion, relance d'une étape bloquée): le verdict déjà écrit est gardé. */
  continue?: boolean;
  /** Reprise des sessions du projet (dans les deux sens: continuer une session précédente, être continuée ensuite). Un agent
   *  d'un workflow y prend part sauf false; hors workflow, seulement avec true (session lancée à la main depuis le hub): une
   *  session à part (analyse de l'observateur…) n'en continue aucune et aucune ne la continue. false: toujours à part. */
  reuse?: boolean;
  /** Décision du hub au démarrage: continuer en copie (--fork-session) la session de ce run terminé (même projet, machine
   *  et rôle) et le contexte qu'il emporte. Un nœud qui ne connaît pas ces champs les ignore (session neuve). */
  reuse_session?: string; reuse_from?: string; reuse_ctx?: number;
  /** Images jointes par l'humain au message qui lance ce run (10 au plus): déposées dans .hub/attachments/<name> du worktree
   *  juste avant le start (commande attach), la consigne envoyée les cite. id: l'upload; name: nom sûr choisi par le hub
   *  (« 1-<id>.png »); title: nom d'origine, pour l'affichage. */
  attachments?: { id: string; name: string; title?: string }[];
  /** Ce que l'étape attend de cette session pour être finie (lu par le hub seulement): « @commits » (son travail enregistré
   *  dans Git) et des fichiers de .hub/ (verdict, tâches d'une équipe…). Voir LaunchSpec.onDenied « auto ». */
  expects?: string[];
}

export interface RunRow {
  id: string; pipeline_run_id: string | null; step_id: string | null; node_id: string | null; cap: string | null;
  repo: string; branch: string; role: string | null; state: RunState;
  session_id: string | null; exit_code: number | null; parent_run_id: string | null; resolved_by: string | null;
  wt_owner: string | null; question: string | null; waiting_for: string | null;
  task: string; stream_offset: number; cost_usd: number | null; result_text: string | null; denials: string | null;
  cancelling: number; interrupting: number; on_denied: string; note: string | null; handled: number; purpose: string | null; err_offset: number;
  /** Permissions avec lesquelles la session a tourné: « auto » ou « list » (null: session d'avant ce réglage). */
  perm: string | null;
  /** Modèle exact de la session (claude-opus-5-5…), dit par claude; null: pas encore démarrée, ou un script. */
  model: string | null;
  created_at: number; finished_at: number | null;
  /** Contexte du fil principal au dernier message de l'agent (jetons); reused_from/reuse_ctx: session continuée, confirmée par le nœud. */
  ctx_tokens: number | null; reused_from: string | null; reuse_ctx: number | null;
}

export interface FeedItem {
  kind: 'text' | 'tool' | 'tool_result' | 'denied' | 'final' | 'system' | 'raw' | 'error' | 'agent' | 'agent_end';
  text: string;
  meta?: Record<string, unknown>;
}

export interface Denial { tool: string; rule: string; input?: unknown }
export interface Question { question: string; options?: string[]; context?: string }
