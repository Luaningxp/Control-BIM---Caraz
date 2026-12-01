// =====================================================================
// Edge Function "revizto" (Supabase) · Dashboard de issues de Revizto
//
// Conecta la app con la API v5 de Revizto y copia los issues del proyecto
// elegido a la tabla public.revizto_issues (sql/022_revizto_issues.sql).
//
// Seguridad:
//  - Los tokens de Revizto se guardan en public.revizto_secreto, que la app
//    no puede leer (solo esta función, con la service role).
//  - Acciones de usuario: solo admin / coordinador BIM (rol en perfiles).
//  - Tarea diaria: cabecera x-cron-secret = revizto_secreto.cron_secret.
//  - Opcional: si se registró una app en el Developer Portal de Revizto,
//    poner REVIZTO_CLIENT_ID, REVIZTO_CLIENT_SECRET y REVIZTO_REDIRECT_URI en
//    Supabase > Edge Functions > Secrets. Sin ellos se usa el "código de acceso".
//
// Despliegue: Supabase > Edge Functions > Deploy new function > nombre "revizto",
// pegar este archivo y DESACTIVAR "Verify JWT" (la función valida al usuario).
// =====================================================================
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const CLIENT_ID = Deno.env.get('REVIZTO_CLIENT_ID') || '';
const CLIENT_SECRET = Deno.env.get('REVIZTO_CLIENT_SECRET') || '';
const REDIRECT_URI = Deno.env.get('REVIZTO_REDIRECT_URI') || '';

const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

const CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
    'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

class ErrorApp extends Error {
    status: number;
    constructor(msg: string, status = 400) { super(msg); this.status = status; }
}

// ---------------------------------------------------------------------
// Autorización
// ---------------------------------------------------------------------
async function esCron(req: Request): Promise<boolean> {
    const s = req.headers.get('x-cron-secret');
    if (!s) return false;
    const { data } = await db.from('revizto_secreto').select('cron_secret').eq('id', 1).maybeSingle();
    return !!data?.cron_secret && data.cron_secret === s;
}

async function adminDe(req: Request): Promise<string> {
    const jwt = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    if (!jwt) throw new ErrorApp('Inicia sesión en la app.', 401);
    const { data: u, error } = await db.auth.getUser(jwt);
    if (error || !u?.user) throw new ErrorApp('Sesión no válida. Vuelve a iniciar sesión.', 401);
    const { data: p } = await db.from('perfiles').select('rol, dado_de_baja_en').eq('id', u.user.id).maybeSingle();
    const rol = String(p?.rol || '').trim().toLowerCase();
    if (p?.dado_de_baja_en || !['admin', 'coordinador_bim'].includes(rol)) {
        throw new ErrorApp('Solo un administrador puede hacer esto.', 403);
    }
    return u.user.id;
}

// ---------------------------------------------------------------------
// Revizto: tokens y llamadas
// ---------------------------------------------------------------------
const REGION_OK = /^[a-z0-9-]{2,30}$/;
const apiBase = (region: string) => `https://api.${region}.revizto.com/v5`;

async function leerConfig() {
    const { data } = await db.from('revizto_config').select('*').eq('id', 1).maybeSingle();
    return data || {};
}

async function pedirToken(region: string, params: Record<string, string>) {
    const form = new URLSearchParams(params);
    if (CLIENT_ID) form.set('client_id', CLIENT_ID);
    if (CLIENT_SECRET) form.set('client_secret', CLIENT_SECRET);
    if (REDIRECT_URI && params.grant_type === 'authorization_code') form.set('redirect_uri', REDIRECT_URI);
    const r = await fetch(`${apiBase(region)}/oauth2`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
        body: form.toString()
    });
    const txt = await r.text();
    let d: any = {};
    try { d = JSON.parse(txt); } catch { /* respuesta no JSON */ }
    const tok = d.access_token || d.data?.access_token;
    if (!r.ok || !tok) {
        throw new ErrorApp(`Revizto rechazó el código o el token (HTTP ${r.status}): ${(d.message || d.error_description || d.error || txt).toString().slice(0, 200)}`);
    }
    const src = d.access_token ? d : d.data;
    const expira = new Date(Date.now() + (Number(src.expires_in) || 3600) * 1000).toISOString();
    const fila: Record<string, unknown> = { id: 1, access_token: src.access_token, expira_en: expira };
    if (src.refresh_token) fila.refresh_token = src.refresh_token;
    const { error } = await db.from('revizto_secreto').update(fila).eq('id', 1);
    if (error) throw new ErrorApp('No se pudo guardar el token: ' + error.message, 500);
    return src.access_token as string;
}

async function tokenVigente(region: string, forzar = false): Promise<string> {
    const { data: s } = await db.from('revizto_secreto').select('access_token, refresh_token, expira_en').eq('id', 1).maybeSingle();
    if (!s?.refresh_token && !s?.access_token) throw new ErrorApp('Revizto no está conectado. Conéctalo en Configuración.', 409);
    const vence = s.expira_en ? new Date(s.expira_en).getTime() : 0;
    if (!forzar && s.access_token && vence - Date.now() > 120000) return s.access_token;
    if (!s.refresh_token) throw new ErrorApp('La sesión con Revizto venció. Vuelve a conectar en Configuración.', 409);
    return await pedirToken(region, { grant_type: 'refresh_token', refresh_token: s.refresh_token });
}

async function apiGet(region: string, ruta: string): Promise<any> {
    let token = await tokenVigente(region);
    for (let intento = 0; intento < 2; intento++) {
        const r = await fetch(apiBase(region) + ruta, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
        if (r.status === 401 && intento === 0) { token = await tokenVigente(region, true); continue; }
        const txt = await r.text();
        let d: any;
        try { d = JSON.parse(txt); } catch { throw new ErrorApp(`Revizto respondió algo inesperado en ${ruta} (HTTP ${r.status}).`, 502); }
        if (!r.ok || (typeof d.result === 'number' && d.result !== 0)) {
            throw new ErrorApp(`Revizto: ${d.message || 'error'} (HTTP ${r.status}, ${ruta.split('?')[0]})`, 502);
        }
        return d.data ?? d;
    }
    throw new ErrorApp('Revizto no aceptó el token.', 502);
}

/** Primer arreglo dentro de la respuesta (Revizto usa data, entities, items...). */
function lista(d: any): any[] {
    if (Array.isArray(d)) return d;
    for (const k of ['data', 'entities', 'items', 'issues', 'projects', 'list']) {
        if (Array.isArray(d?.[k])) return d[k];
    }
    for (const v of Object.values(d || {})) if (Array.isArray(v)) return v as any[];
    return [];
}

// ---------------------------------------------------------------------
// Proyectos
// ---------------------------------------------------------------------
async function listarProyectos(region: string) {
    const lic = lista(await apiGet(region, '/user/licenses'));
    const out: { uuid: string; nombre: string; licencia: string }[] = [];
    for (const l of lic) {
        const luuid = l.uuid || l.id;
        if (!luuid) continue;
        for (let page = 0; page < 20; page++) {
            const d = await apiGet(region, `/project/list/${encodeURIComponent(luuid)}/paged?page=${page}`);
            const ps = lista(d);
            ps.forEach((p: any) => out.push({ uuid: p.uuid, nombre: p.title || p.name || p.uuid, licencia: l.name || l.title || '' }));
            const paginas = Number(d?.pages ?? d?.totalPages ?? 0);
            if (!ps.length || (paginas && page + 1 >= paginas)) break;
        }
    }
    return out.filter(p => p.uuid);
}

// ---------------------------------------------------------------------
// Normalizar un issue de Revizto (los campos llegan como valor o {value})
// ---------------------------------------------------------------------
const v = (x: any): any => (x && typeof x === 'object' && !Array.isArray(x) && 'value' in x) ? x.value : x;
const primero = (o: any, claves: string[]) => {
    for (const k of claves) { const r = v(o?.[k]); if (r !== undefined && r !== null && r !== '') return r; }
    return null;
};
const texto = (x: any): string | null => {
    x = v(x);
    if (x == null || x === '') return null;
    if (typeof x === 'object') {
        const nombre = [x.firstname || x.firstName, x.lastname || x.lastName].filter(Boolean).join(' ');
        return String(nombre || x.name || x.title || x.email || x.abbr || x.value || JSON.stringify(x));
    }
    return String(x);
};
const fecha = (x: any): string | null => {
    x = v(x);
    if (!x) return null;
    if (typeof x === 'number') return new Date(x < 1e12 ? x * 1000 : x).toISOString();
    const s = String(x).trim().replace(' ', 'T');
    const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) || s.length <= 10 ? s : s + 'Z');
    return isNaN(d.getTime()) ? null : d.toISOString();
};
const sinTildes = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

function etiquetas(raw: any): string[] {
    let t = v(raw);
    if (typeof t === 'string') t = t.split(/[,;]/);
    if (!Array.isArray(t)) return [];
    return [...new Set(t.map((x: any) => texto(x)).filter(Boolean).map((s: string) => s.trim()).filter(Boolean))];
}

function normalizar(i: any, previo: Map<string, string | null>) {
    const tags = etiquetas(i.tags ?? i.tag);
    const subcontratas: string[] = [], tipos: string[] = [];
    let especialista: string | null = null;
    for (const t of tags) {
        const m = t.match(/^([ABC])\s*-\s*(.+)$/i);
        if (!m) continue;
        const letra = m[1].toUpperCase(), resto = m[2].trim();
        if (letra === 'A') subcontratas.push(resto);
        else if (letra === 'B') tipos.push(resto);
        else {
            // "C-REQ. ESPECIALISTAS" / "C-NO REQ. ESPECIALISTAS" (también "requiere" / "no requiere")
            const n = sinTildes(resto);
            if (/^no\b/.test(n) || /\bno\s+req/.test(n)) especialista = 'No';
            else if (/\breq/.test(n) && especialista !== 'No') especialista = 'Sí';
        }
    }
    const estadoObj = i.customStatus && typeof v(i.customStatus) === 'object' ? v(i.customStatus) : null;
    const estado = texto(estadoObj?.name ?? estadoObj?.title) || texto(primero(i, ['customStatusName', 'statusName', 'status', 'statusAuto'])) || 'Sin estado';
    const cerrado = /closed|cerrad/i.test(estado) || (estadoObj && /closed|cerrad/i.test(String(estadoObj.category || estadoObj.type || '')));
    const uuid = String(v(i.uuid) || v(i.id));
    const actualizado = fecha(primero(i, ['updated', 'updatedAt', 'modified', 'lastModified']));
    let cerradoEn = fecha(primero(i, ['closed', 'closedAt', 'closeDate', 'dateClosed']));
    if (cerrado && !cerradoEn) cerradoEn = previo.get(uuid) || actualizado || new Date().toISOString();
    if (!cerrado) cerradoEn = null;
    const venceIso = fecha(primero(i, ['deadline', 'dueDate', 'due']));
    const selloObj = v(i.stamp);
    return {
        uuid,
        numero: Number(v(i.id)) || null,
        titulo: texto(primero(i, ['title', 'name'])),
        estado,
        cerrado: !!cerrado,
        prioridad: texto(primero(i, ['priority'])) || 'Sin prioridad',
        asignado: texto(primero(i, ['assignee', 'assignedTo', 'assigned'])),
        autor: texto(primero(i, ['reporter', 'author', 'createdBy', 'creator'])),
        sello: texto(primero(i, ['stampAbbr'])) || (selloObj && typeof selloObj === 'object' ? texto(selloObj.abbr ?? selloObj.key) : null),
        sello_nombre: texto(primero(i, ['stampTitle', 'stampName'])) || (selloObj && typeof selloObj === 'object' ? texto(selloObj.title ?? selloObj.name) : null),
        tags, subcontratas, tipos, especialista,
        creado: fecha(primero(i, ['created', 'createdAt', 'dateCreated'])),
        actualizado,
        vence: venceIso ? venceIso.slice(0, 10) : null,
        cerrado_en: cerradoEn,
        datos: i
    };
}

// ---------------------------------------------------------------------
// Sincronizar
// ---------------------------------------------------------------------
async function sincronizar(origen: string) {
    const cfg = await leerConfig();
    if (!cfg.region || !cfg.proyecto_uuid) throw new ErrorApp('Falta elegir el proyecto de Revizto en Configuración.', 409);
    const t0 = Date.now();
    const inicio = new Date().toISOString();
    try {
        const { data: prev } = await db.from('revizto_issues').select('uuid, cerrado_en');
        const previo = new Map<string, string | null>((prev || []).map((r: any) => [r.uuid, r.cerrado_en]));

        const LIM = 100;
        const filas: any[] = [];
        let paginas = 0, ejemplo: string[] = [];
        for (let page = 0; page < 200; page++) {
            const q = `limit=${LIM}&page=${page}&sendFullIssueData=true&customFields[]=tags&customFields[]=type`;
            const d = await apiGet(cfg.region, `/project/${encodeURIComponent(cfg.proyecto_uuid)}/issue-filter/filter?${q}`);
            const items = lista(d);
            paginas++;
            if (page === 0 && items[0]) ejemplo = Object.keys(items[0]).sort();
            items.forEach((i: any) => filas.push({ ...normalizar(i, previo), sincronizado_en: inicio }));
            const total = Number(d?.pages ?? 0);
            if (items.length < LIM || (total && page + 1 >= total)) break;
        }

        for (let k = 0; k < filas.length; k += 300) {
            const { error } = await db.from('revizto_issues').upsert(filas.slice(k, k + 300), { onConflict: 'uuid' });
            if (error) throw new ErrorApp('No se pudieron guardar los issues: ' + error.message, 500);
        }
        // Lo que ya no está en Revizto (borrado) sale del dashboard
        await db.from('revizto_issues').delete().lt('sincronizado_en', inicio);

        const detalle = { origen, issues: filas.length, paginas, segundos: Math.round((Date.now() - t0) / 100) / 10, campos_ejemplo: ejemplo };
        await db.from('revizto_config').update({ ultima_sync: new Date().toISOString(), ultima_sync_estado: 'ok', ultima_sync_detalle: detalle }).eq('id', 1);
        return detalle;
    } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await db.from('revizto_config').update({ ultima_sync: new Date().toISOString(), ultima_sync_estado: 'error: ' + msg.slice(0, 300), ultima_sync_detalle: { origen } }).eq('id', 1);
        throw e;
    }
}

// ---------------------------------------------------------------------
// Entrada
// ---------------------------------------------------------------------
Deno.serve(async (req) => {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
    if (req.method !== 'POST') return json({ error: 'Usa POST.' }, 405);
    try {
        const body = await req.json().catch(() => ({}));
        const accion = String(body.accion || '');

        if (await esCron(req)) {
            if (accion !== 'sincronizar') throw new ErrorApp('Acción no permitida.', 403);
            return json({ ok: true, ...(await sincronizar('diaria')) });
        }

        const uid = await adminDe(req);

        if (accion === 'conectar') {
            const region = String(body.region || '').trim().toLowerCase();
            const codigo = String(body.codigo || '').trim();
            if (!REGION_OK.test(region)) throw new ErrorApp('Región no válida.');
            if (!codigo) throw new ErrorApp('Pega el código de acceso de Revizto.');
            await pedirToken(region, { grant_type: 'authorization_code', code: codigo });
            await db.from('revizto_config').update({ region, conectado_por: uid, conectado_en: new Date().toISOString() }).eq('id', 1);
            return json({ ok: true, proyectos: await listarProyectos(region) });
        }

        const cfg = await leerConfig();
        if (accion === 'proyectos') {
            if (!cfg.region) throw new ErrorApp('Revizto no está conectado.', 409);
            return json({ ok: true, proyectos: await listarProyectos(cfg.region) });
        }
        if (accion === 'elegir_proyecto') {
            const uuid = String(body.uuid || '').trim();
            if (!uuid) throw new ErrorApp('Elige un proyecto.');
            const cambia = uuid !== cfg.proyecto_uuid;
            await db.from('revizto_config').update({ proyecto_uuid: uuid, proyecto_nombre: String(body.nombre || uuid).slice(0, 200) }).eq('id', 1);
            if (cambia) await db.from('revizto_issues').delete().neq('uuid', '');
            return json({ ok: true, ...(await sincronizar('al elegir proyecto')) });
        }
        if (accion === 'sincronizar') return json({ ok: true, ...(await sincronizar('botón')) });
        if (accion === 'desconectar') {
            await db.from('revizto_secreto').update({ access_token: null, refresh_token: null, expira_en: null }).eq('id', 1);
            await db.from('revizto_config').update({ conectado_por: null, conectado_en: null }).eq('id', 1);
            return json({ ok: true });
        }
        throw new ErrorApp('Acción desconocida.');
    } catch (e) {
        const status = e instanceof ErrorApp ? e.status : 500;
        return json({ error: e instanceof Error ? e.message : String(e) }, status);
    }
});
