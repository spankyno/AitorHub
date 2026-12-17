// Comprueba que las URLs del catálogo responden. Uso: `npm run check-links`.
// Lo ejecuta el workflow mensual (.github/workflows/link-check.yml). Sale con código 1 si alguna está caída.
//
// Qué cuenta como fallo: error de red/DNS/timeout, 5xx y 4xx "reales" (404, 410…), tras reintentos.
// Avisos (no fallan): 401/403/429 (muchos hosts bloquean peticiones automáticas) y redirecciones a otro dominio.
// Limitación: una página "aparcada" que devuelva 200 no se detecta.
import fs from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const USER_AGENT = 'Mozilla/5.0 (compatible; AitorHubLinkCheck/1.0; +https://aitorhub.vercel.app)';
const BLOCKED_STATUSES = new Set([401, 403, 429]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Petición siguiendo redirecciones a mano y guardando las cookies de cada host,
// como haría un navegador. Sin esto, las apps con Clerk en modo desarrollo
// (visor-gpx, renombraitor, planificador-de-gastos) entran en bucle: la app
// redirige al handshake de Clerk, Clerk devuelve a la app fijando cookies de
// sesión, y como fetch no las guarda ni las reenvía, la app vuelve a redirigir
// al handshake hasta agotar el límite («redirect count exceeded»).
// Las cookies solo viven durante la comprobación de esa URL y solo se envían
// al host que las fijó.
const request = async (url, method, timeoutMs) => {
  const jar = new Map(); // host -> Map(nombre -> valor)
  let current = url;
  let currentMethod = method;

  for (let hop = 0; hop <= 10; hop++) {
    const { host } = new URL(current);
    const cookies = jar.get(host);
    const response = await fetch(current, {
      method: currentMethod,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'user-agent': USER_AGENT,
        accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
        ...(cookies?.size
          ? { cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; ') }
          : {}),
      },
    });

    for (const setCookie of response.headers.getSetCookie?.() ?? []) {
      const pair = setCookie.split(';', 1)[0];
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      if (!jar.has(host)) jar.set(host, new Map());
      jar.get(host).set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }

    const location = response.headers.get('location');
    await response.body?.cancel().catch(() => {}); // solo importa el estado, no el cuerpo
    if (response.status < 300 || response.status >= 400 || !location) {
      return { status: response.status, url: current };
    }
    if (response.status === 303) currentMethod = 'GET';
    current = new URL(location, current).href;
  }
  throw new Error('demasiadas redirecciones (bucle)');
};

/**
 * @returns {Promise<{url: string, level: 'ok'|'warn'|'fail', status: number|null, note: string}>}
 */
export const checkUrl = async (url, { timeoutMs = 20_000, retries = 2, retryDelayMs = 1_500 } = {}) => {
  let result = { url, level: 'fail', status: null, note: 'sin respuesta' };

  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await sleep(retryDelayMs * attempt);
    try {
      let response;
      try {
        response = await request(url, 'HEAD', timeoutMs);
      } catch {
        // Algunos hosts cortan la conexión ante un HEAD (fetch lanza TypeError)
        // aunque la página exista: se confirma con GET antes de darla por caída.
        response = await request(url, 'GET', timeoutMs);
      }
      // Muchos servidores rechazan HEAD (o responden distinto): se confirma con GET.
      if (response.status >= 400) response = await request(url, 'GET', timeoutMs);

      const { status } = response;
      if (status >= 200 && status < 300) {
        const moved = new URL(response.url).host !== new URL(url).host;
        return moved
          ? { url, level: 'warn', status, note: `redirige a otro dominio: ${new URL(response.url).host}` }
          : { url, level: 'ok', status, note: '' };
      }
      if (BLOCKED_STATUSES.has(status)) {
        return { url, level: 'warn', status, note: 'el servidor rechaza peticiones automáticas; revisar a mano' };
      }
      result = { url, level: 'fail', status, note: `HTTP ${status}` };
      if (status < 500) return result; // 404, 410…: no tiene sentido reintentar
    } catch (error) {
      // El detalle útil va en error.cause (ECONNRESET, ENOTFOUND, UND_ERR_…);
      // error.name a secas es «TypeError» y no dice nada en la incidencia.
      const cause = error?.cause;
      const reason =
        error?.name === 'TimeoutError'
          ? 'timeout'
          : [cause?.code, cause?.message ?? error?.message].filter(Boolean).join(': ') || 'error de red';
      result = { url, level: 'fail', status: null, note: String(reason) };
    }
  }
  return result;
};

const mapPool = async (items, limit, fn) => {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
};

const main = async () => {
  const { createServer } = await import('vite');
  const server = await createServer({
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
  });

  let targets;
  try {
    const { LINKS, FOOTER_LINKS } = await server.ssrLoadModule('/constants.ts');
    targets = [
      ...LINKS.map((link) => ({ name: link.title, url: link.url })),
      { name: 'Footer · Blog', url: FOOTER_LINKS.blog },
      { name: 'Footer · Contacto', url: FOOTER_LINKS.contacto },
    ].filter((t) => t.url.startsWith('https://'));
  } finally {
    await server.close();
  }
  targets = targets.filter((t, i) => targets.findIndex((o) => o.url === t.url) === i);

  const options = {
    retries: Number(process.env.LINKCHECK_RETRIES ?? 2),
    timeoutMs: Number(process.env.LINKCHECK_TIMEOUT_MS ?? 20_000),
    // Es un job mensual: esperar 5 s y 10 s entre reintentos no cuesta nada
    // y evita dar por caído un host con un corte momentáneo.
    retryDelayMs: 5_000,
  };
  console.log(`Comprobando ${targets.length} URLs…`);
  const results = await mapPool(targets, 6, async (target) => ({ ...target, ...(await checkUrl(target.url, options)) }));

  const fails = results.filter((r) => r.level === 'fail');
  const warns = results.filter((r) => r.level === 'warn');
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const summary = `${results.length - fails.length - warns.length} correctas · ${plural(warns.length, 'aviso', 'avisos')} · ${plural(fails.length, 'caída', 'caídas')}`;
  for (const r of warns) console.warn(`⚠  ${r.name} — ${r.url} — ${r.note}`);
  for (const r of fails) console.error(`✗  ${r.name} — ${r.url} — ${r.note}`);
  console.log(`\n${summary}`);

  // El detalle puede venir de un servidor externo: se neutraliza antes de ponerlo en una tabla Markdown (informe/incidencia).
  const cell = (text) =>
    String(text)
      .replace(/[\r\n]+/g, ' ')
      .replace(/[<>`|\\]/g, (c) => `&#${c.charCodeAt(0)};`)
      .slice(0, 200);
  const table = (rows) =>
    ['| Herramienta | URL | Detalle |', '|---|---|---|', ...rows.map((r) => `| ${cell(r.name)} | ${cell(r.url)} | ${cell(r.note)} |`)].join('\n');
  const report = [
    `## Comprobación de enlaces (${new Date().toISOString().slice(0, 10)})`,
    '',
    `${results.length} URLs: ${summary}.`,
    fails.length ? `\n### Caídas\n\n${table(fails)}` : '',
    warns.length ? `\n### Avisos (revisar a mano)\n\n${table(warns)}` : '',
    '',
  ].join('\n');

  if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, report);
  if (fails.length > 0) {
    await fs.writeFile('link-report.md', report);
    process.exit(1);
  }
};

// Solo se ejecuta al lanzarlo directamente (los tests importan checkUrl sin disparar la comprobación).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
