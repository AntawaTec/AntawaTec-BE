// =============================================================================
// notification-dispatch — pipeline de notificaciones (RUNBOOK 3.8), SANDBOX.
//
// Invocada por cron (pg_cron+pg_net) o manualmente. Dos pasos por corrida:
//   A) BARRIDO state-driven: encuentra eventos del ciclo de vida sin su fila de
//      notificación y la inserta 'queued' (idempotente por el índice único de 0034).
//      Esto vive en la edge function (no en triggers) → honra la regla del BE, y al
//      ser state-driven no se puede saltear un evento (durable, no fire-and-forget).
//      Cada lectura es PAGINADA (`_shared/paginate.ts`: PostgREST corta en
//      max_rows=1000 en silencio) y ACOTADA a los últimos SWEEP_WINDOW_DAYS por
//      `updated_at` (salvo el recordatorio, que ya acota por `scheduled_at`).
//   B) DRENADO: procesa 'queued' + 'failed' (attempts<MAX), renderiza, "envía" (en
//      sandbox = dry-run), marca 'sent'/'failed'. El reintento es el mismo drenado.
//
// DOS CANALES: cada evento puede encolar una fila por canal (whatsapp y/o email) y
// el drenado bifurca por `channel`. El dedupe es por (entidad, plantilla, CANAL) —
// índice de 0034; el onConflict de abajo es su otra mitad, no se tocan por separado.
//
// Alcance del email (lote L2, «correos de la orden»): quote_ready, vehicle_received
// (con la ORDEN en PDF adjunta), work_in_process (email-only, sin adjunto) y
// delivery_completed (con el RECIBO en PDF adjunto). Los cuatro restantes (las tres
// de citas y vehicle_ready) siguen whatsapp-only.
//
// Dos reglas del drenado que solo existen por los PDFs:
//   * HOLD de 15 min para (vehicle_received, email): la orden se crea vacía y el
//     taller la completa después. Adjuntar el PDF en el primer tick mandaría una
//     orden en blanco. La fila queda 'queued' sin gastar un intento.
//   * PDF_PER_TICK: tope de PDFs por corrida. Generar+adjuntar es lo único caro de
//     todo el pipeline y el cron corre cada minuto; lo que sobra espera al próximo
//     tick en vez de arriesgar el timeout de la función.
//
// Órdenes ANULADAS (0055, `voided_at`): los 4 barridos de work_orders las saltean
// y el drenado relee la orden antes de mandar cada fila de work_order (cubre la
// carrera con un anulado en vuelo). Lo pendiente al anular ya lo cancela la RPC
// en su transacción. Filtrar es ACHICAR lo que el barrido ve: no necesita backfill.
// Requiere la 0055 aplicada (`db push` antes de deployar esta función).
//
// Decidido vía debate dual-Opus. service_role (createAdminClient) → puede escribir
// notification_log (que no tiene insert policy para authenticated).
// =============================================================================
import { createAdminClient } from "../_shared/supabaseAdmin.ts";
import { ok, unauthorized, serverError, preflight } from "../_shared/response.ts";
import { renderTemplate, type NotificationPayload } from "../_shared/notificationTemplates.ts";
import { sendWhatsApp } from "../_shared/whatsappTransport.ts";
import {
  renderEmail,
  type EmailPayload,
  type QuoteSnapshot,
  type QuoteSnapshotSection,
} from "../_shared/emailTemplates.ts";
import { pdfAttachment, sendEmail, type EmailAttachment } from "../_shared/emailTransport.ts";
import {
  pdfFileName,
  renderDeliveryReceiptPdf,
  renderOrderPdf,
  type LogoImage,
} from "../_shared/orderPdf.ts";
import { createCatalogCache, fetchLogo, loadOrderPdfSnapshot } from "../_shared/orderSnapshot.ts";
import { selectAll } from "../_shared/paginate.ts";
import { ecDayStartMs, ecMinutesOfDay } from "../_shared/ecTime.ts";
import { parseContentSids } from "../_shared/twilio.ts";

const MAX_ATTEMPTS = 5;
const DRAIN_LIMIT = 100;
// Gracia antes de mandar la orden en PDF: el FE crea la work_order y recién
// después guarda km, checklist, trabajos del catálogo y repuestos. 15 minutos
// cubren una recepción normal sin que el aviso deje de ser "al momento".
const VEHICLE_RECEIVED_EMAIL_HOLD_MS = 15 * 60_000;
// Tope de PDFs por corrida (el cron corre cada minuto ⇒ 480/hora de techo).
const PDF_PER_TICK = 8;
// Qué documento adjunta cada plantilla de correo. Las que no están acá van sin
// adjunto y no pagan ni el fetch de la orden ni el presupuesto de PDFs.
const PDF_KIND: Record<string, "orden" | "recibo"> = {
  vehicle_received: "orden",
  delivery_completed: "recibo",
};
// Tope de ids por request en los filtros `.in(...)`: PostgREST los manda en la URL
// y una lista larga de UUIDs la desborda. Solo importa cuando el histórico crece.
const IN_CHUNK = 200;
// Ventana del barrido: solo mira filas con `updated_at` en los últimos N días.
// Por `updated_at` y NO por `created_at` porque cada bloque busca un CAMBIO DE
// ESTADO, y todo UPDATE bumpea `updated_at` (trigger `set_updated_at`): una orden
// de hace un año que hoy pasa a 'delivery' entra hoy. Si el pipeline estuviera
// caído más de N días, se resuelve SEMBRANDO (backfill, como 0041/0044) antes de
// ampliar la ventana, nunca al revés: ampliar lo que ve el barrido equivale, para
// el dedupe, a estrenar un par y mandaría avisos viejos reales.
const SWEEP_WINDOW_DAYS = 30;

type Row = Record<string, unknown>;
type Channel = "whatsapp" | "email";

const firstOf = <T>(v: T | T[] | null | undefined): T | null =>
  Array.isArray(v) ? v[0] ?? null : v ?? null;

function chunk<T>(arr: T[], size = IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// ---------------------------------------------------------------------------
// Identidad del taller
// ---------------------------------------------------------------------------
// Una notificación tiene que decir DE QUÉ TALLER viene: los ~18 talleres comparten
// una WABA, un número y un dominio de correo, así que el remitente es genérico por
// construcción y la identidad solo puede viajar en el CONTENIDO (firma del WhatsApp,
// encabezado del email). Un solo select por corrida → Map en memoria: evaluado
// contra embeber shops en las 5+ queries del barrido, el mapa gana con ~18 filas.
interface ShopInfo {
  id: string;
  name: string | null;
  contact_phone: string | null;
  contact_email: string | null;
  logo_url: string | null;
  address: string | null;
}

async function loadShops(
  admin: ReturnType<typeof createAdminClient>,
): Promise<Map<string, ShopInfo>> {
  const { data, error } = await admin
    .from("shops")
    .select("id, name, contact_phone, contact_email, logo_url, address");
  if (error) throw error;
  const map = new Map<string, ShopInfo>();
  for (const s of data ?? []) map.set(s.id as string, s as unknown as ShopInfo);
  return map;
}

// Inserta filas 'queued' para los candidatos que aún no tienen su notificación.
// Upsert ignore-duplicates sobre el índice de 0034 → idempotente y race-safe. El
// onConflict DEBE incluir `channel` (si no, la fila de email choca con la de
// whatsapp del mismo evento y se descarta en silencio).
//
// Devuelve las filas REALMENTE insertadas, no los candidatos posteados: el
// `.select("id")` tras el upsert ignore-duplicates trae solo lo nuevo (ON CONFLICT
// DO NOTHING no retorna duplicados). De esto depende el Paso 0 del runbook —
// "repetir hasta enqueued: 0" — que con el conteo de candidatos jamás terminaría,
// porque los bloques whatsapp repostean todo el histórico en cada tick.
async function enqueueMissing(
  admin: ReturnType<typeof createAdminClient>,
  template: string,
  relatedType: string,
  rows: Array<{ id: string; shop_id: string; customer_id: string | null; payload: NotificationPayload }>,
  channel: Channel = "whatsapp",
): Promise<number> {
  if (rows.length === 0) return 0;
  const toInsert = rows.map((r) => ({
    shop_id: r.shop_id,
    customer_id: r.customer_id,
    channel,
    template,
    related_entity_type: relatedType,
    related_entity_id: r.id,
    payload: r.payload as unknown as Record<string, unknown>,
    status: "queued" as const,
  }));
  // En tramos de IN_CHUNK: acota el body y el RETURNING mientras haya muchos
  // candidatos en ventana. Con ignoreDuplicates no hay atomicidad que perder.
  let inserted = 0;
  for (const part of chunk(toInsert)) {
    const { data, error } = await admin
      .from("notification_log")
      .upsert(part, {
        onConflict: "related_entity_type,related_entity_id,template,channel",
        ignoreDuplicates: true,
      })
      .select("id");
    if (error) throw error;
    inserted += data?.length ?? 0;
  }
  return inserted;
}

// Pre-filtro barato: qué eventos YA tienen fila, por canal. Existe para no pagar el
// fetch pesado del snapshot de la cotización en cada tick del cron: en régimen
// estacionario no falta ninguno y no se dispara ninguna query de detalle. NO es la
// garantía de unicidad — esa sigue siendo el upsert ignore-duplicates (race-safe).
async function existingByChannel(
  admin: ReturnType<typeof createAdminClient>,
  template: string,
  relatedType: string,
  ids: string[],
): Promise<{ whatsapp: Set<string>; email: Set<string> }> {
  const out = { whatsapp: new Set<string>(), email: new Set<string>() };
  for (const part of chunk(ids)) {
    const { data, error } = await admin
      .from("notification_log")
      .select("related_entity_id, channel")
      .eq("template", template)
      .eq("related_entity_type", relatedType)
      .in("related_entity_id", part);
    if (error) throw error;
    for (const r of data ?? []) {
      const id = r.related_entity_id as string;
      if ((r.channel as string) === "email") out.email.add(id);
      else out.whatsapp.add(id);
    }
  }
  return out;
}

// Snapshot de la cotización al momento de encolar. El correo debe reflejar EXACTO
// lo que el dueño envió: si edita la cotización después, lo ya encolado no cambia
// (y el drenado se mantiene puro, sin I/O de negocio). Se llama solo con los ids
// faltantes que detectó el pre-filtro.
async function loadQuoteSnapshots(
  admin: ReturnType<typeof createAdminClient>,
  quoteIds: string[],
): Promise<Map<string, QuoteSnapshot>> {
  const map = new Map<string, QuoteSnapshot>();
  const ids = [...new Set(quoteIds.filter(Boolean))];
  if (ids.length === 0) return map;

  for (const part of chunk(ids)) {
    const { data, error } = await admin
      .from("quotes")
      .select("id, quote_number, subtotal, discount, tax, total")
      .in("id", part);
    if (error) throw error;
    for (const q of data ?? []) {
      map.set(q.id as string, {
        quote_number: (q.quote_number as number) ?? null,
        subtotal: (q.subtotal as number) ?? null,
        discount: (q.discount as number) ?? null,
        tax: (q.tax as number) ?? null,
        total: (q.total as number) ?? null,
        sections: [],
      });
    }
  }

  for (const part of chunk(ids)) {
    const { data, error } = await admin
      .from("quote_sections")
      .select("quote_id, section_type, subtotal, quote_items(description, quantity, unit_price, line_total)")
      .in("quote_id", part);
    if (error) throw error;
    for (const s of data ?? []) {
      const snap = map.get(s.quote_id as string);
      if (!snap) continue;
      const items = (s.quote_items ?? []) as Row[];
      const section: QuoteSnapshotSection = {
        section_type: (s.section_type as string) ?? null,
        subtotal: (s.subtotal as number) ?? null,
        items: items.map((it) => ({
          description: (it.description as string) ?? null,
          quantity: (it.quantity as number) ?? null,
          unit_price: (it.unit_price as number) ?? null,
          line_total: (it.line_total as number) ?? null,
        })),
      };
      snap.sections.push(section);
    }
  }
  return map;
}

const itemDescriptions = (snap: QuoteSnapshot | null): string[] =>
  (snap?.sections ?? []).flatMap((s) => (s.items ?? []).map((i) => i.description ?? "")).filter(Boolean);

// ---------------------------------------------------------------------------
// Payloads (snapshot que guarda el barrido; el render es puro y reproducible)
// ---------------------------------------------------------------------------
function shopFields(shop: ShopInfo | null): Pick<NotificationPayload, "shop_name" | "contact_phone"> {
  return { shop_name: shop?.name ?? null, contact_phone: shop?.contact_phone ?? null };
}

function shopEmailFields(shop: ShopInfo | null): Pick<EmailPayload, "contact_email" | "logo_url" | "address"> {
  return {
    contact_email: shop?.contact_email ?? null,
    logo_url: shop?.logo_url ?? null,
    address: shop?.address ?? null,
  };
}

function woPayload(w: Row, shop: ShopInfo | null): NotificationPayload {
  const c = firstOf(w.customer as Row | Row[]);
  const v = firstOf(w.vehicle as Row | Row[]);
  const d = firstOf(w.delivery as Row | Row[]);
  return {
    customer_name: (c?.name as string) ?? null,
    whatsapp_number: (c?.whatsapp_number as string) ?? null,
    plate: (v?.plate as string) ?? null,
    make: (v?.make as string) ?? null,
    model: (v?.model as string) ?? null,
    // CRUDO (multilínea, con viñetas): el aplanado a un parámetro válido de Meta lo
    // hace el render — el payload guarda el snapshot fiel de lo que escribió el taller.
    services_summary: (d?.services_summary as string) ?? null,
    ...shopFields(shop),
  } as NotificationPayload & { whatsapp_number: string | null };
}

// Con WHATSAPP_PROVIDER=twilio la plantilla solo existe si su SID está en
// TWILIO_CONTENT_SIDS; con Meta el nombre basta (la decide la plantilla registrada).
function reminderTodayConfigured(): boolean {
  const provider = (Deno.env.get("WHATSAPP_PROVIDER") ?? "meta").trim().toLowerCase();
  if (provider !== "twilio") return true;
  return Boolean(parseContentSids(Deno.env.get("TWILIO_CONTENT_SIDS"))["appointment_reminder_today"]);
}

function apptPayload(a: Row, shop: ShopInfo | null): NotificationPayload {
  const c = firstOf(a.customer as Row | Row[]);
  const v = firstOf(a.vehicle as Row | Row[]);
  return {
    customer_name: (c?.name as string) ?? null,
    whatsapp_number: (c?.whatsapp_number as string) ?? null,
    plate: (v?.plate as string) ?? null,
    make: (v?.make as string) ?? null,
    model: (v?.model as string) ?? null,
    scheduled_at: (a.scheduled_at as string) ?? null,
    ...shopFields(shop),
  } as NotificationPayload & { whatsapp_number: string | null };
}

function quotePayload(q: Row, shop: ShopInfo | null, snap: QuoteSnapshot | null): NotificationPayload {
  const c = firstOf(q.customer as Row | Row[]);
  const v = firstOf(q.vehicle as Row | Row[]);
  return {
    customer_name: (c?.name as string) ?? null,
    whatsapp_number: (c?.whatsapp_number as string) ?? null,
    plate: (v?.plate as string) ?? null,
    make: (v?.make as string) ?? null,
    model: (v?.model as string) ?? null,
    // Insumos del resumen corto del WhatsApp ({{3}} de quote_ready). Salen del MISMO
    // snapshot que el correo, así ambos canales cuentan la misma historia.
    quote_item_descriptions: itemDescriptions(snap),
    quote_total: (q.total as number) ?? null,
    ...shopFields(shop),
  } as NotificationPayload & { whatsapp_number: string | null };
}

function toEmailPayload(
  base: NotificationPayload,
  customer: Row | null,
  shop: ShopInfo | null,
  quote: QuoteSnapshot | null,
): EmailPayload {
  return {
    ...base,
    email: (customer?.email as string) ?? null,
    ...shopEmailFields(shop),
    quote,
  };
}

// ---------------------------------------------------------------------------
// Barrido
// ---------------------------------------------------------------------------
async function sweep(
  admin: ReturnType<typeof createAdminClient>,
): Promise<{ enqueued: number; scanned: number; resendError: string | null }> {
  let enq = 0;
  let resendError: string | null = null;
  // Filas leídas por el barrido (suma de los 7 bloques): el único observable
  // externo de que la ventana y el paginado hacen lo que dicen.
  let scanned = 0;
  const sinceIso = new Date(Date.now() - SWEEP_WINDOW_DAYS * 86_400_000).toISOString();
  const shops = await loadShops(admin);
  const shopOf = (id: unknown) => shops.get(id as string) ?? null;

  const woSel =
    "id, shop_id, customer_id, status, quote_id, customer:customers(name, whatsapp_number, email), vehicle:vehicles(plate, make, model)";
  const apSel =
    "id, shop_id, customer_id, scheduled_at, source, status, customer:customers(name, whatsapp_number), vehicle:vehicles(plate, make, model)";
  const qtSel =
    "id, shop_id, customer_id, quote_number, total, sent_at, customer:customers(name, whatsapp_number, email), vehicle:vehicles(plate, make, model)";

  // vehicle_received: toda orden creada. WhatsApp para todas + email (alcance v1)
  // con el detalle de los trabajos acordados cuando la orden nace de una cotización.
  {
    const rows = await selectAll<Row>(() =>
      admin.from("work_orders").select(woSel).is("voided_at", null).gte("updated_at", sinceIso));
    scanned += rows.length;
    enq += await enqueueMissing(admin, "vehicle_received", "work_order",
      rows.map((w) => ({ id: w.id as string, shop_id: w.shop_id as string, customer_id: w.customer_id as string, payload: woPayload(w, shopOf(w.shop_id)) })));

    if (rows.length > 0) {
      const existing = await existingByChannel(admin, "vehicle_received", "work_order", rows.map((w) => w.id as string));
      const missing = rows.filter((w) => !existing.email.has(w.id as string));
      // Solo los faltantes CON cotización enlazada pagan el fetch del snapshot.
      const snaps = await loadQuoteSnapshots(admin, missing.map((w) => w.quote_id as string).filter(Boolean));
      enq += await enqueueMissing(admin, "vehicle_received", "work_order",
        missing.map((w) => {
          const shop = shopOf(w.shop_id);
          const quote = w.quote_id ? snaps.get(w.quote_id as string) ?? null : null;
          return {
            id: w.id as string,
            shop_id: w.shop_id as string,
            customer_id: w.customer_id as string,
            payload: toEmailPayload(woPayload(w, shop), firstOf(w.customer as Row | Row[]), shop, quote),
          };
        }), "email");
    }
  }
  // vehicle_ready: orden que alcanzó (o pasó) 'delivery'.
  {
    const rows = await selectAll<Row>(() =>
      admin.from("work_orders").select(woSel).in("status", ["delivery", "historical"]).is("voided_at", null).gte("updated_at", sinceIso));
    scanned += rows.length;
    enq += await enqueueMissing(admin, "vehicle_ready", "work_order",
      rows.map((w) => ({ id: w.id as string, shop_id: w.shop_id as string, customer_id: w.customer_id as string, payload: woPayload(w, shopOf(w.shop_id)) })));
  }
  // work_in_process: orden en curso. EMAIL-ONLY y SOLO `status = 'in_process'`, no
  // "in_process o posterior" como vehicle_ready: es un estado TRANSITORIO y el
  // barrido no tiene memoria del camino. Una orden que salta de quote a delivery
  // entre dos ticks nunca estuvo "en proceso" para el cliente, y encolarle este
  // aviso junto con "tu vehículo está listo" en el mismo minuto sería absurdo.
  // (El histórico anterior al lanzamiento lo neutraliza el backfill de 0041.)
  {
    const rows = await selectAll<Row>(() =>
      admin.from("work_orders").select(woSel).eq("status", "in_process").is("voided_at", null).gte("updated_at", sinceIso));
    scanned += rows.length;
    if (rows.length > 0) {
      const existing = await existingByChannel(admin, "work_in_process", "work_order", rows.map((w) => w.id as string));
      const missing = rows.filter((w) => !existing.email.has(w.id as string));
      enq += await enqueueMissing(admin, "work_in_process", "work_order",
        missing.map((w) => {
          const shop = shopOf(w.shop_id);
          return {
            id: w.id as string,
            shop_id: w.shop_id as string,
            customer_id: w.customer_id as string,
            payload: toEmailPayload(woPayload(w, shop), firstOf(w.customer as Row | Row[]), shop, null),
          };
        }), "email");
    }
  }
  // delivery_completed: orden entregada (historical). El embed 1:1 con la entrega
  // (work_order_deliveries.work_order_id es UNIQUE) trae el resumen que el taller
  // escribió al entregar; el cierre rápido lo deja NULL y el render usa su fallback.
  // Los DOS canales: el WhatsApp lleva el resumen aplanado, el correo el recibo en
  // PDF (que el drenado genera desde la orden fresca, no desde este payload).
  {
    const rows = await selectAll<Row>(() =>
      admin.from("work_orders")
        .select(`${woSel}, delivery:work_order_deliveries(services_summary)`)
        .eq("status", "historical")
        .is("voided_at", null)
        .gte("updated_at", sinceIso));
    scanned += rows.length;
    enq += await enqueueMissing(admin, "delivery_completed", "work_order",
      rows.map((w) => ({ id: w.id as string, shop_id: w.shop_id as string, customer_id: w.customer_id as string, payload: woPayload(w, shopOf(w.shop_id)) })));

    if (rows.length > 0) {
      const existing = await existingByChannel(admin, "delivery_completed", "work_order", rows.map((w) => w.id as string));
      const missing = rows.filter((w) => !existing.email.has(w.id as string));
      enq += await enqueueMissing(admin, "delivery_completed", "work_order",
        missing.map((w) => {
          const shop = shopOf(w.shop_id);
          return {
            id: w.id as string,
            shop_id: w.shop_id as string,
            customer_id: w.customer_id as string,
            payload: toEmailPayload(woPayload(w, shop), firstOf(w.customer as Row | Row[]), shop, null),
          };
        }), "email");
    }
  }
  // appointment_confirmed: toda cita activa y futura, venga de una cotización o
  // se haya agendado a mano (pedido del taller 2026-10-06; antes era solo
  // `source = 'quote'`). `scheduled_at >= now` evita confirmar una cita que ya
  // pasó (p. ej. una reprogramada hacia atrás); el histórico anterior al
  // lanzamiento lo neutraliza el backfill de 0046.
  const nowIso = new Date().toISOString();
  {
    const rows = await selectAll<Row>(() =>
      admin.from("appointments").select(apSel)
        .in("status", ["scheduled", "confirmed"]).gte("scheduled_at", nowIso).gte("updated_at", sinceIso));
    scanned += rows.length;
    enq += await enqueueMissing(admin, "appointment_confirmed", "appointment",
      rows.map((a) => ({ id: a.id as string, shop_id: a.shop_id as string, customer_id: a.customer_id as string, payload: apptPayload(a, shopOf(a.shop_id)) })));
  }
  // appointment_reminder_today: el día de la cita, desde las 07:00 de Ecuador.
  // El barrido corre cada minuto, así que "a las 07:00" es "el primer tick en que
  // ya son las 7" y el dedupe garantiza una sola vez. Condiciones:
  //   * cita de HOY (día de Ecuador) que todavía no pasó,
  //   * agendada ANTES de las 07:00 de hoy — una cita creada a las 10 para las 15
  //     ya recibió su confirmación ese mismo minuto; recordársela también sería
  //     mandar dos mensajes seguidos.
  // Por Twilio cada plantilla necesita su ContentSid: sin el de esta, no se encola
  // nada (encolar sin SID = 5 fallos y la fila muere por el dedupe).
  {
    const nowMs = Date.now();
    const dayStart = ecDayStartMs(nowMs);
    const sevenAm = new Date(dayStart + 7 * 3600_000).toISOString();
    const dayEnd = new Date(dayStart + 86_400_000).toISOString();
    if (ecMinutesOfDay(nowMs) >= 7 * 60 && reminderTodayConfigured()) {
      const rows = await selectAll<Row>(() =>
        admin.from("appointments").select(`${apSel}, created_at`)
          .in("status", ["scheduled", "confirmed"])
          .gte("scheduled_at", nowIso).lt("scheduled_at", dayEnd)
          .lt("created_at", sevenAm));
      scanned += rows.length;
      enq += await enqueueMissing(admin, "appointment_reminder_today", "appointment",
        rows.map((a) => ({ id: a.id as string, shop_id: a.shop_id as string, customer_id: a.customer_id as string, payload: apptPayload(a, shopOf(a.shop_id)) })));
    }
  }
  // appointment_reminder_24h: citas en la ventana [now+23h, now+24h], activas.
  // Solo se pagina: su ventana es por `scheduled_at`, NO por `updated_at` (una
  // cita agendada hace 2 meses para mañana no se tocó en 30 días y debe entrar).
  {
    const from = new Date(Date.now() + 23 * 3600_000).toISOString();
    const to = new Date(Date.now() + 24 * 3600_000).toISOString();
    const rows = await selectAll<Row>(() =>
      admin.from("appointments").select(apSel)
        .gte("scheduled_at", from).lte("scheduled_at", to).in("status", ["scheduled", "confirmed"]));
    scanned += rows.length;
    enq += await enqueueMissing(admin, "appointment_reminder_24h", "appointment",
      rows.map((a) => ({ id: a.id as string, shop_id: a.shop_id as string, customer_id: a.customer_id as string, payload: apptPayload(a, shopOf(a.shop_id)) })));
  }
  // quote_ready: cotización que el dueño marcó como enviada al cliente (0033).
  // sent_at nace NULL en todas las filas existentes → este evento NO arrastra
  // backlog histórico. Ambos canales necesitan el snapshot (el WhatsApp para su
  // línea de resumen, el correo para el desglose), así que el pre-filtro de
  // faltantes cubre a los dos.
  {
    const rows = await selectAll<Row>(() =>
      admin.from("quotes").select(qtSel).not("sent_at", "is", null).gte("updated_at", sinceIso));
    scanned += rows.length;
    if (rows.length > 0) {
      const ids = rows.map((q) => q.id as string);
      const existing = await existingByChannel(admin, "quote_ready", "quote", ids);
      const missing = ids.filter((id) => !existing.whatsapp.has(id) || !existing.email.has(id));
      const snaps = await loadQuoteSnapshots(admin, missing);

      const wa = rows.filter((q) => !existing.whatsapp.has(q.id as string));
      enq += await enqueueMissing(admin, "quote_ready", "quote",
        wa.map((q) => ({
          id: q.id as string,
          shop_id: q.shop_id as string,
          customer_id: q.customer_id as string,
          payload: quotePayload(q, shopOf(q.shop_id), snaps.get(q.id as string) ?? null),
        })));

      const mail = rows.filter((q) => !existing.email.has(q.id as string));
      enq += await enqueueMissing(admin, "quote_ready", "quote",
        mail.map((q) => {
          const shop = shopOf(q.shop_id);
          const snap = snaps.get(q.id as string) ?? null;
          return {
            id: q.id as string,
            shop_id: q.shop_id as string,
            customer_id: q.customer_id as string,
            payload: toEmailPayload(quotePayload(q, shop, snap), firstOf(q.customer as Row | Row[]), shop, snap),
          };
        }), "email");
    }
  }
  // quote_ready — REENVÍO (0054): cada fila de `quote_sends` es un envío 2..N de una
  // cotización ya enviada ("le mando la actualizada"). Se encola con su PROPIA clave
  // de dedupe (related_entity_type 'quote_send' + id del reenvío), así que el par
  // ('quote', quote_id) del primer envío queda intacto y el índice de 0034 no cambia.
  // La tabla nace vacía → sin backlog. Ventana por `created_at`: las filas son
  // append-only, nunca se actualizan. El snapshot se toma ahora, igual que en el
  // primer envío: el FE guarda la cotización ANTES de insertar el reenvío.
  //
  // AISLADO a propósito (único bloque con try/catch): un fallo acá — típicamente la
  // función deployada antes que la migración 0054 — NO puede tumbar el barrido, porque
  // el drenado corre después y con él TODOS los avisos del taller. No se traga: queda
  // en el log y en la respuesta (`resend_error`), y el próximo tick reintenta solo
  // (el barrido es state-driven, no se pierde ningún reenvío).
  try {
    const rows = await selectAll<Row>(() =>
      admin.from("quote_sends")
        .select(`id, shop_id, quote_id, quote:quotes!quote_sends_quote_fk(${qtSel})`)
        .gte("created_at", sinceIso));
    scanned += rows.length;
    if (rows.length > 0) {
      const ids = rows.map((r) => r.id as string);
      const existing = await existingByChannel(admin, "quote_ready", "quote_send", ids);
      const missing = rows.filter((r) => !existing.whatsapp.has(r.id as string) || !existing.email.has(r.id as string));
      const snaps = await loadQuoteSnapshots(admin, missing.map((r) => r.quote_id as string));
      // La cotización viaja embebida; el FK compuesto + cascade garantizan que existe.
      const withQuote = rows
        .map((r) => ({ send: r, q: firstOf(r.quote as Row | Row[]) }))
        .filter((x): x is { send: Row; q: Row } => x.q !== null);

      const wa = withQuote.filter((x) => !existing.whatsapp.has(x.send.id as string));
      enq += await enqueueMissing(admin, "quote_ready", "quote_send",
        wa.map(({ send, q }) => ({
          id: send.id as string,
          shop_id: send.shop_id as string,
          customer_id: q.customer_id as string,
          payload: quotePayload(q, shopOf(send.shop_id), snaps.get(q.id as string) ?? null),
        })));

      const mail = withQuote.filter((x) => !existing.email.has(x.send.id as string));
      enq += await enqueueMissing(admin, "quote_ready", "quote_send",
        mail.map(({ send, q }) => {
          const shop = shopOf(send.shop_id);
          const snap = snaps.get(q.id as string) ?? null;
          return {
            id: send.id as string,
            shop_id: send.shop_id as string,
            customer_id: q.customer_id as string,
            // quote_updated: el correo (plantilla nuestra) avisa que es una versión
            // actualizada. El WhatsApp no puede: su texto es el de la plantilla
            // aprobada por Meta.
            payload: {
              ...toEmailPayload(quotePayload(q, shop, snap), firstOf(q.customer as Row | Row[]), shop, snap),
              quote_updated: true,
            },
          };
        }), "email");
    }
  } catch (e) {
    resendError = e instanceof Error ? e.message
      : (e && typeof e === "object") ? JSON.stringify(e)
      : String(e);
    console.error("notification-dispatch: barrido de reenvíos (quote_sends) falló:", resendError);
  }
  return { enqueued: enq, scanned, resendError };
}

// ---------------------------------------------------------------------------
// Drenado
// ---------------------------------------------------------------------------
// Mismo texto que void_work_order (0055) para que las dos cancelaciones se lean igual.
const VOIDED_ERROR = "cancelada: la orden fue anulada";

// ¿La orden quedó anulada? "error" = no se pudo saber (la fila se difiere).
async function orderVoided(
  admin: ReturnType<typeof createAdminClient>,
  workOrderId: string,
): Promise<"voided" | "active" | "error"> {
  const { data, error } = await admin
    .from("work_orders")
    .select("voided_at")
    .eq("id", workOrderId)
    .maybeSingle();
  if (error) {
    console.error(`notification-dispatch: no pude verificar si la orden ${workOrderId} está anulada: ${error.message}`);
    return "error";
  }
  // Orden borrada: no hay anulación que respetar; el drenado sigue como siempre.
  return data?.voided_at ? "voided" : "active";
}

async function drain(
  admin: ReturnType<typeof createAdminClient>,
): Promise<{ sent: number; failed: number; held: number; deferred: number; cancelled: number }> {
  const { data, error } = await admin
    .from("notification_log")
    // created_at es parte del HOLD (no solo del orden) y shop_id /
    // related_entity_id son la ruta del PDF en storage y la orden a releer.
    .select(
      "id, template, channel, payload, attempts, status, created_at, related_entity_type, related_entity_id, shop_id",
    )
    .or(`status.eq.queued,and(status.eq.failed,attempts.lt.${MAX_ATTEMPTS})`)
    .order("created_at", { ascending: true })
    .limit(DRAIN_LIMIT);
  if (error) throw error;

  let sent = 0, failed = 0, held = 0, deferred = 0, cancelled = 0;
  // Presupuesto de PDFs y caches de la CORRIDA (el catálogo son ~250 filas
  // globales; el logo, un GET por taller en vez de uno por correo).
  let pdfBudget = PDF_PER_TICK;
  const catalogCache = createCatalogCache();
  const logoCache = new Map<string, LogoImage | null>();

  for (const row of data ?? []) {
    const template = row.template as string;
    const channel = row.channel as string;
    const attempts = (row.attempts as number) + 1;

    // HOLD del correo de recepción. No es un intento fallido sino un "todavía
    // no": la fila queda 'queued' con sus `attempts` intactos y el próximo tick
    // la vuelve a mirar.
    if (channel === "email" && template === "vehicle_received") {
      const born = Date.parse((row.created_at as string) ?? "");
      if (Number.isFinite(born) && Date.now() - born < VEHICLE_RECEIVED_EMAIL_HOLD_MS) {
        held++;
        continue;
      }
    }

    // Orden ANULADA (0055) entre el encolado y este envío. void_work_order ya
    // cancela lo pendiente en su transacción; esto cierra la carrera con un
    // drenado en vuelo (la fila se leyó 'queued' justo antes del anulado). Se
    // relee POR FILA y no por lote: entre la primera y la última fila del tick
    // pasan los envíos de las anteriores (segundos). Si la consulta falla, la
    // fila espera al próximo tick — nunca se manda sin saber.
    if (row.related_entity_type === "work_order") {
      const check = await orderVoided(admin, row.related_entity_id as string);
      if (check === "error") {
        deferred++;
        continue;
      }
      if (check === "voided") {
        await admin.from("notification_log").update({
          status: "failed",
          attempts: Math.max(row.attempts as number, MAX_ATTEMPTS),
          error: VOIDED_ERROR,
          payload: { ...((row.payload ?? {}) as Record<string, unknown>), cancelled: "work_order_voided" },
        }).eq("id", row.id as string);
        cancelled++;
        continue;
      }
    }

    let res: { ok: boolean; dryRun: boolean; error?: string; messageId?: string };
    // Lo que queda en payload.rendered: el texto del WhatsApp o el SUBJECT del
    // correo (no el HTML — es reproducible desde el snapshot y no vale inflar la
    // fila del log con 6 KB de tablas).
    let rendered: string | undefined;
    // Rastro de auditoría del PDF (se funde en el payload al marcar 'sent').
    const extra: Record<string, unknown> = {};
    // Archivado diferido: solo se sube DESPUÉS de que el correo salió bien.
    let archive: { bytes: Uint8Array; kind: "orden" | "recibo"; workOrderId: string } | null = null;

    if (channel === "email") {
      const payload = (row.payload ?? {}) as EmailPayload;
      const mail = renderEmail(template, payload);
      if (!mail) {
        res = { ok: false, dryRun: true, error: `plantilla sin correo: ${template}` };
      } else {
        rendered = mail.subject;
        let attachments: EmailAttachment[] | undefined;
        const kind = PDF_KIND[template];
        // El PDF solo se paga si hay a quién mandárselo: sin destinatario la
        // fila va a fallar igual en sendEmail ("cliente sin email"), y generar
        // el documento sería quemar el presupuesto del tick para nada.
        if (kind && payload.email) {
          if (pdfBudget <= 0) {
            deferred++;
            continue; // sigue 'queued', sin gastar intento: se va al próximo tick
          }
          pdfBudget--;
          const orderId = row.related_entity_id as string;
          // El PDF falla POR FILA, nunca por corrida: una excepción acá
          // (lectura rota, documento imposible) sin este try tumbaría el drenado
          // ENTERO y dejaría el pipeline parado para todos los talleres. Con él,
          // la fila va a 'failed' y el reintento normal (attempts < 5) la
          // vuelve a intentar.
          let pdfError: string | null = null;
          try {
            // Orden FRESCA, no el snapshot del payload: estos documentos son el
            // acta de la orden, no el aviso (ver _shared/orderSnapshot.ts).
            const snap = await loadOrderPdfSnapshot(admin, orderId, catalogCache);
            if (!snap) {
              pdfError = "orden no encontrada";
            } else if (kind === "recibo" && !snap.delivery) {
              // Cierre rápido sin fila de entrega: no hay nada que certificar.
              // El correo sale igual, sin adjunto y con la marca en el payload.
              extra.pdf_skipped = "la orden no tiene entrega registrada";
            } else {
              const logoUrl = snap.shop.logo_url ?? null;
              let logo: LogoImage | null = null;
              if (logoUrl) {
                if (!logoCache.has(logoUrl)) logoCache.set(logoUrl, await fetchLogo(logoUrl));
                logo = logoCache.get(logoUrl) ?? null;
                // Bandera explícita: el taller subió un logo pero no se pudo
                // embeber (webp, 404, timeout). Sin esto, "el PDF salió sin logo"
                // sería indistinguible de "el taller no tiene logo".
                if (!logo) extra.logo_skipped = true;
              }
              const bytes = kind === "recibo"
                ? await renderDeliveryReceiptPdf(snap, logo)
                : await renderOrderPdf(snap, logo);
              attachments = [pdfAttachment(pdfFileName(kind, snap.order.order_number), bytes)];
              extra.pdf_bytes = bytes.length;
              archive = { bytes, kind, workOrderId: orderId };
            }
          } catch (e) {
            pdfError = `no pude generar el PDF: ${e instanceof Error ? e.message : String(e)}`;
          }
          if (pdfError) {
            console.error(`notification-dispatch: PDF de ${orderId}: ${pdfError}`);
            await admin.from("notification_log")
              .update({ status: "failed", attempts, error: pdfError })
              .eq("id", row.id as string);
            failed++;
            continue;
          }
        }
        res = await sendEmail(payload.email ?? null, mail.subject, mail.html, {
          fromName: payload.shop_name ?? "AntawaTec",
          replyTo: payload.contact_email ?? null,
          attachments,
        });
      }
    } else {
      const payload = (row.payload ?? {}) as NotificationPayload & { whatsapp_number?: string | null };
      const out = renderTemplate(template, payload);
      if (!out) {
        res = { ok: false, dryRun: true, error: `plantilla desconocida: ${template}` };
      } else {
        rendered = out.text;
        res = await sendWhatsApp(payload.whatsapp_number ?? null, template, out);
      }
    }

    if (res.ok) {
      // Archivado en el bucket privado `pdfs` ({shop_id}/orders/{id}/…). El
      // correo YA salió: un fallo acá NO puede tocar `status` (marcar 'failed'
      // reenviaría el mensaje en el próximo tick, con el cliente recibiéndolo
      // dos veces). Queda en el log y en payload.pdf_upload_error.
      if (archive) {
        const path = `${row.shop_id as string}/orders/${archive.workOrderId}/${archive.kind}.pdf`;
        try {
          const { error: upErr } = await admin.storage
            .from("pdfs")
            .upload(path, archive.bytes, { contentType: "application/pdf", upsert: true });
          if (upErr) throw upErr;
          extra.pdf_path = path;
          if (archive.kind === "recibo") {
            // work_order_deliveries.delivery_pdf_url existe desde 0007 y nadie
            // la escribía: este es su primer escritor.
            const { error: dErr } = await admin
              .from("work_order_deliveries")
              .update({ delivery_pdf_url: path })
              .eq("work_order_id", archive.workOrderId);
            if (dErr) throw dErr;
          }
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          console.warn(`notification-dispatch: no pude archivar ${path}: ${msg}`);
          extra.pdf_upload_error = msg;
        }
      }
      const payload = (row.payload ?? {}) as Record<string, unknown>;
      await admin.from("notification_log").update({
        status: "sent", sent_at: new Date().toISOString(), attempts,
        payload: { ...payload, rendered, dry_run: res.dryRun, ...extra },
        // wamid de la Cloud API: sin él, el webhook de estados (0038) no puede
        // correlacionar el recibo con esta fila. Solo el canal WhatsApp real lo trae.
        ...(res.messageId ? { provider_message_id: res.messageId, provider_status: "accepted" } : {}),
      }).eq("id", row.id as string);
      sent++;
    } else {
      await admin.from("notification_log").update({ status: "failed", attempts, error: res.error })
        .eq("id", row.id as string);
      failed++;
    }
  }
  return { sent, failed, held, deferred, cancelled };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return preflight();

  // Auth del invocador (cron/manual). Si CRON_SECRET está seteado, exige el header;
  // si no (dev local), permite — documentado: en prod CRON_SECRET DEBE estar seteado.
  const secret = Deno.env.get("CRON_SECRET");
  if (secret && req.headers.get("x-cron-secret") !== secret) {
    return unauthorized("x-cron-secret inválido");
  }

  try {
    const admin = createAdminClient();
    const { enqueued, scanned, resendError } = await sweep(admin);
    const { sent, failed, held, deferred, cancelled } = await drain(admin);
    // `held` (esperando el HOLD de 15 min) y `deferred` (fuera del presupuesto de
    // PDFs del tick) salen en la respuesta: sin ellos, un operador que invoca a
    // mano vería "0 enviados" y no sabría si el pipeline está trabado o esperando.
    // `scanned` (filas que leyó el barrido, suma de los 7 bloques) es lo que deja
    // verificar desde afuera que la ventana y el paginado alcanzan lo que deben.
    return ok({
      enqueued, scanned, sent, failed, held, deferred,
      // `cancelled`: filas de órdenes anuladas (0055) que el drenado frenó.
      ...(cancelled ? { cancelled } : {}),
      ...(resendError ? { resend_error: resendError } : {}),
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message
      : (e && typeof e === "object") ? JSON.stringify(e)
      : String(e);
    console.error("notification-dispatch error:", msg);
    return serverError(msg);
  }
});
