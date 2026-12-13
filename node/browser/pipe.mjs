#!/usr/bin/env node
// Relais d'une connexion du hub (stdin/stdout de « docker exec -i ») vers la page de visionnage du conteneur, rien d'autre.
import { connect } from 'node:net';
const s = connect(Number(process.env.VIEW_PORT || 3000), '127.0.0.1');
process.stdin.pipe(s); s.pipe(process.stdout);
process.stdin.on('end', () => s.end());
s.on('error', () => process.exit(1)); s.on('close', () => process.exit(0));
