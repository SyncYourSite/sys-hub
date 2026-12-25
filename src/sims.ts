// Mode debug: les services externes que le hub sait imiter. Leur conteneur (node/sim) tourne à côté de l'application, dont les
// variables le désignent. %SIM%: son adresse vue de l'application; %SIM_PUBLIC%: vue du navigateur; %SIM_SECRET%: un secret
// tiré à chaque session. hosts: un service dont l'adresse est écrite en dur dans le code, détourné sans changer le projet.
export interface Sim { id: string; label: string; what: string; env: Record<string, string>; hosts?: Record<string, string> }
export const SIMS: Sim[] = [
  { id: 'payments', label: 'Paiements et créneaux', what: 'Mollie et Cal.com, simulés par l\'application elle-même (DEV_SIMULATION) : tu décides de chaque paiement.',
    env: { DEV_SIMULATION: 'true', DEV_SIMULATION_ALLOW_PRODUCTION: 'true' } },
  { id: 'mail', label: 'E-mails', what: 'Chaque e-mail est gardé dans la boîte d\'envoi, jamais envoyé.',
    env: { SMTP_HOST: 'hub-sim', SMTP_PORT: '1025', SMTP_SECURE: 'false', SMTP_USER: 'debug@exemple.test', SMTP_PASS: 'simulateur', SMTP_FROM: 'debug@exemple.test' } },
  { id: 'whatsapp', label: 'WhatsApp', what: 'Chaque message est gardé dans la boîte d\'envoi, jamais envoyé.',
    env: { WHATSAPP_ENABLED: 'true', WHATSAPP_API_URL: '%SIM%/whatsapp', WHATSAPP_SESSION_ID: 'debug', WHATSAPP_API_KEY: 'simulateur' } },
  { id: 's3', label: 'Fichiers (S3)', what: 'Images et documents gardés en mémoire, perdus à la fin de la session.',
    env: { S3_ENDPOINT: '%SIM%/s3', S3_REGION: 'us-east-1', S3_BUCKET: 'debug', S3_ACCESS_KEY_ID: 'simulateur', S3_SECRET_KEY: 'simulateur', S3_PUBLIC_URL: '%SIM_PUBLIC%/s3' } },
  { id: 'didit', label: 'Vérification d\'identité', what: 'Didit : tu choisis approuvée, refusée ou en cours d\'examen.',
    env: { DIDIT_API_KEY: 'simulateur', DIDIT_WEBHOOK_SECRET: '%SIM_SECRET%', DIDIT_WORKFLOW_ID: 'debug', DOCTOR_KYC_ENABLED: 'true' }, hosts: { 'verification.didit.me': '%SIM%/didit' } },
];
export const SIM_IDS = SIMS.map(s => s.id);

export interface EnvEntry { service: string; name: string; value: string }
/** Ce que la machine reçoit (debug-env): variables des simulateurs choisis, puis celles de la personne, qui l'emportent. */
export function debugPayload(sims: string[], env: EnvEntry[], browser: string) {
  const on = SIMS.filter(s => sims.includes(s.id)); const byService: Record<string, Record<string, string>> = {};
  for (const e of env) (byService[e.service || '*'] ??= {})[e.name] = e.value;
  return { sims: on.length > 0, simEnv: Object.assign({}, ...on.map(s => s.env)) as Record<string, string>, hosts: Object.assign({}, ...on.map(s => s.hosts ?? {})) as Record<string, string>, env: byService, browser };
}
