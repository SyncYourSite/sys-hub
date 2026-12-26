<?php
// Lancé par le hub DANS le conteneur Laravel, juste après son démarrage (« docker exec -i … php », ce fichier sur stdin, voir
// node/laravel.sh): migrations, données de départ du projet (seeders), puis les comptes de démonstration, écrits dans le journal
// du conteneur comme le hub sait les lire. La base est neuve et jetée ensuite. Rien ici n'arrête l'application: un échec se dit.
//   HUB_WAIT: port à attendre d'abord (l'application prépare elle-même sa base en démarrant) · HUB_SEED=0: base vide
// Dernière ligne de la sortie: {ok, seeded, accounts: [{email, pass, role}], error}.
set_time_limit(0); ini_set('memory_limit', '1G'); ini_set('display_errors', '0');
$res = ['ok' => false, 'seeded' => false, 'accounts' => [], 'error' => ''];
$end = function () use (&$res): never { @touch('/tmp/hub-ready'); echo "\n", json_encode($res, JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE), "\n"; exit(0); };
foreach (array_unique([getcwd(), '/var/www/html', '/app', '/var/www', '/srv/app']) as $d) if (is_file("$d/artisan")) { $dir = $d; break; }
if (!isset($dir)) { $res['error'] = 'artisan introuvable dans le conteneur'; $end(); }
chdir($dir);
$log = @fopen('/proc/1/fd/1', 'w'); $say = function (string $l) use ($log): void { if ($log) @fwrite($log, $l . "\n"); };
$artisan = function (string $cmd) use ($say): array {
    $out = ''; $p = popen('php -d memory_limit=1G artisan ' . $cmd . ' --no-interaction --no-ansi 2>&1', 'r'); if (!$p) return [1, ''];
    while (($l = fgets($p)) !== false) { $say(rtrim($l)); $out = substr($out . $l, -200_000); }
    return [pclose($p), $out];
};
/** La ligne qui dit pourquoi, dans la sortie d'artisan. */
$why = function (string $out): string {
    $l = array_values(array_filter(array_map('trim', explode("\n", $out)), fn ($x) => $x !== '' && !preg_match('/^(at |\+|\d+\s+|➜|▕|INFO|[│┌└])/u', $x)));
    foreach ($l as $x) if (preg_match('/SQLSTATE|Exception|Error|not found|introuvable/i', $x)) return mb_substr($x, 0, 300);
    return mb_substr($l ? end($l) : '', 0, 300);
};
$listens = function (int $port): bool { $s = @fsockopen('127.0.0.1', $port, $n, $e, 2); if ($s) fclose($s); return (bool) $s; };
// Un .env dans l'image l'emporte chez « php artisan serve » (il retire alors les autres variables): il reçoit celles du conteneur,
// et artisan serve se relance tout seul quand ce fichier change.
if (is_file('.env') && is_writable('.env')) {
    $txt = (string) file_get_contents('.env'); $new = $txt;
    foreach (getenv() as $k => $v) {
        if (!preg_match('/^[A-Z][A-Z0-9_]*$/', $k) || preg_match('/^(PATH|HOME|HOSTNAME|PWD|OLDPWD|SHLVL|TERM|USER|LANG|GPG_KEYS|PHPIZE_DEPS|PORT|(PHP|HUB|NODE|npm|COMPOSER|COREPACK|APACHE|LC)_\w+)$/', $k) || preg_match('/[\r\n]/', $v)) continue;
        $line = $k . '="' . addcslashes($v, '\\"$') . '"'; $re = '/^[ \t]*(export[ \t]+)?' . $k . '[ \t]*=.*$/m';
        $new = preg_match($re, $new) ? preg_replace_callback($re, fn () => $line, $new) : rtrim($new, "\n") . "\n$line\n";
    }
    if ($new !== $txt) file_put_contents('.env', $new);
}
$port = (int) getenv('HUB_WAIT'); for ($t = time(); $port && !$listens($port) && time() - $t < 240;) sleep(2);

if (is_file('bootstrap/cache/config.php')) $artisan('config:clear');   // réglages figés à la construction de l'image
if (getenv('DB_CONNECTION') === 'sqlite' && getenv('DB_DATABASE') && !file_exists((string) getenv('DB_DATABASE'))) @touch((string) getenv('DB_DATABASE'));
for ($i = 0; $i < 8; $i++) {                                 // la base peut encore démarrer
    [$code, $out] = $artisan('migrate --force');
    if ($code === 0 || !preg_match('/Connection refused|getaddrinfo|could not (connect|translate)|server has gone away|starting up/i', $out)) break;
    sleep(3);
}
if ($code !== 0) { $res['error'] = 'migrations : ' . $why($out); $end(); }
$res['ok'] = true;
if (!file_exists('public/storage')) $artisan('storage:link');
if (is_dir('vendor/laravel/passport') && !file_exists('storage/oauth-private.key')) $artisan('passport:keys');

// ───── données de départ, puis les comptes ─────
$model = null;
try {
    require 'vendor/autoload.php';
    $app = require 'bootstrap/app.php'; $app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();
    $model = config('auth.providers.users.model'); if (!is_string($model) || !is_subclass_of($model, Illuminate\Database\Eloquent\Model::class)) $model = null;
} catch (Throwable $e) { $res['error'] = mb_substr($e->getMessage(), 0, 300); }
$count = function () use (&$model): int { try { return $model ? $model::query()->withoutGlobalScopes()->count() : 0; } catch (Throwable) { return 0; } };
$out = '';
if (getenv('HUB_SEED') !== '0' && $count() === 0) {          // l'application les a peut-être déjà créées en démarrant
    [$code, $out] = $artisan('db:seed --force'); $res['seeded'] = $code === 0;
    if ($code !== 0) $res['error'] = 'données de départ : ' . $why($out);
}
if ($model && $count() > 0) {
    // mots de passe à essayer: ceux que le projet écrit dans ses données de départ ou annonce, puis les plus courants
    $words = [];
    foreach ([...glob('database/seeders/*.php'), ...glob('database/factories/*.php'), ...glob('database/seeds/*.php')] as $f)
        if (preg_match_all('/(?:Hash::make|bcrypt)\(\s*[\'"]([^\'"$]{4,64})[\'"]|[\'"]password[\'"]\s*=>\s*[\'"]([^\'"$]{4,64})[\'"]/', (string) file_get_contents($f), $m)) array_push($words, ...$m[1], ...$m[2]);
    if (preg_match_all('/(?:password|mot de passe)[^:=\n]{0,60}[:=]\s*(\S{4,64})/iu', $out, $m)) array_push($words, ...$m[1]);
    foreach (getenv() as $k => $v) if (preg_match('/^(SEED|DEMO|ADMIN)\w*PASSWORD$/', $k)) $words[] = $v;
    $words = array_slice(array_values(array_unique(array_filter([...$words, 'password', 'secret', '123456', '12345678', 'admin', 'admin123', 'password123', 'demo', 'test']))), 0, 25);
    $known = []; $by = []; $t = time();
    try {
        $key = (new $model)->getKeyName();
        foreach ($model::query()->withoutGlobalScopes()->orderBy($key)->limit(300)->get() as $u) {
            $has = $u->getAttributes(); $mail = array_key_exists('email', $has) ? (string) $u->getAttribute('email') : '';
            if (!filter_var($mail, FILTER_VALIDATE_EMAIL)) continue;
            $role = null;
            if (method_exists($u, 'getRoleNames')) { try { $role = $u->getRoleNames()->first(); } catch (Throwable) { /* tables de rôles absentes */ } }
            foreach (['role', 'type', 'user_type'] as $k) if ($role === null && array_key_exists($k, $has)) $role = $u->getAttribute($k);
            if ($role instanceof BackedEnum) $role = is_string($role->value) ? $role->value : $role->name; elseif ($role instanceof UnitEnum) $role = $role->name;
            if (($role === null || !is_string($role)) && !empty($has['is_admin'])) $role = 'admin';
            $role = is_string($role) && preg_match('/^[A-Za-zÀ-ÿ_ -]{2,30}$/u', $role) ? strtr($role, '-', '_') : '';
            if (($by[$role] ?? 0) >= 3 || count($res['accounts']) >= 12 || time() - $t > 40) continue;
            $hash = (string) $u->getAuthPassword();
            if (!array_key_exists($hash, $known)) {
                $known[$hash] = null;
                foreach ($words as $i => $w) if (password_verify($w, $hash)) { $known[$hash] = $w; unset($words[$i]); array_unshift($words, $w); break; }
            }
            if ($known[$hash] === null) continue;
            $by[$role] = ($by[$role] ?? 0) + 1; $res['accounts'][] = ['email' => $mail, 'pass' => $known[$hash], 'role' => $role];
            if ($role !== '') $say("- $mail ($role)");
            $say("$mail / {$known[$hash]}");
        }
    } catch (Throwable $e) { $res['error'] = $res['error'] ?: 'comptes : ' . mb_substr($e->getMessage(), 0, 300); }
}
// le simulateur apprend où cette application écoute (notifications de paiement)
$box = parse_url(getenv('HUB_SIM_URL') ?: '');
if (!empty($box['host']) && getenv('HUB_SIM_PORT') && ($s = @fsockopen($box['host'], $box['port'] ?? 80, $n, $e, 3))) {
    fwrite($s, "POST /_hello HTTP/1.1\r\nHost: hub-sim\r\nx-sim-port: " . getenv('HUB_SIM_PORT') . "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"); fread($s, 100); fclose($s);
}
$end();
