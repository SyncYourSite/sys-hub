<?php
// Chargé avant chaque programme PHP de l'application en mode debug (auto_prepend_file, voir hub-php.ini): un service externe
// dont l'adresse est écrite en dur dans le code ou dans un paquet (HUB_SIM_HOSTS: {"hôte": "http://faux service"}) est détourné
// vers son simulateur, sans changer le code du projet. curl_setopt_array est retirée de PHP par disable_functions, puis
// redonnée ici: Guzzle (donc Http:: de Laravel et la plupart des SDK, Mollie et AWS compris) et Stripe passent par elle.
// Les autres hôtes appelés à l'extérieur sont seulement signalés (nom d'hôte, rien d'autre). Même rôle que preload.mjs (Node).
if (PHP_VERSION_ID >= 80000 && !function_exists('curl_setopt_array') && function_exists('curl_setopt')) {
    /** Un réglage du hub: variable du conteneur, sinon env.json à côté (« artisan serve » peut retirer les variables à PHP). */
    function hub_sim_conf(string $k): string
    {
        static $f = null; $v = getenv($k); if ($v !== false && $v !== '') return $v;
        $f ??= json_decode(@file_get_contents(__DIR__ . '/env.json') ?: '{}', true) ?: [];
        return (string) ($f[$k] ?? '');
    }

    /** Où va vraiment cette adresse, ou null: elle reste telle quelle. */
    function hub_sim_url(string $url): ?string
    {
        static $map = null;
        $map ??= json_decode(hub_sim_conf('HUB_SIM_HOSTS') ?: '{}', true) ?: [];
        $u = parse_url($url); $h = strtolower($u['host'] ?? '');
        if ($h === '') return null;
        if (isset($map[$h])) return rtrim($map[$h], '/') . ($u['path'] ?? '/') . (isset($u['query']) ? '?' . $u['query'] : '');
        hub_sim_note($h);
        return null;
    }

    /** Un hôte extérieur, dit une seule fois par conteneur. */
    function hub_sim_note(string $h): void
    {
        $box = parse_url(hub_sim_conf('HUB_SIM_URL'));
        if (empty($box['host']) || !str_contains($h, '.') || $h === hub_sim_conf('HUB_SIM_ADDR') || preg_match('/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.0\.0\.0|\[)|(^|\.)(packagist\.org|getcomposer\.org)$/', $h)) return;
        $f = @fopen(sys_get_temp_dir() . '/hub-out-' . md5($h), 'x'); if (!$f) return; fclose($f);
        $s = @fsockopen($box['host'], $box['port'] ?? 80, $no, $err, 0.5); if (!$s) return;
        fwrite($s, "POST /_out HTTP/1.1\r\nHost: hub-sim\r\nContent-Length: " . strlen($h) . "\r\nConnection: close\r\n\r\n$h"); fclose($s);
    }

    function curl_setopt_array(CurlHandle $handle, array $options): bool
    {
        $to = is_string($options[CURLOPT_URL] ?? null) ? hub_sim_url($options[CURLOPT_URL]) : null;
        if ($to !== null) {
            $head = array_values(array_filter((array) ($options[CURLOPT_HTTPHEADER] ?? []), fn ($x) => !preg_match('/^host\s*:/i', (string) $x)));
            // le port où ce service écoute: le simulateur y renvoie ses notifications (webhooks)
            if (hub_sim_conf('HUB_SIM_PORT') !== '') $head[] = 'x-sim-port: ' . hub_sim_conf('HUB_SIM_PORT');
            unset($options[CURLOPT_PORT], $options[CURLOPT_PROTOCOLS], $options[CURLOPT_HTTP_VERSION]);
            $options[CURLOPT_URL] = $to; $options[CURLOPT_HTTPHEADER] = $head;
        }
        foreach ($options as $k => $v) if (!curl_setopt($handle, $k, $v)) return false;
        return true;
    }
}
