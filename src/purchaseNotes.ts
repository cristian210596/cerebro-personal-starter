// Notas de compra (V00)
// ---------------------
// Cristian dicta desde el Atajo "acabo de comprar X" (skill Cerebro -> tool save_purchase_note).
// La nota guarda fecha/hora y lo que dijo, pero NO es un movimiento (no suma en reportes, así no
// hay duplicados). Cuando entra el movimiento real (notificación del banco, Mercado Pago, resumen
// de tarjeta, ticket o gasto manual) se busca la nota compatible y se vincula:
//   - movimiento ya consolidado  -> se le agrega el detalle a la descripción (y la categoría si
//     tenía "Otros"/vacía), con updateMovement, que además sincroniza Notion.
//   - fila importada pendiente   -> queda anotada en raw_json.nota_compra (list_pending la muestra)
//     y si la nota trae categoría se clasifica sola (crea el movimiento y se sincroniza a Notion).
// Solo se vincula sola si el monto coincide y no hay otro candidato parecido; si hay duda queda
// "a_confirmar" con los candidatos, para que Cristian elija (resolve_purchase_note).

import { supabase } from './supabaseClient.js';
import { updateMovement } from './movementEditor.js';

const TZ = 'America/Argentina/Buenos_Aires';
const TABLE = 'finanzas_notas_compra';
const DAYS_BEFORE = 1;      // el movimiento puede tener fecha del día anterior (compra cerca de medianoche)
const DAYS_AFTER = 3;       // o hasta 3 días después (acreditación / fin de semana)
const AUTO_SCORE = 0.75;    // mínimo para vincular sola (además exige monto exacto)
const SUGGEST_SCORE = 0.45; // mínimo para proponer como candidato
const AUTO_GAP = 0.15;      // distancia mínima con el segundo candidato para vincular sola
const ORPHAN_DAYS = 45;     // sin movimiento después de esto -> huérfana (probable efectivo)
const HOUR_WINDOW_MS = 45 * 60_000;

export type PurchaseNoteInput = {
  texto?: string;
  monto?: number | string | null;
  moneda?: string | null;
  comercio?: string | null;
  medio_pago?: string | null;
  categoria?: string | null;
  subcategoria?: string | null;
  cuotas?: number | string | null;
  fecha_hora?: string | null;
  fuente?: string | null;
};

type Candidate = {
  kind: 'movimiento' | 'importado';
  id: string;
  created_at: string | null;
  fecha: string | null;
  monto: number;
  moneda: string;
  tipo: string;
  descripcion: string;
  comercio: string;
  categoria: string | null;
  medio: string;
  cuota_actual: number | null;
  cuotas_totales: number | null;
  estado: string | null;
  movimiento_importado_id: string | null;
  raw_json: any;
};

type Scored = { cand: Candidate; score: number; exact: boolean; reasons: string[] };

// ---------- helpers ----------

function norm(value: any) {
  return String(value ?? '')
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function cleanText(value: any): string | null {
  const t = String(value ?? '').replace(/\s+/g, ' ').trim();
  return t || null;
}

function round2(n: number) { return Math.round(n * 100) / 100; }

function toNumber(value: any): number | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  // Acepta "8.500,50" / "8500.5" / "$ 8.500"
  let t = String(value).replace(/[^\d.,-]/g, '');
  if (t.includes(',') && t.includes('.')) t = t.lastIndexOf(',') > t.lastIndexOf('.') ? t.replace(/\./g, '').replace(',', '.') : t.replace(/,/g, '');
  else if (t.includes(',')) t = t.replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+$/.test(t)) t = t.replace(/\./g, '');
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

export function localDate(d: Date) {
  return d.toLocaleDateString('en-CA', { timeZone: TZ }); // YYYY-MM-DD
}

function localDateTime(d: Date) {
  return d.toLocaleString('es-AR', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function shiftDate(date: string, days: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function dayDiff(a: string, b: string) {
  return Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000);
}

// "YYYY-MM-DD" o "YYYY-MM-DD HH:mm" sin zona = hora de Argentina. ISO con zona se respeta.
export function parseFechaHora(value: any, now = new Date()): Date {
  const raw = cleanText(value);
  if (!raw) return now;
  const m = raw.match(/^(\d{4}-\d{2}-\d{2})(?:[ T](\d{1,2}):(\d{2}))?$/);
  let d: Date;
  if (m) {
    const hh = m[2] ? m[2].padStart(2, '0') : '12';
    const mm = m[3] || '00';
    d = new Date(`${m[1]}T${hh}:${mm}:00-03:00`);
  } else {
    d = new Date(raw);
  }
  if (Number.isNaN(d.getTime())) throw new Error(`fecha_hora inválida: "${raw}". Usar YYYY-MM-DD HH:mm (hora Argentina) o ISO.`);
  if (d.getTime() > now.getTime() + 10 * 60_000) throw new Error('fecha_hora está en el futuro.');
  if (now.getTime() - d.getTime() > 120 * 86400000) throw new Error('fecha_hora tiene más de 120 días: para algo tan viejo usar add_manual_expense o update_movement.');
  return d;
}

function isUselessCategory(value: any) {
  const v = norm(value);
  return !v || /^sin categor/.test(v) || /^otros?( sin identificar)?$/.test(v);
}

// Familias de medio de pago para comparar "con la de MP" contra "MERPAGO*..." / proveedor "Mercado Pago".
function payFamilies(...values: any[]): Set<string> {
  const t = ` ${norm(values.filter(Boolean).join(' '))} `;
  const f = new Set<string>();
  if (/ (mp|mercado ?pago|merpago|mercadopago) /.test(t)) f.add('mp');
  if (/ visa /.test(t)) f.add('visa');
  if (/ (master|mastercard) /.test(t)) f.add('master');
  if (/ (amex|american express) /.test(t)) f.add('amex');
  if (/ galicia /.test(t)) f.add('galicia');
  if (/ (efectivo|cash) /.test(t)) f.add('efectivo');
  if (/ (uala) /.test(t)) f.add('uala');
  if (/ (naranja) /.test(t)) f.add('naranja');
  if (/ (brubank) /.test(t)) f.add('brubank');
  return f;
}

const STOPWORDS = new Set(['acabo', 'compre', 'comprar', 'pague', 'pagar', 'gaste', 'gastar', 'con', 'una', 'uno', 'unos', 'unas', 'del', 'los', 'las', 'para', 'que', 'por', 'pesos', 'mil', 'tarjeta', 'credito', 'debito', 'mercado', 'pago', 'hoy', 'recien', 'cosas', 'algo', 'cerebro', 'ahora', 'nota', 'anota', 'anotame']);

function noteTokens(note: any): { tokens: string[]; fromComercio: boolean } {
  const fromC = norm(note.comercio).split(' ').filter((w: string) => w.length >= 3 && !STOPWORDS.has(w));
  if (fromC.length) return { tokens: fromC, fromComercio: true };
  const fromT = norm(note.texto).split(' ').filter((w: string) => w.length >= 4 && !STOPWORDS.has(w) && !/^\d+$/.test(w));
  return { tokens: fromT, fromComercio: false };
}

export function appendNoteToDescription(desc: string | null | undefined, noteText: string | null | undefined) {
  const d = cleanText(desc) || '';
  const t = cleanText(noteText);
  if (!t) return d;
  if (norm(d).includes(norm(t))) return d;
  return (d ? `${d} — Nota: ${t}` : `Nota: ${t}`).slice(0, 800);
}

// ---------- candidatos ----------

function isOutflowMovement(m: any) {
  const tipo = norm(m.tipo);
  const monto = Number(m.monto || 0);
  if (tipo === 'gasto') return true;
  if (tipo === 'transferencia') return monto < 0;
  return false;
}

function isOutflowImported(r: any) {
  const tipo = norm(r.tipo);
  const monto = Number(r.monto || 0);
  if (tipo === 'gasto') return !(r.tarjeta && monto < 0); // línea negativa de tarjeta = devolución
  if (tipo === 'transferencia') return monto < 0;
  return false;
}

async function loadTaken() {
  const { data, error } = await supabase
    .from(TABLE)
    .select('id, movimiento_id, importado_id')
    .or('movimiento_id.not.is.null,importado_id.not.is.null')
    .limit(5000);
  if (error) throw error;
  const mov = new Map<string, string>();
  const imp = new Map<string, string>();
  for (const r of data || []) {
    if (r.movimiento_id) mov.set(r.movimiento_id, r.id);
    if (r.importado_id) imp.set(r.importado_id, r.id);
  }
  return { mov, imp };
}

async function loadCandidates(note: any, taken: { mov: Map<string, string>; imp: Map<string, string> }): Promise<Candidate[]> {
  const start = shiftDate(note.fecha_local, -DAYS_BEFORE);
  const end = shiftDate(note.fecha_local, DAYS_AFTER);
  const out: Candidate[] = [];

  const { data: movs, error: movErr } = await supabase
    .from('finanzas_movimientos')
    .select('id, created_at, fecha_movimiento, tipo, monto, moneda, descripcion, comercio, categoria_financiera, medio_pago, tarjeta, banco_billetera, cuota_actual, cuotas_totales, cuotas, estado, movimiento_importado_id')
    .gte('fecha_movimiento', start)
    .lte('fecha_movimiento', end)
    .limit(500);
  if (movErr) throw movErr;
  for (const m of movs || []) {
    if (!isOutflowMovement(m)) continue;
    if (norm(m.estado) === 'anulado') continue;
    if (taken.mov.has(m.id) && taken.mov.get(m.id) !== note.id) continue;
    if (m.movimiento_importado_id && taken.imp.has(m.movimiento_importado_id) && taken.imp.get(m.movimiento_importado_id) !== note.id) continue;
    if (m.cuota_actual != null && Number(m.cuota_actual) > 1) continue;
    out.push({
      kind: 'movimiento', id: m.id, created_at: m.created_at || null, fecha: m.fecha_movimiento,
      monto: Number(m.monto || 0), moneda: String(m.moneda || 'ARS').toUpperCase(), tipo: m.tipo,
      descripcion: m.descripcion || '', comercio: m.comercio || '', categoria: m.categoria_financiera || null,
      medio: [m.medio_pago, m.tarjeta, m.banco_billetera, m.descripcion].filter(Boolean).join(' '),
      cuota_actual: m.cuota_actual ?? null, cuotas_totales: m.cuotas_totales ?? m.cuotas ?? null,
      estado: m.estado || null, movimiento_importado_id: m.movimiento_importado_id || null, raw_json: null
    });
  }

  const { data: imps, error: impErr } = await supabase
    .from('finanzas_movimientos_importados')
    .select('id, created_at, fecha_movimiento, tipo, monto, moneda, descripcion_original, comercio_detectado, tarjeta, proveedor, cuota_actual, cuotas_totales, estado, movimiento_id, categoria_sugerida, raw_json')
    .is('movimiento_id', null)
    .in('estado', ['pendiente_revision', 'clasificado'])
    .gte('fecha_movimiento', start)
    .lte('fecha_movimiento', end)
    .limit(500);
  if (impErr) throw impErr;
  for (const r of imps || []) {
    if (!isOutflowImported(r)) continue;
    if (taken.imp.has(r.id) && taken.imp.get(r.id) !== note.id) continue;
    if (r.raw_json?.nota_compra?.id && r.raw_json.nota_compra.id !== note.id) continue;
    if (r.cuota_actual != null && Number(r.cuota_actual) > 1) continue;
    out.push({
      kind: 'importado', id: r.id, created_at: r.created_at || null, fecha: r.fecha_movimiento,
      monto: Number(r.monto || 0), moneda: String(r.moneda || 'ARS').toUpperCase(), tipo: r.tipo,
      descripcion: r.descripcion_original || '', comercio: r.comercio_detectado || '', categoria: r.categoria_sugerida || null,
      medio: [r.tarjeta, r.proveedor, r.descripcion_original].filter(Boolean).join(' '),
      cuota_actual: r.cuota_actual ?? null, cuotas_totales: r.cuotas_totales ?? null,
      estado: r.estado || null, movimiento_importado_id: null, raw_json: r.raw_json || {}
    });
  }
  return out;
}

export function scoreCandidate(note: any, c: Candidate): Scored | null {
  const reasons: string[] = [];
  let score = 0;
  let exact = false;
  const noteCur = String(note.moneda || 'ARS').toUpperCase();
  if (c.moneda && noteCur && c.moneda !== noteCur) return null;
  const amount = Math.abs(c.monto);
  const noteMonto = note.monto != null ? Math.abs(Number(note.monto)) : null;

  if (noteMonto) {
    const targets = [noteMonto];
    if (c.cuotas_totales && Number(c.cuotas_totales) > 1) targets.push(noteMonto / Number(c.cuotas_totales));
    if (note.cuotas && Number(note.cuotas) > 1) targets.push(noteMonto / Number(note.cuotas));
    exact = targets.some(t => Math.abs(amount - t) <= Math.max(1, t * 0.01));
    const approx = !exact && targets.some(t => amount >= t * 0.98 && amount <= t * 1.2);
    if (exact) { score += 0.55; reasons.push('monto exacto'); }
    else if (approx) { score += 0.25; reasons.push('monto parecido (propina/recargo?)'); }
    else return null;
  }

  if (c.fecha) {
    const diff = Math.abs(dayDiff(c.fecha, note.fecha_local));
    if (diff === 0) { score += 0.2; reasons.push('mismo día'); }
    else if (diff === 1) { score += 0.12; reasons.push('día contiguo'); }
    else { score += 0.05; reasons.push(`${diff} días de diferencia`); }
  }

  const { tokens, fromComercio } = noteTokens(note);
  if (tokens.length) {
    const candText = ` ${norm([c.descripcion, c.comercio].join(' '))} `;
    if (tokens.some(t => candText.includes(t))) { score += fromComercio ? 0.15 : 0.1; reasons.push('comercio coincide'); }
  }

  const nf = payFamilies(note.medio_pago);
  if (nf.size) {
    const cf = payFamilies(c.medio);
    if (cf.size) {
      const inter = [...nf].some(x => cf.has(x));
      if (inter) { score += 0.1; reasons.push('mismo medio de pago'); }
      else { score -= 0.25; reasons.push('medio de pago distinto'); }
    }
  }

  if (c.created_at && note.fecha_hora) {
    const dt = Math.abs(Date.parse(c.created_at) - Date.parse(note.fecha_hora));
    if (dt <= HOUR_WINDOW_MS) { score += 0.1; reasons.push('el aviso llegó cerca de la hora de la nota'); }
  }

  return { cand: c, score: Math.max(0, Math.min(1, round2(score))), exact, reasons };
}

function summarizeCandidate(s: Scored) {
  return {
    tipo: s.cand.kind,
    id: s.cand.id,
    fecha: s.cand.fecha,
    monto: s.cand.monto,
    moneda: s.cand.moneda,
    descripcion: (s.cand.comercio && !norm(s.cand.descripcion).includes(norm(s.cand.comercio)) ? `${s.cand.comercio} — ${s.cand.descripcion}` : s.cand.descripcion).slice(0, 140),
    categoria: s.cand.categoria,
    estado: s.cand.kind === 'importado' ? 'pendiente de clasificar' : 'cargado',
    score: s.score,
    motivo: s.reasons.join(', ')
  };
}

// ---------- vinculación ----------

async function claimNote(note: any, patch: Record<string, any>) {
  const { data, error } = await supabase.from(TABLE).update({ ...patch, updated_at: new Date().toISOString() }).eq('id', note.id).select().single();
  if (error) throw error;
  return data;
}

async function linkToMovement(note: any, cand: Candidate, score: number, reason: string) {
  const claimed = await claimNote(note, {
    estado: 'vinculada', movimiento_id: cand.id, importado_id: null, match_score: score, match_reason: reason,
    candidatos: null, vinculada_en: new Date().toISOString()
  });
  const input: any = { descripcion: appendNoteToDescription(cand.descripcion, note.texto) };
  let categoriaAplicada: string | null = null;
  if (note.categoria && isUselessCategory(cand.categoria)) {
    input.categoria = note.categoria;
    if (note.subcategoria) input.subcategoria = note.subcategoria;
    categoriaAplicada = note.categoria;
  }
  let edit: any = null;
  if (input.descripcion === (cand.descripcion || '') && !input.categoria) {
    edit = { ok: true, cambios: [] };
  } else {
    edit = await updateMovement(cand.id, input); // incluye sync a Notion
  }
  return {
    nota: claimed,
    movimiento_id: cand.id,
    categoria_aplicada: categoriaAplicada,
    categoria_distinta: note.categoria && !categoriaAplicada && norm(note.categoria) !== norm(cand.categoria) ? { nota: note.categoria, movimiento: cand.categoria } : null,
    notion_sincronizado: edit?.notion_sincronizado ?? null
  };
}

async function linkToImported(note: any, cand: Candidate, score: number, reason: string, opts: { classify: boolean }) {
  const claimed = await claimNote(note, {
    estado: 'vinculada', importado_id: cand.id, movimiento_id: null, match_score: score, match_reason: reason,
    candidatos: null, vinculada_en: new Date().toISOString()
  });
  const raw = { ...(cand.raw_json || {}), nota_compra: { id: note.id, texto: note.texto, fecha_hora: note.fecha_hora, categoria: note.categoria || null, subcategoria: note.subcategoria || null } };
  const patch: any = { raw_json: raw, updated_at: new Date().toISOString() };
  if (note.categoria && isUselessCategory(cand.categoria)) {
    patch.categoria_sugerida = note.categoria;
    patch.subcategoria_sugerida = note.subcategoria || null;
  }
  const { error } = await supabase.from('finanzas_movimientos_importados').update(patch).eq('id', cand.id);
  if (error) throw error;

  let clasificado: any = null;
  if (opts.classify && note.categoria) clasificado = await classifyLinkedImported(claimed, cand.id);
  return { nota: claimed, importado_id: cand.id, clasificado };
}

// Si la nota trae categoría, la fila importada pendiente se clasifica sola (crea el movimiento).
// No aprende regla/sugerencia del comercio: es una compra puntual, no una regla del comercio.
async function classifyLinkedImported(note: any, importadoId: string) {
  const { data: row, error } = await supabase.from('finanzas_movimientos_importados').select('*').eq('id', importadoId).maybeSingle();
  if (error) throw error;
  if (!row || row.movimiento_id || row.estado !== 'pendiente_revision') {
    if (row?.movimiento_id) await supabase.from(TABLE).update({ movimiento_id: row.movimiento_id, updated_at: new Date().toISOString() }).eq('id', note.id).is('movimiento_id', null);
    return null;
  }
  const { classifyImportedRowById } = await import('./financeImport.js');
  const categoryText = note.subcategoria ? `${note.categoria} / ${note.subcategoria}` : String(note.categoria);
  const result: any = await classifyImportedRowById(row.id, categoryText, { aprender: false });
  const movId = result?.movement?.id || null;
  if (movId) await supabase.from(TABLE).update({ movimiento_id: movId, updated_at: new Date().toISOString() }).eq('id', note.id);
  return { ok: !!result?.ok, accion: result?.action || null, movimiento_id: movId, categoria: categoryText };
}

// ---------- motor ----------

export type MatchRunResult = {
  revisadas: number;
  vinculadas: any[];
  a_confirmar: any[];
  sin_candidatos: number;
  clasificadas_pendientes: number;
  cortado_por_tiempo?: boolean;
  notion?: any;
  errores?: string[];
};

// liviano=true: para los hooks de ingesta (notificaciones con 20s de límite): vincula y anota,
// pero no clasifica filas pendientes (eso lo hace la próxima corrida completa).
export async function matchPurchaseNotes(opts: { deadlineMs?: number; noteIds?: string[]; maxNotes?: number; liviano?: boolean } = {}): Promise<MatchRunResult> {
  const deadline = opts.deadlineMs ?? Date.now() + 20_000;
  const res: MatchRunResult = { revisadas: 0, vinculadas: [], a_confirmar: [], sin_candidatos: 0, clasificadas_pendientes: 0, errores: [] };

  let q = supabase.from(TABLE).select('*').in('estado', ['pendiente', 'a_confirmar']).order('fecha_hora', { ascending: true }).limit(opts.maxNotes || 40);
  if (opts.noteIds?.length) q = q.in('id', opts.noteIds);
  const { data: notes, error } = await q;
  if (error) {
    // Tabla todavía no creada: no romper el flujo de importación que llamó al hook.
    if (/finanzas_notas_compra/.test(error.message || '')) return { ...res, errores: [`Falta crear la tabla ${TABLE} (supabase/notas_compra_V00.sql).`] };
    throw error;
  }
  let createdMovements = false;

  if (notes?.length) {
    const taken = await loadTaken();
    for (const note of notes) {
      if (Date.now() > deadline) { res.cortado_por_tiempo = true; break; }
      res.revisadas += 1;
      try {
        const candidates = await loadCandidates(note, taken);
        const ranked = candidates.map(c => scoreCandidate(note, c)).filter((s): s is Scored => !!s).sort((a, b) => b.score - a.score);
        const best = ranked[0];
        const second = ranked[1];
        const auto = best && best.exact && best.score >= AUTO_SCORE && (!second || best.score - second.score >= AUTO_GAP);
        if (auto) {
          const reason = best.reasons.join(', ');
          const linked = best.cand.kind === 'movimiento'
            ? await linkToMovement(note, best.cand, best.score, reason)
            : await linkToImported(note, best.cand, best.score, reason, { classify: !opts.liviano });
          if (best.cand.kind === 'movimiento') { taken.mov.set(best.cand.id, note.id); }
          else { taken.imp.set(best.cand.id, note.id); if ((linked as any).clasificado?.movimiento_id) createdMovements = true; }
          res.vinculadas.push({ nota_id: note.id, texto: note.texto, con: summarizeCandidate(best), ...('categoria_distinta' in linked && linked.categoria_distinta ? { categoria_distinta: linked.categoria_distinta } : {}) });
          continue;
        }
        const proposals = ranked.filter(s => s.score >= SUGGEST_SCORE).slice(0, 3).map(summarizeCandidate);
        if (proposals.length) {
          await supabase.from(TABLE).update({ estado: 'a_confirmar', candidatos: proposals, updated_at: new Date().toISOString() }).eq('id', note.id);
          res.a_confirmar.push({ nota_id: note.id, texto: note.texto, fecha_hora: localDateTime(new Date(note.fecha_hora)), monto: note.monto, candidatos: proposals });
        } else {
          if (note.estado === 'a_confirmar') await supabase.from(TABLE).update({ estado: 'pendiente', candidatos: null, updated_at: new Date().toISOString() }).eq('id', note.id);
          res.sin_candidatos += 1;
        }
      } catch (e: any) {
        // Unique violation = otra nota ganó el mismo movimiento en paralelo: se reintenta la próxima vez.
        console.error(`matchPurchaseNotes: nota ${note.id}:`, e);
        res.errores!.push(`${note.id}: ${e?.message || e}`);
      }
    }
  }

  // Notas ya vinculadas a una fila pendiente (por un hook liviano) que traen categoría: clasificar.
  if (!opts.liviano && !opts.noteIds && Date.now() < deadline) {
    const { data: linked } = await supabase.from(TABLE).select('*').eq('estado', 'vinculada').is('movimiento_id', null).not('importado_id', 'is', null).limit(20);
    for (const note of linked || []) {
      if (Date.now() > deadline) { res.cortado_por_tiempo = true; break; }
      try {
        if (note.categoria) {
          const r = await classifyLinkedImported(note, note.importado_id);
          if (r?.movimiento_id) { res.clasificadas_pendientes += 1; createdMovements = true; }
        } else {
          const { data: row } = await supabase.from('finanzas_movimientos_importados').select('movimiento_id').eq('id', note.importado_id).maybeSingle();
          if (row?.movimiento_id) await supabase.from(TABLE).update({ movimiento_id: row.movimiento_id, updated_at: new Date().toISOString() }).eq('id', note.id);
        }
      } catch (e: any) {
        res.errores!.push(`${note.id}: ${e?.message || e}`);
      }
    }
  }

  if (createdMovements) {
    try {
      const { syncPendingImportedMovementsToNotion } = await import('./notion.js');
      res.notion = await syncPendingImportedMovementsToNotion({ deadlineMs: Math.max(deadline, Date.now() + 8_000) });
    } catch (e: any) {
      res.notion = { ok: false, error: e?.message || String(e) };
    }
  }
  if (!res.errores!.length) delete res.errores;
  return res;
}

export async function markOrphanNotes() {
  const limit = shiftDate(localDate(new Date()), -ORPHAN_DAYS);
  const { data, error } = await supabase.from(TABLE)
    .update({ estado: 'huerfana', updated_at: new Date().toISOString() })
    .in('estado', ['pendiente', 'a_confirmar'])
    .lt('fecha_local', limit)
    .select('id');
  if (error) {
    if (/finanzas_notas_compra/.test(error.message || '')) return { huerfanas: 0, error: 'falta tabla' };
    throw error;
  }
  return { huerfanas: (data || []).length };
}

// ---------- API de las tools ----------

export async function savePurchaseNote(input: PurchaseNoteInput) {
  const texto = cleanText(input.texto);
  if (!texto) throw new Error('Falta texto (lo que dijo Cristian, tal cual).');
  const when = parseFechaHora(input.fecha_hora);
  const monto = toNumber(input.monto);
  if (monto != null && monto <= 0) throw new Error('monto tiene que ser positivo (magnitud).');
  const cuotas = toNumber(input.cuotas);
  const row = {
    fecha_hora: when.toISOString(),
    fecha_local: localDate(when),
    texto,
    monto: monto != null ? round2(monto) : null,
    moneda: (cleanText(input.moneda) || 'ARS').toUpperCase(),
    comercio: cleanText(input.comercio),
    medio_pago: cleanText(input.medio_pago),
    categoria: cleanText(input.categoria),
    subcategoria: cleanText(input.subcategoria),
    cuotas: cuotas && cuotas > 1 ? Math.round(cuotas) : null,
    fuente: cleanText(input.fuente) || 'atajo',
    estado: 'pendiente'
  };
  const { data: note, error } = await supabase.from(TABLE).insert(row).select().single();
  if (error) throw error;

  // Puede que el movimiento ya haya entrado (ej: la notificación de MP llegó antes de dictar la nota).
  let match: MatchRunResult | null = null;
  try {
    match = await matchPurchaseNotes({ noteIds: [note.id], deadlineMs: Date.now() + 15_000 });
  } catch (e) {
    console.error('savePurchaseNote: no pude buscar el movimiento en el momento:', e);
  }
  const vinculo = match?.vinculadas?.[0] || null;
  const dudas = match?.a_confirmar?.[0] || null;
  const efectivo = payFamilies(row.medio_pago, texto).has('efectivo');
  const fecha = localDateTime(when);
  const montoTxt = row.monto != null ? ` de ${row.monto.toLocaleString('es-AR')} ${row.moneda === 'ARS' ? 'pesos' : row.moneda}` : '';
  let texto_para_siri = `Anotado${montoTxt}${row.comercio ? ` en ${row.comercio}` : ''}.`;
  if (vinculo) texto_para_siri = `Anotado y ya lo vinculé con el movimiento${montoTxt}.`;
  else if (dudas) texto_para_siri = `Anotado${montoTxt}. Hay ${dudas.candidatos.length} movimiento${dudas.candidatos.length > 1 ? 's' : ''} posible${dudas.candidatos.length > 1 ? 's' : ''}, lo confirmás después.`;
  return {
    ok: true,
    nota: { id: note.id, fecha_hora: fecha, texto: note.texto, monto: note.monto, moneda: note.moneda, comercio: note.comercio, medio_pago: note.medio_pago, categoria: note.categoria },
    estado: vinculo ? 'vinculada' : dudas ? 'a_confirmar' : 'pendiente',
    vinculo,
    candidatos: dudas?.candidatos || null,
    aviso: efectivo
      ? 'Es en efectivo: no va a llegar ningún movimiento del banco. Si Cristian quiere que cuente como gasto, cargarlo con add_manual_expense (después se vincula solo con esta nota).'
      : row.monto == null
        ? 'Sin monto: solo se va a poder proponer el vínculo (no se vincula solo). Si Cristian lo sabe, conviene volver a guardarlo con monto.'
        : null,
    texto_para_siri
  };
}

export async function listPurchaseNotes(params: { estado?: string | string[]; limit?: number; incluir_vinculadas?: boolean } = {}) {
  // Antes de listar, una pasada rápida por si entró algún movimiento nuevo.
  let match: MatchRunResult | null = null;
  try { match = await matchPurchaseNotes({ deadlineMs: Date.now() + 12_000 }); } catch (e) { console.error('listPurchaseNotes: matcher falló:', e); }

  let estados: string[] = Array.isArray(params.estado) ? params.estado.map(String) : params.estado ? String(params.estado).split(',').map(s => s.trim()) : ['pendiente', 'a_confirmar', 'huerfana'];
  if (params.incluir_vinculadas && !estados.includes('vinculada')) estados = [...estados, 'vinculada'];
  const limit = Math.min(100, Math.max(1, Number(params.limit) || 40));
  const { data, error } = await supabase.from(TABLE).select('*').in('estado', estados).order('fecha_hora', { ascending: false }).limit(limit);
  if (error) throw error;
  const notas = (data || []).map((n: any) => ({
    id: n.id,
    estado: n.estado,
    fecha_hora: localDateTime(new Date(n.fecha_hora)),
    texto: n.texto,
    monto: n.monto != null ? Number(n.monto) : null,
    moneda: n.moneda,
    comercio: n.comercio,
    medio_pago: n.medio_pago,
    categoria: n.categoria,
    movimiento_id: n.movimiento_id,
    importado_id: n.importado_id,
    candidatos: n.estado === 'a_confirmar' ? n.candidatos : undefined,
    dias: Math.max(0, dayDiff(localDate(new Date()), n.fecha_local))
  }));
  const conteo: Record<string, number> = {};
  for (const n of notas) conteo[n.estado] = (conteo[n.estado] || 0) + 1;
  return { conteo, notas, recien_vinculadas: match?.vinculadas || [] };
}

export async function resolvePurchaseNote(params: { nota_id?: string; accion?: string; movimiento_id?: string; importado_id?: string; categoria?: string; subcategoria?: string }) {
  const id = cleanText(params.nota_id);
  if (!id) throw new Error('Falta nota_id (de list_purchase_notes).');
  const accion = norm(params.accion || (params.movimiento_id || params.importado_id ? 'vincular' : ''));
  const { data: note, error } = await supabase.from(TABLE).select('*').eq('id', id).maybeSingle();
  if (error) throw error;
  if (!note) throw new Error(`No existe la nota ${id}.`);

  if (accion === 'descartar') {
    await supabase.from(TABLE).update({ estado: 'descartada', candidatos: null, updated_at: new Date().toISOString() }).eq('id', id);
    return { ok: true, estado: 'descartada' };
  }
  if (accion === 'reabrir') {
    await supabase.from(TABLE).update({ estado: 'pendiente', movimiento_id: null, importado_id: null, candidatos: null, match_score: null, match_reason: null, vinculada_en: null, updated_at: new Date().toISOString() }).eq('id', id);
    return { ok: true, estado: 'pendiente', aviso: 'La descripción del movimiento que ya tenía la nota no se revierte sola; corregirla con update_movement si hace falta.' };
  }
  if (accion !== 'vincular') throw new Error('accion tiene que ser vincular | descartar | reabrir.');
  if (note.estado === 'vinculada') throw new Error('La nota ya está vinculada. Usar accion:"reabrir" primero si el vínculo está mal.');

  if (params.categoria) {
    note.categoria = cleanText(params.categoria);
    note.subcategoria = cleanText(params.subcategoria);
    await supabase.from(TABLE).update({ categoria: note.categoria, subcategoria: note.subcategoria }).eq('id', id);
  }

  const taken = await loadTaken();
  let cand: Candidate | null = null;
  let movId = cleanText(params.movimiento_id);
  const impId = cleanText(params.importado_id);
  if (!movId && impId) {
    const { data: r, error: e } = await supabase.from('finanzas_movimientos_importados').select('*').eq('id', impId).maybeSingle();
    if (e) throw e;
    if (!r) throw new Error(`No existe la fila importada ${impId}.`);
    if (r.movimiento_id) movId = r.movimiento_id; // ya se consolidó: se vincula al movimiento
    else {
      if (taken.imp.has(r.id) && taken.imp.get(r.id) !== id) throw new Error('Esa fila ya está vinculada a otra nota.');
      cand = {
        kind: 'importado', id: r.id, created_at: r.created_at, fecha: r.fecha_movimiento, monto: Number(r.monto || 0),
        moneda: String(r.moneda || 'ARS').toUpperCase(), tipo: r.tipo, descripcion: r.descripcion_original || '',
        comercio: r.comercio_detectado || '', categoria: r.categoria_sugerida || null, medio: [r.tarjeta, r.proveedor].filter(Boolean).join(' '),
        cuota_actual: r.cuota_actual ?? null, cuotas_totales: r.cuotas_totales ?? null, estado: r.estado, movimiento_importado_id: null, raw_json: r.raw_json || {}
      };
    }
  }
  if (!cand && movId) {
    const { data: m, error: e } = await supabase.from('finanzas_movimientos').select('*').eq('id', movId).maybeSingle();
    if (e) throw e;
    if (!m) throw new Error(`No existe el movimiento ${movId}.`);
    if (taken.mov.has(m.id) && taken.mov.get(m.id) !== id) throw new Error('Ese movimiento ya está vinculado a otra nota.');
    cand = {
      kind: 'movimiento', id: m.id, created_at: m.created_at, fecha: m.fecha_movimiento, monto: Number(m.monto || 0),
      moneda: String(m.moneda || 'ARS').toUpperCase(), tipo: m.tipo, descripcion: m.descripcion || '', comercio: m.comercio || '',
      categoria: m.categoria_financiera || null, medio: [m.medio_pago, m.tarjeta, m.banco_billetera].filter(Boolean).join(' '),
      cuota_actual: m.cuota_actual ?? null, cuotas_totales: m.cuotas_totales ?? null, estado: m.estado, movimiento_importado_id: m.movimiento_importado_id || null, raw_json: null
    };
  }
  if (!cand) throw new Error('Para vincular pasar movimiento_id o importado_id (de los candidatos de la nota o de find_movements).');

  const linked = cand.kind === 'movimiento'
    ? await linkToMovement(note, cand, 1, 'confirmado por Cristian')
    : await linkToImported(note, cand, 1, 'confirmado por Cristian', { classify: true });
  let notion: any = null;
  if ((linked as any).clasificado?.movimiento_id) {
    try {
      const { syncPendingImportedMovementsToNotion } = await import('./notion.js');
      notion = await syncPendingImportedMovementsToNotion({ deadlineMs: Date.now() + 15_000 });
    } catch (e: any) { notion = { ok: false, error: e?.message || String(e) }; }
  }
  return { ok: true, estado: 'vinculada', tipo: cand.kind, ...linked, nota: undefined, notion };
}
