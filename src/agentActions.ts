import { priceHistory, setComprobanteItemCodes } from './productCatalog.js';
import {
  getGroupedPendingImportedMovements,
  classifyGroupByIndex,
  ignoreGroupByIndex,
  importFinanceFile,
  formatImportResult,
  extractJsonObject,
  spendingReport,
  importStatementFromData
} from './financeImport.js';
import { unifiedSearch } from './chatPro.js';
import { summarizeSalaryFromText, importSalaryReceiptFromFile, formatSalaryImportResult, looksLikeSalaryFile, importSalaryReceiptFromData } from './salary.js';
import { buildFinanceDashboardData } from './financeDashboardData.js';
import { importComprobanteFromFile, importComprobanteFromParsedData, formatComprobanteImportResult, looksLikeComprobanteFile } from './comprobantes.js';
import { saveFinanceFromText, formatFinanceSaved } from './finance.js';
import { classifyText } from './classifier.js';
import { saveItem, supabase } from './supabaseClient.js';
import { syncPendingImportedMovementsToNotion, createNotionItemPage, syncNotionDerivedForItem, syncProductosToNotion, syncNotionFinanceResult } from './notion.js';
import { withGemini } from './geminiPool.js';
import { config } from './config.js';
import { downloadStorageRef } from './processingQueue.js';
import { findMovements, updateMovement, deleteMovement } from './movementEditor.js';
import { savePurchaseNote, listPurchaseNotes, resolvePurchaseNote, matchPurchaseNotes } from './purchaseNotes.js';

// Después de cargar un gasto/ticket a mano: ver si alguna nota de compra del Atajo es de esto.
// Nunca rompe la acción principal.
async function crossPurchaseNotes(budgetMs = 8_000) {
  try {
    const r = await matchPurchaseNotes({ deadlineMs: Date.now() + budgetMs, maxNotes: 20 });
    return (r.vinculadas.length || r.a_confirmar.length) ? { vinculadas: r.vinculadas, a_confirmar: r.a_confirmar } : null;
  } catch (error) {
    console.error('No pude cruzar notas de compra:', error);
    return null;
  }
}

function isPdfOrSpreadsheet(filename: string, mimetype: string) {
  const f = (filename || '').toLowerCase();
  const m = (mimetype || '').toLowerCase();
  return m.includes('pdf') || m.includes('spreadsheet') || m.includes('csv') || /\.(pdf|xlsx?|csv)$/.test(f);
}

// Último recurso cuando el documento no encajó en ninguno de los 4 moldes
// específicos (cada uno con su propia tabla/schema fijo). En vez de rendirse,
// esto analiza el documento en general: qué es, de quién, cuánto, cuándo
// vence. No inventa una tabla nueva por tipo de documento — lo guarda como
// nota estructurada y buscable, con los datos ya extraídos, para que el
// usuario decida qué hacer (ej: cargarlo como gasto con add_manual_expense).
async function extractGenericFinancialDocument(buffer: Buffer, mimeType: string, filename: string, caption: string) {
  const prompt = [
    'Analizá este documento. No asumas que tiene que ser un ticket de compra, un recibo de sueldo, un resumen de tarjeta/cuenta, ni una captura de pago — puede ser cualquier otra cosa con contenido financiero: una factura de servicio (prepaga, luz, gas, internet, alquiler, seguro), un contrato, un estado de deuda, una notificación de vencimiento, etc.',
    'Primero decidí si tiene contenido financiero relevante para un sistema personal de gastos (es_financiero). Si es un documento sin ningún dato financiero (una foto random, un documento de identidad, etc.), es_financiero=false.',
    'No inventes ningún dato: si algo no está claramente visible, usá null.',
    'Devolvé SOLO JSON válido, sin markdown. Estructura exacta:',
    '{',
    '  "es_financiero": true|false,',
    '  "tipo_documento": string|null,',
    '  "entidad": string|null,',
    '  "concepto": string|null,',
    '  "periodo": "YYYY-MM"|null,',
    '  "moneda": "ARS"|"USD"|null,',
    '  "monto_total": number|null,',
    '  "monto_a_pagar_ahora": number|null,',
    '  "fecha_emision": "YYYY-MM-DD"|null,',
    '  "fecha_vencimiento": "YYYY-MM-DD"|null,',
    '  "descripcion": string|null,',
    '  "resumen_para_el_usuario": string|null',
    '}',
    'Reglas:',
    '- "tipo_documento": describilo en pocas palabras (ej: "Factura de prepaga", "Estado de deuda", "Contrato de alquiler").',
    '- "entidad": quién emite el documento (ej: "Swiss Medical", "Edenor").',
    '- "monto_a_pagar_ahora": lo que efectivamente hay que pagar en esta instancia (puede ser 0 si el saldo quedó en cero por descuentos/bonificaciones — no es un error, es un dato real).',
    '- "resumen_para_el_usuario": 1-2 frases en español explicando qué es este documento y qué se puede hacer con él (ej: "cargarlo como gasto pendiente", "es solo informativo, no requiere acción"), para mostrárselo directo al usuario.',
    caption ? `Caption del usuario: ${caption}` : '',
    filename ? `Nombre de archivo: ${filename}` : ''
  ].filter(Boolean).join('\n');

  const response: any = await withGemini(ai => ai.models.generateContent({
    model: config.geminiModel(),
    contents: [{
      role: 'user',
      parts: [
        { text: prompt },
        { inlineData: { mimeType: mimeType || 'application/octet-stream', data: buffer.toString('base64') } }
      ]
    }]
  }), { operationName: 'análisis genérico de documento', timeoutMs: 45000, maxAttempts: 1 });

  const jsonText = extractJsonObject(response.text || '');
  if (!jsonText) return null;
  try { return JSON.parse(jsonText); } catch { return null; }
}

async function saveGenericFinancialDocumentAsNote(data: any, filename: string) {
  const titulo = [data.tipo_documento, data.entidad].filter(Boolean).join(' — ') || `Documento financiero (${filename})`;
  const resumen = data.resumen_para_el_usuario || data.descripcion || null;
  const item = await saveItem({
    fuente: 'agente',
    texto_original: JSON.stringify(data),
    titulo,
    resumen,
    categoria_principal: 'Finanzas',
    subcategorias: [data.tipo_documento].filter(Boolean),
    tipo_item: 'documento_financiero',
    estado: data.monto_a_pagar_ahora > 0 ? 'pendiente' : null,
    valoracion: null,
    importancia: data.monto_a_pagar_ahora > 0 ? 'media' : 'baja',
    accion_futura: data.fecha_vencimiento ? `Vence ${data.fecha_vencimiento}` : null,
    tags: [data.entidad, data.periodo].filter(Boolean),
    entidades_json: null,
    classifier_json: data
  } as any);
  return item;
}

async function syncItemToNotion(item: any) {
  try {
    const notionPageId = await createNotionItemPage(item);
    if (notionPageId) {
      await supabase.from('items').update({ notion_page_id: notionPageId }).eq('id', item.id);
      item.notion_page_id = notionPageId;
    }
    await syncNotionDerivedForItem(item);
  } catch (error) {
    console.error('No se pudo sincronizar a Notion el item del agente:', error);
  }
}

async function tryGenericFallback(buffer: Buffer, mimeType: string, filename: string, caption: string) {
  const generic = await extractGenericFinancialDocument(buffer, mimeType, filename, caption).catch(() => null);
  if (!generic || !generic.es_financiero) {
    return { kind: null, recognized: false, texto: 'No reconocí contenido financiero en este documento.' };
  }
  const item = await saveGenericFinancialDocumentAsNote(generic, filename);
  await syncItemToNotion(item);
  const partes = [
    generic.resumen_para_el_usuario || `Detecté: ${generic.tipo_documento || 'documento financiero'} de ${generic.entidad || 'entidad no identificada'}.`,
    generic.monto_a_pagar_ahora != null ? `Monto a pagar: ${generic.monto_a_pagar_ahora} ${generic.moneda || 'ARS'}.` : '',
    generic.fecha_vencimiento ? `Vencimiento: ${generic.fecha_vencimiento}.` : '',
    `Lo guardé como nota (id ${item.id}). Si querés que además lo cargue como gasto, usá add_manual_expense con el monto y la entidad.`
  ].filter(Boolean);
  return { kind: 'documento_financiero_generico', recognized: true, texto: partes.join(' '), datos: generic };
}

export async function runAgentAction(action: string, params: any) {
  switch (action) {
    case 'list_pending': {
      // Primero cruzar notas de compra (pueden clasificar solas algún pendiente o anotarlo).
      const notasCompra = await crossPurchaseNotes(10_000);
      const groups = await getGroupedPendingImportedMovements();
      // Paginado: con cientos de pendientes la respuesta completa superaba el
      // límite del conector y no se podía leer. El index sigue siendo global.
      const offset = Math.max(0, Number(params?.offset) || 0);
      const limit = Math.min(80, Math.max(1, Number(params?.limit) || 40));
      const shorten = (v: any) => { const t = String(v ?? ''); return t.length > 90 ? `${t.slice(0, 87)}...` : t; };
      return {
        total_grupos: groups.length,
        total_movimientos: groups.reduce((acc, g) => acc + g.count, 0),
        offset,
        limit,
        hay_mas: offset + limit < groups.length,
        groups: groups.map((g, i) => ({
          index: i + 1,
          label: g.label,
          count: g.count,
          totales_por_moneda: g.totales_por_moneda,
          categoria_sugerida: g.categoria_sugerida,
          subcategoria_sugerida: g.subcategoria_sugerida,
          fuente_sugerencia: g.fuente_sugerencia,
          ejemplos: g.rows.slice(0, 2).map((r: any) => ({ fecha: r.fecha_movimiento, monto: r.monto, moneda: r.moneda || 'ARS', descripcion: shorten(r.descripcion_original), ...(r.raw_json?.nota_compra?.texto ? { nota_compra: shorten(r.raw_json.nota_compra.texto) } : {}) })),
          notas_compra: g.rows.filter((r: any) => r.raw_json?.nota_compra?.texto).map((r: any) => ({ fecha: r.fecha_movimiento, monto: r.monto, nota: shorten(r.raw_json.nota_compra.texto) })).slice(0, 5)
        })).slice(offset, offset + limit),
        notas_compra: notasCompra || undefined
      };
    }

    case 'classify_group': {
      const { index, categoria, subcategoria, entidad, detalle, guardar_regla } = params;
      if (!index || !categoria) throw new Error('Faltan index y/o categoria.');
      const categoryText = subcategoria ? `${categoria} / ${subcategoria}` : String(categoria);
      // Vercel corta a 60s: clasificamos hasta ~35s y sincronizamos Notion hasta ~52s. Si quedan
      // filas (grupos grandes), el grupo sigue pendiente y se vuelve a llamar con list_pending + classify_group.
      const startedAt = Date.now();
      const result: any = await classifyGroupByIndex(Number(index), categoryText, !!guardar_regla, entidad || null, detalle || null, { deadlineMs: startedAt + 35_000 });
      const notion = await syncPendingImportedMovementsToNotion({ deadlineMs: startedAt + 52_000 });
      const results: any[] = Array.isArray(result?.results) ? result.results : [];
      const fallidos = results.filter((r: any) => r && r.ok === false).slice(0, 5).map((r: any) => r.error || r.message || 'error');
      const restantes = Number(result?.restantes || 0);
      return {
        ok: result?.ok,
        message: result?.message,
        label: result?.label,
        categoria: categoryText,
        procesados: result?.procesados ?? results.length,
        restantes,
        fallidos,
        notion,
        aviso: restantes > 0 ? `Quedaron ${restantes} movimientos del grupo sin procesar por límite de tiempo. Llamar list_pending y volver a clasificar el mismo grupo (los índices pueden cambiar).` : undefined
      };
    }

    case 'ignore_group': {
      const { index } = params;
      if (!index) throw new Error('Falta index.');
      return await ignoreGroupByIndex(Number(index));
    }

    case 'search': {
      const { query } = params;
      if (!query) throw new Error('Falta query.');
      return await unifiedSearch(String(query));
    }

    case 'salary_report': {
      const { startPeriod, endPeriod, concept, excludeConcept } = params;
      if (!startPeriod || !endPeriod) throw new Error('Faltan startPeriod y endPeriod (formato YYYY-MM).');
      return await summarizeSalaryFromText('', {
        startPeriod: String(startPeriod),
        endPeriod: String(endPeriod),
        concept: concept ? String(concept) : null,
        excludeConcept: !!excludeConcept
      });
    }

    case 'spending_report': {
      const { terms, categoria, startPeriod, endPeriod, incluir_ingresos, max_rows, criterio } = params;
      if (!startPeriod || !endPeriod) throw new Error('Faltan startPeriod y endPeriod (formato YYYY-MM).');
      const termList = Array.isArray(terms) ? terms.map(String) : (terms ? String(terms).split(',').map(t => t.trim()) : []);
      return await spendingReport({
        terms: termList,
        categoria: categoria ? String(categoria) : null,
        startPeriod: String(startPeriod),
        endPeriod: String(endPeriod),
        incluirIngresos: !!incluir_ingresos,
        maxRows: max_rows != null ? Number(max_rows) : undefined,
        criterio: criterio ? String(criterio) : 'cobro'
      });
    }

    case 'finance_overview': {
      return await buildFinanceDashboardData();
    }

    case 'import_document': {
      const { file_base64, filename, mimetype, caption } = params;
      if (!file_base64 || !filename) throw new Error('Faltan file_base64 y/o filename.');
      const buffer = Buffer.from(String(file_base64), 'base64');
      // El Atajo de iPhone no sabe el tipo MIME: se detecta por los primeros bytes.
      const sniffed = buffer.subarray(0, 4).toString('hex');
      const detected = sniffed.startsWith('ffd8') ? 'image/jpeg'
        : sniffed === '89504e47' ? 'image/png'
        : sniffed === '25504446' ? 'application/pdf'
        : null;
      const mt = (mimetype && mimetype !== 'application/octet-stream') ? mimetype : (detected || 'application/octet-stream');
      const cap = caption || '';
      const chatId = 0;

      // Antes: "es PDF" mandaba SIEMPRE a resumen financiero, sin importar el
      // contenido — un recibo de sueldo en PDF (formato normal para muchos
      // recibos) nunca llegaba a probarse como sueldo. Ahora se prioriza por
      // la pista del nombre/caption (looksLikeSalaryFile / looksLikeComprobanteFile),
      // sea PDF o imagen, y si hay una pista fuerte NO se encadenan más
      // intentos (cada llamada a Gemini puede tardar hasta 45s; encadenar 3-4
      // en una sola ejecución supera el tiempo máximo de la función).
      const salaryHint = looksLikeSalaryFile(filename, mt, cap);
      const comprobanteHint = looksLikeComprobanteFile(filename, mt, cap);

      if (salaryHint) {
        const salary = await importSalaryReceiptFromFile({ buffer, fileName: filename, mimeType: mt, caption: cap, chatId: String(chatId), archivoId: null, force: true });
        if (salary.recognized) return { kind: 'recibo_sueldo', recognized: true, texto: formatSalaryImportResult(salary) };
        return { kind: null, recognized: false, texto: 'No pude leer esto como recibo de sueldo. Probá con analyze_unknown_document para ver qué es en general.' };
      }

      if (comprobanteHint) {
        const comp = await importComprobanteFromFile({ buffer, fileName: filename, mimeType: mt, caption: cap, chatId, archivoId: null, force: true });
        if (comp.recognized) {
          await syncPendingImportedMovementsToNotion();
          return { kind: 'comprobante', recognized: true, texto: formatComprobanteImportResult(comp) };
        }
        return { kind: null, recognized: false, texto: 'No pude leer esto como comprobante. Probá con analyze_unknown_document para ver qué es en general.' };
      }

      if (isPdfOrSpreadsheet(filename, mt)) {
        const result = await importFinanceFile({ buffer, fileName: filename, mimeType: mt, caption: cap, chatId });
        if (result.recognized) {
          await syncPendingImportedMovementsToNotion();
          return { kind: 'resumen_financiero', recognized: true, texto: formatImportResult(result) };
        }
        return { kind: null, recognized: false, texto: 'No lo reconocí como resumen de tarjeta/cuenta. Probá con analyze_unknown_document para ver qué es en general.' };
      }

      // Imagen sin ninguna pista clara: un solo intento (comprobante, el caso
      // más común), no una cadena de varios — cada intento es una llamada a
      // Gemini de hasta 45s, y encadenar varios en una misma respuesta puede
      // superar el límite de tiempo del servidor.
      const comp = await importComprobanteFromFile({ buffer, fileName: filename, mimeType: mt, caption: cap, chatId, archivoId: null, force: false });
      if (comp.recognized) {
        await syncPendingImportedMovementsToNotion();
        return { kind: 'comprobante', recognized: true, texto: formatComprobanteImportResult(comp) };
      }
      return { kind: null, recognized: false, texto: 'No lo reconocí como comprobante, recibo de sueldo, resumen ni captura de pago. Probá con analyze_unknown_document para ver qué es en general.' };
    }

    case 'import_comprobante_data': {
      // Ticket/factura ya leído por Claude (sin Gemini). Guarda cabecera +
      // items con precio por producto, y vincula/crea el gasto.
      const { fecha, total, items } = params;
      if (!fecha || !/^\d{4}-\d{2}-\d{2}$/.test(String(fecha))) throw new Error('Falta fecha en formato YYYY-MM-DD.');
      const totalNum = Number(total);
      if (!Number.isFinite(totalNum) || totalNum <= 0) throw new Error('Falta total (número positivo).');
      if (!Array.isArray(items) || !items.length) throw new Error('Falta items (al menos un producto).');
      for (const [i, it] of items.entries()) {
        if (!it || !String(it.descripcion || '').trim()) throw new Error(`Item ${i + 1} sin descripcion.`);
        if (!Number.isFinite(Number(it.importe))) throw new Error(`Item ${i + 1} (${it.descripcion}) sin importe numérico.`);
      }
      const round2 = (n: number) => Math.round(n * 100) / 100;
      const sumImportes = round2(items.reduce((a: number, it: any) => a + Number(it.importe || 0), 0));
      const sumDescuentos = round2(items.reduce((a: number, it: any) => a + Math.abs(Number(it.descuento || 0)), 0));
      const subtotalNum = params.subtotal != null ? Number(params.subtotal) : null;
      const descuentosNum = params.descuentos != null ? Math.abs(Number(params.descuentos)) : null;
      const avisos: string[] = [];
      if (subtotalNum != null && Math.abs(sumImportes - subtotalNum) > 1) avisos.push(`La suma de importes (${sumImportes}) no coincide con el subtotal (${subtotalNum}).`);
      if (descuentosNum != null && sumDescuentos > 0 && Math.abs(sumDescuentos - descuentosNum) > 1) avisos.push(`La suma de descuentos por item (${sumDescuentos}) no coincide con descuentos (${descuentosNum}).`);
      if (subtotalNum != null && descuentosNum != null && Math.abs(subtotalNum - descuentosNum - totalNum) > 1) avisos.push(`subtotal - descuentos (${round2(subtotalNum - descuentosNum)}) no coincide con total (${totalNum}).`);
      if (avisos.length && !params.forzar) {
        return { ok: false, guardado: false, avisos, texto: 'No guardé nada: los números no cierran. Revisá la lectura o reenviá con forzar:true si el ticket realmente es así.' };
      }
      const result = await importComprobanteFromParsedData({
        is_comprobante: true,
        tipo_comprobante: params.tipo_comprobante || 'ticket',
        confidence: 0.95,
        comercio: params.comercio || null,
        razon_social: params.razon_social || null,
        cuit: params.cuit || null,
        sucursal: params.sucursal || null,
        punto_venta: params.punto_venta || null,
        numero_comprobante: params.numero_comprobante || null,
        fecha: String(fecha),
        total: totalNum,
        subtotal: subtotalNum,
        descuentos: descuentosNum,
        impuestos: params.impuestos != null ? Number(params.impuestos) : null,
        moneda: params.moneda || 'ARS',
        medio_pago: params.medio_pago || null,
        tarjeta: params.tarjeta || null,
        tarjeta_ultimos_4: params.tarjeta_ultimos_4 || null,
        cuotas: params.cuotas != null ? Number(params.cuotas) : null,
        importe_cuota: params.importe_cuota != null ? Number(params.importe_cuota) : null,
        items: items.map((it: any) => ({
          codigo: it.codigo || null,
          descripcion: String(it.descripcion),
          marca: it.marca || null,
          cantidad: it.cantidad != null ? Number(it.cantidad) : 1,
          precio_unitario: it.precio_unitario != null ? Number(it.precio_unitario) : null,
          importe: Number(it.importe),
          descuento: it.descuento != null ? Math.abs(Number(it.descuento)) : null,
          categoria: it.categoria || null,
          subcategoria: it.subcategoria || null,
          raw_json: { ...it, via: 'claude' }
        })),
        texto_extraido: params.texto_extraido || null,
        notas: params.notas || 'Cargado por Claude leyendo la imagen (sin Gemini).'
      }, { fileName: params.filename || null, mimeType: params.mimetype || null });
      await syncPendingImportedMovementsToNotion();
      const notasCompraTicket = await crossPurchaseNotes();
      return {
        notas_compra: notasCompraTicket || undefined,
        ok: true,
        guardado: !result.duplicate,
        duplicate: !!result.duplicate,
        comprobante_id: result.comprobante?.id || null,
        movimiento_id: result.movimiento?.id || null,
        movimiento_vinculado_existente: !!result.movimiento?.__linked,
        items_insertados: result.itemsInserted || 0,
        avisos,
        texto: formatComprobanteImportResult(result)
      };
    }

    case 'import_salary_data': {
      // Recibo de sueldo ya leído por Claude: sin Gemini y sin base64 (los archivos grandes
      // por base64 llegaban corruptos). Guarda en Supabase y sincroniza a Notion.
      return await importSalaryReceiptFromData(params as any);
    }

    case 'analyze_unknown_document': {
      const { file_base64, filename, mimetype, caption } = params;
      if (!file_base64 || !filename) throw new Error('Faltan file_base64 y/o filename.');
      const buffer = Buffer.from(String(file_base64), 'base64');
      // El Atajo de iPhone no sabe el tipo MIME: se detecta por los primeros bytes.
      const sniffed = buffer.subarray(0, 4).toString('hex');
      const detected = sniffed.startsWith('ffd8') ? 'image/jpeg'
        : sniffed === '89504e47' ? 'image/png'
        : sniffed === '25504446' ? 'application/pdf'
        : null;
      const mt = (mimetype && mimetype !== 'application/octet-stream') ? mimetype : (detected || 'application/octet-stream');
      const cap = caption || '';
      return await tryGenericFallback(buffer, mt, filename, cap);
    }

    case 'add_manual_expense': {
      const { text } = params;
      if (!text) throw new Error('Falta text.');
      const result = await saveFinanceFromText({ chatId: 0, messageId: 0, text: String(text) });
      // Antes desde el conector no se sincronizaba a Notion (Telegram sí): el movimiento quedaba
      // solo en Supabase. Notion es una vista: si falla, se avisa pero no se pierde el gasto.
      let notion: any = null;
      if (result.ok) {
        try {
          notion = await syncNotionFinanceResult(result);
        } catch (notionError: any) {
          console.error('add_manual_expense: no pude sincronizar a Notion:', notionError);
          notion = { error: notionError?.message || 'error desconocido' };
        }
      }
      const mov = result.ok ? (result as any).persisted?.movimiento : null;
      const notasCompraManual = result.ok ? await crossPurchaseNotes() : null;
      return {
        notas_compra: notasCompraManual || undefined,
        ok: result.ok,
        texto: result.ok ? formatFinanceSaved(result) : `No lo reconocí como un gasto/finanza (${(result as any).reason || 'motivo desconocido'}).`,
        // Para verificar sin otra llamada: Gemini a veces pone la fecha de hoy en vez de la dicha.
        movimiento: mov ? { id: mov.id, fecha: mov.fecha_movimiento, tipo: mov.tipo, monto: mov.monto, moneda: mov.moneda, comercio: mov.comercio, categoria: mov.categoria_financiera } : null,
        notion
      };
    }

    case 'import_statement_data': {
      // Resumen de tarjeta/cuenta ya leído por Claude: sin Gemini y sin base64.
      return await importStatementFromData(params as any, { startedAt: Date.now() });
    }

    // Las 3 tools siguientes son para cuando Telegram/Gemini no pudo procesar
    // algo y lo dejó reintentando ("Gemini sin cuota"). En vez de esperar a
    // que se libere la cuota, Cristian le pide a Claude unas veces por día
    // "procesá lo de Telegram" — Claude mira el archivo con su propia visión
    // (sin pasar por Gemini, sin gastar API aparte) y carga el dato posta con
    // las tools que ya existen (import_document / add_manual_expense).
    case 'list_stuck_queue': {
      const { data, error } = await supabase
        .from('procesamiento_cola')
        .select('id, tipo, estado, nombre_archivo, caption, motivo, ultimo_error, intentos, created_at, updated_at')
        .in('estado', ['pendiente', 'reintentar', 'procesando'])
        .order('created_at', { ascending: true })
        .limit(50);
      if (error) throw error;
      // "procesando" solo cuenta como atascado si lleva >10 min sin cambios: la función que lo
      // tomaba murió a mitad (timeout de Vercel) y nunca lo devolvió a la cola.
      const staleBefore = Date.now() - 10 * 60_000;
      const items = (data || []).filter((t: any) => t.estado !== 'procesando' || Date.parse(t.updated_at || t.created_at) < staleBefore);
      return { items };
    }

    case 'get_queue_file': {
      const { queue_id, nombre_archivo } = params;
      if (!queue_id && !nombre_archivo) throw new Error('Falta queue_id o nombre_archivo.');
      // Por nombre_archivo también trae tareas ya completadas (ej: otras fotos del mismo ticket).
      const query = queue_id
        ? supabase.from('procesamiento_cola').select('*').eq('id', queue_id).single()
        : supabase.from('procesamiento_cola').select('*').eq('nombre_archivo', String(nombre_archivo)).order('created_at', { ascending: false }).limit(1).single();
      const { data: task, error } = await query;
      if (error) throw error;
      if (!task.storage_ref) throw new Error('Esta tarea no tiene archivo asociado.');
      const buffer = await downloadStorageRef(task.storage_ref);
      return {
        __image: true,
        data: buffer.toString('base64'),
        mimeType: task.mime_type || 'image/jpeg',
        meta: { id: task.id, tipo: task.tipo, nombre_archivo: task.nombre_archivo, caption: task.caption, ultimo_error: task.ultimo_error }
      };
    }

    case 'price_history': {
      // Historial de precios por producto (nombre, marca o código de barras).
      return priceHistory(String(params.producto || ''), Number(params.limit || 60));
    }

    case 'set_item_codes': {
      // Agrega/corrige códigos de barras de ítems de un comprobante ya cargado.
      const { comprobante_id, codes } = params;
      if (!comprobante_id || !Array.isArray(codes) || !codes.length) throw new Error('Faltan comprobante_id y codes.');
      const r = await setComprobanteItemCodes(String(comprobante_id), codes.map((c: any) => ({ descripcion: String(c.descripcion || ''), codigo: String(c.codigo || '') })));
      return { ok: true, ...r };
    }

    case 'sync_productos_notion': {
      return { ok: true, ...(await syncProductosToNotion(Math.min(Number(params.limit || 15), 25))) };
    }

    case 'resolve_queue_item': {
      const { queue_id, descartado } = params;
      if (!queue_id) throw new Error('Falta queue_id.');
      const { error } = await supabase.from('procesamiento_cola').update({
        estado: 'completado',
        ultimo_error: null,
        resultado: { via: 'claude', descartado: !!descartado },
        procesado_en: new Date().toISOString(),
        updated_at: new Date().toISOString()
      }).eq('id', queue_id);
      if (error) throw error;
      return { ok: true };
    }

    case 'find_movements': {
      return await findMovements({
        query: params.query,
        desde: params.desde,
        hasta: params.hasta,
        monto: params.monto,
        categoria: params.categoria,
        limit: params.limit
      });
    }

    case 'update_movement': {
      const { movimiento_id, categoria, subcategoria, comercio, entidad, guardar_alias, descripcion, monto, fecha, tipo, moneda } = params;
      if (!movimiento_id) throw new Error('Falta movimiento_id (obtenerlo con find_movements).');
      return await updateMovement(String(movimiento_id), { categoria, subcategoria, comercio, entidad, guardar_alias: !!guardar_alias, descripcion, monto, fecha, tipo, moneda });
    }

    case 'delete_movement': {
      const { movimiento_id, confirmar, devolver_a_pendientes } = params;
      if (!movimiento_id) throw new Error('Falta movimiento_id (obtenerlo con find_movements).');
      return await deleteMovement(String(movimiento_id), { confirmar: confirmar === true, devolver_a_pendientes: devolver_a_pendientes === true });
    }

    case 'save_purchase_note': {
      return await savePurchaseNote(params || {});
    }

    case 'list_purchase_notes': {
      return await listPurchaseNotes(params || {});
    }

    case 'resolve_purchase_note': {
      return await resolvePurchaseNote(params || {});
    }

    case 'save_note': {
      const { text } = params;
      if (!text) throw new Error('Falta text.');
      const clasificacion = await classifyText(String(text));
      const item = await saveItem({
        fuente: 'agente',
        texto_original: String(text),
        titulo: clasificacion.titulo,
        resumen: clasificacion.resumen,
        categoria_principal: clasificacion.categoria_principal,
        subcategorias: clasificacion.subcategorias,
        tipo_item: clasificacion.tipo_item,
        estado: clasificacion.estado,
        valoracion: clasificacion.valoracion,
        importancia: clasificacion.importancia,
        accion_futura: clasificacion.accion_futura,
        tags: clasificacion.tags,
        entidades_json: clasificacion.entidades,
        classifier_json: clasificacion
      } as any);
      await syncItemToNotion(item);
      return { titulo: item.titulo, categoria: item.categoria_principal, id: item.id };
    }

    default:
      throw new Error(`Acción desconocida: "${action}"`);
  }
}

export const AGENT_TOOLS = [
  {
    name: 'list_pending',
    description: 'Lista los movimientos financieros pendientes de clasificar, agrupados por comercio. Devuelve {total_grupos,total_movimientos,groups:[{index,label,count,totales_por_moneda,categoria_sugerida,subcategoria_sugerida,fuente_sugerencia,ejemplos}]}. Agrupa por comercio normalizado (une MERPAGO*/PROPINA*/IDs de cobro). Los montos pueden venir en USD: mirar totales_por_moneda y nunca sumar monedas distintas. categoria_sugerida sale de reglas o de clasificaciones previas del mismo comercio: proponerla, no aplicarla sin confirmación. Paginado: devuelve hasta limit grupos (default 40, máx 80) desde offset; si hay_mas=true pedir la siguiente página con offset+limit. El index es global (no se reinicia por página). Usar antes de clasificar/ignorar para saber el index correcto, y cuando el usuario pregunta qué tiene pendiente.',
    inputSchema: {
      type: 'object',
      properties: {
        offset: { type: 'number', description: 'Grupos a saltear (default 0)' },
        limit: { type: 'number', description: 'Cantidad de grupos a devolver (default 40, máx 80)' }
      }
    }
  },
  {
    name: 'classify_group',
    description: 'Clasifica TODOS los movimientos de un grupo pendiente con una categoría. Usar el index que devolvió list_pending (llamarlo primero si no se tiene fresco). Categorías típicas: Alimentos, Supermercado, Comida afuera, Transporte, Auto, Casa, Servicios, Salud, Farmacia, Ropa, Tecnología, Educación, Trabajo, Ocio, Regalos, Suscripciones, Impuestos, Alquiler, Transferencias, Deudas / compartidos, Ingreso laboral, Donaciones, Mascotas, Otros — pero se puede usar cualquier categoría en lenguaje natural si el usuario es específico.',
    inputSchema: {
      type: 'object',
      properties: {
        index: { type: 'number', description: 'Número de grupo de list_pending' },
        categoria: { type: 'string' },
        subcategoria: { type: 'string' },
        entidad: { type: 'string', description: 'Si el usuario aclaró quién/qué es el comercio, ponerlo acá' },
        detalle: { type: 'string', description: 'Detalle extra que haya dado el usuario (qué compró, para qué fue)' },
        guardar_regla: { type: 'boolean', description: 'true si el usuario pidió que este comercio se clasifique SOLO en el futuro (regla automática). Sin esto igual se recuerda como sugerencia, pero no se aplica sola.' }
      },
      required: ['index', 'categoria']
    }
  },
  {
    name: 'ignore_group',
    description: 'Ignora (descarta, no lo cuenta como gasto) todos los movimientos de un grupo pendiente. Usar el index de list_pending.',
    inputSchema: { type: 'object', properties: { index: { type: 'number' } }, required: ['index'] }
  },
  {
    name: 'search',
    description: 'Busca en TODO lo que ya está guardado en el sistema (busca en toda la base, no solo lo reciente): notas, pendientes de tareas, movimientos financieros, deudas, presupuestos, memorias, sueldos, comprobantes, ENTIDADES (personas, empresas, equipos, productos) con los items vinculados a cada una, Y TAMBIÉN mails/correos que ya fueron procesados (llegan etiquetados desde Gmail y se guardan acá como notas). Si preguntan algo sobre "mails" o "correos", usar esta tool — no asumir que hace falta un conector de Gmail aparte, los mails ya ingeridos viven en este mismo sistema. Mandar solo 2-4 palabras clave del tema, sin relleno; si la pregunta es muy genérica (ej "mis últimos mails" sin tema), probar igual con alguna palabra razonable antes de decir que no se puede. Los items vienen ordenados por fecha real (la del mail si es un correo, campo fecha), máximo 15; totales.items dice cuántos matchearon en total. Los movimientos financieros vienen ordenados por fecha de consumo (más recientes primero), máximo 50, y totales.movimientos dice cuántos matchearon: para SUMAR o comparar montos usar spending_report, no esta tool. Para una persona, buscar por apellido.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }
  },
  {
    name: 'salary_report',
    description: 'Reporte de sueldo (neto, bruto, retenciones, o un concepto puntual como horas extra) en un rango de períodos YYYY-MM. Para "sin <concepto>" o "excluyendo <concepto>" usar excludeConcept=true: devuelve el neto restando ese concepto en vez de sumarlo aparte.',
    inputSchema: {
      type: 'object',
      properties: {
        startPeriod: { type: 'string', description: 'YYYY-MM' },
        endPeriod: { type: 'string', description: 'YYYY-MM' },
        concept: { type: 'string' },
        excludeConcept: { type: 'boolean' }
      },
      required: ['startPeriod', 'endPeriod']
    }
  },
  {
    name: 'spending_report',
    description: 'USAR ESTA TOOL para cualquier "cuánto gasté en X", totales y comparaciones históricas (por mes, entre meses, por comercio o por categoría). Suma TODOS los movimientos del rango, sin tope de cantidad (tarjeta/cuenta consolidados + importados aún no consolidados + tickets no conciliados). Devuelve totales por moneda, por_mes (todos los meses del rango, incluso en 0), por_termino (cada comercio/palabra por separado, por mes), por_categoria, y el detalle. Criterio de mes (criterio): "cobro" (default) = cada consumo de tarjeta cuenta en el mes del resumen donde se cobra (cada cuota en el mes en que se paga; el resumen que cierra a fin de mes es de ese mes) y lo que no es tarjeta por su fecha — usar este para "cuánto gasté en octubre"; "consumo" = fecha de la compra original (todas las cuotas de una compra caen en el mes de la compra) — usar solo si piden "qué compré en X". Cada movimiento trae mes_cobro, mes_consumo y cuota. Gastos y cargos suman, devoluciones restan; ingresos/transferencias/pagos de tarjeta se excluyen salvo incluir_ingresos=true. NO usar "search" para sumar montos: search devuelve una muestra limitada.',
    inputSchema: {
      type: 'object',
      properties: {
        terms: { type: 'array', items: { type: 'string' }, description: 'Comercios o palabras a buscar, cada uno se reporta por separado (ej ["cabify","uber"]). Vacío = todos los gastos.' },
        categoria: { type: 'string', description: 'Filtrar por categoría financiera exacta (ej "Transporte", "Comida afuera").' },
        startPeriod: { type: 'string', description: 'YYYY-MM, primer mes incluido' },
        endPeriod: { type: 'string', description: 'YYYY-MM, último mes incluido' },
        incluir_ingresos: { type: 'boolean' },
        max_rows: { type: 'number', description: 'Máximo de filas de detalle a devolver (default 300). Los totales siempre usan todas.' },
        criterio: { type: 'string', description: 'cobro (default) | consumo' }
      },
      required: ['startPeriod', 'endPeriod']
    }
  },
  {
    name: 'finance_overview',
    description: 'Panorama financiero general: gastado/ingresos/saldo del mes actual, gasto por categoría (este mes e histórico últimos 12 meses), serie mensual de cashflow, y últimos movimientos.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'list_stuck_queue',
    description: 'Lista los archivos que Telegram/Gemini NO pudo procesar y quedaron reintentando (típicamente por cuota de Gemini agotada). Usar cuando Cristian pida "procesá lo de Telegram" o similar. Devuelve {items:[{id, tipo, nombre_archivo, caption, ultimo_error, created_at}]}.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'get_queue_file',
    description: 'Trae el archivo de un ítem atascado en la cola (de list_stuck_queue) para que lo analices vos mismo con tu propia visión, sin pasar por Gemini. Usar el "id" de list_stuck_queue como queue_id.',
    inputSchema: { type: 'object', properties: { queue_id: { type: 'string' }, nombre_archivo: { type: 'string', description: 'Alternativa a queue_id: nombre del archivo (ej photo-3361.jpg), incluye tareas ya completadas' } } }
  },
  {
    name: 'price_history',
    description: 'Historial de precios de un producto comprado (de tickets cargados): precio unitario realmente pagado (con descuento) por fecha y comercio, último, mínimo, máximo y por comercio. Buscar por nombre, marca o código de barras (EAN). Usar para "cómo varió el precio de X", "dónde está más barato X", "cuánto pagué X la última vez".',
    inputSchema: { type: 'object', properties: { producto: { type: 'string' }, limit: { type: 'number' } }, required: ['producto'] }
  },
  {
    name: 'set_item_codes',
    description: 'Agrega o corrige el código de barras (EAN) de productos de un comprobante ya cargado (ej: un ticket cargado sin códigos). codes: [{descripcion, codigo}] — descripcion tal cual está cargada. Revincula el catálogo de productos.',
    inputSchema: { type: 'object', properties: { comprobante_id: { type: 'string' }, codes: { type: 'array', items: { type: 'object', properties: { descripcion: { type: 'string' }, codigo: { type: 'string' } }, required: ['descripcion', 'codigo'] } } }, required: ['comprobante_id', 'codes'] }
  },
  {
    name: 'sync_productos_notion',
    description: 'Sincroniza a Notion (base 🛒 Productos) los productos pendientes. Hasta 25 por llamada; devuelve cuántos quedan pendientes.',
    inputSchema: { type: 'object', properties: { limit: { type: 'number' } } }
  },
  {
    name: 'resolve_queue_item',
    description: 'Marca un ítem de la cola atascada como resuelto, para que deje de reintentar. Llamar DESPUÉS de haber cargado el dato real con import_comprobante_data (tickets con productos), import_document o add_manual_expense (o con descartado:true si no correspondía cargar nada).',
    inputSchema: { type: 'object', properties: { queue_id: { type: 'string' }, descartado: { type: 'boolean' } }, required: ['queue_id'] }
  },
  {
    name: 'import_document',
    description: 'Sube un comprobante/ticket, recibo de sueldo, resumen de tarjeta (PDF/CSV/Excel) o captura de pago. Recibe el archivo ORIGINAL en base64 (sin el prefijo data:; no reconstruir ni recomprimir el PDF: los parsers locales dependen del formato original). Prueba UN solo tipo por llamada (el más probable según el nombre/caption). Para un resumen de tarjeta/cuenta que no entra por base64 (archivo grande) usar import_statement_data con los datos ya leídos. Si devuelve recognized:false, NO es un error — llamá a analyze_unknown_document con el mismo archivo para identificarlo de forma general (facturas de servicios, deudas, contratos, etc.) en vez de asumir que no se puede hacer nada con él.',
    inputSchema: {
      type: 'object',
      properties: {
        file_base64: { type: 'string', description: 'Contenido del archivo codificado en base64' },
        filename: { type: 'string' },
        mimetype: { type: 'string', description: 'ej: image/jpeg, application/pdf' },
        caption: { type: 'string' }
      },
      required: ['file_base64', 'filename']
    }
  },
  {
    name: 'import_salary_data',
    description: 'Carga un recibo de sueldo que VOS ya leíste (PDF, foto o captura), sin pasar el archivo. Usar SIEMPRE para recibos de sueldo en vez de import_document: es más confiable. Guarda el recibo con todos sus conceptos, crea el ingreso (neto) en finanzas y lo sincroniza a Notion. Valida haberes - retenciones + no remunerativo = neto (si no cierra no guarda, salvo forzar:true). Si ya hay un recibo del mismo período y empresa (por ejemplo uno mal leído), usar reemplazar:true. No inventar datos: si algo no se lee, omitirlo.',
    inputSchema: {
      type: 'object',
      properties: {
        empresa: { type: 'string' },
        empleado: { type: 'string' },
        legajo: { type: 'string' },
        cuil: { type: 'string' },
        periodo: { type: 'string', description: 'Período abonado YYYY-MM' },
        fecha_pago: { type: 'string', description: 'YYYY-MM-DD' },
        fecha_ingreso: { type: 'string', description: 'YYYY-MM-DD' },
        categoria: { type: 'string' },
        contratacion: { type: 'string' },
        total_bruto: { type: 'number' },
        total_neto: { type: 'number' },
        total_haberes: { type: 'number' },
        total_retenciones: { type: 'number' },
        total_no_remunerativo: { type: 'number' },
        moneda: { type: 'string', description: 'ARS por defecto' },
        conceptos: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              codigo: { type: 'string' },
              concepto: { type: 'string' },
              unidades: { type: 'string' },
              tipo: { type: 'string', description: 'haber | retencion | asignacion | no_remunerativo | otro' },
              importe: { type: 'number', description: 'Positivo; el tipo indica si suma o resta' }
            },
            required: ['concepto', 'tipo', 'importe']
          }
        },
        texto_extraido: { type: 'string' },
        notas: { type: 'string' },
        filename: { type: 'string' },
        reemplazar: { type: 'boolean', description: 'Borra recibos previos del mismo período y empresa antes de cargar' },
        forzar: { type: 'boolean', description: 'Guardar aunque los conceptos no cierren contra el neto' }
      },
      required: ['empresa', 'periodo', 'total_neto', 'conceptos']
    }
  },
  {
    name: 'import_comprobante_data',
    description: 'Carga un ticket/factura de compra que VOS ya leíste (por ejemplo una foto de get_queue_file), sin pasar por Gemini. Guarda cada producto con cantidad, precio unitario, importe y descuento (sirve para el histórico de precios) y vincula el gasto si ya existía uno compatible (mismo monto, fecha ±días) o lo crea. Usar en vez de add_manual_expense cuando hay un ticket con detalle de productos. Valida que la suma de importes = subtotal y subtotal - descuentos = total; si no cierra, no guarda (salvo forzar:true). No inventar datos: si algo no se lee, omitirlo.',
    inputSchema: {
      type: 'object',
      properties: {
        comercio: { type: 'string', description: 'ej: COTO' },
        razon_social: { type: 'string' },
        cuit: { type: 'string' },
        sucursal: { type: 'string' },
        punto_venta: { type: 'string' },
        numero_comprobante: { type: 'string' },
        tipo_comprobante: { type: 'string', description: 'ticket | factura | recibo | otro' },
        fecha: { type: 'string', description: 'YYYY-MM-DD' },
        total: { type: 'number', description: 'Total pagado (después de descuentos), positivo' },
        subtotal: { type: 'number', description: 'Subtotal sin descuentos' },
        descuentos: { type: 'number', description: 'Total de descuentos, positivo' },
        impuestos: { type: 'number' },
        moneda: { type: 'string', description: 'ARS por defecto' },
        medio_pago: { type: 'string', description: 'ej: Visa crédito' },
        tarjeta: { type: 'string' },
        tarjeta_ultimos_4: { type: 'string' },
        cuotas: { type: 'number' },
        importe_cuota: { type: 'number' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              codigo: { type: 'string' },
              descripcion: { type: 'string' },
              marca: { type: 'string' },
              cantidad: { type: 'number' },
              precio_unitario: { type: 'number' },
              importe: { type: 'number', description: 'Importe de la línea antes del descuento (cantidad x precio_unitario)' },
              descuento: { type: 'number', description: 'Descuento aplicado a la línea, positivo' },
              categoria: { type: 'string' },
              subcategoria: { type: 'string' }
            },
            required: ['descripcion', 'importe']
          }
        },
        texto_extraido: { type: 'string' },
        notas: { type: 'string' },
        filename: { type: 'string' },
        mimetype: { type: 'string' },
        forzar: { type: 'boolean', description: 'Guardar aunque los totales no cierren' }
      },
      required: ['fecha', 'total', 'items']
    }
  },
  {
    name: 'import_statement_data',
    description: 'Carga un RESUMEN DE TARJETA o de cuenta que VOS ya leíste (PDF/captura), sin pasar el archivo y sin Gemini. Usar SIEMPRE para resúmenes cuando el PDF es grande o import_document no lo reconoce — nunca cargar un resumen línea por línea con add_manual_expense. Mismo circuito que un PDF importado: crea los movimientos con categoría segura (reglas y comercios conocidos), concilia lo que ya estaba cargado a mano (monto ±1% y fecha ±1 día) en vez de duplicarlo, ignora lo que ya entró por otra importación, deja el resto en pendientes (list_pending/classify_group) y sincroniza a Notion. Pasá TODAS las líneas de consumo tal cual figuran (descripcion literal, comprobante literal con su sufijo K/*, fecha de la línea, cuotas NN/MM separadas), incluidas devoluciones (es_credito:true) e impuestos/percepciones del final; NO pases saldo anterior, pagos del resumen (SU PAGO) ni totales. Montos siempre en positivo. Pasá total_consumos_pesos/dolares del resumen: si la suma no cierra no guarda nada (salvo forzar:true). categoria solo si es inequívoca (si no, que quede pendiente). Si devuelve completo:false, volver a llamar con EXACTAMENTE los mismos datos: retoma sin duplicar.',
    inputSchema: {
      type: 'object',
      properties: {
        proveedor: { type: 'string', description: 'Banco/billetera, ej "Banco Galicia"' },
        tarjeta: { type: 'string', description: 'Visa | Mastercard | Amex ... (vacío si es resumen de cuenta)' },
        cuenta: { type: 'string', description: 'Número de cuenta del resumen, si figura' },
        fecha_cierre: { type: 'string', description: 'YYYY-MM-DD' },
        fecha_vencimiento: { type: 'string', description: 'YYYY-MM-DD' },
        periodo: { type: 'string', description: 'YYYY-MM (si no se pasa, sale del cierre)' },
        total_pesos: { type: 'number', description: 'Total a pagar / saldo actual en pesos' },
        total_dolares: { type: 'number', description: 'Total a pagar / saldo actual en dólares' },
        pago_minimo: { type: 'number' },
        total_consumos_pesos: { type: 'number', description: 'Total de consumos del período en pesos según el resumen (control de lectura)' },
        total_consumos_dolares: { type: 'number', description: 'Total de consumos del período en dólares según el resumen (control de lectura)' },
        movimientos: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              fecha: { type: 'string', description: 'YYYY-MM-DD de la línea (en cuotas: la fecha original de compra que muestra el resumen)' },
              descripcion: { type: 'string', description: 'Texto literal de la línea, sin la cuota ni el monto (ej "MERPAGO*FINAER", "IVA RG 4240 21%( 15204,12)")' },
              comprobante: { type: 'string', description: 'Literal, con sufijo si lo tiene (ej "611714K", "747738*")' },
              monto: { type: 'number', description: 'Positivo' },
              moneda: { type: 'string', description: 'ARS (default) | USD | ...' },
              es_credito: { type: 'boolean', description: 'true para líneas con signo menos (devoluciones, reintegros, bonificaciones)' },
              cuota_actual: { type: 'number' },
              cuotas_totales: { type: 'number' },
              categoria: { type: 'string', description: 'Solo si es inequívoca' },
              subcategoria: { type: 'string' }
            },
            required: ['fecha', 'descripcion', 'monto']
          }
        },
        forzar: { type: 'boolean', description: 'Guardar aunque los totales no cierren' }
      },
      required: ['movimientos']
    }
  },
  {
    name: 'analyze_unknown_document',
    description: 'Analiza un documento financiero que import_document no pudo reconocer como ninguno de sus tipos específicos (facturas de servicios, estados de deuda, contratos, notificaciones de vencimiento, etc.). Extrae entidad/monto/vencimiento en general y lo guarda como nota — no lo descarta. Usar SIEMPRE que import_document devuelva recognized:false, con el mismo archivo.',
    inputSchema: {
      type: 'object',
      properties: {
        file_base64: { type: 'string' },
        filename: { type: 'string' },
        mimetype: { type: 'string' },
        caption: { type: 'string' }
      },
      required: ['file_base64', 'filename']
    }
  },
  {
    name: 'add_manual_expense',
    description: 'Carga UN gasto/ingreso/deuda contado en lenguaje natural, sin archivo (ej: "gasté 5000 en el kiosco", "me prestaron 10000 hasta fin de mes"). Pasa por Gemini (puede quedarse sin cuota) y a veces pone la fecha de hoy: revisar movimiento.fecha en la respuesta y corregir con update_movement si hace falta. No usar para resúmenes de tarjeta/cuenta (eso es import_statement_data) ni para clasificar pendientes existentes (eso es classify_group).',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }
  },
  {
    name: 'find_movements',
    description: 'Busca movimientos YA cargados (ya clasificados/impactados, no pendientes) para obtener su movimiento_id antes de corregirlos o borrarlos. Filtros combinables (al menos uno): query (texto del comercio o descripción), monto (magnitud, ±1 peso, sin importar el signo), categoria, desde/hasta (YYYY-MM-DD). Devuelve hasta 50 movimientos, más recientes primero, con id, fecha, tipo, monto, comercio, categoría, origen y si está vinculado a un importado y a Notion. Si hay más de un candidato, mostrárselos al usuario y confirmar cuál antes de modificar.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Texto a buscar en comercio/descripción (ej: "Schill")' },
        monto: { type: 'number', description: 'Monto aproximado (magnitud)' },
        categoria: { type: 'string' },
        desde: { type: 'string', description: 'YYYY-MM-DD' },
        hasta: { type: 'string', description: 'YYYY-MM-DD' },
        limit: { type: 'number', description: 'Máximo de resultados (default 20, tope 50)' }
      }
    }
  },
  {
    name: 'update_movement',
    description: 'Corrige un movimiento YA cargado (no sirve para pendientes: eso es classify_group). Usar el movimiento_id de find_movements. Se pasa SOLO lo que cambia: categoria (+ subcategoria; al cambiar la categoría la subcategoría vieja se reemplaza o se limpia), comercio, entidad (nombre canónico de la persona/comercio; NO aprende alias salvo guardar_alias:true), descripcion (reemplaza), monto (magnitud: el signo se conserva), fecha (YYYY-MM-DD), tipo (gasto|ingreso|devolucion|transferencia|ajuste), moneda (ARS|USD|…). Guarda en Supabase, refleja el cambio en la fila importada vinculada y sincroniza a Notion. Devuelve antes/después. Verificar con el usuario cuál es el movimiento antes de llamar.',
    inputSchema: {
      type: 'object',
      properties: {
        movimiento_id: { type: 'string', description: 'uuid de find_movements' },
        categoria: { type: 'string' },
        subcategoria: { type: 'string' },
        comercio: { type: 'string' },
        entidad: { type: 'string' },
        guardar_alias: { type: 'boolean', description: 'Solo con entidad: recordar el texto crudo actual como alias de esa entidad' },
        descripcion: { type: 'string' },
        monto: { type: 'number', description: 'Magnitud positiva; el signo (gasto/ingreso) se conserva' },
        fecha: { type: 'string', description: 'YYYY-MM-DD' },
        tipo: { type: 'string' },
        moneda: { type: 'string', description: 'Código ISO (ARS, USD, EUR)' }
      },
      required: ['movimiento_id']
    }
  },
  {
    name: 'delete_movement',
    description: 'Borra un movimiento YA cargado. Es destructivo: la primera llamada SIN confirmar:true no borra nada y devuelve una vista previa de los efectos; mostrarla al usuario y repetir con confirmar:true solo si él confirma. Archiva la página de Notion y desvincula (sin borrar) las filas importadas, comprobantes y recibos de sueldo asociados; las filas importadas quedan ignoradas, o vuelven a pendientes con devolver_a_pendientes:true (útil si el movimiento estaba mal clasificado y se quiere clasificar de nuevo). Se bloquea si el movimiento tiene deudas o particiones de gasto compartido vinculadas.',
    inputSchema: {
      type: 'object',
      properties: {
        movimiento_id: { type: 'string', description: 'uuid de find_movements' },
        confirmar: { type: 'boolean', description: 'true solo después de que el usuario confirmó el borrado' },
        devolver_a_pendientes: { type: 'boolean' }
      },
      required: ['movimiento_id']
    }
  },
  {
    name: 'save_purchase_note',
    description: 'Anota una COMPRA/PAGO que Cristian acaba de hacer (ej. dictado por el Atajo: "acabo de comprar yerba y café en el chino, 8500, con la de MP"). NO crea un movimiento ni suma en reportes: guarda fecha/hora y el detalle, y cuando entra el movimiento real (notificación del banco/MP, resumen de tarjeta, ticket o gasto manual) se vincula solo y le agrega el detalle a la descripción (y la categoría si la nota la trae). Si el movimiento ya había entrado, lo vincula en el momento. Usar ESTA tool (no add_manual_expense ni save_note) cuando Cristian cuenta algo que acaba de comprar/pagar con tarjeta, MP, débito o transferencia. Pasar texto tal cual lo dijo y extraer SOLO lo que dijo explícitamente: monto (magnitud), comercio, medio_pago, categoria (solo si es obvia por lo que dijo), cuotas. No inventar. fecha_hora solo si dijo que fue en otro momento ("ayer a la tarde"): YYYY-MM-DD HH:mm hora Argentina; si no, se usa ahora. Devuelve texto_para_siri (respuesta corta para leer en voz alta) y, si aplica, aviso (ej. efectivo: no va a llegar movimiento, ofrecer add_manual_expense).',
    inputSchema: {
      type: 'object',
      properties: {
        texto: { type: 'string', description: 'Lo que dijo Cristian, tal cual' },
        monto: { type: 'number', description: 'Total pagado, positivo, solo si lo dijo' },
        moneda: { type: 'string', description: 'ARS por defecto' },
        comercio: { type: 'string', description: 'Dónde compró, solo si lo dijo' },
        medio_pago: { type: 'string', description: 'ej: Mercado Pago, Visa, Mastercard, débito, efectivo, transferencia' },
        categoria: { type: 'string', description: 'Solo si es inequívoca (ej Supermercado, Comida afuera, Farmacia)' },
        subcategoria: { type: 'string' },
        cuotas: { type: 'number', description: 'Cantidad de cuotas si lo dijo' },
        fecha_hora: { type: 'string', description: 'Solo si la compra NO fue recién: YYYY-MM-DD HH:mm (hora Argentina)' }
      },
      required: ['texto']
    }
  },
  {
    name: 'list_purchase_notes',
    description: 'Lista las notas de compra del Atajo que todavía no tienen movimiento vinculado: pendiente (todavía no entró nada compatible), a_confirmar (hay candidatos y Cristian tiene que elegir; vienen en candidatos con tipo movimiento|importado, id, fecha, monto, descripcion, score) y huerfana (pasaron 45 días sin movimiento: probablemente efectivo u olvido). Antes de listar intenta vincular lo nuevo (recien_vinculadas). Usar cuando pregunte "qué notas de compra tengo sin vincular", al revisar pendientes, o después de cargar un resumen.',
    inputSchema: {
      type: 'object',
      properties: {
        estado: { type: 'string', description: 'Filtro: pendiente,a_confirmar,huerfana,vinculada,descartada (coma). Default: pendiente,a_confirmar,huerfana' },
        incluir_vinculadas: { type: 'boolean' },
        limit: { type: 'number' }
      }
    }
  },
  {
    name: 'resolve_purchase_note',
    description: 'Resuelve una nota de compra: accion "vincular" con movimiento_id (movimiento ya cargado, de los candidatos o de find_movements) o importado_id (fila pendiente de los candidatos) — agrega el detalle de la nota a la descripción, aplica la categoría de la nota si el movimiento no tenía una útil (o la que se pase en categoria), clasifica la fila pendiente si hay categoría, y sincroniza a Notion; "descartar" (no corresponde, ej. se anuló la compra); "reabrir" (deshacer un vínculo equivocado). Confirmar con Cristian cuál candidato antes de vincular.',
    inputSchema: {
      type: 'object',
      properties: {
        nota_id: { type: 'string' },
        accion: { type: 'string', description: 'vincular | descartar | reabrir' },
        movimiento_id: { type: 'string' },
        importado_id: { type: 'string' },
        categoria: { type: 'string', description: 'Opcional: categoría a aplicar al vincular' },
        subcategoria: { type: 'string' }
      },
      required: ['nota_id', 'accion']
    }
  },
  {
    name: 'save_note',
    description: 'Guarda una nota/idea/pendiente de tarea suelta que no es ni finanzas ni una pregunta — algo que el usuario quiere que quede anotado. Si es una compra/pago que acaba de hacer, usar save_purchase_note.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }
  }
];
