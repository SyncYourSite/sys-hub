// Mode debug: les services externes que le hub sait imiter. Leur conteneur (node/sim) tourne à côté de l'application, dont les
// variables le désignent. %SIM%: son adresse vue de l'application; %SIM_PUBLIC%: vue du navigateur; %SIM_SECRET%: un secret
// tiré à chaque session. hosts: un service dont l'adresse est écrite en dur dans le code, détourné sans changer le projet
// (« /chemin/ »: un faux service que l'application a déjà en elle). php: les mêmes réglages sous les noms de Laravel, donnés
// aux seuls services PHP. pages: un site du service que le navigateur de test
// ouvrirait, remplacé par la page du simulateur (node/browser/viewer.mjs).
export interface Sim { id: string; label: string; what: string; env: Record<string, string>; php?: Record<string, string>; hosts?: Record<string, string>; pages?: Record<string, string> }
export const SIMS: Sim[] = [
  { id: 'payments', label: 'Paiements (Mollie)', what: 'Tu décides de chaque paiement, et tu vois ce que chaque clinique a reçu et peut retirer.',
    env: { MOLLIE_API_KEY: 'test_simulateurdumodedebugsimulateur', MOLLIE_CLIENT_ID: 'app_simulateur', MOLLIE_CLIENT_SECRET: 'simulateur', MOLLIE_ORGANIZATION_TOKEN: 'access_simulateur' }, php: { MOLLIE_KEY: 'test_simulateurdumodedebugsimulateur' },
    hosts: { '/api/dev/sim/mollie/': '%SIM%/mollie', 'api.mollie.com': '%SIM%/mollie' }, pages: { 'my.mollie.com': '/mollie' } },
  { id: 'calcom', label: 'Agenda (Cal.com)', what: 'Connexion d\'un agenda, créneaux et rendez-vous. Tu peux aussi faire refuser une réservation.',
    env: { CALCOM_CLIENT_ID: 'simulateur', CALCOM_CLIENT_SECRET: 'simulateur', CALCOM_OAUTH_SCOPES: 'PROFILE_READ BOOKING_READ BOOKING_WRITE SCHEDULE_READ SCHEDULE_WRITE EVENT_TYPE_READ EVENT_TYPE_WRITE WEBHOOK_READ WEBHOOK_WRITE' },
    hosts: { '/api/dev/sim/calcom/': '%SIM%/calcom', 'api.cal.com': '%SIM%/calcom', 'app.cal.com': '%SIM%/calcom' }, pages: { 'app.cal.com': '/calcom' } },
  { id: 'mail', label: 'E-mails', what: 'Chaque e-mail arrive dans la boîte de test du hub, jamais chez quelqu\'un.',
    env: { SMTP_HOST: 'hub-sim', SMTP_PORT: '1025', SMTP_SECURE: 'false', SMTP_USER: 'debug@exemple.test', SMTP_PASS: 'simulateur', SMTP_FROM: 'debug@exemple.test' },
    php: { MAIL_MAILER: 'smtp', MAIL_DRIVER: 'smtp', MAIL_HOST: 'hub-sim', MAIL_PORT: '1025', MAIL_USERNAME: 'null', MAIL_PASSWORD: 'null', MAIL_ENCRYPTION: 'null', MAIL_SCHEME: 'null', MAIL_URL: 'null', MAIL_FROM_ADDRESS: 'debug@exemple.test' } },
  { id: 'whatsapp', label: 'WhatsApp', what: 'Chaque message est gardé dans la boîte d\'envoi, jamais envoyé.',
    env: { WHATSAPP_ENABLED: 'true', WHATSAPP_API_URL: '%SIM%/whatsapp', WHATSAPP_SESSION_ID: 'debug', WHATSAPP_API_KEY: 'simulateur' } },
  { id: 's3', label: 'Fichiers (S3)', what: 'Images et documents gardés en mémoire, perdus à la fin de la session.',
    env: { S3_ENDPOINT: '%SIM%/s3', S3_REGION: 'us-east-1', S3_BUCKET: 'debug', S3_ACCESS_KEY_ID: 'simulateur', S3_SECRET_KEY: 'simulateur', S3_PUBLIC_URL: '%SIM_PUBLIC%/s3' },
    php: { AWS_ACCESS_KEY_ID: 'simulateur', AWS_SECRET_ACCESS_KEY: 'simulateur', AWS_DEFAULT_REGION: 'us-east-1', AWS_BUCKET: 'debug', AWS_ENDPOINT: '%SIM%/s3', AWS_URL: '%SIM_PUBLIC%/s3/debug', AWS_USE_PATH_STYLE_ENDPOINT: 'true' } },
  { id: 'didit', label: 'Vérification d\'identité', what: 'Didit : tu choisis approuvée, refusée ou en cours d\'examen.',
    env: { DIDIT_API_KEY: 'simulateur', DIDIT_WEBHOOK_SECRET: '%SIM_SECRET%', DIDIT_WORKFLOW_ID: 'debug', DOCTOR_KYC_ENABLED: 'true' }, hosts: { 'verification.didit.me': '%SIM%/didit' } },
];
export const SIM_IDS = SIMS.map(s => s.id);

/** Données de départ d'une base de test, pour les projets qui lisent SEED_MODE et ses tailles (le compose de relecture parle de
 *  SEED_…). Le même mot de passe de démonstration pour tous, écrit par le projet dans ses journaux. */
export const DATA: { id: string; label: string; what: string; env: Record<string, string> }[] = [
  { id: 'full', label: 'Complètes', what: '6 cliniques, 12 médecins, 40 patients, 200 rendez-vous, avis, cartes cadeaux et messages.',
    env: { SEED_MODE: 'lots', SEED_CLINICS: '6', SEED_DOCTORS: '12', SEED_PATIENTS: '40', SEED_CATEGORIES_PER_CLINIC: '3', SEED_SERVICES_PER_CLINIC: '5', SEED_ROOMS_PER_CLINIC: '2', SEED_BOOKINGS: '200', SEED_SUBSCRIPTIONS_PER_CLINIC: '1', SEED_GIFT_CARDS: '12', SEED_PROMO_CODES: '12', SEED_REVIEWS: '60', SEED_CONVERSATIONS: '20', SEED_MESSAGES_PER_CONVERSATION: '4', SEED_PAYROLLS: '12', SEED_NOTIFICATIONS: '60', SEED_CLINIC_IMAGES: '2', SEED_BATCH_SIZE: '50' } },
  { id: 'light', label: 'Légères', what: '1 clinique, 1 médecin, 1 patient et quelques rendez-vous.', env: { SEED_MODE: 'minimal' } },
];
/** Projet Laravel: ses propres données de départ (database/seeders), ou une base vide. Lu par node/sim/laravel.php. */
export const LARAVEL_DATA: typeof DATA = [
  { id: 'seed', label: 'Données du projet', what: 'Les données de départ écrites dans le projet (seeders de Laravel).', env: { HUB_SEED: '1' } },
  { id: 'empty', label: 'Base vide', what: 'Seulement les tables, sans aucune donnée ni aucun compte.', env: { HUB_SEED: '0' } },
];

export interface EnvEntry { service: string; name: string; value: string }
/** Ce que la machine reçoit (debug-env): variables des simulateurs choisis, puis celles de la personne, qui l'emportent.
 *  DEV_SIMULATION: l'application imite elle-même Mollie et Cal.com ensemble (elle prépare alors les agendas de ses médecins).
 *  Oui si les deux sont simulés, non si l'un des deux doit être le vrai. */
export function debugPayload(sims: string[], env: EnvEntry[], browser: string, data = '') {
  const on = SIMS.filter(s => sims.includes(s.id)); const both = ['payments', 'calcom'].every(x => sims.includes(x));
  const byService: Record<string, Record<string, string>> = { '*': { DEV_SIMULATION: String(both), ...(both ? { DEV_SIMULATION_ALLOW_PRODUCTION: 'true' } : {}), ...([...DATA, ...LARAVEL_DATA].find(d => d.id === data)?.env ?? {}) } };
  for (const e of env) (byService[e.service || '*'] ??= {})[e.name] = e.value;
  return { sims: on.length > 0, simEnv: Object.assign({}, ...on.map(s => s.env)) as Record<string, string>, phpEnv: Object.assign({}, ...on.map(s => s.php ?? {})) as Record<string, string>, hosts: Object.assign({}, ...on.map(s => s.hosts ?? {})) as Record<string, string>, env: byService, browser };
}
/** Les sites que le navigateur de test remplace par une page du simulateur (pub: son adresse vue du navigateur). */
export const simPages = (sims: string[], pub: string): Record<string, string> => Object.fromEntries(SIMS.filter(s => sims.includes(s.id)).flatMap(s => Object.entries(s.pages ?? {})).map(([h, p]) => [h, pub + p]));
