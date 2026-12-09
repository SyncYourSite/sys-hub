// Masque les secrets avant stockage. Le flux brut reste sur le nœud (purgé à 30 jours).
const PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[CLE-PRIVEE-MASQUEE]'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*/g, '[CLE-PRIVEE-MASQUEE]'],
  [/sk-ant-[A-Za-z0-9_-]{16,}/g, '[CLE-ANTHROPIC-MASQUEE]'],
  [/github_pat_[A-Za-z0-9_]{20,}/g, '[JETON-GITHUB-MASQUE]'],
  [/gh[pousr]_[A-Za-z0-9]{20,}/g, '[JETON-GITHUB-MASQUE]'],
  [/xox[baprs]-[A-Za-z0-9-]{10,}/g, '[JETON-SLACK-MASQUE]'],
  [/AKIA[0-9A-Z]{16}/g, '[CLE-AWS-MASQUEE]'],
  [/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[JWT-MASQUE]'],
  [/(authorization["']?\s*[:=]\s*["']?)(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1$2 [MASQUE]'],
  [/((?:api[_-]?key|secret|password|passwd|token)["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{16,}/gi, '$1[MASQUE]'],
];

export function redact(text: string): string {
  let out = text;
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}
