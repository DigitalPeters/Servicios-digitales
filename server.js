const express = require("express");
const crypto = require("crypto");
console.log("SERVICIOS DIGITALES PETERS · MASTER ESTABLE V1.8 · CONTROL Y PREPARACION DE CLON");
const { Pool } = require("pg");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const bodyParser = require("body-parser");
const cors = require("cors");
const compression = require("compression"); // <-- NUEVO COMPRESOR
const nodemailer = require("nodemailer");
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const { supplierScore, rowsToCsv } = require("./lib/master-utils");

const app = express();
const codigosRecuperacion = new Map();
const loginAttempts = new Map();

const PORT = process.env.PORT || 3000;
const SECRET = process.env.JWT_SECRET || crypto.randomBytes(48).toString("hex");
if (!process.env.JWT_SECRET) {
  console.warn("[SEGURIDAD] JWT_SECRET no está configurado. Se generó una clave temporal para esta ejecución; configura JWT_SECRET antes de producción.");
}

const PANEL_BASE_DOMAIN = String(process.env.PANEL_BASE_DOMAIN || "serviciosdigitalespeters.com")
  .trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/$/, "");

const MAIN_ADMIN_EMAIL = String(process.env.ADMIN_EMAIL || "").trim().toLowerCase();
function isMainAdminEmail(email) {
  return Boolean(MAIN_ADMIN_EMAIL) && String(email || "").trim().toLowerCase() === MAIN_ADMIN_EMAIL;
}

function getRequestHost(req) {
  const forwarded = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
  return String(forwarded || req.headers.host || "").split(":")[0].trim().toLowerCase();
}
function slugifyBusinessName(value) {
  return String(value || "").trim().toLowerCase().normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "").replace(/ñ/g, "n")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50);
}
function getTenantSlugFromHost(req) {
  const host = getRequestHost(req), base = PANEL_BASE_DOMAIN;
  if (!host || host === base || host === `www.${base}`) return "";
  const suffix = `.${base}`;
  if (!host.endsWith(suffix)) return "";
  const slug = host.slice(0, -suffix.length);
  return slug && !slug.includes(".") ? slug : "";
}
function buildPanelUrl(slug) { return `https://${slug}.${PANEL_BASE_DOMAIN}`; }
function isTenantHost(req) { return Boolean(getTenantSlugFromHost(req)); }
async function getPanelBySlug(slug, client = pool) {
  const clean = String(slug || "").trim().toLowerCase();
  if (!clean) return null;
  const result = await client.query(
    `SELECT ap.*, owner.id AS owner_user_id, owner.name AS owner_user_name, owner.email AS owner_user_email
     FROM admin_panels ap
     LEFT JOIN users owner ON owner.id = ap.owner_user_id
     WHERE lower(ap.slug) = lower($1) LIMIT 1`, [clean]);
  return result.rows[0] || null;
}
async function getTenantPanelFromRequest(req, client = pool) {
  const slug = getTenantSlugFromHost(req);
  return slug ? getPanelBySlug(slug, client) : null;
}

app.use(bodyParser.json({ limit: "10mb" }));
const configuredCorsOrigins = String(process.env.CORS_ORIGINS || "").split(",").map(v=>v.trim()).filter(Boolean);
app.use(cors(configuredCorsOrigins.length ? {
  origin(origin, callback) {
    if (!origin || configuredCorsOrigins.includes(origin)) return callback(null, true);
    return callback(new Error("Origen no permitido por CORS"));
  },
  credentials: true
} : undefined));
app.use(compression()); // <-- EXPRIME LA PÁGINA PARA QUE CARGUE RÁPIDO
app.use(express.static("public"));

app.get("/test-recuperacion", (req, res) => {
  res.send("OK TEST");
});
// ===============================
// NOTIFICACIONES POR CORREO CON RESEND
// ===============================
// Variables necesarias en Render:
// RESEND_API_KEY = tu API key de Resend
// NOTIFY_EMAIL = correo donde quieres recibir los pedidos
// FROM_EMAIL = correo remitente. Si no tienes dominio verificado, usa onboarding@resend.dev
function getMailConfig() {
  const apiKey = process.env.RESEND_API_KEY || "";
  const notifyTo = process.env.NOTIFY_EMAIL || process.env.ADMIN_EMAIL || process.env.EMAIL_USER || "";
  const fromEmail = process.env.FROM_EMAIL || "onboarding@resend.dev";

  return { apiKey, notifyTo, fromEmail };
}

function isMailConfigured() {
  const { apiKey, notifyTo, fromEmail } = getMailConfig();
  return Boolean(apiKey && notifyTo && fromEmail);
}

// Para correos dirigidos directamente al vendedor/usuario no necesitamos NOTIFY_EMAIL.
// Solo requerimos la API de Resend y un remitente válido.
function isDirectUserMailConfigured() {
  const { apiKey, fromEmail } = getMailConfig();
  return Boolean(apiKey && fromEmail);
}

function formatOrderData(orderData) {
  const data = safeJsonObject(orderData);
  const entries = Object.entries(data);

  if (entries.length === 0) {
    return "Sin datos adicionales";
  }

  return entries
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n");
}


async function sendDirectUserEmail({ to, subject, text }) {
  try {
    if (!isDirectUserMailConfigured()) {
      console.log("Correo al usuario NO enviado: faltan variables RESEND_API_KEY o FROM_EMAIL.");
      return false;
    }

    if (!to) {
      console.log("Correo al usuario NO enviado: destinatario vacío.");
      return false;
    }

    const { apiKey, fromEmail } = getMailConfig();

    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: `Servicios Digitales Peters <${fromEmail}>`,
        to: [to],
        subject,
        text
      })
    });

    const result = await response.json().catch(() => ({}));

    if (!response.ok) {
      console.error("Error enviando correo al usuario con Resend:", JSON.stringify(result));
      return false;
    }

    console.log(`Correo enviado al usuario ${to}: ${subject}`);
    return true;
  } catch (err) {
    console.error("Error enviando correo al usuario:", err.message);
    return false;
  }
}


// ============================================================
// V1.8.1 · AVISOS AUTOMÁTICOS DE VENCIMIENTO DE CUENTAS MADRE
// ============================================================
function getMotherExpirationNotificationDays() {
  const raw = String(process.env.MOTHER_EXPIRATION_NOTIFICATION_DAYS || '7,3,1,0');
  const values = raw.split(',')
    .map(value => Number(value.trim()))
    .filter(value => Number.isInteger(value) && value >= 0 && value <= 365);
  return [...new Set(values)].sort((a, b) => b - a);
}

async function sendMotherAccountExpirationNotification(account) {
  const days = Number(account.days_remaining);
  const recipient = String(account.notify_email || '').trim();
  if (!account.id || !recipient || !Number.isInteger(days) || days < 0) return false;

  const claim = await pool.query(`
    INSERT INTO mother_account_expiration_notifications
      (mother_account_id, notification_days, status, sent_to, created_at)
    VALUES ($1, $2, 'pending', $3, NOW())
    ON CONFLICT (mother_account_id, notification_days) DO NOTHING
    RETURNING id
  `, [Number(account.id), days, recipient]);

  if (!claim.rows[0]) return false;

  const expiration = String(account.expiration_date || '').slice(0, 10);
  const platform = String(account.product_name || account.platform || 'Cuenta madre').trim();
  const email = String(account.account_email || 'Sin correo').trim();
  const when = days === 0 ? 'VENCE HOY' : `vence en ${days} día${days === 1 ? '' : 's'}`;
  const subject = `⚠️ Cuenta madre ${when}: ${platform}`;
  const text = `
Aviso automático de Servicios Digitales Peters

La siguiente cuenta madre está próxima a vencer:

Cuenta madre: #${Number(account.id)}
Plataforma / producto: ${platform}
Correo de la cuenta: ${email}
Proveedor: ${String(account.provider_name || 'Sin proveedor')}
Fecha de vencimiento: ${expiration || 'Sin fecha'}
Estado: ${when}
Perfiles registrados: ${Number(account.profile_count || 0)}

Revisa el inventario y renueva o reemplaza la cuenta si corresponde.
`.trim();

  const sent = await sendDirectUserEmail({ to: recipient, subject, text });
  if (sent) {
    await pool.query(`UPDATE mother_account_expiration_notifications SET status='sent', sent_at=NOW(), sent_to=$2 WHERE id=$1`, [claim.rows[0].id, recipient]);
    return true;
  }

  await pool.query(`DELETE FROM mother_account_expiration_notifications WHERE id=$1`, [claim.rows[0].id]);
  return false;
}

let motherExpirationNotificationRunning = false;

async function checkMotherAccountExpirations() {
  if (motherExpirationNotificationRunning) return;
  motherExpirationNotificationRunning = true;
  try {
    const thresholds = getMotherExpirationNotificationDays();
    if (!thresholds.length || !process.env.RESEND_API_KEY) return;
    const maxDays = Math.max(...thresholds);
    const { notifyTo } = getMailConfig();

    const result = await pool.query(`
      SELECT
        ma.id,
        ma.product_name,
        ma.account_email,
        ma.provider_name,
        ma.expiration_date,
        COALESCE(NULLIF(owner.email,''), $1) AS notify_email,
        COUNT(pa.id)::int AS profile_count,
        (ma.expiration_date - (NOW() AT TIME ZONE 'America/Mexico_City')::date)::int AS days_remaining
      FROM mother_accounts ma
      LEFT JOIN users owner ON owner.id = ma.owner_admin_id
      LEFT JOIN platform_accounts pa ON pa.mother_account_id = ma.id
      WHERE ma.status = 'active'
        AND ma.expiration_date IS NOT NULL
        AND ma.expiration_date BETWEEN (NOW() AT TIME ZONE 'America/Mexico_City')::date
                                   AND ((NOW() AT TIME ZONE 'America/Mexico_City')::date + $2::int)
        AND COALESCE(NULLIF(owner.email,''), $1) <> ''
      GROUP BY ma.id, owner.email
      ORDER BY ma.expiration_date ASC, ma.id ASC
    `, [notifyTo, maxDays]);

    for (const account of result.rows) {
      if (thresholds.includes(Number(account.days_remaining))) {
        await sendMotherAccountExpirationNotification(account);
      }
    }
  } catch (error) {
    console.error('[EXPIRACION MADRE] Error en chequeo automático:', error.message);
  } finally {
    motherExpirationNotificationRunning = false;
  }
}

function startMotherExpirationNotificationScheduler() {
  checkMotherAccountExpirations().catch(() => {});
  setInterval(() => checkMotherAccountExpirations().catch(() => {}), 60 * 60 * 1000);
}


async function sendAdminResponseEmail({ type, id, customerName, customerEmail, subject, status, response, productName, amount }) {
  const cleanEmail = String(customerEmail || "").trim();
  const cleanResponse = String(response || "").trim();

  if (!cleanEmail || !cleanResponse) {
    console.log(`Notificación ${type} #${id} no enviada: falta correo del usuario o respuesta.`);
    return false;
  }

  const safeType = type === "reporte" ? "reporte de falla" : "pedido";
  const text = `Hola ${customerName || "cliente"}.


Ya hay una respuesta de Servicios Digitales Peters sobre tu ${safeType} #${id}.

${productName ? `Producto: ${productName}\n` : ""}${amount !== undefined && amount !== null ? `Monto: $${Number(amount || 0).toFixed(2)}\n` : ""}${status ? `Estado: ${status === "pre_alta" ? "Pre-alta" : status === "en_proceso" ? "En proceso" : status === "exito" ? "Éxito" : status}\n` : ""}
Respuesta del administrador:

${cleanResponse}

No necesitas entrar al panel para enterarte de esta respuesta. Si necesitas revisar el historial completo, puedes entrar a tu panel de Servicios Digitales Peters.`.trim();

  return sendDirectUserEmail({
    to: cleanEmail,
    subject: subject || `Nueva respuesta sobre ${safeType} #${id}`,
    text
  });
}


async function sendNewOrderEmail({ orderId, customerName, customerEmail, productName, amount, orderData }) {
  try {
    if (!isMailConfigured()) {
      console.log("Correo NO enviado: faltan variables RESEND_API_KEY, NOTIFY_EMAIL o FROM_EMAIL.");
      return;
    }

    const { apiKey, notifyTo, fromEmail } = getMailConfig();

    const subject = `Nuevo pedido #${orderId} - ${productName}`;
    const text = `
Nuevo pedido recibido en Servicios Digitales Peters

Pedido: #${orderId}
Cliente: ${customerName || "Cliente"}
Correo cliente: ${customerEmail || "Sin correo"}
Producto: ${productName}
Monto: $${Number(amount || 0).toFixed(2)}

Datos del trámite:
${formatOrderData(orderData)}

Entra al panel de administrador para revisar el pedido.
    `.trim();

    console.log(`Intentando enviar correo con Resend desde ${fromEmail} hacia ${notifyTo}`);

    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: `Servicios Digitales Peters <${fromEmail}>`,
        to: [notifyTo],
        subject,
        text
      })
    });

    const result = await response.json().catch(() => ({}));

    if (!response.ok) {
      console.error("Error enviando correo con Resend:", JSON.stringify(result));
      return;
    }

    console.log(`Correo enviado correctamente con Resend para pedido #${orderId} a ${notifyTo}`);
  } catch (error) {
    console.error("Error enviando correo de nuevo pedido:", error.message);
  }
}


async function sendBalanceRequestEmail({ requestId, customerName, customerEmail, amount, bank, reference, accountHolder, proof, notifyToOverride }) {
  try {
    if (!isMailConfigured()) {
      console.log("Correo NO enviado: faltan variables RESEND_API_KEY, NOTIFY_EMAIL o FROM_EMAIL.");
      return;
    }

    const { apiKey, notifyTo: defaultNotifyTo, fromEmail } = getMailConfig();
    const notifyTo = notifyToOverride || defaultNotifyTo;

    const subject = `Nueva solicitud de saldo #${requestId} - $${Number(amount || 0).toFixed(2)}`;
    const text = `
Nueva solicitud de carga de saldo en Servicios Digitales Peters

Solicitud: #${requestId}
Cliente: ${customerName || "Cliente"}
Correo cliente: ${customerEmail || "Sin correo"}
Monto solicitado: $${Number(amount || 0).toFixed(2)}
Banco: ${bank || "Sin banco"}
Referencia / clave de rastreo: ${reference || "Sin referencia"}
Titular: ${accountHolder || "Sin titular"}
Comprobante / nota: ${proof || "No enviado"}

Revisa tu app bancaria. Si el pago sí llegó, entra al panel admin y aprueba la solicitud para sumar el saldo.
    `.trim();

    console.log(`Intentando enviar correo de solicitud de saldo con Resend desde ${fromEmail} hacia ${notifyTo}`);

    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: `Servicios Digitales Peters <${fromEmail}>`,
        to: [notifyTo],
        subject,
        text
      })
    });

    const result = await response.json().catch(() => ({}));

    if (!response.ok) {
      console.error("Error enviando correo de solicitud de saldo con Resend:", JSON.stringify(result));
      return;
    }

    console.log(`Correo de solicitud de saldo enviado correctamente con Resend para solicitud #${requestId}`);
  } catch (error) {
    console.error("Error enviando correo de solicitud de saldo:", error.message);
  }
}


async function sendAccountReportEmail({ reportId, customerName, customerEmail, email, issueType, description }) {
  try {
    if (!isMailConfigured()) {
      console.log("Correo NO enviado: faltan variables RESEND_API_KEY, NOTIFY_EMAIL o FROM_EMAIL.");
      return;
    }

    const { apiKey, notifyTo, fromEmail } = getMailConfig();

    const subject = `Nuevo reporte de cuenta #${reportId}`;
    const text = `
Nuevo reporte de cuenta en Servicios Digitales Peters

Reporte: #${reportId}
Cliente: ${customerName || "Cliente"}
Correo cliente: ${customerEmail || "Sin correo"}
Correo con falla: ${email || "Sin correo reportado"}
Tipo de falla: ${issueType || "Sin tipo"}

Explicación de la falla:
${description || "Sin explicación"}

Entra al panel admin, revisa la explicación y da el veredicto final: Resuelto, Reemplazo o Reembolso.
    `.trim();

    console.log(`Intentando enviar correo de reporte con Resend desde ${fromEmail} hacia ${notifyTo}`);

    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: `Servicios Digitales Peters <${fromEmail}>`,
        to: [notifyTo],
        subject,
        text
      })
    });

    const result = await response.json().catch(() => ({}));

    if (!response.ok) {
      console.error("Error enviando correo de reporte con Resend:", JSON.stringify(result));
      return;
    }

    console.log(`Correo de reporte enviado correctamente con Resend para reporte #${reportId}`);
  } catch (error) {
    console.error("Error enviando correo de reporte:", error.message);
  }
}


const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false
});

console.log("DATABASE_URL existe:", !!process.env.DATABASE_URL);

function getOwnerScopeFromRequest(req) {
  return req && req.isPanelAdmin ? Number(req.user.id) : null;
}

function cleanAuditMetadata(value) {
  try {
    const data = value && typeof value === 'object' ? value : {};
    const blocked = new Set(['password', 'account_password', 'new_password', 'proof', 'evidence_image']);
    return Object.fromEntries(Object.entries(data).filter(([key]) => !blocked.has(String(key).toLowerCase())));
  } catch (_) {
    return {};
  }
}

async function recordAdminAudit(client, req, { action, entityType = '', entityId = null, summary = '', metadata = {} } = {}) {
  try {
    const actorId = Number(req?.user?.id || 0) || null;
    const actorEmail = String(req?.adminUser?.email || req?.user?.email || '').trim().toLowerCase();
    const ownerAdminId = req?.isPanelAdmin ? Number(req.user.id) : null;
    await client.query(
      `INSERT INTO admin_audit_log
       (actor_user_id, actor_email, owner_admin_id, action, entity_type, entity_id, summary, metadata, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,NOW())`,
      [actorId, actorEmail, ownerAdminId, String(action || 'admin_action'), String(entityType || ''), entityId ? String(entityId) : null, String(summary || ''), JSON.stringify(cleanAuditMetadata(metadata))]
    );
  } catch (err) {
    console.error('[AUDITORIA] No se pudo registrar acción:', err.message);
  }
}

async function recordBalanceLedger(client, {
  userId, ownerAdminId = null, actorUserId = null, movementType, amount,
  balanceBefore, balanceAfter, referenceType = '', referenceId = null, note = ''
} = {}) {
  try {
    await client.query(
      `INSERT INTO balance_ledger
       (user_id, owner_admin_id, actor_user_id, movement_type, amount, balance_before, balance_after, reference_type, reference_id, note, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW())`,
      [Number(userId), ownerAdminId ? Number(ownerAdminId) : null, actorUserId ? Number(actorUserId) : null,
       String(movementType || 'ajuste'), Number(amount || 0), Number(balanceBefore || 0), Number(balanceAfter || 0),
       String(referenceType || ''), referenceId ? String(referenceId) : null, String(note || '').slice(0, 500)]
    );
  } catch (err) {
    console.error('[SALDO] No se pudo registrar movimiento:', err.message);
  }
}

async function linkOrderPlatformAccount(client, orderId, accountId, userId, relationType = 'purchase', purchaseDate = null, expirationDate = null) {
  const oid = Number(orderId || 0);
  const aid = Number(accountId || 0);
  if (!oid || !aid) return;

  // La duración comercial se toma del nombre del producto del pedido: 6M = 6 x 28 días.
  const orderProductResult = await client.query(
    `SELECT COALESCE(NULLIF(o.product_name_snapshot,''), p.name, '') AS product_name,
            ((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date AS order_purchase_date
     FROM orders o LEFT JOIN products p ON p.id=o.product_id WHERE o.id=$1 LIMIT 1`,
    [oid]
  );
  const orderProductName = orderProductResult.rows[0]?.product_name || '';
  const warrantyDays = getProductWarrantyDays(orderProductName);
  const effectivePurchaseDate = purchaseDate || orderProductResult.rows[0]?.order_purchase_date || null;
  const calculatedExpiration = expirationDate || (effectivePurchaseDate ? addServiceDaysToDate(effectivePurchaseDate, warrantyDays) : null);

  await client.query(
    `INSERT INTO order_platform_accounts(order_id, platform_account_id, user_id, relation_type, purchase_date, expires_at)
     VALUES ($1,$2,$3,$4,$5::date,$6::date)
     ON CONFLICT (order_id, platform_account_id)
     DO UPDATE SET user_id = COALESCE(order_platform_accounts.user_id, EXCLUDED.user_id),
                   relation_type = CASE WHEN order_platform_accounts.relation_type = 'replacement' THEN 'replacement' ELSE EXCLUDED.relation_type END,
                   purchase_date = COALESCE(order_platform_accounts.purchase_date, EXCLUDED.purchase_date),
                   expires_at = COALESCE(order_platform_accounts.expires_at, EXCLUDED.expires_at)`,
    [oid, aid, userId ? Number(userId) : null, String(relationType || 'purchase'), effectivePurchaseDate, calculatedExpiration]
  );
}

// Resolución histórica consistente de las cuentas ligadas a un pedido.
// La tabla histórica es la fuente preferida, pero las versiones antiguas también
// guardaban la relación en orders.assigned_platform_account_id y
// platform_accounts.assigned_order_id. account_recovery_log conserva algunas
// asignaciones recuperadas. Unificamos esas fuentes para no bloquear reportes
// válidos por datos históricos incompletos.
const ORDER_ACCOUNT_LINKS_CTE = `
  WITH linked_order_accounts AS (
    SELECT opa.order_id, opa.platform_account_id, COALESCE(NULLIF(opa.relation_type,''),'purchase') AS relation_type,
           COALESCE(opa.created_at, NOW()) AS linked_at, opa.purchase_date, opa.expires_at
    FROM order_platform_accounts opa
    WHERE COALESCE(opa.relation_type,'purchase') <> 'returned_inventory'
    UNION ALL
    SELECT o.id, o.assigned_platform_account_id, 'purchase', COALESCE(o.created_at, NOW()),
           ((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date,
           (((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date + 28)
    FROM orders o
    WHERE o.assigned_platform_account_id IS NOT NULL
    UNION ALL
    SELECT pa.assigned_order_id, pa.id, 'purchase', COALESCE(pa.delivered_at, pa.created_at, NOW()),
           ((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date,
           (((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date + 28)
    FROM platform_accounts pa
    JOIN orders o ON o.id = pa.assigned_order_id
    WHERE pa.assigned_order_id IS NOT NULL
    UNION ALL
    SELECT arl.order_id, arl.account_id, 'recovery', COALESCE(arl.recovered_at, NOW()),
           ((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date,
           (((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date + 28)
    FROM account_recovery_log arl
    JOIN orders o ON o.id=arl.order_id
  ), resolved_order_accounts AS (
    SELECT DISTINCT ON (order_id, platform_account_id)
           order_id, platform_account_id, relation_type, linked_at, purchase_date, expires_at
    FROM linked_order_accounts
    WHERE order_id IS NOT NULL AND platform_account_id IS NOT NULL
    ORDER BY order_id, platform_account_id,
             CASE WHEN relation_type = 'replacement' THEN 0 ELSE 1 END,
             linked_at DESC
  )
`;

async function markAccountAsSold(client, accountId, orderId, userId, isReusableSale = false) {
    try {
        console.log(`[INVENTARIO] Intentando descontar cuenta ${accountId} para pedido ${orderId}`);
        
        const result = await client.query(`
            UPDATE platform_accounts 
            SET status = CASE WHEN $4 = true THEN status ELSE 'delivered' END,
                assigned_order_id = $1, 
                assigned_user_id = $2, 
                delivered_at = NOW() 
            WHERE id = $3
              AND (
                status IN ('available', 'disponible')
                OR (
                  $4 = true
                  AND lower(COALESCE(status, 'available')) NOT IN ('failed', 'discarded', 'recovery_pending')
                )
              )
            RETURNING id, reusable;
        `, [orderId, userId, accountId, isReusableSale]);

        if (result.rowCount === 0) {
            throw new Error(`La cuenta ${accountId} ya no está disponible o no existe.`);
        }
        
        await linkOrderPlatformAccount(client, orderId, accountId, userId, 'purchase');
        console.log(`[INVENTARIO] Éxito: Cuenta ${accountId} vinculada al pedido ${orderId}.`);
        return true;
    } catch (error) {
        console.error(`[INVENTARIO] ERROR CRÍTICO: ${error.message}`);
        throw error; // Esto disparará el ROLLBACK de la transacción principal
    }
}

// Cuando una cuenta madre falla, todos los perfiles todavía disponibles que
// comparten el mismo correo deben salir del inventario vendible. El alcance se
// limita al mismo propietario del inventario para no afectar otros paneles.
async function markFailedAccountEmailGroup(client, {
  reportedAccountId,
  accountEmail,
  ownerAdminId,
  scope = 'mother'
}) {
  const accountId = Number(reportedAccountId || 0);

  if (!accountId) {
    return {
      reportedAccountMarked: 0,
      availableSiblingsMarked: 0,
      totalMarked: 0,
      accountIds: []
    };
  }

  // Una falla de perfil bloquea exclusivamente el acceso reportado.
  // Solo una falla confirmada de cuenta madre retira también perfiles hermanos.
  if (scope === 'profile') {
    const onlyResult = await client.query(`UPDATE platform_accounts SET status='failed' WHERE id=$1 RETURNING id`, [accountId]);
    return { reportedAccountMarked: onlyResult.rowCount, availableSiblingsMarked: 0, totalMarked: onlyResult.rowCount, accountIds: onlyResult.rows.map(r => Number(r.id)), motherAccountId: null, cycleDate: null };
  }

  // El perfil exacto reportado siempre se marca como failed. Los demás perfiles
  // solo se retiran del inventario si todavía están disponibles y pertenecen a
  // la misma cuenta madre. Para registros antiguos sin mother_account_id se usa
  // correo + fecha oficial como respaldo; created_at nunca define el ciclo.
  const sourceResult = await client.query(
    `SELECT pa.id,
            pa.account_email,
            pa.owner_admin_id,
            pa.official_purchase_date,
            pa.mother_account_id,
            COALESCE(ma.original_purchase_date, pa.official_purchase_date) AS cycle_date
     FROM platform_accounts pa
     LEFT JOIN mother_accounts ma ON ma.id = pa.mother_account_id
     WHERE pa.id = $1
     LIMIT 1
     FOR UPDATE OF pa`,
    [accountId]
  );

  const sourceAccount = sourceResult.rows[0];
  if (!sourceAccount) {
    return {
      reportedAccountMarked: 0,
      availableSiblingsMarked: 0,
      totalMarked: 0,
      accountIds: []
    };
  }

  const cleanEmail = String(sourceAccount.account_email || accountEmail || "").trim();
  const sourceOwnerValue = sourceAccount.owner_admin_id;
  const inventoryOwnerId = sourceOwnerValue !== null && sourceOwnerValue !== undefined
    ? (Number(sourceOwnerValue || 0) || null)
    : (Number(ownerAdminId || 0) || null);
  const motherAccountId = Number(sourceAccount.mother_account_id || 0) || null;
  const cycleDate = sourceAccount.cycle_date || null;

  const result = await client.query(
    `UPDATE platform_accounts pa
     SET status = 'failed'
     WHERE pa.id = $1
        OR (
          pa.status IN ('available', 'disponible')
          AND (
            ($4::int IS NOT NULL AND pa.mother_account_id = $4)
            OR (
              $4::int IS NULL
              AND pa.mother_account_id IS NULL
              AND $2::text <> ''
              AND $5::date IS NOT NULL
              AND lower(regexp_replace(trim(COALESCE(pa.account_email, '')), '\\s+', '', 'g')) =
                  lower(regexp_replace(trim($2), '\\s+', '', 'g'))
              AND pa.official_purchase_date IS NOT DISTINCT FROM $5::date
            )
          )
          AND (
            (($3::int IS NULL OR $3::int = 0) AND (pa.owner_admin_id IS NULL OR pa.owner_admin_id = 0))
            OR ($3::int IS NOT NULL AND $3::int <> 0 AND pa.owner_admin_id = $3)
          )
        )
     RETURNING pa.id,
               CASE WHEN pa.id = $1 THEN 'reported' ELSE 'available_sibling' END AS failure_source`,
    [accountId, cleanEmail, inventoryOwnerId, motherAccountId, cycleDate]
  );

  const reportedAccountMarked = result.rows.filter(row => row.failure_source === 'reported').length;
  const availableSiblingsMarked = result.rows.filter(row => row.failure_source === 'available_sibling').length;

  return {
    reportedAccountMarked,
    availableSiblingsMarked,
    totalMarked: result.rowCount,
    accountIds: result.rows.map(row => Number(row.id)).filter(Number.isFinite),
    motherAccountId,
    cycleDate
  };
}

function safeJsonArray(value) {
  try {
    if (Array.isArray(value)) return value;
    const parsed = JSON.parse(value || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function safeJsonObject(value) {
  try {
    if (typeof value === "object" && value !== null) return value;
    const parsed = JSON.parse(value || "{}");
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}


function getPaginationParams(req, defaultLimit = 20, maxLimit = 100) {
  const rawPage = Number(req.query.page || 1);
  const rawLimit = Number(req.query.limit || defaultLimit);
  const page = Number.isFinite(rawPage) && rawPage > 0 ? Math.floor(rawPage) : 1;
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.min(maxLimit, Math.floor(rawLimit))
    : defaultLimit;
  return { page, limit, offset: (page - 1) * limit };
}

function buildPaginationPayload(rows, page, limit, total, extra = {}) {
  const safeTotal = Math.max(0, Number(total || 0));
  return {
    rows,
    page,
    limit,
    total: safeTotal,
    totalPages: Math.max(1, Math.ceil(safeTotal / limit)),
    ...extra
  };
}

function getInlineAttachmentMeta(value, fieldName = "") {
  const text = String(value || "").trim();
  const match = text.match(/^data:([^;,]+)(?:;[^,]*)?,/i);
  if (!match) return null;
  const mimeType = String(match[1] || "application/octet-stream").toLowerCase();
  return {
    __lazy_attachment: true,
    field: String(fieldName || ""),
    mime_type: mimeType,
    is_image: mimeType.startsWith("image/"),
    is_pdf: mimeType === "application/pdf",
    encoded_size: text.length
  };
}

function summarizeOrderDataForList(rawOrderData) {
  const original = safeJsonObject(rawOrderData);
  const summary = {};

  for (const [field, value] of Object.entries(original)) {
    const attachment = getInlineAttachmentMeta(value, field);
    summary[field] = attachment || value;
  }

  return JSON.stringify(summary);
}

function summarizeOrderRowsForList(rows) {
  return (Array.isArray(rows) ? rows : []).map((row) => ({
    ...row,
    order_data: summarizeOrderDataForList(row.order_data)
  }));
}

function getOrderDataFieldValue(rawOrderData, field) {
  const data = safeJsonObject(rawOrderData);
  if (!Object.prototype.hasOwnProperty.call(data, field)) return undefined;
  return data[field];
}

function normalizeFieldName(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ñ/g, "n")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function generateToken(user, sessionId = null) {
  return jwt.sign(
    {
      id: user.id,
      role: user.role,
      tv: Number(user.token_version || 0),
      sid: sessionId || undefined
    },
    SECRET,
    {
      expiresIn: "24h"
    }
  );
}

async function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization;

  if (!authHeader) {
    return res.status(401).json({ error: "No autorizado" });
  }

  const token = authHeader.split(" ")[1];
  if (!token) {
    return res.status(401).json({ error: "Token faltante" });
  }

  try {
    const decoded = jwt.verify(token, SECRET);
    const sessionResult = await pool.query(
      `SELECT u.id, u.role, u.email, u.owner_user_id, COALESCE(u.is_enabled, true) AS is_enabled,
              COALESCE(u.token_version, 0) AS token_version,
              direct_panel.status AS direct_panel_status,
              owner_panel.status AS owner_panel_status,
              grand_panel.status AS grand_panel_status
       FROM users u
       LEFT JOIN users owner ON owner.id = u.owner_user_id
       LEFT JOIN admin_panels direct_panel ON direct_panel.owner_user_id = u.id
       LEFT JOIN admin_panels owner_panel ON owner_panel.owner_user_id = u.owner_user_id
       LEFT JOIN admin_panels grand_panel ON grand_panel.owner_user_id = owner.owner_user_id
       WHERE u.id = $1
       LIMIT 1`,
      [decoded.id]
    );
    const sessionUser = sessionResult.rows[0];
    if (!sessionUser) return res.status(401).json({ error: "Sesión no válida" });
    if (sessionUser.is_enabled === false) return res.status(403).json({ error: "Tu acceso está deshabilitado" });
    if (Number(decoded.tv || 0) !== Number(sessionUser.token_version || 0)) {
      return res.status(401).json({ error: "La sesión fue cerrada por seguridad. Inicia sesión nuevamente." });
    }
    const panelStatuses = [sessionUser.direct_panel_status, sessionUser.owner_panel_status, sessionUser.grand_panel_status]
      .filter(Boolean).map(v => String(v).toLowerCase());
    if (panelStatuses.some(status => status !== "activo")) {
      return res.status(403).json({ error: "Panel suspendido o inactivo" });
    }
    if (decoded.sid) {
      const activeSession = await pool.query(`SELECT id, revoked_at FROM auth_sessions WHERE session_id=$1 AND user_id=$2 LIMIT 1`, [decoded.sid, decoded.id]);
      if (!activeSession.rows[0] || activeSession.rows[0].revoked_at) return res.status(401).json({ error: "Esta sesión fue cerrada. Inicia sesión nuevamente." });
      pool.query(`UPDATE auth_sessions SET last_seen_at=NOW() WHERE session_id=$1 AND (last_seen_at IS NULL OR last_seen_at < NOW() - INTERVAL '5 minutes')`, [decoded.sid]).catch(()=>{});
    }
    req.user = { ...decoded, role: sessionUser.role, email: sessionUser.email, owner_user_id: sessionUser.owner_user_id };
    next();
  } catch (err) {
    if (err && err.name === 'JsonWebTokenError') return res.status(403).json({ error: "Token inválido" });
    if (err && err.name === 'TokenExpiredError') return res.status(401).json({ error: "La sesión expiró. Inicia sesión nuevamente." });
    console.error("Error validando sesión:", err.message);
    return res.status(500).json({ error: "Error validando sesión" });
  }
}

async function adminMiddleware(req, res, next) {
  try {
    if (req.user.role !== "admin") {
      return res.status(403).json({ error: "Admin requerido" });
    }

    const userResult = await pool.query(
      `SELECT u.id, u.email, u.name, u.role, u.balance,
              COALESCE(u.is_subadmin, false) AS is_subadmin,
              u.owner_user_id,
              COALESCE(u.must_change_password, false) AS must_change_password,
              ap.id AS admin_panel_id,
              ap.business_name AS admin_panel_business_name,
              ap.status AS admin_panel_status
       FROM users u
       LEFT JOIN admin_panels ap ON ap.owner_user_id = u.id
       WHERE u.id = $1`,
      [req.user.id]
    );

    const user = userResult.rows[0];
    if (!user) {
      return res.status(404).json({ error: "Usuario no encontrado" });
    }

    if (user.admin_panel_id && String(user.admin_panel_status || "activo").toLowerCase() !== "activo") {
      return res.status(403).json({ error: "Panel suspendido o inactivo" });
    }

    req.adminUser = user;
    req.isPanelAdmin = Boolean(user.admin_panel_id) && !isMainAdminEmail(user.email);
    req.isMainAdmin = isMainAdminEmail(user.email) || !req.isPanelAdmin;
    next();
  } catch (err) {
    console.error("Error validando admin:", err.message);
    return res.status(500).json({ error: "Error validando permisos" });
  }
}

function mainAdminMiddleware(req, res, next) {
  const allowed = MAIN_ADMIN_EMAIL ? isMainAdminEmail(req.adminUser?.email || req.user?.email) : req.isMainAdmin;
  if (!allowed) {
    return res.status(403).json({ error: "Admin principal requerido" });
  }
  next();
}


async function distributorMiddleware(req, res, next) {
  try {
    const result = await pool.query(
      `SELECT id, role, COALESCE(is_subadmin, false) AS is_subadmin FROM users WHERE id = $1`,
      [req.user.id]
    );

    const user = result.rows[0];

    if (!user || user.is_subadmin !== true) {
      return res.status(403).json({ error: "Distribuidor requerido" });
    }

    req.distributor = user;
    next();
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error validando distribuidor" });
  }
}

async function inventoryHistoryAccessMiddleware(req, res, next) {
  try {
    const result = await pool.query(
      `SELECT id, role, COALESCE(is_subadmin, false) AS is_subadmin FROM users WHERE id = $1`,
      [req.user.id]
    );

    const user = result.rows[0];

    if (!user || (user.role !== 'admin' && user.is_subadmin !== true)) {
      return res.status(403).json({ error: 'Acceso restringido al historial de inventario' });
    }

    req.inventoryHistoryUser = user;
    next();
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: 'Error validando acceso al historial de inventario' });
  }
}

async function getFullUser(userId, client = pool) {
  const result = await client.query(
    `SELECT id, name, email, role, balance,
            COALESCE(is_subadmin, false) AS is_subadmin,
            owner_user_id
     FROM users
     WHERE id = $1`,
    [userId]
  );

  return result.rows[0];
}

async function getAdminPanelForEmail(email, client = pool) {
  const cleanEmail = String(email || "").trim().toLowerCase();
  if (!cleanEmail) return null;

  const result = await client.query(
    `SELECT id, business_name, admin_name, email, status, plan_type, expires_at,
            bank_name, bank_holder, bank_clabe, payment_concept, notification_email
     FROM admin_panels
     WHERE lower(email) = lower($1)
     LIMIT 1`,
    [cleanEmail]
  );

  return result.rows[0] || null;
}

async function getAdminPanelForUserId(userId, client = pool) {
  const id = Number(userId || 0);
  if (!id) return null;
  const result = await client.query(
    `SELECT id, business_name, admin_name, email, status, plan_type, expires_at,
            bank_name, bank_holder, bank_clabe, payment_concept, notification_email
     FROM admin_panels
     WHERE owner_user_id = $1
     LIMIT 1`,
    [id]
  );
  return result.rows[0] || null;
}


async function getViewerContext(userId, client = pool) {
  const result = await client.query(
    `SELECT u.id, u.name, u.email, u.role, u.balance,
            COALESCE(u.is_subadmin, false) AS is_subadmin,
            u.owner_user_id,
            ap.id AS admin_panel_id,
            ap.business_name AS admin_panel_business_name,
            ap.bank_name, ap.bank_holder, ap.bank_clabe, ap.payment_concept,
            ap.notification_email, ap.status AS admin_panel_status,
            owner_panel.id AS owner_panel_id
     FROM users u
     LEFT JOIN admin_panels ap ON ap.owner_user_id = u.id
     LEFT JOIN users owner_user ON owner_user.id = u.owner_user_id
     LEFT JOIN admin_panels owner_panel ON owner_panel.owner_user_id = owner_user.id
     WHERE u.id = $1`,
    [userId]
  );
  const viewer = result.rows[0] || null;
  if (!viewer) return null;
  viewer.is_panel_admin = Boolean(viewer.admin_panel_id);
  viewer.owner_is_panel_admin = Boolean(viewer.owner_panel_id);
  // Reglas de negocio:
  // - admin principal: datos globales (owner_admin_id NULL/0)
  // - usuario convertido a distribuidor: usa productos/stock globales del admin principal
  // - panel vendido/rentado: usa sus propios productos/stock (owner_admin_id = su id de users)
  // - vendedor de panel vendido/rentado: usa productos/stock del panel dueño
  // - vendedor de distribuidor convertido: usa productos/stock globales del admin principal
  viewer.owner_admin_id = viewer.is_panel_admin ? viewer.id : (viewer.owner_is_panel_admin ? viewer.owner_user_id : null);
  return viewer;
}


async function getOwnerAndNotificationForUser(userId, client = pool) {
  const result = await client.query(
    `SELECT
       u.id,
       u.email,
       u.owner_user_id,
       owner.email AS owner_email,
       own_panel.id AS owner_panel_id,
       own_panel.notification_email AS owner_notification_email,
       self_panel.id AS self_panel_id,
       self_panel.notification_email AS self_notification_email
     FROM users u
     LEFT JOIN users owner ON owner.id = u.owner_user_id
     LEFT JOIN admin_panels own_panel ON own_panel.owner_user_id = owner.id
     LEFT JOIN admin_panels self_panel ON self_panel.owner_user_id = u.id
     WHERE u.id = $1
     LIMIT 1`,
    [userId]
  );

  const row = result.rows[0] || {};
  const ownerAdminId = row.owner_user_id || (row.self_panel_id ? row.id : null);
  const notificationEmail = row.owner_notification_email || row.self_notification_email || "";

  return { ownerAdminId, notificationEmail };
}

function adminOwnedWhere(viewer, alias = "") {
  const prefix = alias ? alias + "." : "";

  // Panel vendido/rentado y sus vendedores: solo datos propios del panel.
  if (viewer && viewer.owner_admin_id) {
    return { clause: `${prefix}owner_admin_id = $1`, params: [viewer.owner_admin_id] };
  }

  // Admin principal, usuarios normales y distribuidores convertidos: datos globales.
  return { clause: `(${prefix}owner_admin_id IS NULL OR ${prefix}owner_admin_id = 0)`, params: [] };
}

function productAccountMatchCondition(productAlias = "products", accountAlias = "pa") {
  return `(
    lower(COALESCE(NULLIF(TRIM(${accountAlias}.product_name), ''), NULLIF(TRIM(${accountAlias}.platform), ''))) = lower(${productAlias}.name)
    OR lower(COALESCE(${accountAlias}.platform, '')) = lower(${productAlias}.name)
  )`;
}

function productAccountOwnerCondition(productAlias = "products", accountAlias = "pa") {
  return `(
    (${productAlias}.owner_admin_id IS NULL AND (${accountAlias}.owner_admin_id IS NULL OR ${accountAlias}.owner_admin_id = 0))
    OR ${accountAlias}.owner_admin_id = ${productAlias}.owner_admin_id
  )`;
}

function reusableProductTextCondition(productAlias = "products") {
  return `lower(concat_ws(' ', COALESCE(${productAlias}.name, ''), COALESCE(${productAlias}.category, '')))
    ~ '(pdf|curso|ebook|manual|guia|guía)'`;
}

function reusableStockSubquery(productAlias = "products") {
  return `EXISTS (
    SELECT 1
    FROM platform_accounts pa
    WHERE (
        COALESCE(pa.reusable, 0) = 1
        OR (
          ${reusableProductTextCondition(productAlias)}
          AND COALESCE(NULLIF(TRIM(pa.access_url), ''), '') <> ''
        )
      )
      AND lower(COALESCE(pa.status, 'available')) IN ('available', 'disponible', 'delivered')
      AND ${productAccountOwnerCondition(productAlias, 'pa')}
      AND ${productAccountMatchCondition(productAlias, 'pa')}
  )`;
}

function dynamicStockSubquery(productAlias = "products") {
  return `COALESCE((
    SELECT COUNT(*)::int
    FROM platform_accounts pa
    WHERE pa.status IN ('available', 'disponible')
      AND ${productAccountOwnerCondition(productAlias, 'pa')}
      AND ${productAccountMatchCondition(productAlias, 'pa')}
  ), 0)`;
}

function effectiveStockExpression(productAlias = "products") {
  return `CASE
    WHEN lower(trim(COALESCE(${productAlias}.product_type, 'streaming_auto'))) LIKE '%combo%'
      THEN 0
    -- La configuración explícita del producto siempre tiene prioridad.
    -- stock_enabled = 0 significa venta sin límite; stock_enabled = 1 consume stock real.
    WHEN COALESCE(${productAlias}.stock_enabled, 0) <> 1
      THEN 1
    WHEN lower(trim(COALESCE(${productAlias}.product_type, 'streaming_auto'))) LIKE '%manual%'
      THEN GREATEST(0, COALESCE(${productAlias}.stock, 0))::int
    ELSE ${dynamicStockSubquery(productAlias)}
  END`;
}

function reusableStockFlagExpression(productAlias = "products") {
  return `CASE
    WHEN lower(trim(COALESCE(${productAlias}.product_type, 'streaming_auto'))) NOT LIKE '%combo%'
      AND COALESCE(${productAlias}.stock_enabled, 0) <> 1
      THEN 1
    ELSE 0
  END`;
}

function normalizeProductType(value) {
  const clean = String(value || "streaming_auto").trim().toLowerCase();
  if (!clean) return "streaming_auto";
  if (clean.includes("manual")) return "manual";
  if (clean.includes("combo")) return "combo_auto";
  if (clean.includes("auto") || clean.includes("automatic")) return "streaming_auto";
  return ["streaming_auto", "manual", "combo_auto"].includes(clean) ? clean : "streaming_auto";
}

function getPlatformAccountPurchaseCost(account, fallbackCost = 0) {
  // V1.9.9: las cuentas importadas por Excel/CSV tienen costo individual
  // autoritativo. Para ellas jamás se usa products.cost_price ni otro costo manual
  // como respaldo, incluso cuando el valor importado sea 0 o venga vacío.
  const source = String(account?.entry_source || '').trim().toLowerCase();
  const isBulkInventory = source === 'bulk_csv' || source === 'bulk_inferred';
  const rawEffectivePrice = account?.effective_purchase_price;
  const effectivePrice = rawEffectivePrice !== null && rawEffectivePrice !== undefined && String(rawEffectivePrice).trim() !== ''
    ? Number(rawEffectivePrice) : null;
  const rawPurchasePrice = account?.purchase_price;
  const purchasePrice = rawPurchasePrice !== null && rawPurchasePrice !== undefined && String(rawPurchasePrice).trim() !== ''
    ? Number(rawPurchasePrice) : null;

  if (isBulkInventory) {
    if (Number.isFinite(effectivePrice) && effectivePrice >= 0) return effectivePrice;
    if (Number.isFinite(purchasePrice) && purchasePrice >= 0) return purchasePrice;
    return 0;
  }

  if (Number.isFinite(effectivePrice) && effectivePrice > 0) return effectivePrice;
  if (Number.isFinite(purchasePrice) && purchasePrice > 0) return purchasePrice;
  const fallback = Number(fallbackCost);
  if (Number.isFinite(fallback) && fallback > 0) return fallback;
  if (Number.isFinite(effectivePrice)) return Math.max(0, effectivePrice);
  if (Number.isFinite(purchasePrice)) return Math.max(0, purchasePrice);
  return Number.isFinite(fallback) ? Math.max(0, fallback) : 0;
}

function effectiveMotherUnitCostSql(motherAlias = 'ma') {
  return `CASE
    WHEN COALESCE(${motherAlias}.sell_by_profile, FALSE) = TRUE THEN
      COALESCE(
        ${motherAlias}.profile_cost_override,
        CASE
          WHEN COALESCE(${motherAlias}.configured_profile_count, 0) > 0
               AND ${motherAlias}.purchase_cost_total IS NOT NULL
            THEN ${motherAlias}.purchase_cost_total / ${motherAlias}.configured_profile_count
          ELSE NULL
        END
      )
    ELSE ${motherAlias}.purchase_cost_total
  END`;
}

function effectivePlatformAccountCostSql(accountAlias = 'pa', motherAlias = 'ma') {
  // Para inventario real usamos exactamente el mismo criterio que Rentabilidad:
  // costo capturado al cargar la unidad > costo actual de la unidad > madre legacy.
  return effectivePlatformAccountPurchaseCostSql(accountAlias, motherAlias);
}

// Costo real de compra de una unidad. Prioridad:
// 1) precio capturado en la cuenta al cargar inventario;
// 2) precio capturado en la traza ACCOUNT_CREATED (sirve para recuperar cuentas
//    antiguas cuyo purchase_price fue alterado por una lógica anterior);
// 3) costo de la cuenta madre como respaldo;
// 4) cero. Nunca usa products.cost_price como costo real si existe inventario.
function effectivePlatformAccountPurchaseCostSql(accountAlias = 'pa', motherAlias = 'ma') {
  // V1.9.9: para inventario bulk_csv/bulk_inferred el precio individual de la
  // fila importada es la fuente de verdad, incluido un 0. Nunca hereda el costo
  // manual de products ni el costo genérico de la cuenta madre.
  const bulkTracePrice = `(
    SELECT NULLIF(tr.metadata->>'purchase_price','')::numeric
    FROM account_traceability tr
    WHERE tr.platform_account_id = ${accountAlias}.id
      AND tr.event_type = 'ACCOUNT_CREATED'
      AND NULLIF(tr.metadata->>'purchase_price','') IS NOT NULL
    ORDER BY tr.created_at ASC, tr.id ASC
    LIMIT 1
  )`;
  return `CASE
    WHEN lower(COALESCE(${accountAlias}.entry_source,'')) = 'bulk_csv'
      THEN GREATEST(COALESCE(${accountAlias}.purchase_price, 0), 0)
    WHEN lower(COALESCE(${accountAlias}.entry_source,'')) = 'bulk_inferred'
      THEN GREATEST(COALESCE(${bulkTracePrice}, ${accountAlias}.purchase_price, 0), 0)
    ELSE COALESCE(
      NULLIF(${bulkTracePrice}, 0),
      NULLIF(${accountAlias}.purchase_price, 0),
      ${effectiveMotherUnitCostSql(motherAlias)},
      0
    )
  END`;
}

function deriveMotherUnitCost(row = {}, actualProfileCount = 0) {
  const total = row.purchase_cost_total === null || row.purchase_cost_total === undefined || String(row.purchase_cost_total).trim() === ''
    ? null : Number(row.purchase_cost_total);
  const override = row.profile_cost_override === null || row.profile_cost_override === undefined || String(row.profile_cost_override).trim() === ''
    ? null : Number(row.profile_cost_override);
  const configured = Math.max(0, Number(row.configured_profile_count || 0));
  const count = configured || Math.max(0, Number(actualProfileCount || 0));
  if (row.sell_by_profile === true || row.sell_by_profile === 'true' || row.sell_by_profile === 1 || row.sell_by_profile === '1') {
    if (override !== null && Number.isFinite(override)) return roundMoney(Math.max(0, override));
    if (total !== null && Number.isFinite(total) && count > 0) return roundMoney(Math.max(0, total) / count);
    return null;
  }
  return total !== null && Number.isFinite(total) ? roundMoney(Math.max(0, total)) : null;
}


async function resolveMotherAccount(client, {
  productName,
  accountEmail,
  ownerAdminId,
  purchaseDate = null,
  originalPurchaseDate = null,
  expirationDate = null,
  replacesMotherAccountId = null,
  forceCreateNew = false,
  providerName = '',
  purchaseCostTotal = null
}) {
  const cleanProduct = String(productName || "").trim() || "Sin producto";
  const cleanEmail = String(accountEmail || "").trim();
  const cleanOwnerId = Number(ownerAdminId || 0) || null;
  const replacementId = Number(replacesMotherAccountId || 0) || null;
  const suppliedOriginalDate = originalPurchaseDate || purchaseDate || null;
  const cleanProviderName = String(providerName || '').trim().slice(0, 160);
  const parsedMotherCost = purchaseCostTotal === null || purchaseCostTotal === undefined || String(purchaseCostTotal).trim() === ''
    ? null
    : Number(purchaseCostTotal);
  if (parsedMotherCost !== null && (!Number.isFinite(parsedMotherCost) || parsedMotherCost < 0)) {
    throw new Error('El costo total de la cuenta madre debe ser mayor o igual a 0.');
  }

  // Evita crear dos cuentas madre para el mismo grupo durante cargas simultáneas.
  await client.query("LOCK TABLE mother_accounts IN SHARE ROW EXCLUSIVE MODE");

  if (replacementId) {
    const previousResult = await client.query(
      `SELECT * FROM mother_accounts WHERE id = $1 FOR UPDATE`,
      [replacementId]
    );
    const previous = previousResult.rows[0];

    if (!previous) {
      throw new Error(`La cuenta madre #${replacementId} indicada para reemplazo no existe.`);
    }

    if (Number(previous.owner_admin_id || 0) !== Number(cleanOwnerId || 0)) {
      throw new Error(`La cuenta madre #${replacementId} no pertenece a este propietario.`);
    }

    const existingReplacementResult = await client.query(
      `SELECT *
       FROM mother_accounts
       WHERE replaces_mother_account_id = $1
         AND status = 'active'
       ORDER BY id DESC
       LIMIT 1
       FOR UPDATE`,
      [replacementId]
    );

    const inheritedOriginalDate = previous.original_purchase_date || suppliedOriginalDate || null;
    const inheritedExpirationDate = previous.expiration_date || expirationDate || null;

    if (existingReplacementResult.rows[0]) {
      const existingReplacement = existingReplacementResult.rows[0];

      await client.query(
        `UPDATE mother_accounts
         SET status = 'replaced',
             replaced_by_mother_account_id = $1,
             updated_at = NOW()
         WHERE id = $2`,
        [existingReplacement.id, replacementId]
      );

      const refreshedReplacementResult = await client.query(
        `UPDATE mother_accounts
         SET original_purchase_date = COALESCE($2::date, original_purchase_date),
             expiration_date = COALESCE($3::date, expiration_date),
             provider_name = CASE WHEN $4::text <> '' THEN $4 ELSE provider_name END,
             purchase_cost_total = COALESCE($5::numeric, purchase_cost_total),
             status = 'active',
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [existingReplacement.id, inheritedOriginalDate, inheritedExpirationDate, cleanProviderName, parsedMotherCost]
      );

      return refreshedReplacementResult.rows[0];
    }

    await client.query(
      `UPDATE mother_accounts
       SET status = 'replaced', updated_at = NOW()
       WHERE id = $1`,
      [replacementId]
    );

    const newMotherResult = await client.query(
      `INSERT INTO mother_accounts
       (product_name, account_email, owner_admin_id, original_purchase_date, expiration_date,
        replaces_mother_account_id, status, provider_name, purchase_cost_total, created_at, updated_at)
       VALUES (
         $1, $2, $3, $4,
         COALESCE($5::date, CASE WHEN $4::date IS NULL THEN NULL ELSE ($4::date + INTERVAL '30 days')::date END),
         $6, 'active', COALESCE(NULLIF($7, ''), $8), $9, NOW(), NOW()
       )
       RETURNING *`,
      [cleanProduct, cleanEmail, cleanOwnerId, inheritedOriginalDate, inheritedExpirationDate, replacementId, cleanProviderName, previous.provider_name || '', parsedMotherCost]
    );

    const newMother = newMotherResult.rows[0];
    await client.query(
      `UPDATE mother_accounts
       SET replaced_by_mother_account_id = $1, updated_at = NOW()
       WHERE id = $2`,
      [newMother.id, replacementId]
    );

    return newMother;
  }

  if (forceCreateNew) {
    const createdResult = await client.query(
      `INSERT INTO mother_accounts
       (product_name, account_email, owner_admin_id, original_purchase_date, expiration_date, status, provider_name, purchase_cost_total)
       VALUES (
         $1, $2, $3, $4,
         COALESCE($5::date, CASE WHEN $4::date IS NULL THEN NULL ELSE ($4::date + INTERVAL '30 days')::date END),
         'active', $6, $7
       )
       RETURNING *`,
      [cleanProduct, cleanEmail, cleanOwnerId, suppliedOriginalDate, expirationDate, cleanProviderName, parsedMotherCost]
    );

    return createdResult.rows[0];
  }

  const existingResult = await client.query(
    `SELECT *
     FROM mother_accounts
     WHERE status = 'active'
       AND lower(trim(product_name)) = lower(trim($1))
       AND lower(trim(account_email)) = lower(trim($2))
       AND COALESCE(owner_admin_id, 0) = COALESCE($3::int, 0)
       AND (
         ($4::date IS NULL AND original_purchase_date IS NULL)
         OR original_purchase_date = $4::date
       )
     ORDER BY created_at DESC, id DESC
     LIMIT 1
     FOR UPDATE`,
    [cleanProduct, cleanEmail, cleanOwnerId, suppliedOriginalDate]
  );

  if (existingResult.rows[0]) {
    const existing = existingResult.rows[0];
    const updatedResult = await client.query(
      `UPDATE mother_accounts
       SET original_purchase_date = COALESCE(original_purchase_date, $2::date),
           expiration_date = COALESCE(
             expiration_date,
             $3::date,
             CASE WHEN COALESCE(original_purchase_date, $2::date) IS NULL THEN NULL
                  ELSE (COALESCE(original_purchase_date, $2::date) + INTERVAL '30 days')::date END
           ),
           provider_name = CASE WHEN $4::text <> '' THEN $4 ELSE provider_name END,
           purchase_cost_total = COALESCE($5::numeric, purchase_cost_total),
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [existing.id, suppliedOriginalDate, expirationDate, cleanProviderName, parsedMotherCost]
    );
    return updatedResult.rows[0];
  }

  const createdResult = await client.query(
    `INSERT INTO mother_accounts
     (product_name, account_email, owner_admin_id, original_purchase_date, expiration_date, status, provider_name, purchase_cost_total)
     VALUES (
       $1, $2, $3, $4,
       COALESCE($5::date, CASE WHEN $4::date IS NULL THEN NULL ELSE ($4::date + INTERVAL '30 days')::date END),
       'active', $6, $7
     )
     RETURNING *`,
    [cleanProduct, cleanEmail, cleanOwnerId, suppliedOriginalDate, expirationDate, cleanProviderName, parsedMotherCost]
  );

  return createdResult.rows[0];
}

async function getEffectiveProductPrice(client, user, product) {
  const fallbackPrice = Number(product.price || 0);

  if (!user) return fallbackPrice;

  if (user.role === "admin") {
    return fallbackPrice;
  }

  // Si este usuario es vendedor de un distribuidor, toma el precio final que su distribuidor definió.
  if (user.owner_user_id) {
    const resellerPriceResult = await client.query(
      `SELECT sale_price
       FROM subadmin_reseller_prices
       WHERE owner_user_id = $1 AND product_id = $2`,
      [user.owner_user_id, product.id]
    );

    if (resellerPriceResult.rows[0]) {
      return Number(resellerPriceResult.rows[0].sale_price || fallbackPrice);
    }

    // Si no tiene precio final, usa el costo/precio que ese distribuidor tiene contigo.
    const ownerPriceResult = await client.query(
      `SELECT sale_price
       FROM user_product_prices
       WHERE user_id = $1 AND product_id = $2`,
      [user.owner_user_id, product.id]
    );

    if (ownerPriceResult.rows[0]) {
      return Number(ownerPriceResult.rows[0].sale_price || fallbackPrice);
    }

    return fallbackPrice;
  }

  // Si es usuario normal o admin independiente, toma su precio especial si existe.
  const customPriceResult = await client.query(
    `SELECT sale_price
     FROM user_product_prices
     WHERE user_id = $1 AND product_id = $2`,
    [user.id, product.id]
  );

  if (customPriceResult.rows[0]) {
    return Number(customPriceResult.rows[0].sale_price || fallbackPrice);
  }

  return fallbackPrice;
}

async function initDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      name TEXT,
      email TEXT UNIQUE,
      password TEXT,
      role TEXT DEFAULT 'user',
      balance NUMERIC DEFAULT 0
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS products (
      id SERIAL PRIMARY KEY,
      name TEXT,
      description TEXT,
      price NUMERIC,
      category TEXT DEFAULT 'Otros',
      required_fields TEXT DEFAULT '[]',
      charge_mode TEXT DEFAULT 'on_purchase',
      active INTEGER DEFAULT 1,
      stock_enabled INTEGER DEFAULT 0,
      stock INTEGER DEFAULT 0
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id),
      product_id INTEGER REFERENCES products(id),
      amount NUMERIC,
      order_data TEXT DEFAULT '{}',
      status TEXT DEFAULT 'accion_en_espera',
      admin_response TEXT DEFAULT '',
      charged INTEGER DEFAULT 0,
      refunded INTEGER DEFAULT 0,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);


  await pool.query(`
    CREATE TABLE IF NOT EXISTS balance_requests (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id),
      amount NUMERIC NOT NULL,
      bank TEXT DEFAULT '',
      reference TEXT DEFAULT '',
      account_holder TEXT DEFAULT '',
      proof TEXT DEFAULT '',
      status TEXT DEFAULT 'pendiente',
      admin_response TEXT DEFAULT '',
      created_at TIMESTAMP DEFAULT NOW(),
      reviewed_at TIMESTAMP,
      replacement_account_id INTEGER
    )
  `);


  await pool.query(`
    CREATE TABLE IF NOT EXISTS account_reports (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id),
      email TEXT NOT NULL,
      issue_type TEXT DEFAULT 'otro',
      description TEXT NOT NULL,
      status TEXT DEFAULT 'pendiente',
      admin_response TEXT DEFAULT '',
      created_at TIMESTAMP DEFAULT NOW(),
      reviewed_at TIMESTAMP
    )
  `);


  await pool.query(`
    CREATE TABLE IF NOT EXISTS platform_accounts (
      id SERIAL PRIMARY KEY,
      platform VARCHAR(100) NOT NULL,
      product_name VARCHAR(150) NOT NULL,
      account_email VARCHAR(255) NOT NULL,
      account_password VARCHAR(255) NOT NULL,
      profile_name VARCHAR(100),
      profile_pin VARCHAR(50),
      extra_data TEXT,
      terms_conditions TEXT,
      access_url TEXT DEFAULT '',
      status VARCHAR(30) DEFAULT 'available',
      assigned_order_id INTEGER,
      assigned_user_id INTEGER,
      delivered_at TIMESTAMP,
      purchase_price NUMERIC,
      reusable INTEGER DEFAULT 0,
      official_purchase_date DATE,
      expires_at TIMESTAMP,
      mother_account_id INTEGER,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT DEFAULT 'user'`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS balance NUMERIC DEFAULT 0`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_subadmin BOOLEAN DEFAULT FALSE`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS owner_user_id INTEGER`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_enabled BOOLEAN DEFAULT TRUE`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT NOW()`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER DEFAULT 0`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN DEFAULT FALSE`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS balance_ledger (
      id BIGSERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      owner_admin_id INTEGER,
      actor_user_id INTEGER,
      movement_type TEXT NOT NULL,
      amount NUMERIC NOT NULL DEFAULT 0,
      balance_before NUMERIC NOT NULL DEFAULT 0,
      balance_after NUMERIC NOT NULL DEFAULT 0,
      reference_type TEXT DEFAULT '',
      reference_id TEXT,
      note TEXT DEFAULT '',
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_balance_ledger_user_created ON balance_ledger(user_id, created_at DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_balance_ledger_owner_created ON balance_ledger(COALESCE(owner_admin_id,0), created_at DESC)`);

  // Renovaciones efectuadas por vendedores: historial y respaldo contable propio.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS platform_account_renewals (
      id BIGSERIAL PRIMARY KEY,
      platform_account_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      owner_admin_id INTEGER,
      product_id INTEGER,
      order_id INTEGER,
      amount NUMERIC NOT NULL DEFAULT 0,
      renewal_days INTEGER NOT NULL DEFAULT 30,
      previous_expires_at TIMESTAMP NOT NULL,
      new_expires_at TIMESTAMP NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_platform_account_renewals_user_created ON platform_account_renewals(user_id, created_at DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_platform_account_renewals_account_created ON platform_account_renewals(platform_account_id, created_at DESC)`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_audit_log (
      id BIGSERIAL PRIMARY KEY,
      actor_user_id INTEGER,
      actor_email TEXT DEFAULT '',
      owner_admin_id INTEGER,
      action TEXT NOT NULL,
      entity_type TEXT DEFAULT '',
      entity_id TEXT,
      summary TEXT DEFAULT '',
      metadata JSONB DEFAULT '{}'::jsonb,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_admin_audit_actor_created ON admin_audit_log(actor_user_id, created_at DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_admin_audit_owner_created ON admin_audit_log(COALESCE(owner_admin_id,0), created_at DESC)`);

  await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS cost_price NUMERIC DEFAULT 0`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_product_prices (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      product_id INTEGER REFERENCES products(id) ON DELETE CASCADE,
      sale_price NUMERIC NOT NULL,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW(),
      UNIQUE(user_id, product_id)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS subadmin_reseller_prices (
      id SERIAL PRIMARY KEY,
      owner_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      product_id INTEGER REFERENCES products(id) ON DELETE CASCADE,
      sale_price NUMERIC NOT NULL,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW(),
      UNIQUE(owner_user_id, product_id)
    )
  `);

  // Asegura columnas necesarias aunque las tablas se hayan creado manualmente antes
  await pool.query(`ALTER TABLE user_product_prices ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT NOW()`);
  await pool.query(`ALTER TABLE user_product_prices ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW()`);
  await pool.query(`ALTER TABLE subadmin_reseller_prices ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT NOW()`);
  await pool.query(`ALTER TABLE subadmin_reseller_prices ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW()`);


  await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS description TEXT`);
  await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS category TEXT DEFAULT 'Otros'`);
  await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS required_fields TEXT DEFAULT '[]'`);
  await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS charge_mode TEXT DEFAULT 'on_purchase'`);
  await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS active INTEGER DEFAULT 1`);
  await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS stock_enabled INTEGER DEFAULT 0`);
  await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS stock INTEGER DEFAULT 0`);
  await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS product_type TEXT DEFAULT 'streaming_auto'`);
  await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS combo_items TEXT DEFAULT '[]'`);
  await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS combo_discount NUMERIC DEFAULT 0`);
  await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS owner_admin_id INTEGER`);
  // Renovaciones: permite controlar por producto si vendedores/distribuidores pueden renovar.
  await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS renewable INTEGER DEFAULT 0`);
  await pool.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS renewal_days INTEGER DEFAULT 30`);
  await pool.query(`UPDATE products SET renewable=0 WHERE renewable IS NULL`);
  await pool.query(`UPDATE products SET renewal_days=30 WHERE renewal_days IS NULL OR renewal_days < 1`);

  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_data TEXT DEFAULT '{}'`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'accion_en_espera'`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS admin_response TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS charged INTEGER DEFAULT 0`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS refunded INTEGER DEFAULT 0`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT NOW()`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_source TEXT DEFAULT 'balance'`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS admin_quick_sale BOOLEAN DEFAULT FALSE`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS created_by_admin_id INTEGER`);

  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS assigned_platform_account_id INTEGER`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivered_account_data TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS product_name_snapshot TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS product_category_snapshot TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS product_cost_snapshot NUMERIC DEFAULT 0`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS distributor_cost_snapshot NUMERIC`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS owner_admin_id INTEGER`);
  // Rentabilidad: permite conservar la asignación manual de proveedor para ventas históricas
  // que no conservaron vínculo con una cuenta madre. No reemplaza el proveedor de la cuenta madre.
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS profitability_provider_override TEXT DEFAULT ''`);

  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS quantity INTEGER DEFAULT 1`);
  await pool.query(`UPDATE orders SET quantity = 1 WHERE quantity IS NULL OR quantity < 1`);
  await pool.query(`
    UPDATE orders
    SET quantity = GREATEST(
      COALESCE(quantity, 1),
      COALESCE(NULLIF(substring(product_name_snapshot from '\\s+x([0-9]+)$'), '')::int, 1)
    )
    WHERE product_name_snapshot ~* '\\s+x[0-9]+$'
  `);


  await pool.query(`ALTER TABLE platform_accounts ADD COLUMN IF NOT EXISTS platform VARCHAR(100)`);
  await pool.query(`ALTER TABLE platform_accounts ADD COLUMN IF NOT EXISTS product_name VARCHAR(150)`);
  await pool.query(`ALTER TABLE platform_accounts ADD COLUMN IF NOT EXISTS account_email VARCHAR(255)`);
  await pool.query(`ALTER TABLE platform_accounts ADD COLUMN IF NOT EXISTS account_password VARCHAR(255)`);
  await pool.query(`ALTER TABLE platform_accounts ADD COLUMN IF NOT EXISTS profile_name VARCHAR(100)`);
  await pool.query(`ALTER TABLE platform_accounts ADD COLUMN IF NOT EXISTS profile_pin VARCHAR(50)`);
  await pool.query(`ALTER TABLE platform_accounts ADD COLUMN IF NOT EXISTS extra_data TEXT`);
  await pool.query(`ALTER TABLE platform_accounts ADD COLUMN IF NOT EXISTS terms_conditions TEXT`);
  await pool.query(`ALTER TABLE platform_accounts ADD COLUMN IF NOT EXISTS access_url TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE platform_accounts ADD COLUMN IF NOT EXISTS status VARCHAR(30) DEFAULT 'available'`);
  await pool.query(`ALTER TABLE platform_accounts ADD COLUMN IF NOT EXISTS assigned_order_id INTEGER`);
  await pool.query(`ALTER TABLE platform_accounts ADD COLUMN IF NOT EXISTS assigned_user_id INTEGER`);
  await pool.query(`ALTER TABLE platform_accounts ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMP`);
  await pool.query(`ALTER TABLE platform_accounts ADD COLUMN IF NOT EXISTS purchase_price NUMERIC`);
  await pool.query(`ALTER TABLE platform_accounts ADD COLUMN IF NOT EXISTS reusable INTEGER DEFAULT 0`);
  await pool.query(`ALTER TABLE platform_accounts ADD COLUMN IF NOT EXISTS official_purchase_date DATE`);
  await pool.query(`ALTER TABLE platform_accounts ADD COLUMN IF NOT EXISTS expires_at TIMESTAMP`);
  await pool.query(`ALTER TABLE platform_accounts ADD COLUMN IF NOT EXISTS mother_account_id INTEGER`);
  await pool.query(`ALTER TABLE platform_accounts ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT NOW()`);
  await pool.query(`ALTER TABLE platform_accounts ADD COLUMN IF NOT EXISTS owner_admin_id INTEGER`);
  await pool.query(`ALTER TABLE platform_accounts ADD COLUMN IF NOT EXISTS manual_replacement_source TEXT DEFAULT ''`);
  // MASTER V1.5: origen real de ingreso al inventario para trazabilidad.
  await pool.query(`ALTER TABLE platform_accounts ADD COLUMN IF NOT EXISTS entry_source TEXT DEFAULT 'legacy'`);
  await pool.query(`ALTER TABLE platform_accounts ADD COLUMN IF NOT EXISTS entry_batch_id TEXT DEFAULT ''`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_platform_accounts_available ON platform_accounts (status, lower(product_name), lower(platform))`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_platform_accounts_mother_account ON platform_accounts (mother_account_id)`);

  // Historial permanente de qué cuentas/perfiles pertenecieron a cada pedido.
  // Es indispensable para cuentas reutilizables: platform_accounts.assigned_order_id
  // solo puede guardar el último pedido y por eso NO es una relación histórica.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS order_platform_accounts (
      id BIGSERIAL PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      platform_account_id INTEGER NOT NULL REFERENCES platform_accounts(id) ON DELETE RESTRICT,
      user_id INTEGER,
      relation_type TEXT DEFAULT 'purchase',
      created_at TIMESTAMP DEFAULT NOW(),
      UNIQUE(order_id, platform_account_id)
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_order_platform_accounts_order ON order_platform_accounts(order_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_order_platform_accounts_account ON order_platform_accounts(platform_account_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_order_platform_accounts_user ON order_platform_accounts(user_id)`);
  await pool.query(`ALTER TABLE order_platform_accounts ADD COLUMN IF NOT EXISTS purchase_date DATE`);
  await pool.query(`ALTER TABLE order_platform_accounts ADD COLUMN IF NOT EXISTS expires_at DATE`);
  await pool.query(`UPDATE order_platform_accounts opa SET purchase_date = COALESCE(opa.purchase_date,((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date), expires_at = COALESCE(opa.expires_at,COALESCE(opa.purchase_date,((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date)+28) FROM orders o WHERE o.id=opa.order_id AND COALESCE(opa.relation_type,'purchase') <> 'returned_inventory' AND (opa.purchase_date IS NULL OR opa.expires_at IS NULL)`);

  // Backfill seguro para pedidos históricos. Se toman tanto la cuenta principal
  // guardada en orders como las cuentas que todavía conservan assigned_order_id.
  await pool.query(`
    INSERT INTO order_platform_accounts(order_id, platform_account_id, user_id, relation_type)
    SELECT o.id, o.assigned_platform_account_id, o.user_id, 'purchase'
    FROM orders o
    JOIN platform_accounts pa ON pa.id = o.assigned_platform_account_id
    WHERE o.assigned_platform_account_id IS NOT NULL
    ON CONFLICT (order_id, platform_account_id) DO NOTHING
  `);
  await pool.query(`
    INSERT INTO order_platform_accounts(order_id, platform_account_id, user_id, relation_type)
    SELECT pa.assigned_order_id, pa.id, pa.assigned_user_id, 'purchase'
    FROM platform_accounts pa
    WHERE pa.assigned_order_id IS NOT NULL
    ON CONFLICT (order_id, platform_account_id) DO NOTHING
  `);
  await pool.query(`UPDATE order_platform_accounts opa SET purchase_date = COALESCE(opa.purchase_date, ((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date), expires_at = COALESCE(opa.expires_at, COALESCE(opa.purchase_date, ((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date) + 28) FROM orders o WHERE o.id=opa.order_id AND COALESCE(opa.relation_type,'purchase') <> 'returned_inventory'`);
  // El comprador real del pedido manda sobre el user_id histórico de la relación.
  // No usamos opa.user_id como filtro de autorización porque registros antiguos pueden
  // conservar un user_id nulo/desactualizado aunque orders.user_id sea correcto.
  await pool.query(`
    UPDATE order_platform_accounts opa
       SET user_id = o.user_id
      FROM orders o
     WHERE o.id = opa.order_id
       AND opa.user_id IS DISTINCT FROM o.user_id
  `);
  // Historial permanente de asignaciones recuperadas. Permite reconstruir
  // rentabilidad/proveedor incluso después de liberar y reutilizar una cuenta.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS account_recovery_log (
      id BIGSERIAL PRIMARY KEY,
      account_id INTEGER NOT NULL,
      order_id INTEGER NOT NULL,
      user_id INTEGER,
      delivered_at TIMESTAMP,
      recovered_at TIMESTAMP DEFAULT NOW()
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_account_recovery_order ON account_recovery_log(order_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_account_recovery_account ON account_recovery_log(account_id)`);

  // La tabla ya existía en instalaciones anteriores; se asegura para que la
  // búsqueda global pueda usarla también en instalaciones nuevas.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS account_traceability (
      id BIGSERIAL PRIMARY KEY,
      platform_account_id INTEGER NOT NULL,
      event_type TEXT NOT NULL DEFAULT '',
      user_id INTEGER,
      order_id INTEGER,
      report_id INTEGER,
      description TEXT DEFAULT '',
      metadata JSONB DEFAULT '{}'::jsonb,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);
  await pool.query(`ALTER TABLE account_traceability ADD COLUMN IF NOT EXISTS platform_account_id INTEGER`);
  await pool.query(`ALTER TABLE account_traceability ADD COLUMN IF NOT EXISTS event_type TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE account_traceability ADD COLUMN IF NOT EXISTS user_id INTEGER`);
  await pool.query(`ALTER TABLE account_traceability ADD COLUMN IF NOT EXISTS order_id INTEGER`);
  await pool.query(`ALTER TABLE account_traceability ADD COLUMN IF NOT EXISTS report_id INTEGER`);
  await pool.query(`ALTER TABLE account_traceability ADD COLUMN IF NOT EXISTS description TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE account_traceability ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb`);
  await pool.query(`ALTER TABLE account_traceability ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT NOW()`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_account_traceability_account ON account_traceability(platform_account_id, created_at DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_account_traceability_order ON account_traceability(order_id)`);

  // Para inventario histórico anterior a V1.5, una traza ACCOUNT_CREATED sólo
  // era generada por la carga masiva. Se marca como inferida sin inventar
  // origen para los demás registros antiguos.
  await pool.query(`
    UPDATE platform_accounts pa
       SET entry_source = 'bulk_inferred'
     WHERE COALESCE(NULLIF(pa.entry_source,''),'legacy') = 'legacy'
       AND EXISTS (
         SELECT 1 FROM account_traceability tr
         WHERE tr.platform_account_id = pa.id AND tr.event_type = 'ACCOUNT_CREATED'
       )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS mother_accounts (
      id SERIAL PRIMARY KEY,
      product_name VARCHAR(150) NOT NULL DEFAULT '',
      account_email VARCHAR(255) NOT NULL DEFAULT '',
      owner_admin_id INTEGER,
      original_purchase_date DATE,
      expiration_date DATE,
      replaces_mother_account_id INTEGER REFERENCES mother_accounts(id),
      replaced_by_mother_account_id INTEGER REFERENCES mother_accounts(id),
      status VARCHAR(30) NOT NULL DEFAULT 'active',
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `);
  await pool.query(`ALTER TABLE mother_accounts ADD COLUMN IF NOT EXISTS product_name VARCHAR(150) NOT NULL DEFAULT ''`);
  await pool.query(`ALTER TABLE mother_accounts ADD COLUMN IF NOT EXISTS account_email VARCHAR(255) NOT NULL DEFAULT ''`);
  await pool.query(`ALTER TABLE mother_accounts ADD COLUMN IF NOT EXISTS owner_admin_id INTEGER`);
  await pool.query(`ALTER TABLE mother_accounts ADD COLUMN IF NOT EXISTS original_purchase_date DATE`);
  await pool.query(`ALTER TABLE mother_accounts ADD COLUMN IF NOT EXISTS expiration_date DATE`);
  await pool.query(`ALTER TABLE mother_accounts ADD COLUMN IF NOT EXISTS replaces_mother_account_id INTEGER`);
  await pool.query(`ALTER TABLE mother_accounts ADD COLUMN IF NOT EXISTS replaced_by_mother_account_id INTEGER`);
  await pool.query(`ALTER TABLE mother_accounts ADD COLUMN IF NOT EXISTS status VARCHAR(30) NOT NULL DEFAULT 'active'`);
  await pool.query(`ALTER TABLE mother_accounts ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT NOW()`);
  await pool.query(`ALTER TABLE mother_accounts ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW()`);
  await pool.query(`ALTER TABLE mother_accounts ADD COLUMN IF NOT EXISTS provider_name TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE mother_accounts ADD COLUMN IF NOT EXISTS purchase_cost_total NUMERIC`);
  await pool.query(`ALTER TABLE mother_accounts ADD COLUMN IF NOT EXISTS sell_by_profile BOOLEAN NOT NULL DEFAULT FALSE`);
  await pool.query(`ALTER TABLE mother_accounts ADD COLUMN IF NOT EXISTS configured_profile_count INTEGER`);
  await pool.query(`ALTER TABLE mother_accounts ADD COLUMN IF NOT EXISTS profile_cost_override NUMERIC`);
  await pool.query(`ALTER TABLE mother_accounts ADD COLUMN IF NOT EXISTS sale_price_full NUMERIC`);
  await pool.query(`ALTER TABLE mother_accounts ADD COLUMN IF NOT EXISTS sale_price_profile NUMERIC`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_mother_accounts_provider ON mother_accounts (lower(provider_name))`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_mother_accounts_group ON mother_accounts (lower(product_name), lower(account_email), COALESCE(owner_admin_id, 0), status)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_mother_accounts_replaces ON mother_accounts (replaces_mother_account_id)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_mother_accounts_expiration ON mother_accounts (status, expiration_date)`);

  // V1.8.1: registro idempotente de avisos de vencimiento de cuentas madre.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS mother_account_expiration_notifications (
      id BIGSERIAL PRIMARY KEY,
      mother_account_id INTEGER NOT NULL REFERENCES mother_accounts(id) ON DELETE CASCADE,
      notification_days INTEGER NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'sent',
      sent_to TEXT NOT NULL DEFAULT '',
      sent_at TIMESTAMP,
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      UNIQUE (mother_account_id, notification_days)
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_mother_expiration_notifications_account ON mother_account_expiration_notifications(mother_account_id, sent_at DESC)`);


  // MASTER V1.4: proveedores y registro de compras de inventario.
  // Se mantienen separados de mother_accounts para no alterar el historial existente.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS suppliers (
      id SERIAL PRIMARY KEY,
      owner_admin_id INTEGER,
      name TEXT NOT NULL,
      contact_name TEXT DEFAULT '',
      phone TEXT DEFAULT '',
      email TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'activo',
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_suppliers_owner_name ON suppliers ((COALESCE(owner_admin_id,0)), lower(name))`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS inventory_purchases (
      id BIGSERIAL PRIMARY KEY,
      owner_admin_id INTEGER,
      supplier_id INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
      supplier_name_snapshot TEXT DEFAULT '',
      purchase_date DATE NOT NULL DEFAULT CURRENT_DATE,
      description TEXT DEFAULT '',
      item_count INTEGER NOT NULL DEFAULT 1,
      total_amount NUMERIC NOT NULL DEFAULT 0,
      notes TEXT DEFAULT '',
      created_by INTEGER,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_inventory_purchases_owner_date ON inventory_purchases(COALESCE(owner_admin_id,0), purchase_date DESC, id DESC)`);

  // MASTER V1.6: caja administrativa / gastos reales del negocio.
  // inventory_purchases sigue separado para no duplicar el costo de inventario en la utilidad.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_cash_movements (
      id BIGSERIAL PRIMARY KEY,
      owner_admin_id INTEGER,
      movement_date DATE NOT NULL DEFAULT CURRENT_DATE,
      movement_type TEXT NOT NULL DEFAULT 'gasto',
      category TEXT NOT NULL DEFAULT 'otros',
      amount NUMERIC NOT NULL DEFAULT 0,
      description TEXT DEFAULT '',
      payment_method TEXT DEFAULT '',
      supplier_id INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
      supplier_name_snapshot TEXT DEFAULT '',
      affects_profit BOOLEAN NOT NULL DEFAULT TRUE,
      notes TEXT DEFAULT '',
      created_by INTEGER,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_admin_cash_owner_date ON admin_cash_movements(COALESCE(owner_admin_id,0), movement_date DESC, id DESC)`);
  await pool.query(`ALTER TABLE admin_cash_movements ADD COLUMN IF NOT EXISTS affects_profit BOOLEAN NOT NULL DEFAULT TRUE`);

  // MASTER V1.7 / V1.8: control de proveedores, renovaciones, sesiones y preparación del clon.
  // Las nuevas estructuras se registran también en schema_migrations para que las siguientes
  // versiones puedan migrar de forma explícita y verificable.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      description TEXT DEFAULT '',
      applied_at TIMESTAMP DEFAULT NOW()
    )
  `);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS admin_permissions JSONB DEFAULT '{}'::jsonb`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS supplier_service_cases (
      id BIGSERIAL PRIMARY KEY,
      owner_admin_id INTEGER,
      supplier_id INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
      supplier_name_snapshot TEXT DEFAULT '',
      report_id INTEGER,
      mother_account_id INTEGER,
      issue TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pendiente',
      contacted_at TIMESTAMP DEFAULT NOW(),
      responded_at TIMESTAMP,
      resolved_at TIMESTAMP,
      attention_rating INTEGER,
      notes TEXT DEFAULT '',
      created_by INTEGER,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_supplier_service_owner_supplier ON supplier_service_cases(COALESCE(owner_admin_id,0), supplier_id, created_at DESC)`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS mother_account_renewals (
      id BIGSERIAL PRIMARY KEY,
      owner_admin_id INTEGER,
      mother_account_id INTEGER REFERENCES mother_accounts(id) ON DELETE CASCADE,
      supplier_id INTEGER REFERENCES suppliers(id) ON DELETE SET NULL,
      supplier_name_snapshot TEXT DEFAULT '',
      previous_expiration DATE,
      new_expiration DATE,
      renewal_cost NUMERIC NOT NULL DEFAULT 0,
      result TEXT NOT NULL DEFAULT 'renovada',
      notes TEXT DEFAULT '',
      created_by INTEGER,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_mother_renewals_account ON mother_account_renewals(mother_account_id, created_at DESC)`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS auth_sessions (
      id BIGSERIAL PRIMARY KEY,
      session_id TEXT UNIQUE NOT NULL,
      user_id INTEGER NOT NULL,
      ip_address TEXT DEFAULT '',
      user_agent TEXT DEFAULT '',
      created_at TIMESTAMP DEFAULT NOW(),
      last_seen_at TIMESTAMP DEFAULT NOW(),
      revoked_at TIMESTAMP,
      revoked_by INTEGER
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_auth_sessions_user_active ON auth_sessions(user_id, revoked_at, last_seen_at DESC)`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS backup_checkpoints (
      id BIGSERIAL PRIMARY KEY,
      backup_date TIMESTAMP DEFAULT NOW(),
      backup_type TEXT DEFAULT 'pg_dump',
      location_label TEXT DEFAULT '',
      size_label TEXT DEFAULT '',
      verified BOOLEAN NOT NULL DEFAULT FALSE,
      notes TEXT DEFAULT '',
      created_by INTEGER,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await pool.query(`INSERT INTO schema_migrations(version,description) VALUES
    ('master-1.7','Control administrativo: proveedores, renovaciones, sesiones y exportaciones'),
    ('master-1.8','Preparación para clonación: diagnósticos, permisos, respaldos y modularización inicial')
    ON CONFLICT(version) DO NOTHING`);

  // Vincula inventario histórico sin cuenta madre respetando cada ciclo por fecha oficial.
  await pool.query(`
    INSERT INTO mother_accounts
      (product_name, account_email, owner_admin_id, original_purchase_date, expiration_date, status)
    SELECT groups.product_name, groups.account_email, groups.owner_admin_id,
           groups.original_purchase_date,
           CASE WHEN groups.original_purchase_date IS NULL THEN NULL
                ELSE (groups.original_purchase_date + INTERVAL '30 days')::date END,
           'active'
    FROM (
      SELECT
        COALESCE(NULLIF(TRIM(product_name), ''), NULLIF(TRIM(platform), ''), 'Sin producto') AS product_name,
        COALESCE(TRIM(account_email), '') AS account_email,
        owner_admin_id,
        official_purchase_date AS original_purchase_date
      FROM platform_accounts
      WHERE mother_account_id IS NULL
      GROUP BY 1, 2, 3, 4
    ) groups
    WHERE NOT EXISTS (
      SELECT 1
      FROM mother_accounts ma
      WHERE lower(trim(ma.product_name)) = lower(trim(groups.product_name))
        AND lower(trim(ma.account_email)) = lower(trim(groups.account_email))
        AND COALESCE(ma.owner_admin_id, 0) = COALESCE(groups.owner_admin_id, 0)
        AND ma.original_purchase_date IS NOT DISTINCT FROM groups.original_purchase_date
    )
  `);

  await pool.query(`
    WITH legacy_matches AS (
      SELECT
        pa.id AS platform_account_id,
        (
          SELECT ma.id
          FROM mother_accounts ma
          WHERE lower(trim(ma.product_name)) = lower(trim(COALESCE(NULLIF(pa.product_name, ''), NULLIF(pa.platform, ''), 'Sin producto')))
            AND lower(trim(ma.account_email)) = lower(trim(COALESCE(pa.account_email, '')))
            AND COALESCE(ma.owner_admin_id, 0) = COALESCE(pa.owner_admin_id, 0)
            AND ma.original_purchase_date IS NOT DISTINCT FROM pa.official_purchase_date
          ORDER BY ma.created_at DESC, ma.id DESC
          LIMIT 1
        ) AS mother_account_id
      FROM platform_accounts pa
      WHERE pa.mother_account_id IS NULL
    )
    UPDATE platform_accounts pa
    SET mother_account_id = legacy_matches.mother_account_id
    FROM legacy_matches
    WHERE pa.id = legacy_matches.platform_account_id
      AND legacy_matches.mother_account_id IS NOT NULL
  `);


  await pool.query(`ALTER TABLE balance_requests ADD COLUMN IF NOT EXISTS bank TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE balance_requests ADD COLUMN IF NOT EXISTS reference TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE balance_requests ADD COLUMN IF NOT EXISTS account_holder TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE balance_requests ADD COLUMN IF NOT EXISTS proof TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE balance_requests ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'pendiente'`);
  await pool.query(`ALTER TABLE balance_requests ADD COLUMN IF NOT EXISTS admin_response TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE balance_requests ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT NOW()`);
  await pool.query(`ALTER TABLE balance_requests ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMP`);
  await pool.query(`ALTER TABLE balance_requests ADD COLUMN IF NOT EXISTS owner_admin_id INTEGER`);

  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS email TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS issue_type TEXT DEFAULT 'otro'`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS description TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'pendiente'`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS admin_response TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT NOW()`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMP`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS order_id INTEGER`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS reported_account_id INTEGER`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS replacement_account_id INTEGER`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS replacement_reason TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS previous_account_action TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS refund_amount NUMERIC DEFAULT 0`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS resolution_type TEXT DEFAULT ''`);

  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS reported_platform TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS owner_admin_id INTEGER`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS direct_customer_report BOOLEAN DEFAULT FALSE`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS direct_customer_name TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS direct_customer_phone TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS direct_customer_email TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS provider_name_snapshot TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS provider_reported_at TIMESTAMP`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS provider_responded_at TIMESTAMP`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS provider_response TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS provider_outcome TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS provider_outcome_note TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS provider_refund_amount NUMERIC DEFAULT 0`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS provider_replacement_details TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS provider_response_updated_at TIMESTAMP`);
  await pool.query(`UPDATE account_reports ar SET owner_admin_id = o.owner_admin_id FROM orders o WHERE ar.direct_customer_report = TRUE AND ar.order_id = o.id AND o.admin_quick_sale = TRUE AND ar.owner_admin_id IS DISTINCT FROM o.owner_admin_id`);
  await pool.query(`UPDATE account_reports ar SET provider_name_snapshot = COALESCE(NULLIF(ma.provider_name,''),'') FROM platform_accounts pa LEFT JOIN mother_accounts ma ON ma.id=pa.mother_account_id WHERE ar.reported_account_id=pa.id AND COALESCE(ar.provider_name_snapshot,'')=''`);
  // Completa el historial de reemplazos una vez que replacement_account_id ya existe.
  await pool.query(`
    INSERT INTO order_platform_accounts(order_id, platform_account_id, user_id, relation_type)
    SELECT ar.order_id, ar.replacement_account_id, ar.user_id, 'replacement'
    FROM account_reports ar
    JOIN platform_accounts pa ON pa.id = ar.replacement_account_id
    WHERE ar.order_id IS NOT NULL AND ar.replacement_account_id IS NOT NULL AND ar.replacement_account_id > 0
    ON CONFLICT (order_id, platform_account_id) DO NOTHING
  `);
  await pool.query(`UPDATE account_reports SET provider_reported_at = reviewed_at WHERE provider_reported_at IS NULL AND status='proveedor_reportado' AND reviewed_at IS NOT NULL`);

  // Ganancias del distribuidor: cuenta separada del saldo comprado.
  // Cada movimiento conserva su origen para evitar créditos/retiros duplicados.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS distributor_earnings_ledger (
      id SERIAL PRIMARY KEY,
      distributor_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      seller_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
      report_id INTEGER REFERENCES account_reports(id) ON DELETE SET NULL,
      movement_type TEXT NOT NULL,
      amount NUMERIC NOT NULL DEFAULT 0,
      sale_amount NUMERIC DEFAULT 0,
      distributor_cost NUMERIC DEFAULT 0,
      refund_amount NUMERIC DEFAULT 0,
      reference_key TEXT UNIQUE,
      note TEXT DEFAULT '',
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);
  await pool.query(`ALTER TABLE distributor_earnings_ledger ADD COLUMN IF NOT EXISTS seller_id INTEGER`);
  await pool.query(`ALTER TABLE distributor_earnings_ledger ADD COLUMN IF NOT EXISTS order_id INTEGER`);
  await pool.query(`ALTER TABLE distributor_earnings_ledger ADD COLUMN IF NOT EXISTS report_id INTEGER`);
  await pool.query(`ALTER TABLE distributor_earnings_ledger ADD COLUMN IF NOT EXISTS movement_type TEXT DEFAULT 'ajuste'`);
  await pool.query(`ALTER TABLE distributor_earnings_ledger ADD COLUMN IF NOT EXISTS amount NUMERIC DEFAULT 0`);
  await pool.query(`ALTER TABLE distributor_earnings_ledger ADD COLUMN IF NOT EXISTS sale_amount NUMERIC DEFAULT 0`);
  await pool.query(`ALTER TABLE distributor_earnings_ledger ADD COLUMN IF NOT EXISTS distributor_cost NUMERIC DEFAULT 0`);
  await pool.query(`ALTER TABLE distributor_earnings_ledger ADD COLUMN IF NOT EXISTS refund_amount NUMERIC DEFAULT 0`);
  await pool.query(`ALTER TABLE distributor_earnings_ledger ADD COLUMN IF NOT EXISTS reference_key TEXT`);
  await pool.query(`ALTER TABLE distributor_earnings_ledger ADD COLUMN IF NOT EXISTS note TEXT DEFAULT ''`);
  await pool.query(`ALTER TABLE distributor_earnings_ledger ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT NOW()`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS distributor_earnings_reference_key_uq ON distributor_earnings_ledger(reference_key)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS distributor_earnings_distributor_date_idx ON distributor_earnings_ledger(distributor_id, created_at DESC, id DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS distributor_earnings_order_idx ON distributor_earnings_ledger(order_id)`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS distributor_earnings_state (
      distributor_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      initialized_at TIMESTAMP,
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `);
  await pool.query(`ALTER TABLE distributor_earnings_state ADD COLUMN IF NOT EXISTS initialized_at TIMESTAMP`);
  await pool.query(`ALTER TABLE distributor_earnings_state ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW()`);

  await pool.query(`ALTER TABLE account_reports ADD COLUMN IF NOT EXISTS owner_admin_id INTEGER`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_panels (
      id SERIAL PRIMARY KEY,
      business_name TEXT DEFAULT '',
      admin_name TEXT DEFAULT '',
      email TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      phone TEXT DEFAULT '',
      bank_name TEXT DEFAULT '',
      bank_holder TEXT DEFAULT '',
      bank_clabe TEXT DEFAULT '',
      payment_concept TEXT DEFAULT '',
      notification_email TEXT DEFAULT '',
      status TEXT DEFAULT 'activo',
      plan_type TEXT DEFAULT 'renta',
      expires_at DATE,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await pool.query(`ALTER TABLE admin_panels ADD COLUMN IF NOT EXISTS slug TEXT`);
  await pool.query(`ALTER TABLE admin_panels ADD COLUMN IF NOT EXISTS owner_user_id INTEGER`);

  // Datos bancarios editables por cada administrador; 0 representa al admin principal.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS bank_transfer_settings (
      owner_admin_id INTEGER PRIMARY KEY DEFAULT 0,
      bank_name TEXT NOT NULL DEFAULT '',
      bank_holder TEXT NOT NULL DEFAULT '',
      bank_clabe TEXT NOT NULL DEFAULT '',
      payment_concept TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `);
  await pool.query(`
    INSERT INTO bank_transfer_settings (owner_admin_id, bank_name, bank_holder, bank_clabe, payment_concept)
    SELECT 0, 'Mercado Pago W', 'Pedro Garcia Diaz', '722969020555596471', 'ropa o comida'
    WHERE NOT EXISTS (SELECT 1 FROM bank_transfer_settings WHERE owner_admin_id = 0)
  `);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_panels_slug_unique ON admin_panels (lower(slug)) WHERE slug IS NOT NULL AND slug <> ''`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS panel_invites (
      id SERIAL PRIMARY KEY, token TEXT UNIQUE NOT NULL, plan_type TEXT DEFAULT 'renta',
      expires_at DATE, invite_expires_at TIMESTAMP DEFAULT (NOW() + INTERVAL '7 days'),
      status TEXT DEFAULT 'activo', created_at TIMESTAMP DEFAULT NOW(), used_at TIMESTAMP
    )
  `);
  await pool.query(`UPDATE admin_panels ap SET owner_user_id = u.id FROM users u WHERE ap.owner_user_id IS NULL AND lower(u.email) = lower(ap.email) AND ($1 = '' OR lower(u.email) <> $1)`, [MAIN_ADMIN_EMAIL]);
  // Si una versión anterior asoció por error al administrador principal con un panel,
  // deshacemos únicamente esa asociación; no eliminamos el panel ni al usuario.
  if (MAIN_ADMIN_EMAIL) {
    await pool.query(`UPDATE admin_panels SET owner_user_id = NULL WHERE owner_user_id IN (SELECT id FROM users WHERE lower(email)=lower($1))`, [MAIN_ADMIN_EMAIL]);
  }


  await pool.query(`UPDATE users SET role = 'user' WHERE role IS NULL`);
  await pool.query(`UPDATE users SET balance = 0 WHERE balance IS NULL`);
  await pool.query(`UPDATE users SET is_subadmin = FALSE WHERE is_subadmin IS NULL`);
  await pool.query(`UPDATE users SET is_enabled = TRUE WHERE is_enabled IS NULL`);

  // Los paneles creados/rentados son "Panel propietario", no "Admin distribuidor".
  // Por eso, si existe un usuario cuyo correo está en admin_panels, se limpia is_subadmin.
  await pool.query(`
    UPDATE users u
    SET is_subadmin = FALSE
    FROM admin_panels ap
    WHERE ap.owner_user_id = u.id
  `);

  await pool.query(`UPDATE products SET cost_price = 0 WHERE cost_price IS NULL`);
  await pool.query(`UPDATE products SET active = 1 WHERE active IS NULL`);
  await pool.query(`UPDATE products SET category = 'Otros' WHERE category IS NULL`);
  await pool.query(`UPDATE products SET required_fields = '[]' WHERE required_fields IS NULL`);
  await pool.query(`UPDATE products SET charge_mode = 'on_purchase' WHERE charge_mode IS NULL`);
  await pool.query(`UPDATE products SET stock_enabled = 0 WHERE stock_enabled IS NULL`);
  await pool.query(`UPDATE products SET stock = 0 WHERE stock IS NULL`);
  await pool.query(`UPDATE products SET product_type = 'streaming_auto' WHERE product_type IS NULL OR product_type = ''`);
  await pool.query(`UPDATE products SET product_type = 'manual' WHERE lower(trim(product_type)) LIKE '%manual%'`);
  await pool.query(`UPDATE products SET product_type = 'combo_auto' WHERE lower(trim(product_type)) LIKE '%combo%'`);
  await pool.query(`UPDATE products SET product_type = 'streaming_auto' WHERE lower(trim(product_type)) LIKE '%auto%' AND lower(trim(product_type)) <> 'combo_auto'`);
  await pool.query(`UPDATE products SET combo_items = '[]' WHERE combo_items IS NULL OR combo_items = ''`);
  await pool.query(`UPDATE products SET combo_discount = 0 WHERE combo_discount IS NULL`);
  await pool.query(`UPDATE orders SET order_data = '{}' WHERE order_data IS NULL`);
  await pool.query(`UPDATE orders SET status = 'accion_en_espera' WHERE status IS NULL`);
  await pool.query(`UPDATE orders SET admin_response = '' WHERE admin_response IS NULL`);
  await pool.query(`UPDATE orders SET charged = 0 WHERE charged IS NULL`);
  await pool.query(`UPDATE orders SET refunded = 0 WHERE refunded IS NULL`);

  await pool.query(`UPDATE orders SET delivered_account_data = '' WHERE delivered_account_data IS NULL`);
  await pool.query(`UPDATE orders SET product_name_snapshot = '' WHERE product_name_snapshot IS NULL`);
  await pool.query(`UPDATE orders SET product_category_snapshot = '' WHERE product_category_snapshot IS NULL`);
  await pool.query(`UPDATE orders SET product_cost_snapshot = 0 WHERE product_cost_snapshot IS NULL`);
  await pool.query(`UPDATE platform_accounts SET access_url = '' WHERE access_url IS NULL`);
  await pool.query(`UPDATE platform_accounts SET status = 'available' WHERE status IS NULL OR status = ''`);

  await pool.query(`UPDATE balance_requests SET bank = '' WHERE bank IS NULL`);
  await pool.query(`UPDATE balance_requests SET reference = '' WHERE reference IS NULL`);
  await pool.query(`UPDATE balance_requests SET account_holder = '' WHERE account_holder IS NULL`);
  await pool.query(`UPDATE balance_requests SET proof = '' WHERE proof IS NULL`);
  await pool.query(`UPDATE balance_requests SET status = 'pendiente' WHERE status IS NULL`);
  await pool.query(`UPDATE balance_requests SET admin_response = '' WHERE admin_response IS NULL`);

  await pool.query(`UPDATE account_reports SET email = '' WHERE email IS NULL`);
  await pool.query(`UPDATE account_reports SET issue_type = 'otro' WHERE issue_type IS NULL`);
  await pool.query(`UPDATE account_reports SET description = '' WHERE description IS NULL`);
  await pool.query(`UPDATE account_reports SET status = 'pendiente' WHERE status IS NULL`);
  await pool.query(`UPDATE account_reports SET admin_response = '' WHERE admin_response IS NULL`);
  await pool.query(`UPDATE account_reports SET refund_amount = 0 WHERE refund_amount IS NULL`);
  await pool.query(`UPDATE account_reports SET resolution_type = '' WHERE resolution_type IS NULL`);
}

function getDateOnlyParts(value) {
  if (!value) return null;

  if (typeof value === "string") {
    const clean = value.trim();
    const match = clean.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|T00:00:00(?:\.000)?Z?$)/);
    if (match) {
      return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
    }
  }

  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    // Los DATE/TIMESTAMP a medianoche que vienen de PostgreSQL representan una
    // fecha de servicio, no un instante que deba desplazarse por zona horaria.
    if (
      value.getUTCHours() === 0 &&
      value.getUTCMinutes() === 0 &&
      value.getUTCSeconds() === 0 &&
      value.getUTCMilliseconds() === 0
    ) {
      return {
        year: value.getUTCFullYear(),
        month: value.getUTCMonth() + 1,
        day: value.getUTCDate()
      };
    }
  }

  return null;
}

function dateOnlyToSafeDate(value) {
  const parts = getDateOnlyParts(value);
  if (!parts) return null;
  // Mediodía UTC evita que America/Mexico_City retroceda al día anterior.
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day, 12, 0, 0));
}

function normalizeServiceDate(value, fallbackValue = null) {
  const safeDateOnly = dateOnlyToSafeDate(value);
  if (safeDateOnly) return safeDateOnly;

  const parsed = value ? new Date(value) : null;
  if (parsed && !Number.isNaN(parsed.getTime())) return parsed;

  const safeFallbackDateOnly = dateOnlyToSafeDate(fallbackValue);
  if (safeFallbackDateOnly) return safeFallbackDateOnly;

  const fallback = fallbackValue ? new Date(fallbackValue) : null;
  if (fallback && !Number.isNaN(fallback.getTime())) return fallback;
  return new Date();
}

function formatFechaMX(fecha) {
  const parts = getDateOnlyParts(fecha);
  if (parts) {
    return `${String(parts.day).padStart(2, "0")}/${String(parts.month).padStart(2, "0")}/${String(parts.year).slice(-2)}`;
  }

  const parsed = fecha instanceof Date ? fecha : new Date(fecha);
  if (Number.isNaN(parsed.getTime())) return "";

  return parsed.toLocaleDateString("es-MX", {
    timeZone: "America/Mexico_City",
    day: "2-digit",
    month: "2-digit",
    year: "2-digit"
  });
}

// Recupera la fecha que realmente se informó al cliente en la primera entrega.
// En combos, limita la búsqueda al bloque de la cuenta cuyo correo coincide.
function parseOriginalDeliveryDateFromMessage(message, accountEmail = "") {
  const raw = String(message || "");
  if (!raw.trim()) return null;

  const normalizedEmail = String(accountEmail || "").trim().toLowerCase();
  const lowerRaw = raw.toLowerCase();
  const emailIndex = normalizedEmail ? lowerRaw.indexOf(normalizedEmail) : -1;

  let section = raw;
  if (emailIndex >= 0) {
    const separator = "━━━━━━━━";
    const start = raw.lastIndexOf(separator, emailIndex);
    const end = raw.indexOf(separator, emailIndex);
    section = raw.slice(start >= 0 ? start : 0, end >= 0 ? end : raw.length);
  }

  const datePattern = /fecha(?:\s+original\s+de\s+compra|\s+de\s+entrega)\s*:\s*(\d{1,2})\/(\d{1,2})\/(\d{2,4})/ig;
  const matches = [...section.matchAll(datePattern)];
  if (!matches.length) return null;

  const selected = matches.find(match => /fecha\s+original\s+de\s+compra/i.test(match[0])) || matches[0];
  const day = Number(selected[1]);
  const month = Number(selected[2]);
  let year = Number(selected[3]);
  if (year < 100) year += 2000;
  const date = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function getProductWarrantyDays(productName = '') {
  // Solo reconoce un número seguido de M como duración en meses: Prime perfil 6M = 168 días.
  const match = String(productName || '').match(/(?:^|[^A-Z0-9])(\d{1,2})\s*M(?=$|[^A-Z0-9])/i);
  const months = match ? Number(match[1]) : 1;
  return Math.max(1, Math.min(120, months)) * 28;
}

function addServiceDaysToDate(value, days = 28) {
  if (!value) return null;
  const date = normalizeServiceDate(value);
  if (!date || Number.isNaN(date.getTime())) return null;
  date.setUTCDate(date.getUTCDate() + Number(days || 0));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

function isPdfOrCourseProduct(productName = "", productCategory = "", productType = "", assignedAccount = null) {
  const combined = `${String(productName || "")} ${String(productCategory || "")} ${String(productType || "")}`.toLowerCase();
  const hasPdfOrCourseWord = /(pdf|curso|ebook|manual|guia|guía)/i.test(combined);
  const accountUrl = String(assignedAccount?.access_url || "").toLowerCase();
  const hasPdfUrl = accountUrl.includes('.pdf');
  return hasPdfOrCourseWord || hasPdfUrl;
}

async function addTraceEvent(client, {
    accountId,
    eventType,
    userId = null,
    orderId = null,
    reportId = null,
    description = "",
    metadata = {}
}) {

    await client.query(
        `INSERT INTO account_traceability
        (
            platform_account_id,
            event_type,
            user_id,
            order_id,
            report_id,
            description,
            metadata
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [
            accountId,
            eventType,
            userId,
            orderId,
            reportId,
            description,
            JSON.stringify(metadata)
        ]
    );

}




// AÑADIMOS EL PARÁMETRO "originalDate = null"
function buildDeliveredAccountData(assignedAccount, productName = "", productCategory = "", originalDate = null, productType = "") {
  // Si nos mandan una fecha vieja (reemplazo), usamos esa. Si no (venta nueva), usamos la de hoy.
  const fechaEntrega = originalDate ? normalizeServiceDate(originalDate) : new Date();

  const fechaVencimiento = new Date(fechaEntrega);
  fechaVencimiento.setUTCDate(fechaVencimiento.getUTCDate() + getProductWarrantyDays(productName));

  const isDigitalClean = isPdfOrCourseProduct(productName, productCategory, productType, assignedAccount);

  if (isDigitalClean) {
    const cleanLines = [
      "📄 Entrega Digital Inmediata",
      "",
      `📌 Producto: ${String(productName || assignedAccount.platform || productCategory || "").toUpperCase()}`,
      `📅 Fecha de entrega: ${formatFechaMX(fechaEntrega)}`
    ];

    if (assignedAccount.access_url) {
      cleanLines.push(`🔗 Enlace de acceso/descarga: ${assignedAccount.access_url}`);
    }

    return cleanLines.join("\n");
  }

  const lines = [
    "🎬 Cuenta de Streaming Entregada",
    "",
    `📌 Plataforma: ${String(assignedAccount.platform || productCategory || productName || "").toUpperCase()}`,
    `📧 Correo: ${assignedAccount.account_email || ""}`,
    `🔐 Contraseña: ${assignedAccount.account_password || ""}`,
    `👤 Perfil: ${assignedAccount.profile_name || "No aplica"}`,
    `🔢 PIN de acceso: ${assignedAccount.profile_pin || "No aplica"}`,
    `📅 Fecha de entrega: ${formatFechaMX(fechaEntrega)}`,
    `📅 Fecha de vencimiento: ${formatFechaMX(fechaVencimiento)}`
  ];

  if (assignedAccount.access_url) {
    lines.push(`🔗 URL para código/soporte: ${assignedAccount.access_url}`);
  }

  lines.push(
    "",
    "📌 Normas de uso:",
    "✅ No editar datos de acceso",
    "✅ No cambiar el nombre ni el código del perfil",
    "✅ Uso exclusivo en un solo equipo",
    "✅ No compartir el acceso con otros",
    "",
    "Evita incumplir estas reglas para mantener el servicio activo sin inconvenientes."
  );

  return lines.join("\n");
}
async function findReportedPurchase(client, userId, accountEmail) {
  const normalizedEmail = String(accountEmail || '').trim();
  const result = await client.query(
    `${ORDER_ACCOUNT_LINKS_CTE}
     SELECT
       o.id AS order_id,
       o.user_id,
       o.amount,
       o.created_at AS order_created_at,
       o.refunded,
       o.assigned_platform_account_id,
       p.id AS product_id,
       p.name AS product_name,
       p.category AS product_category,
       p.product_type,
       pa.id AS account_id,
       pa.platform,
       pa.product_name AS account_product_name,
       pa.account_email,
       pa.status AS account_status,
       pa.owner_admin_id
     FROM resolved_order_accounts roa
     JOIN orders o ON o.id = roa.order_id
     JOIN platform_accounts pa ON pa.id = roa.platform_account_id
     JOIN products p ON p.id = o.product_id
     WHERE o.user_id = $1
       AND COALESCE(roa.relation_type,'purchase') <> 'returned_inventory'
       AND lower(trim(COALESCE(pa.account_email,''))) = lower($2)
       AND o.status = 'exito'
       AND lower(COALESCE(pa.status,'')) NOT IN ('failed','discarded','recovery_pending')
       AND NOT EXISTS (
         SELECT 1 FROM account_reports replaced_report
         WHERE replaced_report.user_id = $1
           AND replaced_report.order_id = o.id
           AND replaced_report.reported_account_id = pa.id
           AND NULLIF(replaced_report.replacement_account_id, 0) IS NOT NULL
       )
     ORDER BY
       CASE WHEN pa.id = o.assigned_platform_account_id THEN 0 ELSE 1 END,
       roa.linked_at DESC,
       o.id DESC,
       pa.id DESC
     LIMIT 1`,
    [userId, normalizedEmail]
  );
  return result.rows[0] || null;
}



async function getComboItems(client, comboItemsValue) {
  const ids = safeJsonArray(comboItemsValue)
    .map(v => Number(v))
    .filter(v => Number.isInteger(v) && v > 0);

  if (!ids.length) return [];

  const result = await client.query(
    `SELECT p.id, p.name, p.description, p.price, p.cost_price, p.category, p.required_fields, p.charge_mode, p.active, p.stock_enabled,
            ${effectiveStockExpression("p")} AS stock,
            ${reusableStockFlagExpression("p")} AS reusable_stock,
            p.product_type, p.combo_items, p.combo_discount, p.owner_admin_id, p.renewable, p.renewal_days
     FROM products p
     WHERE p.id = ANY($1::int[]) AND p.active = 1`,
    [ids]
  );

  const byId = new Map(result.rows.map(row => [Number(row.id), row]));
  return ids.map(id => byId.get(id)).filter(Boolean);
}

async function calculateComboPrice(client, user, comboProduct) {
  const items = await getComboItems(client, comboProduct.combo_items);
  const discount = Math.max(0, Number(comboProduct.combo_discount || 0));
  let total = 0;

  for (const item of items) {
    total += await getEffectiveProductPrice(client, user, item);
  }

  return Math.max(0, Number((total - (discount * items.length)).toFixed(2)));
}


async function getDistributorCostSnapshot(client, buyerUser, product) {
  const distributorId = Number(buyerUser?.owner_user_id || 0);
  if (!distributorId) return null;

  const distributor = await getFullUser(distributorId, client);
  if (!distributor || distributor.is_subadmin !== true) return null;

  const rawCost = normalizeProductType(product?.product_type) === 'combo_auto'
    ? await calculateComboPrice(client, distributor, product)
    : await getEffectiveProductPrice(client, distributor, product);

  const numericCost = Number(rawCost);
  return Number.isFinite(numericCost) ? Math.max(0, Number(numericCost.toFixed(2))) : null;
}

function roundMoney(value) {
  const number = Number(value || 0);
  return Number.isFinite(number) ? Math.round((number + Number.EPSILON) * 100) / 100 : 0;
}

async function getDistributorEarningOrderBase(client, orderId) {
  const result = await client.query(
    `SELECT
       o.id, o.user_id, o.product_id, o.amount, o.status, o.refunded, o.created_at,
       o.distributor_cost_snapshot, o.product_name_snapshot, o.product_category_snapshot, o.owner_admin_id,
       seller.owner_user_id AS distributor_id, seller.name AS seller_name, seller.email AS seller_email,
       COALESCE(distributor.is_subadmin, false) AS distributor_is_subadmin,
       p.name, p.category, p.price, p.cost_price, p.product_type, p.combo_items, p.combo_discount, p.owner_admin_id AS product_owner_admin_id
     FROM orders o
     JOIN users seller ON seller.id = o.user_id
     LEFT JOIN users distributor ON distributor.id = seller.owner_user_id
     JOIN products p ON p.id = o.product_id
     WHERE o.id = $1
     LIMIT 1`,
    [orderId]
  );

  const row = result.rows[0];
  if (!row || !Number(row.distributor_id || 0) || row.distributor_is_subadmin !== true) return null;
  return row;
}

async function resolveDistributorOrderCost(client, row) {
  let distributorCost = row?.distributor_cost_snapshot === null || row?.distributor_cost_snapshot === undefined
    ? null
    : Number(row.distributor_cost_snapshot);
  let source = 'snapshot';

  if (!Number.isFinite(distributorCost)) {
    const distributor = await getFullUser(Number(row.distributor_id || 0), client);
    if (!distributor) return { cost: 0, source: 'sin_distribuidor' };
    const rawCost = normalizeProductType(row.product_type) === 'combo_auto'
      ? await calculateComboPrice(client, distributor, row)
      : await getEffectiveProductPrice(client, distributor, row);
    distributorCost = Number(rawCost);
    source = 'precio_actual';
  }

  return {
    cost: Math.max(0, roundMoney(distributorCost)),
    source
  };
}

async function ensureDistributorSaleEarningForOrder(client, orderId) {
  const row = await getDistributorEarningOrderBase(client, orderId);
  if (!row || String(row.status || '').toLowerCase() !== 'exito') return null;

  const { cost, source } = await resolveDistributorOrderCost(client, row);
  const saleAmount = Math.max(0, roundMoney(row.amount));
  const profit = roundMoney(saleAmount - cost);
  const referenceKey = `sale:${Number(row.id)}`;
  const productName = String(row.product_name_snapshot || row.name || 'Producto').trim();

  const inserted = await client.query(
    `INSERT INTO distributor_earnings_ledger
       (distributor_id, seller_id, order_id, movement_type, amount, sale_amount, distributor_cost, refund_amount, reference_key, note, created_at)
     VALUES ($1, $2, $3, 'venta', $4, $5, $6, 0, $7, $8, COALESCE($9, NOW()))
     ON CONFLICT (reference_key) DO NOTHING
     RETURNING *`,
    [
      Number(row.distributor_id),
      Number(row.user_id),
      Number(row.id),
      profit,
      saleAmount,
      cost,
      referenceKey,
      `Ganancia pedido #${Number(row.id)} · ${productName} · costo ${source}`,
      row.created_at || null
    ]
  );

  if (inserted.rows[0]) return inserted.rows[0];

  const existing = await client.query(
    `SELECT * FROM distributor_earnings_ledger WHERE reference_key = $1 LIMIT 1`,
    [referenceKey]
  );
  return existing.rows[0] || null;
}

async function recordDistributorRefundEarningAdjustment(client, {
  orderId,
  refundAmount,
  reportId = null,
  referenceKey = '',
  note = ''
}) {
  const saleMovement = await ensureDistributorSaleEarningForOrder(client, orderId);
  if (!saleMovement) return null;

  const saleAmount = Math.max(0, roundMoney(saleMovement.sale_amount));
  if (saleAmount <= 0) return null;

  const refund = Math.max(0, roundMoney(refundAmount));
  if (refund <= 0) return null;

  const ratio = Math.max(0, Math.min(1, refund / saleAmount));
  const originalProfit = roundMoney(saleMovement.amount);
  const adjustmentAmount = roundMoney(-(originalProfit * ratio));
  const effectiveReference = String(referenceKey || (reportId ? `refund-report:${Number(reportId)}` : `refund-order:${Number(orderId)}`));

  // Serializa reembolsos y transferencias del mismo distribuidor. Si ya transfirió
  // las ganancias, el ajuste puede dejar la cuenta de ganancias en negativo sin tocar
  // el saldo que compró con su propio dinero.
  await client.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [Number(saleMovement.distributor_id)]);

  const inserted = await client.query(
    `INSERT INTO distributor_earnings_ledger
       (distributor_id, seller_id, order_id, report_id, movement_type, amount, sale_amount, distributor_cost, refund_amount, reference_key, note, created_at)
     VALUES ($1, $2, $3, $4, 'ajuste_reembolso', $5, $6, $7, $8, $9, $10, NOW())
     ON CONFLICT (reference_key) DO NOTHING
     RETURNING *`,
    [
      Number(saleMovement.distributor_id),
      Number(saleMovement.seller_id || 0) || null,
      Number(orderId),
      reportId ? Number(reportId) : null,
      adjustmentAmount,
      saleAmount,
      roundMoney(saleMovement.distributor_cost),
      refund,
      effectiveReference,
      note || `Ajuste proporcional por reembolso de $${refund.toFixed(2)} en pedido #${Number(orderId)}`
    ]
  );

  if (inserted.rows[0]) {
    return {
      ...inserted.rows[0],
      adjustment_amount: adjustmentAmount,
      original_profit: originalProfit,
      refund_ratio: Number((ratio * 100).toFixed(2))
    };
  }

  const existing = await client.query(
    `SELECT * FROM distributor_earnings_ledger WHERE reference_key = $1 LIMIT 1`,
    [effectiveReference]
  );
  const row = existing.rows[0];
  return row ? {
    ...row,
    adjustment_amount: roundMoney(row.amount),
    original_profit: originalProfit,
    refund_ratio: Number((ratio * 100).toFixed(2))
  } : null;
}

async function ensureDistributorEarningsInitialized(client, distributorId) {
  const id = Number(distributorId || 0);
  if (!id) return;

  const state = await client.query(
    `SELECT distributor_id, initialized_at FROM distributor_earnings_state WHERE distributor_id = $1 LIMIT 1`,
    [id]
  );
  if (state.rows[0]?.initialized_at) return;

  const distributor = await getFullUser(id, client);
  if (!distributor || distributor.is_subadmin !== true) return;

  // La mayoría de pedidos modernos ya tiene distributor_cost_snapshot; esos se
  // migran de forma masiva para que el primer acceso no sea lento aun con miles de ventas.
  await client.query(
    `INSERT INTO distributor_earnings_ledger
       (distributor_id, seller_id, order_id, movement_type, amount, sale_amount, distributor_cost, refund_amount, reference_key, note, created_at)
     SELECT
       $1, o.user_id, o.id, 'venta',
       ROUND((COALESCE(o.amount, 0) - COALESCE(o.distributor_cost_snapshot, 0))::numeric, 2),
       ROUND(COALESCE(o.amount, 0)::numeric, 2),
       ROUND(COALESCE(o.distributor_cost_snapshot, 0)::numeric, 2),
       0,
       'sale:' || o.id::text,
       'Ganancia histórica pedido #' || o.id::text || ' · costo snapshot',
       o.created_at
     FROM orders o
     JOIN users seller ON seller.id = o.user_id
     WHERE seller.owner_user_id = $1
       AND o.status = 'exito'
       AND o.distributor_cost_snapshot IS NOT NULL
     ON CONFLICT (reference_key) DO NOTHING`,
    [id]
  );

  const legacyOrders = await client.query(
    `SELECT o.id
     FROM orders o
     JOIN users seller ON seller.id = o.user_id
     WHERE seller.owner_user_id = $1
       AND o.status = 'exito'
       AND o.distributor_cost_snapshot IS NULL
     ORDER BY o.id ASC`,
    [id]
  );

  for (const order of legacyOrders.rows) {
    await ensureDistributorSaleEarningForOrder(client, order.id);
  }

  const refundedReports = await client.query(
    `SELECT ar.id, ar.order_id, ar.refund_amount
     FROM account_reports ar
     JOIN orders o ON o.id = ar.order_id
     JOIN users seller ON seller.id = o.user_id
     WHERE seller.owner_user_id = $1
       AND COALESCE(ar.refund_amount, 0) > 0
       AND lower(COALESCE(ar.resolution_type, '')) = 'reembolso'
     ORDER BY ar.id ASC`,
    [id]
  );

  for (const report of refundedReports.rows) {
    await recordDistributorRefundEarningAdjustment(client, {
      orderId: report.order_id,
      reportId: report.id,
      refundAmount: report.refund_amount,
      referenceKey: `refund-report:${Number(report.id)}`,
      note: `Ajuste histórico por reembolso del reporte #${Number(report.id)}`
    });
  }

  const refundedWithoutReport = await client.query(
    `SELECT o.id, o.amount
     FROM orders o
     JOIN users seller ON seller.id = o.user_id
     WHERE seller.owner_user_id = $1
       AND COALESCE(o.refunded, 0) = 1
       AND NOT EXISTS (
         SELECT 1 FROM account_reports ar
         WHERE ar.order_id = o.id
           AND COALESCE(ar.refund_amount, 0) > 0
           AND lower(COALESCE(ar.resolution_type, '')) = 'reembolso'
       )
     ORDER BY o.id ASC`,
    [id]
  );

  for (const order of refundedWithoutReport.rows) {
    await recordDistributorRefundEarningAdjustment(client, {
      orderId: order.id,
      refundAmount: order.amount,
      referenceKey: `refund-order:${Number(order.id)}`,
      note: `Ajuste histórico por reembolso completo del pedido #${Number(order.id)}`
    });
  }

  await client.query(
    `INSERT INTO distributor_earnings_state (distributor_id, initialized_at, updated_at)
     VALUES ($1, NOW(), NOW())
     ON CONFLICT (distributor_id) DO UPDATE
     SET initialized_at = COALESCE(distributor_earnings_state.initialized_at, EXCLUDED.initialized_at),
         updated_at = NOW()`,
    [id]
  );
}

async function getDistributorEarningsWallet(client, distributorId, movementLimit = 60) {
  const id = Number(distributorId || 0);
  await ensureDistributorEarningsInitialized(client, id);

  const [summaryResult, userResult, movementsResult] = await Promise.all([
    client.query(
      `SELECT
         COALESCE(SUM(amount), 0) AS available,
         COALESCE(SUM(CASE WHEN movement_type = 'venta' THEN amount ELSE 0 END), 0) AS earned_from_sales,
         COALESCE(SUM(CASE WHEN movement_type = 'ajuste_reembolso' THEN amount ELSE 0 END), 0) AS refund_adjustments,
         COALESCE(SUM(CASE WHEN movement_type = 'transferencia_saldo' THEN -amount ELSE 0 END), 0) AS transferred_to_balance
       FROM distributor_earnings_ledger
       WHERE distributor_id = $1`,
      [id]
    ),
    client.query(`SELECT balance FROM users WHERE id = $1 LIMIT 1`, [id]),
    client.query(
      `SELECT
         l.id, l.movement_type, l.amount, l.sale_amount, l.distributor_cost, l.refund_amount,
         l.order_id, l.report_id, l.note, l.created_at,
         seller.name AS seller_name, seller.email AS seller_email,
         COALESCE(NULLIF(o.product_name_snapshot, ''), p.name, 'Producto') AS product_name,
         to_char(((l.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City'), 'DD/MM/YYYY HH24:MI:SS') AS created_at_mx
       FROM distributor_earnings_ledger l
       LEFT JOIN users seller ON seller.id = l.seller_id
       LEFT JOIN orders o ON o.id = l.order_id
       LEFT JOIN products p ON p.id = o.product_id
       WHERE l.distributor_id = $1
       ORDER BY l.created_at DESC, l.id DESC
       LIMIT $2`,
      [id, Math.max(1, Math.min(200, Number(movementLimit || 60)))]
    )
  ]);

  const summary = summaryResult.rows[0] || {};
  return {
    available: roundMoney(summary.available),
    earned_from_sales: roundMoney(summary.earned_from_sales),
    refund_adjustments: roundMoney(summary.refund_adjustments),
    transferred_to_balance: roundMoney(summary.transferred_to_balance),
    purchase_balance: roundMoney(userResult.rows[0]?.balance || 0),
    movements: movementsResult.rows.map(row => ({
      ...row,
      amount: roundMoney(row.amount),
      sale_amount: roundMoney(row.sale_amount),
      distributor_cost: roundMoney(row.distributor_cost),
      refund_amount: roundMoney(row.refund_amount)
    }))
  };
}

function buildComboDeliveredAccountData(accounts, productName = '') {
  const fechaEntrega = new Date();
  const fechaVencimiento = new Date(fechaEntrega);
  fechaVencimiento.setUTCDate(fechaVencimiento.getUTCDate() + getProductWarrantyDays(productName));

  const blocks = accounts.map(account => [
    `📌 Plataforma: ${String(account.platform || account.product_name || '').toUpperCase()}`,
    `📧 Correo: ${account.account_email || ''}`,
    `🔐 Contraseña: ${account.account_password || ''}`,
    `👤 Perfil: ${account.profile_name || 'No aplica'}`,
    `🔢 PIN de acceso: ${account.profile_pin || 'No aplica'}`,
    `📅 Fecha de entrega: ${formatFechaMX(fechaEntrega)}`,
    `📅 Fecha de vencimiento: ${formatFechaMX(fechaVencimiento)}`
  ].join("\n"));

  return [
    "🎬 Combo Streaming Entregado",
    "",
    blocks.join("\n\n━━━━━━━━━━━━━━\n\n")
  ].join("\n");
}

function getValidDeliveryDate(value, fallbackValue = null) {
  return normalizeServiceDate(value, fallbackValue);
}

function getValidExpirationDate(value, deliveryDate) {
  if (value) return normalizeServiceDate(value, deliveryDate);
  const calculated = new Date(deliveryDate);
  calculated.setUTCDate(calculated.getUTCDate() + 28);
  return calculated;
}

function buildCurrentAccountDeliveryBlock(account, fallbackDeliveryDate = null, productName = '') {
  const originalPurchaseDate = getValidDeliveryDate(
    account?.sale_purchase_date || account?.official_purchase_date,
    fallbackDeliveryDate || account?.delivered_at
  );
  const storedExpirationDate = account?.sale_expires_at || account?.expires_at;
  const expirationDate = storedExpirationDate
    ? getValidExpirationDate(storedExpirationDate, originalPurchaseDate)
    : normalizeServiceDate(addServiceDaysToDate(originalPurchaseDate, getProductWarrantyDays(productName || account?.product_name || account?.platform)));
  const lines = [
    `📌 Plataforma: ${String(account?.platform || account?.product_name || '').toUpperCase()}`,
    `🆔 Cuenta entregada: ${Number(account?.id || 0) || ''}`,
    `📧 Correo: ${account?.account_email || ''}`,
    `🔐 Contraseña: ${account?.account_password || ''}`,
    `👤 Perfil: ${account?.profile_name || 'No aplica'}`,
    `🔢 PIN de acceso: ${account?.profile_pin || 'No aplica'}`,
    `📅 Fecha original de compra: ${formatFechaMX(originalPurchaseDate)}`,
    `📅 Fecha de vencimiento: ${formatFechaMX(expirationDate)}`
  ];

  if (account?.access_url) lines.push(`🔗 URL para código/soporte: ${account.access_url}`);
  if (account?.extra_data) lines.push(`📝 Datos adicionales: ${account.extra_data}`);
  return lines.join("\n");
}

function buildCurrentOrderDeliveredAccountData(order, accounts) {
  const currentAccounts = (Array.isArray(accounts) ? accounts : []).filter(account => Number(account?.id || 0) > 0);
  if (!currentAccounts.length) return '';

  const isCombo = normalizeProductType(order?.product_type) === 'combo_auto' || currentAccounts.length > 1;
  if (isCombo) {
    return [
      '🎬 Combo Streaming Entregado',
      '',
      currentAccounts
        .map(account => buildCurrentAccountDeliveryBlock(account, order?.created_at, order?.product_name))
        .join("\n\n━━━━━━━━━━━━━━\n\n")
    ].join("\n");
  }

  const account = currentAccounts[0];
  return [
    '🎬 Cuenta de Streaming Entregada',
    '',
    buildCurrentAccountDeliveryBlock(account, order?.created_at, order?.product_name),
    '',
    '📌 Normas de uso:',
    '✅ No editar datos de acceso',
    '✅ No cambiar el nombre ni el código del perfil',
    '✅ Uso exclusivo en un solo equipo',
    '✅ No compartir el acceso con otros',
    '',
    'Evita incumplir estas reglas para mantener el servicio activo sin inconvenientes.'
  ].join("\n");
}

async function getCurrentOrderDeliveryState(client, orderId) {
  const orderResult = await client.query(
    `SELECT o.id, o.user_id, o.created_at, o.product_id,
            COALESCE(NULLIF(o.product_name_snapshot, ''), p.name, '') AS product_name,
            COALESCE(NULLIF(o.product_category_snapshot, ''), p.category, '') AS product_category,
            p.product_type
     FROM orders o
     LEFT JOIN products p ON p.id = o.product_id
     WHERE o.id = $1
     LIMIT 1`,
    [orderId]
  );
  const order = orderResult.rows[0] || null;
  if (!order) return { order: null, accounts: [], deliveredAccountData: '' };

  const accountsResult = await client.query(
    `SELECT pa.id, pa.platform, pa.product_name, pa.account_email, pa.account_password,
            pa.profile_name, pa.profile_pin, pa.access_url, pa.extra_data, pa.status,
            pa.assigned_order_id, pa.assigned_user_id, pa.delivered_at, pa.expires_at,
            pa.official_purchase_date, pa.mother_account_id,
            opa.purchase_date AS sale_purchase_date, opa.expires_at AS sale_expires_at
     FROM order_platform_accounts opa
     JOIN platform_accounts pa ON pa.id = opa.platform_account_id
     WHERE opa.order_id = $1
       AND opa.user_id = $2
       AND COALESCE(opa.relation_type,'purchase') <> 'returned_inventory'
       AND lower(COALESCE(pa.status,'')) NOT IN ('failed','discarded','recovery_pending')
     ORDER BY CASE WHEN pa.id = (SELECT assigned_platform_account_id FROM orders WHERE id=$1) THEN 0 ELSE 1 END,
              opa.id ASC`,
    [orderId, order.user_id]
  );

  return {
    order,
    accounts: accountsResult.rows,
    deliveredAccountData: buildCurrentOrderDeliveredAccountData(order, accountsResult.rows)
  };
}

async function findAvailableAccountForProduct(client, product, userId) {
  const productName = String(product.name || '').trim();
  const productCategory = String(product.category || '').trim();
  const ownerId = product.owner_admin_id || null;
  // El modo reutilizable depende únicamente de la configuración del producto.
  // Así un perfil Netflix/HBO con stock limitado nunca se vuelve ilimitado por nombre o datos históricos.
  const reusableProduct = Number(product.reusable_stock || 0) === 1;

  const statusCondition = reusableProduct
    ? `lower(COALESCE(pa.status, 'available')) IN ('available', 'disponible', 'delivered')`
    : `pa.status IN ('available', 'disponible')`;

  const result = await client.query(
    `SELECT pa.*,
            ${effectiveMotherUnitCostSql('ma')} AS mother_unit_cost,
            ${effectivePlatformAccountCostSql('pa','ma')} AS effective_purchase_price
     FROM platform_accounts pa
     LEFT JOIN mother_accounts ma ON ma.id = pa.mother_account_id
     WHERE ${statusCondition}
       AND (
         ($3::int IS NULL AND (pa.owner_admin_id IS NULL OR pa.owner_admin_id = 0))
         OR ($3::int IS NOT NULL AND pa.owner_admin_id = $3)
       )
       AND (
         lower(COALESCE(pa.product_name, '')) = lower($1)
         OR lower(COALESCE(pa.platform, '')) = lower($1)
         OR lower(COALESCE(pa.platform, '')) = lower($2)
       )
     ORDER BY CASE WHEN COALESCE(pa.reusable, 0) = 1 THEN 0 ELSE 1 END, pa.id ASC
     LIMIT 1
     FOR UPDATE OF pa SKIP LOCKED`,
    [productName, productCategory, ownerId]
  );

  return result.rows[0] || null;
}

// REGISTRO
app.get("/api/tenant-context", async (req, res) => {
  try {
    const panel = await getTenantPanelFromRequest(req);
    if (!panel) return res.json({ is_tenant: false, base_domain: PANEL_BASE_DOMAIN });
    if (String(panel.status || "activo").toLowerCase() !== "activo") return res.status(403).json({ error: "Este panel se encuentra suspendido o inactivo." });
    res.json({ is_tenant: true, business_name: panel.business_name || "", slug: panel.slug || "", status: panel.status || "activo", panel_url: panel.slug ? buildPanelUrl(panel.slug) : "" });
  } catch (err) {
    console.error("Error cargando contexto del panel:", err.message);
    res.status(500).json({ error: "Error cargando el contexto del panel" });
  }
});

app.get("/api/panel-invite/:token", async (req, res) => {
  try {
    const token = String(req.params.token || "").trim();
    const result = await pool.query(`SELECT id, plan_type, expires_at, status, invite_expires_at FROM panel_invites WHERE token = $1 LIMIT 1`, [token]);
    const invite = result.rows[0];
    if (!invite || invite.status !== "activo" || new Date(invite.invite_expires_at) < new Date()) return res.status(404).json({ error: "El enlace de registro no existe, ya fue utilizado o expiró." });
    res.json({ valid: true, plan_type: invite.plan_type || "renta", expires_at: invite.expires_at || null });
  } catch (err) { res.status(500).json({ error: "Error validando invitación" }); }
});

app.post("/api/register", async (req, res) => {
  try {
    const { name, email, password } = req.body;
    const cleanName = String(name || "").trim();
    const cleanEmail = String(email || "").trim().toLowerCase();
    if (!cleanName || !cleanEmail || !password) return res.status(400).json({ error: "Faltan datos" });
    const tenantPanel = await getTenantPanelFromRequest(req);
    if (isTenantHost(req) && !tenantPanel) {
      return res.status(404).json({ error: "Este subdominio no corresponde a un panel registrado." });
    }
    const hashedPassword = await bcrypt.hash(password, 10);

    if (tenantPanel) {
      const ownerId = Number(tenantPanel.owner_user_id || 0);
      if (!ownerId) return res.status(500).json({ error: "Este panel todavía no tiene propietario configurado." });
      if (String(tenantPanel.status || "activo").toLowerCase() !== "activo") return res.status(403).json({ error: "Este panel se encuentra suspendido o inactivo." });
      const existing = await pool.query(`SELECT id FROM users WHERE lower(email) = lower($1)`, [cleanEmail]);
      if (existing.rows.length) return res.status(400).json({ error: "Este correo ya tiene una cuenta. Inicia sesión con el panel al que pertenece." });
      const result = await pool.query(`INSERT INTO users (name,email,password,role,balance,is_subadmin,owner_user_id,is_enabled) VALUES ($1,$2,$3,'user',0,false,$4,true) RETURNING id,name,email,role,balance,owner_user_id`, [cleanName,cleanEmail,hashedPassword,ownerId]);
      const token = generateToken(result.rows[0]);
      return res.json({ token, message: "Cuenta creada y vinculada al panel correctamente" });
    }

    const result = await pool.query(`INSERT INTO users (name,email,password,role,balance) VALUES ($1,$2,$3,'user',0) RETURNING id,name,email,role,balance`, [cleanName,cleanEmail,hashedPassword]);
    res.json({ token: generateToken(result.rows[0]), message: "Usuario registrado con éxito" });
  } catch (err) {
    console.error(err.message);
    res.status(400).json({ error: "El usuario ya existe o los datos son inválidos" });
  }
});

app.post("/api/panel-register/:token", async (req, res) => {
  const client = await pool.connect();
  try {
    const token = String(req.params.token || "").trim();
    const b=req.body||{};
    const business=String(b.business_name||"").trim(), adminName=String(b.admin_name||"").trim(), email=String(b.email||"").trim().toLowerCase(), password=String(b.password||"");
    if (!token || !business || !adminName || !email || password.length < 6) return res.status(400).json({ error: "Completa nombre del negocio, nombre del administrador, correo y una contraseña de mínimo 6 caracteres." });
    await client.query("BEGIN");
    const invR=await client.query(`SELECT * FROM panel_invites WHERE token=$1 FOR UPDATE`,[token]);
    const inv=invR.rows[0];
    if(!inv || inv.status!=="activo" || new Date(inv.invite_expires_at)<new Date()){ await client.query("ROLLBACK"); return res.status(404).json({error:"El enlace de registro no existe, ya fue utilizado o expiró."}); }
    const ex=await client.query(`SELECT id FROM users WHERE lower(email)=lower($1)`,[email]);
    if(ex.rows.length){ await client.query("ROLLBACK"); return res.status(400).json({error:"Este correo ya está registrado en el sistema."}); }
    let base=slugifyBusinessName(business)||`panel-${Date.now()}`, slug=base, n=2;
    while((await client.query(`SELECT id FROM admin_panels WHERE lower(slug)=lower($1) LIMIT 1`,[slug])).rows.length){ slug=`${base}-${n++}`; }
    const hash=await bcrypt.hash(password,10);
    const panelR=await client.query(`INSERT INTO admin_panels (business_name,admin_name,email,password,phone,bank_name,bank_holder,bank_clabe,payment_concept,notification_email,status,plan_type,expires_at,slug) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'activo',$11,$12,$13) RETURNING id,business_name,admin_name,email,phone,status,plan_type,expires_at,slug`,[business,adminName,email,hash,String(b.phone||"").trim(),String(b.bank_name||"").trim(),String(b.bank_holder||"").trim(),String(b.bank_clabe||"").trim(),String(b.payment_concept||"").trim(),String(b.notification_email||email).trim(),String(inv.plan_type||"renta"),inv.expires_at||null,slug]);
    const ownerR=await client.query(`INSERT INTO users (name,email,password,role,balance,is_subadmin,owner_user_id,is_enabled) VALUES ($1,$2,$3,'admin',0,false,NULL,true) RETURNING id,name,email,role,balance`,[adminName,email,hash]);
    await client.query(`UPDATE admin_panels SET owner_user_id=$1,updated_at=NOW() WHERE id=$2`,[ownerR.rows[0].id,panelR.rows[0].id]);
    await client.query(`UPDATE panel_invites SET status='usado',used_at=NOW() WHERE id=$1`,[inv.id]);
    await client.query("COMMIT");
    res.json({message:"Panel creado correctamente",token:generateToken(ownerR.rows[0]),panel:{...panelR.rows[0],owner_user_id:ownerR.rows[0].id,panel_url:buildPanelUrl(slug)}});
  } catch(err){ try{await client.query("ROLLBACK")}catch(_){} console.error("Error en registro de panel:",err.message); res.status(500).json({error:"No fue posible crear el panel. Revisa los datos e inténtalo nuevamente."}); }
  finally{client.release();}
});

// Protección ligera contra fuerza bruta sin dependencia adicional.
function loginAttemptKey(req,email){return `${String(req.headers['x-forwarded-for']||req.socket?.remoteAddress||'').split(',')[0].trim()}|${String(email||'').toLowerCase()}`;}
function loginBlocked(req,email){const key=loginAttemptKey(req,email),r=loginAttempts.get(key);if(!r)return false;if(r.blockedUntil&&r.blockedUntil>Date.now())return true;if(r.firstAt<Date.now()-15*60*1000){loginAttempts.delete(key);return false;}return false;}
function registerLoginFailure(req,email){const key=loginAttemptKey(req,email),now=Date.now(),old=loginAttempts.get(key);const r=!old||old.firstAt<now-15*60*1000?{count:0,firstAt:now,blockedUntil:0}:old;r.count+=1;if(r.count>=6)r.blockedUntil=now+15*60*1000;loginAttempts.set(key,r);}
function clearLoginFailures(req,email){loginAttempts.delete(loginAttemptKey(req,email));}

// LOGIN
app.post("/api/login", async (req, res) => {
  try {
    const { email, password } = req.body;
    const cleanEmail=String(email||"").trim().toLowerCase();
    if(loginBlocked(req,cleanEmail)) return res.status(429).json({error:"Demasiados intentos. Espera 15 minutos antes de volver a intentar."});
    const tenantPanel=await getTenantPanelFromRequest(req);
    if (isTenantHost(req) && !tenantPanel) return res.status(404).json({error:"Este subdominio no corresponde a un panel registrado."});
    let result;
    if(tenantPanel){
      const ownerId=Number(tenantPanel.owner_user_id||0);
      if(!ownerId) return res.status(503).json({error:"Este panel todavía no tiene propietario configurado."});
      if(String(tenantPanel.status||"activo").toLowerCase()!=="activo") return res.status(403).json({error:"Panel suspendido o inactivo"});
      result=await pool.query(`SELECT * FROM users WHERE lower(regexp_replace(trim(email), '\\s+', '', 'g'))=lower(regexp_replace($1, '\\s+', '', 'g')) AND (id=$2 OR owner_user_id=$2) ORDER BY id DESC LIMIT 1`,[cleanEmail,ownerId]);
    }else{
      result=await pool.query(`SELECT * FROM users WHERE lower(regexp_replace(trim(email), '\\s+', '', 'g'))=lower(regexp_replace($1, '\\s+', '', 'g')) ORDER BY id DESC LIMIT 1`,[cleanEmail]);
    }
    let user=result.rows[0];
    if(!user && !tenantPanel){
      const panel=await getAdminPanelForEmail(cleanEmail);
      if(!panel) return res.status(404).json({error:"Usuario no encontrado"});
      if(String(panel.status||"activo").toLowerCase()!=="activo") return res.status(403).json({error:"Panel suspendido o inactivo"});
      const panelPass=await pool.query(`SELECT password FROM admin_panels WHERE id=$1`,[panel.id]);
      if(!await bcrypt.compare(password||"",panelPass.rows[0]?.password||"")){registerLoginFailure(req,cleanEmail);return res.status(401).json({error:"Contraseña incorrecta"});}
      const created=await pool.query(`INSERT INTO users (name,email,password,role,balance,is_subadmin) VALUES ($1,$2,$3,'admin',0,false) RETURNING *`,[panel.admin_name||panel.business_name||cleanEmail,cleanEmail,panelPass.rows[0].password]);
      user=created.rows[0];
      await pool.query(`UPDATE admin_panels SET owner_user_id=$1,updated_at=NOW() WHERE id=$2 AND owner_user_id IS NULL`,[user.id,panel.id]);
    }
    if(!user) return res.status(404).json({error:"Usuario no encontrado en este panel"});
    if(tenantPanel && Number(user.id)!==Number(tenantPanel.owner_user_id||0) && Number(user.owner_user_id||0)!==Number(tenantPanel.owner_user_id||0)) return res.status(403).json({error:"Esta cuenta no pertenece a este panel."});
    const panel = await getAdminPanelForUserId(user.id);
    if(panel && String(panel.status||"activo").toLowerCase()!=="activo") return res.status(403).json({error:"Panel suspendido o inactivo"});
    if(user.is_enabled===false) return res.status(403).json({error:"Tu acceso está deshabilitado. Contacta al administrador de tu panel."});
    if(!await bcrypt.compare(password||"",user.password)){registerLoginFailure(req,cleanEmail);return res.status(401).json({error:"Contraseña incorrecta"});}
    clearLoginFailures(req,cleanEmail);
    const sessionId = crypto.randomUUID();
    await pool.query(`INSERT INTO auth_sessions(session_id,user_id,ip_address,user_agent,created_at,last_seen_at) VALUES($1,$2,$3,$4,NOW(),NOW())`, [
      sessionId, user.id, String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim().slice(0,120), String(req.headers['user-agent'] || '').slice(0,500)
    ]);
    res.json({token:generateToken(user,sessionId)});
  }catch(err){console.error(err.message);res.status(500).json({error:"Error iniciando sesión"});}
});

// MI CUENTA
app.get("/api/me", authMiddleware, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT u.id, u.name, u.email, u.role, u.balance,
              COALESCE(u.is_subadmin, false) AS is_subadmin,
              u.owner_user_id,
              COALESCE(u.must_change_password, false) AS must_change_password,
              ap.id AS admin_panel_id,
              ap.business_name AS admin_panel_business_name,
              ap.status AS admin_panel_status,
              CASE WHEN ap.id IS NULL THEN false ELSE true END AS is_panel_admin,
              CASE
                WHEN lower(u.email) = lower($2) AND u.role = 'admin' THEN 'admin_global'
                WHEN ap.id IS NOT NULL THEN 'panel_propietario'
                WHEN COALESCE(u.is_subadmin, false) = true THEN 'admin_distribuidor'
                WHEN u.role = 'admin' THEN 'admin_global'
                ELSE 'usuario'
              END AS account_type,
              CASE
                WHEN lower(u.email) = lower($2) AND u.role = 'admin' THEN 'Admin principal'
                WHEN ap.id IS NOT NULL THEN 'Panel propietario'
                WHEN COALESCE(u.is_subadmin, false) = true THEN 'Admin distribuidor'
                WHEN u.role = 'admin' THEN 'Admin global'
                ELSE 'Usuario'
              END AS role_label
       FROM users u
       LEFT JOIN admin_panels ap ON ap.owner_user_id = u.id
       WHERE u.id = $1`,
      [req.user.id, MAIN_ADMIN_EMAIL]
    );

    const user = result.rows[0];

    if (!user) {
      return res.status(404).json({ error: "Usuario no encontrado" });
    }

    if (user.is_panel_admin && String(user.admin_panel_status || "activo").toLowerCase() !== "activo") {
      return res.status(403).json({ error: "Panel suspendido o inactivo" });
    }

    res.json(user);
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error cargando usuario" });
  }
});

// PRODUCTOS ACTIVOS
app.get("/api/products", authMiddleware, async (req, res) => {
  try {
    const viewer = await getViewerContext(req.user.id);
    const owner = adminOwnedWhere(viewer, "p");

    const result = await pool.query(
      `SELECT p.id, p.name, p.description, p.price, p.cost_price, p.category, p.required_fields, p.charge_mode, p.active, p.stock_enabled,
              ${effectiveStockExpression("p")} AS stock,
              ${reusableStockFlagExpression("p")} AS reusable_stock,
              p.product_type, p.combo_items, p.combo_discount, p.owner_admin_id, p.renewable, p.renewal_days
       FROM products p
       WHERE p.active = 1 AND ${owner.clause}
       ORDER BY p.category ASC, p.name ASC`,
      owner.params
    );

    const products = [];
    const productIds = result.rows.map(p => Number(p.id)).filter(n => Number.isInteger(n) && n > 0);
    const customPriceMap = new Map();
    const ownerPriceMap = new Map();
    const resellerPriceMap = new Map();

    if (viewer.role !== "admin" && productIds.length) {
      if (viewer.owner_user_id) {
        const resellerPrices = await pool.query(
          `SELECT product_id, sale_price
           FROM subadmin_reseller_prices
           WHERE owner_user_id = $1
             AND product_id = ANY($2::int[])`,
          [viewer.owner_user_id, productIds]
        );
        resellerPrices.rows.forEach(row => {
          resellerPriceMap.set(Number(row.product_id), Number(row.sale_price || 0));
        });

        const ownerPrices = await pool.query(
          `SELECT product_id, sale_price
           FROM user_product_prices
           WHERE user_id = $1
             AND product_id = ANY($2::int[])`,
          [viewer.owner_user_id, productIds]
        );
        ownerPrices.rows.forEach(row => {
          ownerPriceMap.set(Number(row.product_id), Number(row.sale_price || 0));
        });
      } else {
        const customPrices = await pool.query(
          `SELECT product_id, sale_price
           FROM user_product_prices
           WHERE user_id = $1
             AND product_id = ANY($2::int[])`,
          [viewer.id, productIds]
        );
        customPrices.rows.forEach(row => {
          customPriceMap.set(Number(row.product_id), Number(row.sale_price || 0));
        });
      }
    }

    for (const product of result.rows) {
      const effectivePrice = String(product.product_type || '').toLowerCase() === 'combo_auto'
        ? await calculateComboPrice(pool, viewer, product)
        : (() => {
            if (viewer.role === "admin") {
              return Number(product.price || 0);
            }
            if (viewer.owner_user_id) {
              const pid = Number(product.id);
              if (resellerPriceMap.has(pid)) return resellerPriceMap.get(pid);
              if (ownerPriceMap.has(pid)) return ownerPriceMap.get(pid);
              return Number(product.price || 0);
            }
            const pid = Number(product.id);
            if (customPriceMap.has(pid)) return customPriceMap.get(pid);
            return Number(product.price || 0);
          })();
      const normalizedType = normalizeProductType(product.product_type);
      const unlimitedStock = normalizedType !== 'combo_auto' && Number(product.reusable_stock || 0) === 1;
      const stockMode = normalizedType === 'combo_auto'
        ? 'combo'
        : unlimitedStock
          ? 'unlimited'
          : 'finite';

      const cleanProduct = {
        ...product,
        product_type: normalizedType,
        stock_enabled: stockMode === 'finite' ? 1 : 0,
        unlimited_stock: unlimitedStock ? 1 : 0,
        stock_mode: stockMode,
        base_price: product.price,
        price: effectivePrice
      };

      if (viewer.role !== "admin") {
        delete cleanProduct.cost_price;
      }

      products.push(cleanProduct);
    }

    res.json(products);
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error cargando productos" });
  }
});

// ADMIN: LISTAR PRODUCTOS VISIBLES Y OCULTOS DEL PROPIETARIO ACTUAL
app.get("/api/admin/products", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const ownerAdminId = req.isPanelAdmin ? req.user.id : null;

    const result = await pool.query(
      `SELECT p.id, p.name, p.description, p.price, p.cost_price, p.category,
              p.required_fields, p.charge_mode, p.active, p.stock_enabled,
              ${effectiveStockExpression("p")} AS stock,
              ${reusableStockFlagExpression("p")} AS reusable_stock,
              p.product_type, p.combo_items, p.combo_discount, p.owner_admin_id, p.renewable, p.renewal_days
       FROM products p
       WHERE (
         ($1::int IS NULL AND (p.owner_admin_id IS NULL OR p.owner_admin_id = 0))
         OR ($1::int IS NOT NULL AND p.owner_admin_id = $1)
       )
       ORDER BY p.active DESC, p.category ASC, p.name ASC, p.id DESC`,
      [ownerAdminId]
    );

    res.json(result.rows.map(product => {
      const normalizedType = normalizeProductType(product.product_type);
      const unlimitedStock = normalizedType !== 'combo_auto' && Number(product.reusable_stock || 0) === 1;
      const stockMode = normalizedType === 'combo_auto'
        ? 'combo'
        : unlimitedStock
          ? 'unlimited'
          : 'finite';

      return {
        ...product,
        product_type: normalizedType,
        stock_enabled: stockMode === 'finite' ? 1 : 0,
        unlimited_stock: unlimitedStock ? 1 : 0,
        stock_mode: stockMode
      };
    }));
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error cargando productos del administrador" });
  }
});

// ADMIN: CREAR PRODUCTO
app.post("/api/admin/create-product", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { name, description, price, cost_price, category, required_fields, charge_mode, stock_enabled, stock, product_type, combo_items, combo_discount, renewable, renewal_days } = req.body;

    if (!name || !price) {
      return res.status(400).json({ error: "Nombre y precio son obligatorios" });
    }

    const priceNumber = Number(price);

    if (priceNumber <= 0) {
      return res.status(400).json({ error: "El precio debe ser mayor a 0" });
    }

    const validChargeModes = ["on_purchase", "on_success"];
    const finalChargeMode = validChargeModes.includes(charge_mode) ? charge_mode : "on_purchase";

    const cleanFields = safeJsonArray(required_fields)
      .map(field => normalizeFieldName(field))
      .filter(field => field.length > 0);

    const normalizedType = normalizeProductType(product_type);
    const normalizedStock = Math.max(0, Number(stock || 0));
    const normalizedStockEnabled = normalizedType === 'combo_auto'
      ? 1
      : ((stock_enabled === true || stock_enabled === 1 || stock_enabled === '1' || stock_enabled === 'true') ? 1 : 0);

    await pool.query(
      `INSERT INTO products
       (name, description, price, cost_price, category, required_fields, charge_mode, active, stock_enabled, stock, product_type, combo_items, combo_discount, owner_admin_id, renewable, renewal_days)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [
        name.trim(),
        description || "",
        priceNumber,
        Math.max(0, Number(cost_price || 0)),
        category || "Otros",
        JSON.stringify([...new Set(cleanFields)]),
        finalChargeMode,
        normalizedStockEnabled,
        normalizedStock,
        normalizedType,
        JSON.stringify(safeJsonArray(combo_items).map(Number).filter(n => Number.isInteger(n) && n > 0)),
        Math.max(0, Number(combo_discount || 0)),
        req.isPanelAdmin ? req.user.id : null,
        (renewable === true || renewable === 1 || renewable === '1' || renewable === 'true') ? 1 : 0,
        Math.max(1, Math.floor(Number(renewal_days || 30)))
      ]
    );

    res.json({ message: "Producto creado correctamente" });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error creando producto" });
  }
});

// ADMIN: MODIFICAR PRODUCTO
app.patch("/api/admin/products/:productId", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const productId = req.params.productId;
    const { name, description, price, cost_price, category, required_fields, charge_mode, stock_enabled, stock, product_type, combo_items, combo_discount, renewable, renewal_days } = req.body;

    if (!name || !price) {
      return res.status(400).json({ error: "Nombre y precio son obligatorios" });
    }

    const priceNumber = Number(price);

    if (priceNumber <= 0) {
      return res.status(400).json({ error: "El precio debe ser mayor a 0" });
    }

    const validChargeModes = ["on_purchase", "on_success"];
    const finalChargeMode = validChargeModes.includes(charge_mode) ? charge_mode : "on_purchase";

    const cleanFields = safeJsonArray(required_fields)
      .map(field => normalizeFieldName(field))
      .filter(field => field.length > 0);

    const normalizedType = normalizeProductType(product_type);
    const normalizedStock = Math.max(0, Number(stock || 0));
    const normalizedStockEnabled = normalizedType === 'combo_auto'
      ? 1
      : ((stock_enabled === true || stock_enabled === 1 || stock_enabled === '1' || stock_enabled === 'true') ? 1 : 0);

    const result = await pool.query(
      `UPDATE products
       SET name = $1,
           description = $2,
           price = $3,
           cost_price = $4,
           category = $5,
           required_fields = $6,
           charge_mode = $7,
           stock_enabled = $8,
           stock = $9,
           product_type = $10,
           combo_items = $11,
           combo_discount = $12,
           renewable = $13,
           renewal_days = $14
       WHERE id = $15
         AND (
           ($16::int IS NULL AND (owner_admin_id IS NULL OR owner_admin_id = 0))
           OR ($16::int IS NOT NULL AND owner_admin_id = $16)
         )`,
      [
        name.trim(),
        description || "",
        priceNumber,
        Math.max(0, Number(cost_price || 0)),
        category || "Otros",
        JSON.stringify([...new Set(cleanFields)]),
        finalChargeMode,
        normalizedStockEnabled,
        normalizedStock,
        normalizedType,
        JSON.stringify(safeJsonArray(combo_items).map(Number).filter(n => Number.isInteger(n) && n > 0)),
        Math.max(0, Number(combo_discount || 0)),
        (renewable === true || renewable === 1 || renewable === '1' || renewable === 'true') ? 1 : 0,
        Math.max(1, Math.floor(Number(renewal_days || 30))),
        productId,
        req.isPanelAdmin ? req.user.id : null
      ]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ error: "Producto no encontrado" });
    }

    res.json({ message: "Producto actualizado correctamente" });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error modificando producto" });
  }
});

// ADMIN: CAMBIAR VISIBILIDAD DEL PRODUCTO DE FORMA REVERSIBLE
app.patch("/api/admin/products/:productId/visibility", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const productId = Number(req.params.productId || 0);
    const rawActive = req.body?.active;
    const active = (rawActive === true || rawActive === 1 || rawActive === "1")
      ? 1
      : (rawActive === false || rawActive === 0 || rawActive === "0")
        ? 0
        : null;

    if (!productId || active === null) {
      return res.status(400).json({ error: "Producto y visibilidad válida son obligatorios" });
    }

    const ownerAdminId = req.isPanelAdmin ? req.user.id : null;
    const result = await pool.query(
      `UPDATE products
       SET active = $1
       WHERE id = $2
         AND (
           ($3::int IS NULL AND (owner_admin_id IS NULL OR owner_admin_id = 0))
           OR ($3::int IS NOT NULL AND owner_admin_id = $3)
         )
       RETURNING id, active`,
      [active, productId, ownerAdminId]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ error: "Producto no encontrado para este panel" });
    }

    res.json({
      message: active === 1 ? "Producto mostrado nuevamente en la tienda" : "Producto ocultado de la tienda",
      product_id: Number(result.rows[0].id),
      active: Number(result.rows[0].active)
    });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error cambiando la visibilidad del producto" });
  }
});

// Compatibilidad con el botón anterior: DELETE ahora solo oculta, nunca borra.
app.delete("/api/admin/products/:productId", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const productId = Number(req.params.productId || 0);
    const ownerAdminId = req.isPanelAdmin ? req.user.id : null;

    const result = await pool.query(
      `UPDATE products
       SET active = 0
       WHERE id = $1
         AND active = 1
         AND (
           ($2::int IS NULL AND (owner_admin_id IS NULL OR owner_admin_id = 0))
           OR ($2::int IS NOT NULL AND owner_admin_id = $2)
         )
       RETURNING id`,
      [productId, ownerAdminId]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ error: "Producto no encontrado o ya está oculto" });
    }

    res.json({ message: "Producto ocultado de la tienda" });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error ocultando producto" });
  }
});

// COMPRAR PRODUCTO
app.post("/api/buy/:productId", authMiddleware, async (req, res) => {
  const client = await pool.connect();

  try {
    const productId = req.params.productId;
    const userId = req.user.id;
    const orderData = safeJsonObject(req.body.order_data);

    await client.query("BEGIN");
    console.log("--- INICIO DE COMPRA ---");
    console.log("Producto ID:", productId, "Usuario ID:", userId);

    const viewerContext = await getViewerContext(userId, client);
    const ownerFilter = adminOwnedWhere(viewerContext, "p");
    const productResult = await client.query(
      `SELECT p.*,
              ${effectiveStockExpression("p")} AS stock,
              ${reusableStockFlagExpression("p")} AS reusable_stock
       FROM products p
       WHERE p.id = $1 AND p.active = 1 AND ${ownerFilter.clause}
       FOR UPDATE`,
      [productId, ...ownerFilter.params]
    );

    const product = productResult.rows[0];

    if (!product) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Producto no encontrado" });
    }

    const productType = normalizeProductType(product.product_type);
    const reusableStock = productType !== 'combo_auto' && Number(product.reusable_stock || 0) === 1;
    const enforceStock = productType !== 'combo_auto' && !reusableStock;

    if (enforceStock && Number(product.stock || 0) <= 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Producto agotado. No hay stock disponible." });
    }

    const requiredFields = safeJsonArray(product.required_fields);

    for (const field of requiredFields) {
      const value = orderData[field];

      if (!value || String(value).trim() === "") {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: `Debes ingresar: ${field}` });
      }
    }

    const userResult = await client.query(
      `SELECT id, name, email, role, balance, COALESCE(is_subadmin, false) AS is_subadmin, owner_user_id FROM users WHERE id = $1 FOR UPDATE`,
      [userId]
    );

    const user = userResult.rows[0];

    if (!user) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Usuario no encontrado" });
    }

    const isComboProduct = productType === 'combo_auto';
    const price = isComboProduct
      ? await calculateComboPrice(client, user, product)
      : await getEffectiveProductPrice(client, user, product);
    const distributorCostSnapshot = await getDistributorCostSnapshot(client, user, product);
    const balance = Number(user.balance);
    const chargeMode = product.charge_mode || "on_purchase";

    if (chargeMode === "on_purchase" && balance < price) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: `Saldo insuficiente. Tu saldo es $${balance.toFixed(2)} y el producto cuesta $${price.toFixed(2)}`
      });
    }

    if (isComboProduct) {
      const comboItems = await getComboItems(client, product.combo_items);

      if (!comboItems.length) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Este combo no tiene productos incluidos." });
      }

      const assignedAccounts = [];

      for (const item of comboItems) {
        const account = await findAvailableAccountForProduct(client, item, userId);
        if (!account) {
          await client.query("ROLLBACK");
          return res.status(400).json({ error: `No hay stock completo para este combo. Falta cuenta disponible para: ${item.name}` });
        }
        assignedAccounts.push(account);
      }

      const deliveredAccountData = buildComboDeliveredAccountData(assignedAccounts, product.name || '');
      const charged = chargeMode === "on_purchase" ? 1 : 0;

      if (charged === 1) {
        await client.query(`UPDATE users SET balance = balance - $1 WHERE id = $2`, [price, userId]);
      }

      const comboCost = assignedAccounts.reduce((sum, account, index) => {
        const fallbackCost = comboItems[index]?.cost_price;
        return sum + getPlatformAccountPurchaseCost(account, fallbackCost);
      }, 0);

      const orderInsertResult = await client.query(
        `INSERT INTO orders
         (user_id, product_id, amount, order_data, status, admin_response, charged, refunded, assigned_platform_account_id, delivered_account_data, product_name_snapshot, product_category_snapshot, product_cost_snapshot, distributor_cost_snapshot, owner_admin_id)
         VALUES ($1, $2, $3, $4, 'exito', $5, $6, 0, $7, $5, $8, $9, $10, $11, $12)
         RETURNING id`,
        [
          userId,
          productId,
          price,
          JSON.stringify(orderData),
          deliveredAccountData,
          charged,
          assignedAccounts[0]?.id || null,
          product.name || 'Combo',
          product.category || 'Combo',
          comboCost,
          distributorCostSnapshot,
          viewerContext?.owner_admin_id || null
        ]
      );

      const newOrderId = orderInsertResult.rows[0].id;
      if (charged === 1) {
        await recordBalanceLedger(client, {
          userId, ownerAdminId: viewerContext?.owner_admin_id || null, actorUserId: null,
          movementType: 'compra', amount: -price,
          balanceBefore: balance, balanceAfter: balance - price,
          referenceType: 'order', referenceId: newOrderId,
          note: `Compra de ${product.name || 'Combo'}`
        });
      }

      for (const account of assignedAccounts) {
        await client.query(
          `UPDATE platform_accounts
           SET status = 'delivered', assigned_order_id = $1, assigned_user_id = $2, delivered_at = NOW()
           WHERE id = $3`,
          [newOrderId, userId, account.id]
        );
        await linkOrderPlatformAccount(client, newOrderId, account.id, userId, 'purchase');
      }

      if (Number(product.stock_enabled || 0) === 1 && normalizeProductType(product.product_type) === 'manual') {
        await client.query(`UPDATE products SET stock = stock - 1 WHERE id = $1 AND stock > 0`, [productId]);
      }

      await ensureDistributorSaleEarningForOrder(client, newOrderId);
      await client.query("COMMIT");

      sendNewOrderEmail({
        orderId: newOrderId,
        customerName: user.name || "Cliente",
        customerEmail: user.email || "Sin correo",
        productName: product.name,
        amount: price,
        orderData
      });

      return res.json({
        message: "Combo comprado correctamente. Tus cuentas fueron entregadas automáticamente.",
        immediate_delivery: true,
        order_id: newOrderId,
        product_id: Number(productId),
        product_name: product.name || 'Combo',
        amount: price,
        delivered_account_data: deliveredAccountData,
        assigned_account_id: assignedAccounts[0]?.id || null,
        assigned_accounts: assignedAccounts.map(account => ({
          id: Number(account.id),
          platform: account.platform || account.product_name || '',
          product_name: account.product_name || account.platform || '',
          account_email: account.account_email || '',
          profile_name: account.profile_name || '',
          reportable: true
        }))
      });
    }

    const productName = String(product.name || "").trim();
    const productCategory = String(product.category || "").trim();

    console.log("Buscando cuenta para:", productName, productCategory);

    const isPlatformProduct = productType === 'streaming_auto';
    // La casilla "Manejar stock limitado" tiene prioridad sobre nombre, categoría y cuentas reutilizables antiguas.
    const isReusableProduct = Number(product.reusable_stock || 0) === 1;

    console.log(
      'PRODUCTO:',
      product.name,
      'TIPO:',
      product.product_type,
      'AUTO:',
      isPlatformProduct,
      'REUSABLE:',
      isReusableProduct
    );
    let assignedAccount = null;
    let deliveredAccountData = "";
    let orderStatus = "accion_en_espera";
    let adminResponse = "";

    if (isPlatformProduct) {
      const availableCondition = isReusableProduct
        ? `lower(COALESCE(status, 'available')) IN ('available', 'disponible', 'delivered')`
        : `status IN ('available', 'disponible')`;
      const inventoryOwnerId = viewerContext?.owner_admin_id || null;

      const availableAccountResult = await client.query(
        `SELECT pa.*,
                ${effectiveMotherUnitCostSql('ma')} AS mother_unit_cost,
                ${effectivePlatformAccountCostSql('pa','ma')} AS effective_purchase_price
         FROM platform_accounts pa
         LEFT JOIN mother_accounts ma ON ma.id = pa.mother_account_id
         WHERE ${availableCondition.replace(/\bstatus\b/g, 'pa.status')}
           AND (
             ($3::int IS NULL AND (pa.owner_admin_id IS NULL OR pa.owner_admin_id = 0))
             OR ($3::int IS NOT NULL AND pa.owner_admin_id = $3)
           )
           AND (
             lower(COALESCE(pa.product_name, '')) = lower($1)
             OR lower(COALESCE(pa.platform, '')) = lower($1)
             OR lower(COALESCE(pa.platform, '')) = lower($2)
           )
         ORDER BY CASE WHEN COALESCE(pa.reusable, 0) = 1 THEN 0 ELSE 1 END, pa.id ASC
         LIMIT 1
         FOR UPDATE OF pa SKIP LOCKED`,
        [productName, productCategory, inventoryOwnerId]
      );

      assignedAccount = availableAccountResult.rows[0];

      if (!assignedAccount) {
        await client.query("ROLLBACK");
        return res.status(400).json({
          error: "Por el momento no hay cuentas disponibles para esta plataforma. Intenta más tarde."
        });
      }

      // Solo conserva la cuenta para ventas sucesivas cuando el producto está configurado sin límite.
      const isReusableSale = isReusableProduct;

      deliveredAccountData = buildDeliveredAccountData(
        assignedAccount,
        productName,
        productCategory,
        null,
        product.product_type
      );

      orderStatus = "exito";
      adminResponse = deliveredAccountData;
      assignedAccount.isReusableSale = isReusableSale;
    }

    const charged = chargeMode === "on_purchase" ? 1 : 0;

    if (charged === 1) {
      await client.query(
        `UPDATE users SET balance = balance - $1 WHERE id = $2`,
        [price, userId]
      );
    }

    const orderInsertResult = await client.query(
      `INSERT INTO orders
       (user_id, product_id, amount, order_data, status, admin_response, charged, refunded, assigned_platform_account_id, delivered_account_data, product_name_snapshot, product_category_snapshot, product_cost_snapshot, distributor_cost_snapshot, owner_admin_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       RETURNING id`,
      [
        userId,
        productId,
        price,
        JSON.stringify(orderData),
        orderStatus,
        adminResponse,
        charged,
        0,
        assignedAccount ? assignedAccount.id : null,
        deliveredAccountData,
        product.name || productName,
        product.category || productCategory,
        assignedAccount
          ? getPlatformAccountPurchaseCost(assignedAccount, product.cost_price)
          : Math.max(0, Number(product.cost_price || 0)),
        distributorCostSnapshot,
        viewerContext?.owner_admin_id || null
      ]
    );

    const newOrderId = orderInsertResult.rows[0].id;
    if (charged === 1) {
      await recordBalanceLedger(client, {
        userId, ownerAdminId: viewerContext?.owner_admin_id || null, actorUserId: null,
        movementType: 'compra', amount: -price,
        balanceBefore: balance, balanceAfter: balance - price,
        referenceType: 'order', referenceId: newOrderId,
        note: `Compra de ${product.name || productName || 'producto'}`
      });
    }

if (assignedAccount) {
    const isReusableSale = assignedAccount.isReusableSale === true;
    await markAccountAsSold(client, assignedAccount.id, newOrderId, userId, isReusableSale);
    
    // Si la función de arriba falla, el código salta al catch y hace ROLLBACK
    // por lo tanto, aquí ya puedes estar seguro de que la cuenta está entregada.
} else if (isPlatformProduct) {
    // Si no hay cuenta, cancelamos la compra
    await client.query("ROLLBACK");
    return res.status(400).json({ error: "No se pudo asignar cuenta." });
}
if (Number(product.stock_enabled || 0) === 1 && normalizeProductType(product.product_type) === 'manual') {
    await client.query(
        `UPDATE products
         SET stock = stock - 1
         WHERE id = $1 AND stock > 0`,
        [productId]
    );
}

await ensureDistributorSaleEarningForOrder(client, newOrderId);
await client.query("COMMIT");

sendNewOrderEmail({
    orderId: newOrderId,
    customerName: user.name || "Cliente",
    customerEmail: user.email || "Sin correo",
    productName: product.name,
    amount: price,
    orderData
});

return res.json({
    message: assignedAccount
        ? "Cuenta entregada correctamente."
        : "Pedido enviado correctamente.",
    immediate_delivery: Boolean(assignedAccount && deliveredAccountData),
    order_id: newOrderId,
    product_id: Number(productId),
    product_name: product.name || productName,
    amount: price,
    delivered_account_data: deliveredAccountData,
    assigned_account_id: assignedAccount ? Number(assignedAccount.id) : null,
    assigned_accounts: assignedAccount ? [{
      id: Number(assignedAccount.id),
      platform: assignedAccount.platform || assignedAccount.product_name || productName || productCategory || '',
      product_name: assignedAccount.product_name || productName || '',
      account_email: assignedAccount.account_email || '',
      profile_name: assignedAccount.profile_name || '',
      reportable: assignedAccount.isReusableSale !== true
    }] : []
});

} catch (err) {

    await client.query("ROLLBACK");

    console.error(err);

    return res.status(500).json({
        error: "Error procesando la compra."
    });

} finally {

    client.release();

}

});

// VENDEDOR/DISTRIBUIDOR: CUENTAS PROPIAS HABILITADAS PARA RENOVACIÓN
app.get("/api/my-renewals", authMiddleware, async (req, res) => {
  try {
    const viewer = await getViewerContext(req.user.id);
    if (!viewer || viewer.is_panel_admin || String(req.user.role || '').toLowerCase() === 'admin') {
      return res.json([]);
    }

    // La asignación vigente en platform_accounts es la fuente de propiedad.
    // No exigimos que orders.user_id coincida: hay cuentas reasignadas/reemplazadas
    // cuya relación original conserva el comprador anterior aunque el perfil
    // actualmente esté asignado al vendedor autenticado.
    const result = await pool.query(`
      SELECT
        pa.id AS account_id,
        pa.platform,
        pa.product_name AS account_product_name,
        pa.account_email,
        pa.profile_name,
        pa.profile_pin,
        pa.expires_at,
        pa.assigned_order_id AS original_order_id,
        pa.delivered_at,
        p.id AS product_id,
        p.name AS product_name,
        p.price AS product_price,
        p.cost_price,
        p.owner_admin_id AS product_owner_admin_id,
        p.renewable,
        p.renewal_days,
        o.created_at AS original_purchase_date,
        u.name AS seller_name,
        u.email AS seller_email,
        ((((pa.expires_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date) - ((NOW() AT TIME ZONE 'America/Mexico_City')::date))::int AS days_remaining
      FROM platform_accounts pa
      JOIN orders o ON o.id = pa.assigned_order_id
      JOIN products p ON p.id = o.product_id
      JOIN users u ON u.id = pa.assigned_user_id
      WHERE pa.assigned_user_id = $1
        AND lower(trim(COALESCE(pa.status,''))) = 'delivered'
        AND o.status = 'exito'
        AND COALESCE(o.refunded,0) = 0
        AND COALESCE(p.renewable,0) = 1
        AND pa.expires_at IS NOT NULL
        AND ((pa.expires_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date >= (NOW() AT TIME ZONE 'America/Mexico_City')::date
        AND (
          (p.owner_admin_id IS NULL AND (pa.owner_admin_id IS NULL OR pa.owner_admin_id = 0))
          OR p.owner_admin_id = pa.owner_admin_id
        )
      ORDER BY pa.expires_at ASC, pa.id ASC
    `, [req.user.id]);

    const rows = [];
    for (const row of result.rows) {
      const effectivePrice = await getEffectiveProductPrice(pool, req.user, {
        id: row.product_id,
        price: row.product_price,
        cost_price: row.cost_price,
        owner_admin_id: row.product_owner_admin_id
      });
      const renewalDays = Math.max(1, Math.floor(Number(row.renewal_days || 30)));
      const daysRemaining = Number(row.days_remaining ?? -1);
      rows.push({
        ...row,
        renewal_price: Number(effectivePrice || 0),
        renewal_days: renewalDays,
        days_remaining: daysRemaining,
        can_renew: daysRemaining >= 0 && Number(effectivePrice || 0) > 0
      });
    }

    res.json(rows);
  } catch (err) {
    console.error('Error cargando renovaciones del usuario:', err);
    res.status(500).json({ error: 'Error cargando renovaciones' });
  }
});

// VENDEDOR/DISTRIBUIDOR: RENOVAR UNA CUENTA PROPIA
app.post("/api/my-renewals/:accountId", authMiddleware, async (req, res) => {
  const client = await pool.connect();
  let renewalEmailData = null;
  try {
    const accountId = Number(req.params.accountId || 0);
    if (!Number.isSafeInteger(accountId) || accountId <= 0) {
      return res.status(400).json({ error: 'Cuenta inválida' });
    }

    await client.query('BEGIN');
    const result = await client.query(`
      SELECT pa.*, o.id AS original_order_id, o.user_id AS original_order_user_id,
             p.id AS product_id, p.name AS product_name, p.price, p.cost_price,
             p.owner_admin_id AS product_owner_admin_id, p.renewable, p.renewal_days,
             u.id AS seller_id, u.name AS seller_name, u.email AS seller_email,
             u.balance, u.owner_user_id, u.role
      FROM platform_accounts pa
      JOIN orders o ON o.id = pa.assigned_order_id
      JOIN products p ON p.id = o.product_id
      JOIN users u ON u.id = pa.assigned_user_id
      WHERE pa.id = $1
        AND pa.assigned_user_id = $2
        AND lower(trim(COALESCE(pa.status,''))) = 'delivered'
        AND o.status = 'exito'
        AND COALESCE(o.refunded,0) = 0
        AND (
          (p.owner_admin_id IS NULL AND (pa.owner_admin_id IS NULL OR pa.owner_admin_id = 0))
          OR p.owner_admin_id = pa.owner_admin_id
        )
      FOR UPDATE OF pa, u
      LIMIT 1
    `, [accountId, req.user.id]);

    const account = result.rows[0];
    if (!account) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No encontramos esta cuenta asignada a tu usuario. Actualiza tus renovaciones o contacta al administrador.' });
    }
    if (!(account.renewable === true || account.renewable === 1 || account.renewable === '1')) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'El administrador no habilitó renovaciones para este producto.' });
    }
    if (!account.expires_at) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Esta cuenta no tiene una fecha de vencimiento registrada.' });
    }

    const renewalDays = Math.max(1, Math.floor(Number(account.renewal_days || 30)));
    const effectivePrice = await getEffectiveProductPrice(client, req.user, {
      id: account.product_id,
      price: account.price,
      cost_price: account.cost_price,
      owner_admin_id: account.product_owner_admin_id
    });
    const price = Number(effectivePrice || 0);
    if (!Number.isFinite(price) || price <= 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'El precio de renovación no está configurado. Solicita al administrador que revise el precio de este producto.' });
    }

    const dateCheck = await client.query(
      `SELECT (((($1::timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date) - (NOW() AT TIME ZONE 'America/Mexico_City')::date)::int AS days_remaining`,
      [account.expires_at]
    );
    const daysRemaining = Number(dateCheck.rows[0]?.days_remaining ?? -1);
    if (daysRemaining < 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Esta cuenta ya venció. Solo puedes renovarla hasta el mismo día de vencimiento.' });
    }

    const debit = await client.query(
      `UPDATE users
       SET balance = COALESCE(balance,0) - $1
       WHERE id = $2 AND COALESCE(balance,0) >= $1
       RETURNING balance`,
      [price, req.user.id]
    );
    if (!debit.rows[0]) {
      await client.query('ROLLBACK');
      const currentBalance = Number(account.balance || 0);
      return res.status(400).json({ error: `Saldo insuficiente. Tu saldo es $${currentBalance.toFixed(2)} y la renovación cuesta $${price.toFixed(2)}.` });
    }
    const balanceAfter = Number(debit.rows[0].balance || 0);
    const balanceBefore = balanceAfter + price;

    const newExpirationResult = await client.query(
      `SELECT ($1::timestamp + ($2::int * INTERVAL '1 day')) AS new_expiration`,
      [account.expires_at, renewalDays]
    );
    const newExpiration = newExpirationResult.rows[0]?.new_expiration;
    if (!newExpiration) throw new Error('No fue posible calcular la nueva fecha de vencimiento.');

    await client.query(`UPDATE platform_accounts SET expires_at = $1 WHERE id = $2`, [newExpiration, accountId]);
    // Mantener alineada la relación activa del pedido; no se altera el resto del historial.
    await client.query(
      `UPDATE order_platform_accounts
       SET expires_at = $1
       WHERE order_id = $2 AND platform_account_id = $3
         AND COALESCE(relation_type,'purchase') <> 'returned_inventory'`,
      [newExpiration, account.assigned_order_id, accountId]
    );

    const ownerAdminId = account.product_owner_admin_id ? Number(account.product_owner_admin_id) : null;
    await client.query(
      `INSERT INTO balance_ledger
       (user_id, owner_admin_id, actor_user_id, movement_type, amount, balance_before, balance_after, reference_type, reference_id, note, created_at)
       VALUES ($1,$2,$1,'renovacion',$3,$4,$5,'renewal',$6,$7,NOW())`,
      [req.user.id, ownerAdminId, -price, balanceBefore, balanceAfter, String(accountId),
       `Renovación de ${account.product_name || account.platform || 'cuenta'} · pedido original #${account.original_order_id} · ${renewalDays} días`]
    );

    await client.query(
      `INSERT INTO platform_account_renewals
       (platform_account_id, user_id, owner_admin_id, product_id, order_id, amount, renewal_days, previous_expires_at, new_expires_at, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())`,
      [accountId, req.user.id, ownerAdminId, account.product_id, account.original_order_id,
       price, renewalDays, account.expires_at, newExpiration]
    );

    renewalEmailData = {
      accountId,
      sellerId: Number(req.user.id),
      sellerName: account.seller_name || 'Vendedor',
      sellerEmail: account.seller_email || '',
      productName: account.product_name || account.product_name || account.platform || 'Streaming',
      platform: account.platform || '',
      accountEmail: account.account_email || '',
      profileName: account.profile_name || '',
      profilePin: account.profile_pin || '',
      orderId: Number(account.original_order_id || 0),
      amount: price,
      renewalDays,
      previousExpiration: account.expires_at,
      newExpiration,
      balanceAfter
    };

    await client.query('COMMIT');

    // El aviso se envía después del COMMIT: un fallo de correo nunca revierte
    // ni duplica un cobro ya aplicado.
    let notificationSent = false;
    try {
      const ownerInfo = await getOwnerAndNotificationForUser(req.user.id, pool);
      const notifyTo = ownerInfo.notificationEmail || getMailConfig().notifyTo;
      if (notifyTo) {
        const fmt = value => value ? new Date(value).toLocaleDateString('es-MX', { timeZone: 'America/Mexico_City', day: '2-digit', month: '2-digit', year: 'numeric' }) : 'Sin fecha';
        const emailText = `Se realizó una renovación desde el panel de vendedor.\n\nVendedor: ${renewalEmailData.sellerName}\nCorreo del vendedor: ${renewalEmailData.sellerEmail}\nID vendedor: ${renewalEmailData.sellerId}\nProducto: ${renewalEmailData.productName}\nCuenta: ${renewalEmailData.accountEmail}\nPerfil: ${renewalEmailData.profileName || 'Sin perfil'} ${renewalEmailData.profilePin ? `· PIN ${renewalEmailData.profilePin}` : ''}\nCuenta inventario: #${renewalEmailData.accountId}\nPedido original: #${renewalEmailData.orderId}\nImporte descontado: $${renewalEmailData.amount.toFixed(2)}\nDuración agregada: ${renewalEmailData.renewalDays} días\nVencimiento anterior: ${fmt(renewalEmailData.previousExpiration)}\nNuevo vencimiento: ${fmt(renewalEmailData.newExpiration)}\nSaldo restante del vendedor: $${renewalEmailData.balanceAfter.toFixed(2)}\n`;
        notificationSent = await sendDirectUserEmail({
          to: notifyTo,
          subject: `Renovación realizada por vendedor · ${renewalEmailData.productName} · Cuenta #${renewalEmailData.accountId}`,
          text: emailText
        });
      } else {
        console.log('[RENOVACIONES] No se envió aviso: no hay correo de notificación configurado para el panel ni NOTIFY_EMAIL.');
      }
    } catch (mailErr) {
      console.error('[RENOVACIONES] La renovación quedó registrada, pero falló el aviso por correo:', mailErr.message);
    }

    return res.json({
      message: `Renovación realizada correctamente por ${renewalDays} días. Se descontaron $${price.toFixed(2)} de tu saldo.`,
      account_id: accountId,
      renewal_days: renewalDays,
      renewal_price: price,
      previous_expiration: account.expires_at,
      new_expiration: newExpiration,
      balance_after: balanceAfter,
      notification_sent: notificationSent
    });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error('Error renovando cuenta:', err);
    return res.status(500).json({ error: 'Error realizando la renovación. No se aplicó el cobro si la operación no se confirmó.' });
  } finally {
    client.release();
  }
});

// Historial de renovaciones efectuadas por el vendedor autenticado.
app.get("/api/my-renewals/history", authMiddleware, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT r.id, r.platform_account_id AS account_id, r.order_id, r.amount,
              r.renewal_days, r.previous_expires_at, r.new_expires_at, r.created_at,
              COALESCE(p.name, pa.product_name, pa.platform, 'Streaming') AS product_name,
              pa.account_email, pa.platform, pa.profile_name
       FROM platform_account_renewals r
       LEFT JOIN platform_accounts pa ON pa.id = r.platform_account_id
       LEFT JOIN products p ON p.id = r.product_id
       WHERE r.user_id = $1
       ORDER BY r.created_at DESC
       LIMIT 100`,
      [req.user.id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('[RENOVACIONES] Error consultando historial:', err.message);
    res.status(500).json({ error: 'No se pudo cargar el historial de renovaciones.' });
  }
});

function viewerOwnerAdminIdForRequest(req) {
  return req.isPanelAdmin ? Number(req.user.id) : null;
}

app.get("/api/alerts/expiring", authMiddleware, async (req, res) => {
  try {
    const viewer = await getViewerContext(req.user.id);
    const scope = adminOwnedWhere(viewer, "o");
    const localToday = `(NOW() AT TIME ZONE 'America/Mexico_City')::date`;
    const result = await pool.query(`
      ${ORDER_ACCOUNT_LINKS_CTE}
      SELECT DISTINCT ON (o.id, pa.id)
        o.id AS order_id,
        pa.id AS account_id,
        COALESCE(NULLIF(o.product_name_snapshot,''), p.name, pa.product_name, pa.platform, 'Streaming') AS product_name,
        pa.platform,
        pa.account_email,
        pa.account_password,
        pa.profile_name,
        pa.profile_pin,
        COALESCE(NULLIF(u.name,''), u.email, 'Vendedor') AS seller_name,
        COALESCE(roa.purchase_date, pa.official_purchase_date, (((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date)) AS purchase_date,
        COALESCE(roa.expires_at, ((pa.expires_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date, pa.official_purchase_date + 28,
          (((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date + 28)) AS expires_at,
        (COALESCE(roa.expires_at, ((pa.expires_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date, pa.official_purchase_date + 28,
          (((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date + 28)) - ${localToday})::int AS days_remaining
      FROM resolved_order_accounts roa
      JOIN platform_accounts pa ON pa.id=roa.platform_account_id
      JOIN orders o ON o.id=roa.order_id
      LEFT JOIN products p ON p.id=o.product_id
      LEFT JOIN users u ON u.id=o.user_id
      WHERE o.status='exito' AND COALESCE(o.refunded,0)=0
        AND ${scope.clause}
        AND lower(COALESCE(pa.status,'')) NOT IN ('failed','discarded','recovery_pending')
        AND lower(COALESCE(p.product_type,'')) NOT IN ('tramite','trámite')
        AND lower(COALESCE(p.category,'')) NOT LIKE '%tramite%'
        AND COALESCE(roa.expires_at, ((pa.expires_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date, pa.official_purchase_date + 28,
          (((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date + 28)) BETWEEN ${localToday} AND (${localToday}+3)
      ORDER BY o.id, pa.id, CASE WHEN roa.relation_type='replacement' THEN 0 ELSE 1 END, roa.linked_at DESC
    `, scope.params);
    res.json(result.rows);
  } catch (err) {
    console.error("Error buscando cuentas por vencer:", err);
    res.status(500).json({ error: "Error obteniendo alertas" });
  }
});

app.get("/api/alerts/count", authMiddleware, async (req, res) => {
  try {
    const viewer = await getViewerContext(req.user.id);
    const scope = adminOwnedWhere(viewer, "o");
    const localToday = `(NOW() AT TIME ZONE 'America/Mexico_City')::date`;
    const result = await pool.query(`
      ${ORDER_ACCOUNT_LINKS_CTE}
      SELECT COUNT(DISTINCT (o.id,pa.id))::int AS total
      FROM resolved_order_accounts roa
      JOIN platform_accounts pa ON pa.id=roa.platform_account_id
      JOIN orders o ON o.id=roa.order_id
      LEFT JOIN products p ON p.id=o.product_id
      WHERE o.status='exito' AND COALESCE(o.refunded,0)=0
        AND ${scope.clause}
        AND lower(COALESCE(pa.status,'')) NOT IN ('failed','discarded','recovery_pending')
        AND lower(COALESCE(p.product_type,'')) NOT IN ('tramite','trámite')
        AND lower(COALESCE(p.category,'')) NOT LIKE '%tramite%'
        AND COALESCE(roa.expires_at, ((pa.expires_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date, pa.official_purchase_date + 28,
          (((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date + 28)) BETWEEN ${localToday} AND (${localToday}+3)
    `, scope.params);
    res.json({ count: Number(result.rows[0]?.total || 0) });
  } catch (err) {
    console.error("Error obteniendo contador de renovaciones:", err.message);
    res.status(500).json({ error: "Error obteniendo contador" });
  }
});

// Alertas operativas de cuentas madre: margen de 5 días para renovar o reponer.
app.get("/api/admin/alerts/mother-accounts", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const ownerId = req.isPanelAdmin ? req.user.id : null;
    const result = await pool.query(
      `SELECT
         ma.id,
         ma.product_name AS platform,
         ma.product_name,
         ma.account_email,
         ma.provider_name,
         ma.original_purchase_date AS official_purchase_date,
         ma.expiration_date AS mother_expiration,
         ma.replaces_mother_account_id,
         (ma.expiration_date - (NOW() AT TIME ZONE 'America/Mexico_City')::date)::int AS days_remaining,
         COUNT(pa.id)::int AS profile_count,
         COUNT(pa.id) FILTER (WHERE pa.status IN ('available','disponible'))::int AS available_profiles
       FROM mother_accounts ma
       LEFT JOIN platform_accounts pa ON pa.mother_account_id = ma.id
       WHERE ma.status = 'active'
         AND ma.expiration_date IS NOT NULL
         AND ma.expiration_date BETWEEN (NOW() AT TIME ZONE 'America/Mexico_City')::date
                                    AND ((NOW() AT TIME ZONE 'America/Mexico_City')::date + 5)
         AND COALESCE(ma.owner_admin_id, 0) = COALESCE($1::int, 0)
       GROUP BY ma.id
       ORDER BY ma.expiration_date ASC, ma.id ASC`,
      [ownerId]
    );
    res.json(result.rows);
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error cargando alertas de cuentas madre" });
  }
});

app.get("/api/admin/search-email", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { q } = req.query;
    if (!q) return res.json({ accounts: [], orders: [] });

    const search = `%${q}%`;

    // 1. Buscamos TODAS las cuentas madre que coincidan con el correo
    const accountsResult = await pool.query(
      `SELECT id, platform, account_email, status, official_purchase_date
       FROM platform_accounts 
       WHERE account_email ILIKE $1`,
      [search]
    );

    // 2. Buscamos TODOS los pedidos vinculados a ese correo 
    // Usamos el ID de esas cuentas encontradas para ser precisos
    const accountIds = accountsResult.rows.map(a => a.id);
    
    let orders = [];
    if (accountIds.length > 0) {
      // Buscamos cualquier pedido que tenga asignado CUALQUIERA de los IDs encontrados
      const ordersResult = await pool.query(
        `SELECT o.id, u.name as vendedor_name, p.name as product_name, o.status, o.created_at 
         FROM orders o
         LEFT JOIN users u ON o.user_id = u.id
         LEFT JOIN products p ON o.product_id = p.id
         WHERE o.assigned_platform_account_id = ANY($1) 
         OR o.id IN (
            SELECT assigned_order_id FROM platform_accounts WHERE id = ANY($1) AND assigned_order_id IS NOT NULL
         )
         ORDER BY o.created_at DESC`,
        [accountIds]
      );
      orders = ordersResult.rows;
    }

    res.json({
      accounts: accountsResult.rows,
      orders: orders
    });
  } catch (err) {
    console.error("Error SQL:", err.message);
    res.status(500).json({ error: "Error en la búsqueda global" });
  }
});

// CUENTAS DE PLATAFORMAS - ADMIN
app.get("/api/admin/platform-accounts", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const owner = req.isPanelAdmin
      ? { clause: "owner_admin_id = $1", params: [req.user.id] }
      : { clause: "(owner_admin_id IS NULL OR owner_admin_id = 0)", params: [] };

    const pageRaw = Number(req.query.page || 1);
    const limitRaw = Number(req.query.limit || 50);
    const page = Number.isFinite(pageRaw) && pageRaw > 0 ? Math.floor(pageRaw) : 1;
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(200, Math.floor(limitRaw)) : 50;
    const offset = (page - 1) * limit;

    const totalResult = await pool.query(
      `SELECT COUNT(*)::int AS total FROM platform_accounts WHERE ${owner.clause}`,
      owner.params
    );
    const total = Number(totalResult.rows[0]?.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / limit));

    const summaryResult = await pool.query(
      `SELECT
         COALESCE(NULLIF(TRIM(product_name), ''), NULLIF(TRIM(platform), ''), 'Sin plataforma') AS product,
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE status = 'available')::int AS available,
         COUNT(*) FILTER (WHERE status = 'delivered')::int AS delivered,
         COUNT(*) FILTER (WHERE status = 'sold_outside')::int AS sold_outside,
         COUNT(*) FILTER (WHERE status = 'failed')::int AS failed
       FROM platform_accounts
       WHERE ${owner.clause}
       GROUP BY 1
       ORDER BY 1 ASC`,
      owner.params
    );

    const totalsByStatusResult = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'available')::int AS available,
         COUNT(*)::int AS total
       FROM platform_accounts
       WHERE ${owner.clause}`,
      owner.params
    );

    const result = await pool.query(
      `SELECT pa.*,
              ma.replaces_mother_account_id AS reemplaza_cuenta_madre_id,
              ma.original_purchase_date AS fecha_original_cuenta_madre,
              ma.expiration_date AS vencimiento_cuenta_madre,
              ma.status AS estado_cuenta_madre,
              COALESCE(ma.provider_name, '') AS proveedor_cuenta_madre,
              ma.purchase_cost_total AS costo_total_cuenta_madre
       FROM platform_accounts pa
       LEFT JOIN mother_accounts ma ON ma.id = pa.mother_account_id
       WHERE ${owner.clause.replace(/owner_admin_id/g, 'pa.owner_admin_id')}
       ORDER BY pa.id DESC
       LIMIT $${owner.params.length + 1} OFFSET $${owner.params.length + 2}`,
      [...owner.params, limit, offset]
    );

    res.json({
      rows: result.rows,
      page,
      limit,
      total,
      totalPages,
      summary: {
        available: Number(totalsByStatusResult.rows[0]?.available || 0),
        total: Number(totalsByStatusResult.rows[0]?.total || 0)
      },
      productSummary: summaryResult.rows
    });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error obteniendo cuentas" });
  }
});

app.post("/api/admin/platform-accounts", authMiddleware, adminMiddleware, async (req, res) => {
  const client = await pool.connect();
  try {
    const {
      platform,
      product_name,
      account_email,
      account_password,
      profile_name,
      profile_pin,
      extra_data,
      terms_conditions,
      access_url,
      reusable,
      official_purchase_date,
      purchase_price,
      provider_name,
      mother_purchase_cost
    } = req.body;

    if (!platform || !product_name) {
      return res.status(400).json({ error: "Faltan plataforma o nombre del producto" });
    }

    if (!reusable && (!account_email || !account_password)) {
      return res.status(400).json({ error: "Faltan datos obligatorios (correo y contraseña)" });
    }

    const rawPurchasePrice = String(purchase_price ?? "").trim();
    const parsedPurchasePrice = rawPurchasePrice === "" ? null : Number(rawPurchasePrice);
    if (parsedPurchasePrice !== null && (!Number.isFinite(parsedPurchasePrice) || parsedPurchasePrice < 0)) {
      return res.status(400).json({ error: "precio_compra debe ser un número mayor o igual a 0" });
    }

    await client.query("BEGIN");
    const ownerAdminId = req.isPanelAdmin ? req.user.id : null;
    const motherAccount = await resolveMotherAccount(client, {
      productName: product_name,
      accountEmail: account_email || "",
      ownerAdminId,
      purchaseDate: official_purchase_date || null,
      providerName: provider_name || '',
      purchaseCostTotal: mother_purchase_cost
    });

    const result = await client.query(
      `INSERT INTO platform_accounts
       (platform, product_name, account_email, account_password, profile_name, profile_pin,
        extra_data, terms_conditions, access_url, status, owner_admin_id, reusable,
        official_purchase_date, purchase_price, mother_account_id, entry_source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'available',$10,$11,$12,$13,$14,'manual')
       RETURNING *`,
      [
        platform,
        product_name,
        account_email || "",
        account_password || "",
        profile_name || "",
        profile_pin || "",
        extra_data || "",
        terms_conditions || "",
        access_url || "",
        ownerAdminId,
        reusable === 1 ? 1 : 0,
        official_purchase_date || motherAccount.original_purchase_date || null,
        parsedPurchasePrice,
        motherAccount.id
      ]
    );

    await addTraceEvent(client, {
      accountId: result.rows[0].id,
      eventType: 'ACCOUNT_CREATED',
      userId: req.user.id,
      description: 'Cuenta agregada manualmente al inventario',
      metadata: { source:'manual', product:product_name, email:account_email || '', profile:profile_name || '', mother_account_id:motherAccount.id, provider_name: provider_name || motherAccount.provider_name || '' }
    });
    await client.query("COMMIT");
    res.json(result.rows[0]);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error(err.message);
    res.status(500).json({ error: err.message || "Error guardando cuenta de plataforma" });
  } finally {
    client.release();
  }
});

app.get("/api/admin/reports/active-platform-accounts", authMiddleware, adminMiddleware, async (req,res)=>{
  try{
    const ownerId=getOwnerScopeFromRequest(req);
    const product=String(req.query.product||'').trim();
    const provider=String(req.query.provider||'').trim();
    const result=await pool.query(`
      SELECT pa.id, pa.platform, pa.product_name, pa.account_email, pa.account_password,
             pa.profile_name, pa.profile_pin, pa.status, pa.official_purchase_date, pa.expires_at,
             ma.provider_name, ma.expiration_date AS mother_expiration_date,
             COALESCE(sale_warranty.purchase_date,pa.official_purchase_date) AS profile_purchase_date,
             COALESCE(sale_warranty.expires_at,CASE WHEN pa.expires_at IS NOT NULL THEN ((pa.expires_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date WHEN pa.official_purchase_date IS NOT NULL THEN pa.official_purchase_date + 28 END) AS profile_expiration_date
      FROM platform_accounts pa
      LEFT JOIN mother_accounts ma ON ma.id=pa.mother_account_id
      LEFT JOIN LATERAL (SELECT opa.purchase_date,opa.expires_at FROM order_platform_accounts opa WHERE opa.platform_account_id=pa.id AND COALESCE(opa.relation_type,'purchase') <> 'returned_inventory' ORDER BY opa.purchase_date DESC NULLS LAST,opa.id DESC LIMIT 1) sale_warranty ON TRUE
      WHERE ($1::int IS NULL OR COALESCE(pa.owner_admin_id,ma.owner_admin_id)=$1)
        AND lower(COALESCE(pa.status,'')) IN ('available','disponible','delivered')
        AND (lower(COALESCE(pa.status,'')) IN ('available','disponible') OR COALESCE(sale_warranty.expires_at,CASE WHEN pa.expires_at IS NOT NULL THEN ((pa.expires_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date WHEN pa.official_purchase_date IS NOT NULL THEN pa.official_purchase_date + 28 END) IS NULL OR COALESCE(sale_warranty.expires_at,CASE WHEN pa.expires_at IS NOT NULL THEN ((pa.expires_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date WHEN pa.official_purchase_date IS NOT NULL THEN pa.official_purchase_date + 28 END) >= (NOW() AT TIME ZONE 'America/Mexico_City')::date)
        AND (ma.expiration_date IS NULL OR ma.expiration_date >= (NOW() AT TIME ZONE 'America/Mexico_City')::date)
        AND NOT EXISTS (SELECT 1 FROM account_reports ar WHERE ar.reported_account_id=pa.id)
        AND ($2::text='' OR lower(COALESCE(NULLIF(pa.product_name,''),pa.platform,''))=lower($2))
        AND ($3::text='' OR ($3='Sin proveedor' AND NULLIF(trim(COALESCE(ma.provider_name,'')),'') IS NULL) OR lower(trim(COALESCE(ma.provider_name,'')))=lower($3))
      ORDER BY COALESCE(pa.product_name,pa.platform), pa.account_email, pa.profile_name, pa.id
    `,[ownerId,product,provider]);
    const filters=await pool.query(`
      SELECT DISTINCT COALESCE(NULLIF(pa.product_name,''),pa.platform) AS product,
             COALESCE(NULLIF(ma.provider_name,''),'Sin proveedor') AS provider
      FROM platform_accounts pa LEFT JOIN mother_accounts ma ON ma.id=pa.mother_account_id
      LEFT JOIN LATERAL (SELECT opa.purchase_date,opa.expires_at FROM order_platform_accounts opa WHERE opa.platform_account_id=pa.id AND COALESCE(opa.relation_type,'purchase') <> 'returned_inventory' ORDER BY opa.purchase_date DESC NULLS LAST,opa.id DESC LIMIT 1) sale_warranty ON TRUE
      WHERE ($1::int IS NULL OR COALESCE(pa.owner_admin_id,ma.owner_admin_id)=$1)
        AND lower(COALESCE(pa.status,'')) IN ('available','disponible','delivered')
        AND (lower(COALESCE(pa.status,'')) IN ('available','disponible') OR COALESCE(sale_warranty.expires_at,CASE WHEN pa.expires_at IS NOT NULL THEN ((pa.expires_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date WHEN pa.official_purchase_date IS NOT NULL THEN pa.official_purchase_date + 28 END) IS NULL OR COALESCE(sale_warranty.expires_at,CASE WHEN pa.expires_at IS NOT NULL THEN ((pa.expires_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date WHEN pa.official_purchase_date IS NOT NULL THEN pa.official_purchase_date + 28 END) >= (NOW() AT TIME ZONE 'America/Mexico_City')::date)
        AND (ma.expiration_date IS NULL OR ma.expiration_date >= (NOW() AT TIME ZONE 'America/Mexico_City')::date)
        AND NOT EXISTS (SELECT 1 FROM account_reports ar WHERE ar.reported_account_id=pa.id)
      ORDER BY 1,2
    `,[ownerId]);
    res.json({rows:result.rows,products:[...new Set(filters.rows.map(r=>r.product).filter(Boolean))],providers:[...new Set(filters.rows.map(r=>r.provider).filter(Boolean))]});
  }catch(err){console.error('Error reporte cuentas vigentes:',err.message);res.status(500).json({error:'No se pudo generar el reporte de cuentas vigentes.'});}
});

app.patch("/api/admin/platform-accounts/:id", authMiddleware, adminMiddleware, async (req, res) => {
    try {
      const id = req.params.id;

      const {
        platform,
        product_name,
        account_email,
        account_password,
        profile_name,
        profile_pin,
        access_url,
        status,
        reusable,
        official_purchase_date,
        purchase_price
      } = req.body;

      const rawPurchasePrice = String(purchase_price ?? '').trim();
      const parsedPurchasePrice = rawPurchasePrice === '' ? null : Number(rawPurchasePrice);
      if (parsedPurchasePrice !== null && (!Number.isFinite(parsedPurchasePrice) || parsedPurchasePrice < 0)) {
        return res.status(400).json({ error: 'El costo del perfil/acceso debe ser mayor o igual a 0' });
      }

      const result = await pool.query(
        `UPDATE platform_accounts
         SET
           platform = $1,
           product_name = $2,
           account_email = $3,
           account_password = $4,
           profile_name = $5,
           profile_pin = $6,
           access_url = $7,
           status = $8,
           reusable = $9,
           official_purchase_date = COALESCE($10::date, official_purchase_date),
           purchase_price = $11
         WHERE id = $12
         RETURNING *`,
        [
          platform,
          product_name,
          account_email || "",
          account_password || "",
          profile_name || "",
          profile_pin || "",
          access_url || "",
          status || 'available',
          reusable === 1 ? 1 : 0,
          official_purchase_date || null,
          parsedPurchasePrice,
          id
        ]
      );

      if (result.rowCount === 0) {
        return res.status(404).json({ error: "Cuenta no encontrada" });
      }

      res.json({ message: "Cuenta actualizada correctamente" });

    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Error actualizando cuenta" 
});
    }
  }
);

app.post(["/api/admin/inventario/bulk-upload", "/api/admin/inventory/bulk-upload"], authMiddleware, adminMiddleware, async (req, res) => {
  const normalizeHeader = (value) =>
    String(value || "")
      .replace(/^\uFEFF/, "")
      .replace(/[\u200B-\u200D\u2060]/g, "")
      .trim()
      .toLowerCase();

  const parseCsvLine = (rawLine, separator) => {
    const line = String(rawLine || "");
    const out = [];
    let cur = "";
    let inQuotes = false;

    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      const nxt = line[i + 1];
      if (ch === '"') {
        if (inQuotes && nxt === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
        continue;
      }
      if (ch === separator && !inQuotes) {
        out.push(cur.trim());
        cur = "";
        continue;
      }
      cur += ch;
    }
    out.push(cur.trim());
    return out;
  };

  const detectSeparator = (headerLine) => {
    const text = String(headerLine || "");
    const semicolonCols = parseCsvLine(text, ';').length;
    const commaCols = parseCsvLine(text, ',').length;
    return semicolonCols > commaCols ? ';' : ',';
  };

  const normalizeInventoryDate = (value) => {
    const text = String(value || "").trim();
    if (!text) return null;

    let year;
    let month;
    let day;
    let match = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);

    if (match) {
      year = Number(match[1]);
      month = Number(match[2]);
      day = Number(match[3]);
    } else {
      match = text.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
      if (!match) return undefined;
      day = Number(match[1]);
      month = Number(match[2]);
      year = Number(match[3]);
    }

    const date = new Date(Date.UTC(year, month - 1, day));
    if (
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day
    ) {
      return undefined;
    }

    return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  };

  const normalizePurchasePrice = (value) => {
    const text = String(value ?? "").trim();
    if (!text) return null;

    const normalized = text
      .replace(/\s+/g, "")
      .replace(/(?:MXN|\$)/gi, "")
      .replace(',', '.');

    if (!/^\d+(?:\.\d+)?$/.test(normalized)) return undefined;

    const amount = Number(normalized);
    return Number.isFinite(amount) && amount >= 0 ? amount : undefined;
  };

  const normalizeOptionalPositiveId = (value) => {
    const text = String(value ?? "").trim();
    if (!text) return null;
    if (!/^\d+$/.test(text)) return undefined;
    const id = Number(text);
    return Number.isSafeInteger(id) && id > 0 ? id : undefined;
  };


  const requiredHeaders = [
    "producto", "correo", "contrasena", "perfil", "pin", "fecha_compra",
    "cuenta_madre", "url_soporte", "precio_compra"
  ];
  const optionalHeaders = [
    "cuenta_madre_id", "reemplaza_cuenta_madre_id",
    "fecha_original_cuenta_madre", "vencimiento_cuenta_madre",
    "proveedor", "costo_cuenta_madre"
  ];
  const supportedHeaders = [...requiredHeaders, ...optionalHeaders];

  const parseRowsFromCsvText = (csvText) => {
    const normalized = String(csvText || "")
      .replace(/^\uFEFF/, "")
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n");

    const lines = normalized.split("\n").filter((line) => String(line).trim() !== "");
    if (lines.length < 2) {
      throw new Error("Archivo CSV vacío o sin filas válidas.");
    }

    const separator = detectSeparator(lines[0]);
    const headers = parseCsvLine(lines[0], separator).map(normalizeHeader);
    const missing = requiredHeaders.filter((h) => !headers.includes(h));
    if (missing.length) {
      throw new Error(`Encabezados faltantes en CSV: ${missing.join(", ")}`);
    }

    const indexByHeader = {};
    headers.forEach((h, i) => {
      if (indexByHeader[h] === undefined) indexByHeader[h] = i;
    });

    return lines.slice(1).map((line, idx) => {
      const cols = parseCsvLine(line, separator);
      const row = {};
      supportedHeaders.forEach((h) => {
        const columnIndex = indexByHeader[h];
        row[h] = columnIndex === undefined ? "" : String(cols[columnIndex] || "").trim();
      });
      row.__rowNumber = idx + 2;
      return row;
    });
  };

  let rows = [];
  if (Array.isArray(req.body?.rows) && req.body.rows.length) {
    rows = req.body.rows;
  } else if (typeof req.body?.csvText === "string" && req.body.csvText.trim()) {
    rows = parseRowsFromCsvText(req.body.csvText);
  }

  if (!rows.length) {
    return res.status(400).json({
      successCount: 0,
      errorCount: 1,
      errors: ["Archivo vacío o sin filas válidas."]
    });
  }

  const ownerId = req.isPanelAdmin ? req.user.id : null;
  const defaultProviderName = String(req.body?.default_provider_name || '').trim().slice(0, 160);
  const productScopeClause = req.isPanelAdmin
    ? "owner_admin_id = $1"
    : "(owner_admin_id IS NULL OR owner_admin_id = 0)";

  const preparedRows = [];
  const errors = [];

  try {
    const productsResult = await pool.query(
      `SELECT id, name, category FROM products WHERE active = 1 AND ${productScopeClause}`,
      req.isPanelAdmin ? [ownerId] : []
    );

    const productsMap = new Map();
    productsResult.rows.forEach((p) => {
      const key = String(p.name || "").trim().toLowerCase();
      if (key) productsMap.set(key, p);
    });

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i] || {};
      const rowNumber = Number(row.__rowNumber) || i + 2;

      const producto = String(row.producto || "").trim();
      const correo = String(row.correo || "").trim();
      const contrasena = String(row.contrasena || "").trim();
      const perfil = String(row.perfil || "").trim();
      const pin = String(row.pin || "").trim();
      const fechaCompra = String(row.fecha_compra || "").trim();
      const cuentaMadre = String(row.cuenta_madre || "").trim();
      const urlSoporte = String(row.url_soporte || "").trim();
      const precioCompra = row.precio_compra;
      const explicitMotherId = normalizeOptionalPositiveId(row.cuenta_madre_id);
      const replacementMotherId = normalizeOptionalPositiveId(row.reemplaza_cuenta_madre_id);
      const proveedor = String(row.proveedor || defaultProviderName || '').trim().slice(0, 160);
      const costoCuentaMadre = normalizePurchasePrice(row.costo_cuenta_madre);

      if (!producto) {
        errors.push(`Fila ${rowNumber}: Falta el campo producto.`);
        continue;
      }

      const product = productsMap.get(producto.toLowerCase());
      if (!product) {
        errors.push(`Fila ${rowNumber}: El producto '${producto}' no coincide con tu lista.`);
        continue;
      }

      const isReusable = !!urlSoporte;
      if (!isReusable && (!correo || !contrasena)) {
        errors.push(`Fila ${rowNumber}: Para cuentas normales debes enviar correo y contrasena.`);
        continue;
      }

      const parsedCsvDate = normalizeInventoryDate(fechaCompra);
      if (parsedCsvDate === undefined) {
        errors.push(`Fila ${rowNumber}: fecha_compra inválida. Usa DD/MM/YYYY o YYYY-MM-DD.`);
        continue;
      }

      const parsedOriginalMotherDate = normalizeInventoryDate(row.fecha_original_cuenta_madre);
      if (parsedOriginalMotherDate === undefined) {
        errors.push(`Fila ${rowNumber}: fecha_original_cuenta_madre inválida. Usa DD/MM/YYYY o YYYY-MM-DD.`);
        continue;
      }

      const parsedMotherExpiration = normalizeInventoryDate(row.vencimiento_cuenta_madre);
      if (parsedMotherExpiration === undefined) {
        errors.push(`Fila ${rowNumber}: vencimiento_cuenta_madre inválido. Usa DD/MM/YYYY o YYYY-MM-DD.`);
        continue;
      }

      // Sin IDs se crea una cuenta madre nueva, respetando exactamente fecha_compra.
      const isNewMotherCycle = !explicitMotherId && !replacementMotherId;
      const cyclePurchaseDate = parsedCsvDate;

      const parsedPurchasePrice = normalizePurchasePrice(precioCompra);
      if (parsedPurchasePrice === undefined) {
        errors.push(`Fila ${rowNumber}: precio_compra debe ser un número mayor o igual a 0.`);
        continue;
      }
      if (parsedPurchasePrice === null) {
        errors.push(`Fila ${rowNumber}: falta precio_compra. Cada cuenta importada debe llevar su costo individual en el Excel.`);
        continue;
      }
      if (costoCuentaMadre === undefined) {
        errors.push(`Fila ${rowNumber}: costo_cuenta_madre debe ser un número mayor o igual a 0.`);
        continue;
      }

      if (explicitMotherId === undefined) {
        errors.push(`Fila ${rowNumber}: cuenta_madre_id debe ser un ID numérico positivo o quedar vacío.`);
        continue;
      }

      if (replacementMotherId === undefined) {
        errors.push(`Fila ${rowNumber}: reemplaza_cuenta_madre_id debe ser un ID numérico positivo o quedar vacío.`);
        continue;
      }

      if (explicitMotherId && replacementMotherId) {
        errors.push(`Fila ${rowNumber}: usa cuenta_madre_id o reemplaza_cuenta_madre_id, no ambos.`);
        continue;
      }

      preparedRows.push({
        rowNumber,
        platform: cuentaMadre || product.name || producto,
        product_name: product.name || producto,
        account_email: correo,
        account_password: contrasena,
        profile_name: perfil,
        profile_pin: pin,
        extra_data: "",
        terms_conditions: "",
        access_url: urlSoporte,
        owner_admin_id: ownerId,
        reusable: isReusable ? 1 : 0,
        official_purchase_date: cyclePurchaseDate,
        purchase_price: parsedPurchasePrice,
        original_mother_date: parsedOriginalMotherDate,
        mother_expiration: parsedMotherExpiration,
        mother_account_id: explicitMotherId,
        replaces_mother_account_id: replacementMotherId,
        is_new_mother_cycle: isNewMotherCycle,
        provider_name: proveedor,
        mother_purchase_cost: costoCuentaMadre
      });
    }

    let successCount = 0;
    const bulkBatchId = `bulk-${Number(req.user?.id||0)}-${Date.now()}`;
    const newMotherCyclesInThisUpload = new Map();
    const touchedMotherIds = new Set();

    for (const item of preparedRows) {
      const client = await pool.connect();
      let newCycleCacheKey = '';
      let shouldCacheNewMother = false;
      try {
        await client.query("BEGIN");

        let motherAccount = null;

        if (item.mother_account_id) {
          const existingMotherResult = await client.query(
            `SELECT * FROM mother_accounts WHERE id = $1 FOR UPDATE`,
            [item.mother_account_id]
          );
          motherAccount = existingMotherResult.rows[0] || null;
          if (!motherAccount) {
            throw new Error(`La cuenta madre #${item.mother_account_id} no existe.`);
          }
          if (Number(motherAccount.owner_admin_id || 0) !== Number(item.owner_admin_id || 0)) {
            throw new Error(`La cuenta madre #${item.mother_account_id} no pertenece a este propietario.`);
          }
          if (item.provider_name || item.mother_purchase_cost !== null) {
            const metaUpdate = await client.query(
              `UPDATE mother_accounts
               SET provider_name = CASE WHEN $2::text <> '' THEN $2 ELSE provider_name END,
                   purchase_cost_total = COALESCE($3::numeric, purchase_cost_total),
                   updated_at = NOW()
               WHERE id = $1 RETURNING *`,
              [motherAccount.id, item.provider_name || '', item.mother_purchase_cost]
            );
            motherAccount = metaUpdate.rows[0] || motherAccount;
          }
        } else if (item.replaces_mother_account_id) {
          motherAccount = await resolveMotherAccount(client, {
            productName: item.product_name,
            accountEmail: item.account_email,
            ownerAdminId: item.owner_admin_id,
            purchaseDate: item.official_purchase_date,
            originalPurchaseDate: item.original_mother_date,
            expirationDate: item.mother_expiration,
            replacesMotherAccountId: item.replaces_mother_account_id,
            providerName: item.provider_name || '',
            purchaseCostTotal: item.mother_purchase_cost
          });
        } else {
          newCycleCacheKey = [
            String(item.product_name || '').trim().toLowerCase(),
            String(item.account_email || '').trim().toLowerCase(),
            String(Number(item.owner_admin_id || 0)),
            String(item.official_purchase_date || '')
          ].join('||');

          motherAccount = newMotherCyclesInThisUpload.get(newCycleCacheKey) || null;
          if (!motherAccount) {
            motherAccount = await resolveMotherAccount(client, {
              productName: item.product_name,
              accountEmail: item.account_email,
              ownerAdminId: item.owner_admin_id,
              purchaseDate: item.official_purchase_date,
              originalPurchaseDate: item.official_purchase_date,
              expirationDate: null,
              forceCreateNew: true,
              providerName: item.provider_name || '',
              purchaseCostTotal: item.mother_purchase_cost
            });
            shouldCacheNewMother = true;
          }
        }

        const effectivePurchaseDate = motherAccount.original_purchase_date
          || item.official_purchase_date
          || null;
        const effectiveExpirationDate = motherAccount.expiration_date
          || item.mother_expiration
          || null;
        const insertResult = await client.query(
          `INSERT INTO platform_accounts
           (platform, product_name, account_email, account_password, profile_name, profile_pin,
            extra_data, terms_conditions, access_url, status, owner_admin_id, reusable,
            official_purchase_date, purchase_price, mother_account_id, expires_at, entry_source, entry_batch_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'available',$10,$11,$12,$13,$14,$15,'bulk_csv',$16)
           RETURNING id`,
          [
            item.platform,
            item.product_name,
            item.account_email,
            item.account_password,
            item.profile_name,
            item.profile_pin,
            item.extra_data,
            item.terms_conditions,
            item.access_url,
            item.owner_admin_id,
            item.reusable,
            effectivePurchaseDate,
            item.purchase_price,
            motherAccount.id,
            effectiveExpirationDate,
            bulkBatchId
          ]
        );

        const accountId = insertResult.rows[0].id;
        touchedMotherIds.add(Number(motherAccount.id));
        await addTraceEvent(client, {
          accountId,
          eventType: "ACCOUNT_CREATED",
          userId: req.user.id,
          description: "Cuenta agregada al inventario",
          metadata: {
            platform: item.platform,
            product: item.product_name,
            email: item.account_email,
            profile: item.profile_name,
            purchase_date: effectivePurchaseDate,
            purchase_price: item.purchase_price,
            mother_account_id: motherAccount.id,
            replaces_mother_account_id: motherAccount.replaces_mother_account_id || null,
            source: 'bulk_csv',
            batch_id: bulkBatchId,
            provider_name: item.provider_name || motherAccount.provider_name || ''
          }
        });

        await client.query("COMMIT");
        if (shouldCacheNewMother && newCycleCacheKey) {
          newMotherCyclesInThisUpload.set(newCycleCacheKey, motherAccount);
        }
        successCount++;
      } catch (insertErr) {
        await client.query("ROLLBACK").catch(() => {});
        errors.push(`Fila ${item.rowNumber}: ${insertErr.message || "Error al insertar en base de datos."}`);
      } finally {
        client.release();
      }
    }

    // V2.6: el precio_compra de cada fila del CSV es el costo real de esa unidad
    // y es la fuente de verdad para rentabilidad. NO se reemplaza por products.cost_price
    // ni por un costo manual anterior de la cuenta madre.
    // Cada platform_accounts.purchase_price conserva el valor exacto cargado en el CSV.
    if (touchedMotherIds.size) {
      const ids = Array.from(touchedMotherIds).filter(Number.isInteger);
      await pool.query(`
        WITH profile_stats AS (
          SELECT pa.mother_account_id,
                 COUNT(*)::int AS profile_count,
                 COALESCE(SUM(NULLIF(pa.purchase_price,0)),0)::numeric AS profile_cost_sum,
                 COUNT(pa.purchase_price) FILTER (WHERE pa.purchase_price IS NOT NULL AND pa.purchase_price > 0)::int AS priced_profiles
          FROM platform_accounts pa
          WHERE pa.mother_account_id = ANY($1::int[])
          GROUP BY pa.mother_account_id
        )
        UPDATE mother_accounts ma
        SET purchase_cost_total = CASE
              WHEN ps.profile_cost_sum > 0 AND ps.priced_profiles = ps.profile_count
                THEN ROUND(ps.profile_cost_sum::numeric, 2)
              ELSE ma.purchase_cost_total
            END,
            sell_by_profile = CASE
              WHEN ps.profile_count > 1 OR lower(COALESCE(ma.product_name,'')) LIKE '%perfil%'
                THEN TRUE
              ELSE ma.sell_by_profile
            END,
            configured_profile_count = CASE
              WHEN (ps.profile_count > 1 OR lower(COALESCE(ma.product_name,'')) LIKE '%perfil%')
                THEN ps.profile_count
              ELSE ma.configured_profile_count
            END,
            profile_cost_override = NULL,
            updated_at = NOW()
        FROM profile_stats ps
        WHERE ma.id = ps.mother_account_id
      `, [ids]);
      // NO propagamos el total de la madre a platform_accounts.purchase_price.
      // El costo de cada unidad debe permanecer como snapshot de la carga masiva.
    }

    return res.json({
      successCount,
      errorCount: errors.length,
      errors
    });
  } catch (err) {
    console.error("Error bulk upload inventario:", err.message);
    return res.status(500).json({
      successCount: 0,
      errorCount: errors.length + 1,
      errors: [...errors, err.message || "Error interno procesando la carga masiva."]
    });
  }
});

// MIS PEDIDOS
app.get("/api/my-orders", authMiddleware, async (req, res) => {
  try {
    const { page, limit, offset } = getPaginationParams(req, 20, 100);
    const search = String(req.query.search || "").trim();
    const status = String(req.query.status || "").trim().toLowerCase();

    const params = [req.user.id, search, status];
    const whereSql = `
      WHERE orders.user_id = $1
        AND (
          $2::text = ''
          OR orders.id::text ILIKE '%' || $2 || '%'
          OR COALESCE(products.name, '') ILIKE '%' || $2 || '%'
          OR COALESCE(products.category, '') ILIKE '%' || $2 || '%'
          OR COALESCE(current_account.account_email, '') ILIKE '%' || $2 || '%'
          OR COALESCE(current_account.profile_name, '') ILIKE '%' || $2 || '%'
          OR COALESCE(orders.delivered_account_data, '') ILIKE '%' || $2 || '%'
          OR COALESCE(orders.admin_response, '') ILIKE '%' || $2 || '%'
        )
        AND (
          $3::text = ''
          OR ($3 = 'reportado' AND CONCAT(COALESCE(orders.delivered_account_data, ''), ' ', COALESCE(orders.admin_response, '')) ~* 'reporte|falla|reemplazo|reembolso')
          OR ($3 <> 'reportado' AND lower(COALESCE(orders.status, '')) = $3)
        )`;

    const totalResult = await pool.query(
      `SELECT COUNT(*)::int AS total
       FROM orders
       JOIN products ON orders.product_id = products.id
       LEFT JOIN LATERAL (
         SELECT candidate.*, candidate_link.purchase_date AS sale_purchase_date, candidate_link.expires_at AS sale_expires_at
         FROM order_platform_accounts candidate_link
         JOIN platform_accounts candidate ON candidate.id=candidate_link.platform_account_id
         WHERE candidate_link.order_id = orders.id
           AND candidate_link.user_id = orders.user_id
           AND COALESCE(candidate_link.relation_type,'purchase') <> 'returned_inventory'
           AND lower(COALESCE(candidate.status,'')) NOT IN ('failed','discarded','recovery_pending')
           AND NOT EXISTS (
             SELECT 1
             FROM account_reports replaced_report
             WHERE replaced_report.user_id = orders.user_id
               AND replaced_report.order_id = orders.id
               AND replaced_report.reported_account_id = candidate.id
               AND NULLIF(replaced_report.replacement_account_id, 0) IS NOT NULL
           )
         ORDER BY CASE WHEN candidate_link.relation_type = 'replacement' THEN 0 ELSE 1 END,
                  candidate_link.created_at DESC, candidate.id DESC
         LIMIT 1
       ) current_account ON true
       ${whereSql}`,
      params
    );
    const total = Number(totalResult.rows[0]?.total || 0);

    const result = await pool.query(
      `SELECT
        orders.id,
        orders.user_id,
        orders.product_id,
        orders.amount,
        orders.order_data,
        orders.status,
        orders.admin_response,
        orders.delivered_account_data,
        orders.charged,
        orders.refunded,
        orders.created_at,
        orders.assigned_platform_account_id,
        current_account.id AS current_account_id,
        current_account.platform AS current_platform,
        current_account.product_name AS current_account_product_name,
        current_account.account_email AS current_account_email,
        current_account.account_password AS current_account_password,
        current_account.profile_name AS current_profile_name,
        current_account.profile_pin AS current_profile_pin,
        current_account.delivered_at AS current_delivered_at,
        current_account.expires_at AS current_expires_at,
        current_account.sale_purchase_date AS current_purchase_date,
        current_account.sale_expires_at AS current_warranty_expiration_date,
        current_account.official_purchase_date AS current_official_purchase_date,
        current_account.mother_account_id AS current_mother_account_id,
        current_account.access_url AS current_access_url,
        products.name AS product_name,
        products.category AS product_category,
        products.charge_mode AS charge_mode,
        products.product_type AS product_type,
        COALESCE((
          SELECT json_agg(
            json_build_object(
              'id', active_account.id,
              'platform', active_account.platform,
              'product_name', active_account.product_name,
              'account_email', active_account.account_email,
              'account_password', active_account.account_password,
              'profile_name', active_account.profile_name,
              'profile_pin', active_account.profile_pin,
              'delivered_at', active_account.delivered_at,
              'expires_at', active_account.expires_at,
              'official_purchase_date', active_account.official_purchase_date,
              'purchase_date', active_link.purchase_date,
              'warranty_expires_at', active_link.expires_at,
              'mother_account_id', active_account.mother_account_id,
              'access_url', active_account.access_url
            ) ORDER BY CASE WHEN active_link.relation_type = 'replacement' THEN 0 ELSE 1 END,
                       active_link.created_at DESC, active_account.id ASC
          )
          FROM order_platform_accounts active_link
          JOIN platform_accounts active_account ON active_account.id=active_link.platform_account_id
          WHERE active_link.order_id = orders.id
            AND active_link.user_id = orders.user_id
            AND COALESCE(active_link.relation_type,'purchase') <> 'returned_inventory'
            AND lower(COALESCE(active_account.status,'')) NOT IN ('failed','discarded','recovery_pending')
            AND NOT EXISTS (
              SELECT 1
              FROM account_reports replaced_report
              WHERE replaced_report.user_id = orders.user_id
                AND replaced_report.order_id = orders.id
                AND replaced_report.reported_account_id = active_account.id
                AND NULLIF(replaced_report.replacement_account_id, 0) IS NOT NULL
            )
        ), '[]'::json) AS current_accounts
       FROM orders
       JOIN products ON orders.product_id = products.id
       LEFT JOIN LATERAL (
         SELECT candidate.*, candidate_link.purchase_date AS sale_purchase_date, candidate_link.expires_at AS sale_expires_at
         FROM order_platform_accounts candidate_link
         JOIN platform_accounts candidate ON candidate.id=candidate_link.platform_account_id
         WHERE candidate_link.order_id = orders.id
           AND candidate_link.user_id = orders.user_id
           AND COALESCE(candidate_link.relation_type,'purchase') <> 'returned_inventory'
           AND lower(COALESCE(candidate.status,'')) NOT IN ('failed','discarded','recovery_pending')
           AND NOT EXISTS (
             SELECT 1
             FROM account_reports replaced_report
             WHERE replaced_report.user_id = orders.user_id
               AND replaced_report.order_id = orders.id
               AND replaced_report.reported_account_id = candidate.id
               AND NULLIF(replaced_report.replacement_account_id, 0) IS NOT NULL
           )
         ORDER BY CASE WHEN candidate_link.relation_type = 'replacement' THEN 0 ELSE 1 END,
                  candidate_link.created_at DESC, candidate.id DESC
         LIMIT 1
       ) current_account ON true
       ${whereSql}
       ORDER BY orders.id DESC
       LIMIT $4 OFFSET $5`,
      [...params, limit, offset]
    );

    res.json(buildPaginationPayload(
      summarizeOrderRowsForList(result.rows),
      page,
      limit,
      total
    ));
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error cargando pedidos" });
  }
});

// USUARIO/ADMIN: CARGAR UN ADJUNTO DE PEDIDO SOLO CUANDO SE ABRE
app.get("/api/orders/:orderId/attachment", authMiddleware, async (req, res) => {
  try {
    const orderId = Number(req.params.orderId || 0);
    const field = String(req.query.field || "").trim();
    if (!orderId || !field) return res.status(400).json({ error: "Adjunto inválido" });

    const result = await pool.query(
      `SELECT orders.user_id, orders.owner_admin_id, orders.order_data,
              users.owner_user_id
       FROM orders
       JOIN users ON users.id = orders.user_id
       WHERE orders.id = $1
       LIMIT 1`,
      [orderId]
    );
    const order = result.rows[0];
    if (!order) return res.status(404).json({ error: "Pedido no encontrado" });

    let allowed = Number(order.user_id) === Number(req.user.id);
    if (!allowed && String(req.user.role || '').toLowerCase() === 'admin') {
      const viewer = await getViewerContext(req.user.id);
      if (viewer?.is_panel_admin) {
        allowed = Number(order.owner_admin_id || 0) === Number(viewer.id)
          || Number(order.user_id || 0) === Number(viewer.id)
          || Number(order.owner_user_id || 0) === Number(viewer.id);
      } else {
        allowed = true;
      }
    }

    if (!allowed) return res.status(403).json({ error: "No tienes permiso para abrir este adjunto" });

    const value = getOrderDataFieldValue(order.order_data, field);
    const meta = getInlineAttachmentMeta(value, field);
    if (!meta) return res.status(404).json({ error: "El adjunto no existe o ya no está disponible" });

    res.json({
      value,
      mime_type: meta.mime_type,
      is_image: meta.is_image,
      is_pdf: meta.is_pdf,
      field
    });
  } catch (err) {
    console.error("Error cargando adjunto de pedido:", err.message);
    res.status(500).json({ error: "Error cargando adjunto" });
  }
});

// ADMIN: USUARIOS
app.get("/api/admin/users", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    let result;
    if (req.isPanelAdmin) {
      result = await pool.query(
        `SELECT u.id, u.name, u.email, u.role, u.balance, COALESCE(u.is_subadmin, false) AS is_subadmin, u.owner_user_id,
                COALESCE(u.is_enabled, TRUE) AS is_enabled,
                activity.last_activity_at,
                COALESCE(activity.movements_2m, 0)::int AS movements_2m,
                owner.name AS owner_name,
                owner.email AS owner_email,
                own_panel.business_name AS owner_panel_name,
                own_panel.id AS owner_panel_id,
                CASE WHEN ap.id IS NULL THEN false ELSE true END AS is_panel_admin,
                CASE WHEN own_panel.id IS NULL THEN false ELSE true END AS belongs_to_panel_owner,
                CASE WHEN ap.id IS NOT NULL THEN 'panel_propietario'
                     WHEN own_panel.id IS NOT NULL AND COALESCE(u.is_subadmin, false) = true THEN 'distribuidor_del_panel'
                     WHEN own_panel.id IS NOT NULL THEN 'vendedor_panel'
                     WHEN COALESCE(u.is_subadmin, false) = true THEN 'admin_distribuidor'
                     WHEN u.role = 'admin' THEN 'admin_global'
                     ELSE 'usuario' END AS account_type
         FROM users u
         LEFT JOIN LATERAL (
           SELECT
             MAX(m.ts) AS last_activity_at,
             COUNT(*) FILTER (WHERE m.ts >= NOW() - INTERVAL '2 months')::int AS movements_2m
           FROM (
             SELECT o.created_at AS ts FROM orders o WHERE o.user_id = u.id
             UNION ALL
             SELECT br.created_at AS ts FROM balance_requests br WHERE br.user_id = u.id
             UNION ALL
             SELECT ar.created_at AS ts FROM account_reports ar WHERE ar.user_id = u.id
           ) m
         ) activity ON TRUE
         LEFT JOIN users owner ON owner.id = u.owner_user_id
         LEFT JOIN admin_panels own_panel ON own_panel.owner_user_id = owner.id
         LEFT JOIN admin_panels ap ON ap.owner_user_id = u.id
         WHERE u.owner_user_id = $1
         ORDER BY u.id DESC`,
        [req.user.id]
      );
    } else {
      result = await pool.query(
        `SELECT u.id, u.name, u.email, u.role, u.balance, COALESCE(u.is_subadmin, false) AS is_subadmin, u.owner_user_id,
              COALESCE(u.is_enabled, TRUE) AS is_enabled,
              activity.last_activity_at,
              COALESCE(activity.movements_2m, 0)::int AS movements_2m,
              owner.name AS owner_name,
              owner.email AS owner_email,
              own_panel.business_name AS owner_panel_name,
              own_panel.id AS owner_panel_id,
              CASE WHEN ap.id IS NULL THEN false ELSE true END AS is_panel_admin,
              CASE WHEN own_panel.id IS NULL THEN false ELSE true END AS belongs_to_panel_owner,
              CASE WHEN ap.id IS NOT NULL THEN 'panel_propietario'
                   WHEN own_panel.id IS NOT NULL AND COALESCE(u.is_subadmin, false) = true THEN 'distribuidor_del_panel'
                   WHEN own_panel.id IS NOT NULL THEN 'vendedor_panel'
                   WHEN COALESCE(u.is_subadmin, false) = true THEN 'admin_distribuidor'
                   WHEN u.role = 'admin' THEN 'admin_global'
                   ELSE 'usuario' END AS account_type
       FROM users u
       LEFT JOIN LATERAL (
         SELECT
           MAX(m.ts) AS last_activity_at,
           COUNT(*) FILTER (WHERE m.ts >= NOW() - INTERVAL '2 months')::int AS movements_2m
         FROM (
           SELECT o.created_at AS ts FROM orders o WHERE o.user_id = u.id
           UNION ALL
           SELECT br.created_at AS ts FROM balance_requests br WHERE br.user_id = u.id
           UNION ALL
           SELECT ar.created_at AS ts FROM account_reports ar WHERE ar.user_id = u.id
         ) m
       ) activity ON TRUE
       LEFT JOIN users owner ON owner.id = u.owner_user_id
       LEFT JOIN admin_panels own_panel ON own_panel.owner_user_id = owner.id
       LEFT JOIN admin_panels ap ON ap.owner_user_id = u.id
       ORDER BY u.id DESC`
      );
    }

    res.json(result.rows);
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error cargando usuarios" });
  }
});


// ============================================================
// REPORTE PRECISO DE ACTIVIDAD DE VENDEDORES
// Clasifica usuarios directos por ventas reales, cargas de saldo
// y último movimiento. No usa el saldo actual como indicador de
// que alguna vez cargaron saldo.
// ============================================================
app.get("/api/admin/user-activity-report", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const panelScope = req.isPanelAdmin;
    const scopeSql = panelScope
      ? `u.owner_user_id = $1`
      : `u.owner_user_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM admin_panels own_ap WHERE own_ap.owner_user_id = u.id)`;
    const params = panelScope ? [req.user.id] : [];

    const result = await pool.query(`
      WITH seller_base AS (
        SELECT
          u.id,
          u.name,
          u.email,
          u.balance,
          u.created_at,
          COALESCE(u.is_enabled, TRUE) AS is_enabled,
          u.owner_user_id
        FROM users u
        WHERE u.role = 'user'
          AND COALESCE(u.is_subadmin, FALSE) = FALSE
          AND ${scopeSql}
      ),
      sales AS (
        SELECT
          o.user_id,
          COUNT(*) FILTER (WHERE lower(COALESCE(o.status,'')) = 'exito')::int AS total_sales,
          COUNT(*) FILTER (
            WHERE lower(COALESCE(o.status,'')) = 'exito'
              AND o.created_at >= NOW() - INTERVAL '30 days'
          )::int AS sales_30d,
          MAX(o.created_at) FILTER (WHERE lower(COALESCE(o.status,'')) = 'exito') AS last_sale_at
        FROM orders o
        JOIN seller_base sb ON sb.id = o.user_id
        GROUP BY o.user_id
      ),
      balance_loads AS (
        SELECT
          bl.user_id,
          COUNT(*)::int AS load_events,
          COALESCE(SUM(bl.amount),0)::numeric AS loaded_total,
          MAX(bl.created_at) AS last_load_at
        FROM balance_ledger bl
        JOIN seller_base sb ON sb.id = bl.user_id
        WHERE bl.amount > 0
          AND lower(COALESCE(bl.movement_type,'')) IN ('recarga_admin','solicitud_saldo_aprobada')
        GROUP BY bl.user_id
      ),
      approved_requests AS (
        SELECT
          br.user_id,
          COUNT(*)::int AS approved_request_count,
          COALESCE(SUM(br.amount),0)::numeric AS approved_total,
          MAX(COALESCE(br.reviewed_at, br.created_at)) AS last_approved_load_at
        FROM balance_requests br
        JOIN seller_base sb ON sb.id = br.user_id
        WHERE lower(COALESCE(br.status,'')) = 'aprobado'
        GROUP BY br.user_id
      ),
      activity AS (
        SELECT
          sb.id AS user_id,
          MAX(x.ts) AS last_activity_at
        FROM seller_base sb
        LEFT JOIN LATERAL (
          SELECT o.created_at AS ts, 'Venta'::text AS source
          FROM orders o WHERE o.user_id = sb.id
          UNION ALL
          SELECT br.created_at AS ts, 'Solicitud de saldo'::text AS source
          FROM balance_requests br WHERE br.user_id = sb.id
          UNION ALL
          SELECT ar.created_at AS ts, 'Reporte/falla'::text AS source
          FROM account_reports ar WHERE ar.user_id = sb.id
          UNION ALL
          SELECT bl.created_at AS ts, 'Movimiento de saldo'::text AS source
          FROM balance_ledger bl WHERE bl.user_id = sb.id
        ) x ON TRUE
        GROUP BY sb.id
      ),
      base AS (
        SELECT
          sb.*,
          COALESCE(sa.total_sales,0)::int AS total_sales,
          COALESCE(sa.sales_30d,0)::int AS sales_30d,
          sa.last_sale_at,
          COALESCE(bl.load_events,0)::int AS ledger_load_events,
          COALESCE(bl.loaded_total,0)::numeric AS ledger_loaded_total,
          bl.last_load_at,
          COALESCE(ar.approved_request_count,0)::int AS approved_request_count,
          COALESCE(ar.approved_total,0)::numeric AS approved_total,
          ar.last_approved_load_at,
          ac.last_activity_at,
          CASE
            WHEN COALESCE(bl.load_events,0) > 0 THEN COALESCE(bl.loaded_total,0)
            ELSE COALESCE(ar.approved_total,0)
          END::numeric AS loaded_total,
          CASE
            WHEN COALESCE(bl.load_events,0) > 0 THEN bl.last_load_at
            ELSE ar.last_approved_load_at
          END AS last_load_at_effective,
          CASE
            WHEN COALESCE(bl.load_events,0) > 0 OR COALESCE(ar.approved_request_count,0) > 0 THEN TRUE
            ELSE FALSE
          END AS ever_loaded_balance
        FROM seller_base sb
        LEFT JOIN sales sa ON sa.user_id = sb.id
        LEFT JOIN balance_loads bl ON bl.user_id = sb.id
        LEFT JOIN approved_requests ar ON ar.user_id = sb.id
        LEFT JOIN activity ac ON ac.user_id = sb.id
      )
      SELECT
        b.*,
        CASE
          WHEN b.total_sales = 0 AND NOT b.ever_loaded_balance THEN 'never_registered'
          WHEN b.total_sales = 0 AND b.ever_loaded_balance THEN 'loaded_no_sales'
          WHEN b.total_sales > 0
               AND b.ever_loaded_balance
               AND (b.last_activity_at IS NULL OR b.last_activity_at < NOW() - INTERVAL '30 days')
            THEN 'sold_inactive_30d'
          WHEN b.total_sales > 0 AND b.ever_loaded_balance THEN 'active_or_recent'
          ELSE 'other'
        END AS classification
      FROM base b
      ORDER BY
        CASE
          WHEN b.total_sales = 0 AND NOT b.ever_loaded_balance THEN 1
          WHEN b.total_sales = 0 AND b.ever_loaded_balance THEN 2
          WHEN b.total_sales > 0 AND b.ever_loaded_balance
               AND (b.last_activity_at IS NULL OR b.last_activity_at < NOW() - INTERVAL '30 days') THEN 3
          ELSE 4
        END,
        b.created_at ASC,
        b.id ASC
    `, params);

    const rows = result.rows.map(r => ({
      id: Number(r.id),
      name: r.name || '',
      email: r.email || '',
      balance: Number(r.balance || 0),
      created_at: r.created_at,
      is_enabled: Boolean(r.is_enabled),
      total_sales: Number(r.total_sales || 0),
      sales_30d: Number(r.sales_30d || 0),
      last_sale_at: r.last_sale_at || null,
      loaded_total: Number(r.loaded_total || 0),
      last_load_at: r.last_load_at_effective || null,
      load_events: Number(r.ledger_load_events || r.approved_request_count || 0),
      last_activity_at: r.last_activity_at || null,
      classification: r.classification
    }));

    const summary = {
      never_registered: rows.filter(r => r.classification === 'never_registered').length,
      loaded_no_sales: rows.filter(r => r.classification === 'loaded_no_sales').length,
      sold_inactive_30d: rows.filter(r => r.classification === 'sold_inactive_30d').length,
      active_or_recent: rows.filter(r => r.classification === 'active_or_recent').length,
      other: rows.filter(r => r.classification === 'other').length,
      total_sellers: rows.length
    };

    res.json({ generated_at: new Date().toISOString(), summary, rows });
  } catch (err) {
    console.error('Error reporte actividad vendedores:', err.message);
    res.status(500).json({ error: 'No se pudo generar el reporte de actividad de vendedores.' });
  }
});

app.patch("/api/admin/users/:userId/status", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const userId = Number(req.params.userId);
    const rawEnabled = req.body?.enabled;
    const enabled =
      rawEnabled === true || rawEnabled === "true" || rawEnabled === 1 || rawEnabled === "1"
        ? true
        : rawEnabled === false || rawEnabled === "false" || rawEnabled === 0 || rawEnabled === "0"
          ? false
          : null;

    if (!userId || enabled === null) {
      return res.status(400).json({ error: "ID y estado habilitado son obligatorios" });
    }

    if (userId === Number(req.user.id)) {
      return res.status(400).json({ error: "No puedes deshabilitar tu propio usuario" });
    }

    const targetResult = await pool.query(
      `SELECT id, role, owner_user_id
       FROM users
       WHERE id = $1
       LIMIT 1`,
      [userId]
    );

    const target = targetResult.rows[0];
    if (!target) return res.status(404).json({ error: "Usuario no encontrado" });
    if (target.role === "admin") return res.status(403).json({ error: "No puedes modificar estado de cuentas admin" });

    if (req.isPanelAdmin && Number(target.owner_user_id || 0) !== Number(req.user.id)) {
      return res.status(403).json({ error: "Solo puedes modificar usuarios de tu panel" });
    }

    const result = await pool.query(
      `UPDATE users
       SET is_enabled = $1
       WHERE id = $2
       RETURNING id, name, email, COALESCE(is_enabled, TRUE) AS is_enabled`,
      [enabled, userId]
    );

    res.json({ message: enabled ? "Usuario habilitado correctamente" : "Usuario deshabilitado correctamente", user: result.rows[0] });
  } catch (err) {
    console.error("Error cambiando estado de usuario:", err.message);
    res.status(500).json({ error: "Error cambiando estado del usuario" });
  }
});

app.delete("/api/admin/users/:userId", authMiddleware, adminMiddleware, async (req, res) => {
  const client = await pool.connect();
  try {
    const userId = Number(req.params.userId);
    if (!userId) return res.status(400).json({ error: "ID de usuario inválido" });
    if (userId === Number(req.user.id)) return res.status(400).json({ error: "No puedes eliminar tu propio usuario" });

    await client.query("BEGIN");

    const targetResult = await client.query(
      `SELECT id, role, owner_user_id
       FROM users
       WHERE id = $1
       LIMIT 1`,
      [userId]
    );

    const target = targetResult.rows[0];
    if (!target) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Usuario no encontrado" });
    }

    if (target.role === "admin") {
      await client.query("ROLLBACK");
      return res.status(403).json({ error: "No puedes eliminar cuentas admin" });
    }

    if (req.isPanelAdmin && Number(target.owner_user_id || 0) !== Number(req.user.id)) {
      await client.query("ROLLBACK");
      return res.status(403).json({ error: "Solo puedes eliminar usuarios de tu panel" });
    }

    const usage = await client.query(
      `SELECT
         (SELECT COUNT(*)::int FROM orders WHERE user_id = $1) AS orders_count,
         (SELECT COUNT(*)::int FROM balance_requests WHERE user_id = $1) AS balance_count,
         (SELECT COUNT(*)::int FROM account_reports WHERE user_id = $1) AS reports_count,
         (SELECT COUNT(*)::int FROM balance_ledger WHERE user_id = $1) AS ledger_count,
         (SELECT COUNT(*)::int FROM distributor_earnings_ledger WHERE seller_id = $1 OR distributor_id = $1) AS earnings_count`,
      [userId]
    );

    const counts = usage.rows[0] || {};
    const hasMovements = Number(counts.orders_count || 0) > 0
      || Number(counts.balance_count || 0) > 0
      || Number(counts.reports_count || 0) > 0
      || Number(counts.ledger_count || 0) > 0
      || Number(counts.earnings_count || 0) > 0;
    if (hasMovements) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "No se puede eliminar permanentemente porque este usuario ya tiene historial (ventas, saldo, reportes o movimientos contables). Para conservar la trazabilidad, primero debes deshabilitarlo." });
    }

    await client.query(`DELETE FROM subadmin_reseller_prices WHERE owner_user_id = $1`, [userId]);
    await client.query(`DELETE FROM user_product_prices WHERE user_id = $1`, [userId]);
    await client.query(`DELETE FROM distributor_earnings_state WHERE distributor_id = $1`, [userId]);
    await client.query(`DELETE FROM distributor_earnings_ledger WHERE seller_id = $1 OR distributor_id = $1`, [userId]);
    await client.query(`DELETE FROM balance_ledger WHERE user_id = $1`, [userId]);
    await client.query(`DELETE FROM users WHERE id = $1`, [userId]);

    await client.query("COMMIT");
    res.json({ message: "Usuario eliminado correctamente" });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Error eliminando usuario:", err.message);
    res.status(500).json({ error: "Error eliminando usuario" });
  } finally {
    client.release();
  }
});

// ADMIN: AGREGAR / QUITAR SALDO — VERSIÓN MAESTRA CON LIBRO DE MOVIMIENTOS
app.post("/api/admin/add-balance", authMiddleware, adminMiddleware, mainAdminMiddleware, async (req, res) => {
  const client = await pool.connect();
  try {
    const { user_id, amount, note } = req.body;
    const amountNumber = Number(amount);
    if (!user_id || !Number.isFinite(amountNumber) || amountNumber <= 0) {
      return res.status(400).json({ error: "ID de usuario y cantidad mayor a 0 son obligatorios" });
    }

    await client.query('BEGIN');
    const targetResult = await client.query(
      `SELECT id, name, email, balance, owner_user_id FROM users
       WHERE id = $1 AND ($2::int IS NULL OR owner_user_id = $2)
       FOR UPDATE`,
      [user_id, req.isPanelAdmin ? req.user.id : null]
    );
    const target = targetResult.rows[0];
    if (!target) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: "Usuario no encontrado" });
    }
    const before = Number(target.balance || 0);
    const after = before + amountNumber;
    await client.query(`UPDATE users SET balance = $1 WHERE id = $2`, [after, user_id]);
    await recordBalanceLedger(client, {
      userId: user_id,
      ownerAdminId: req.isPanelAdmin ? req.user.id : null,
      actorUserId: req.user.id,
      movementType: 'recarga_admin', amount: amountNumber,
      balanceBefore: before, balanceAfter: after,
      referenceType: 'admin_adjustment', note: note || 'Saldo agregado por administrador'
    });
    await recordAdminAudit(client, req, {
      action: 'balance_add', entityType: 'user', entityId: user_id,
      summary: `Saldo agregado: $${amountNumber.toFixed(2)}`,
      metadata: { amount: amountNumber, before, after, note: note || '' }
    });
    await client.query('COMMIT');
    res.json({ message: `Saldo agregado correctamente${note ? ": " + note : ""}`, balance_before: before, balance_after: after });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error(err.message);
    res.status(500).json({ error: "Error agregando saldo" });
  } finally { client.release(); }
});

app.post("/api/admin/remove-balance", authMiddleware, adminMiddleware, mainAdminMiddleware, async (req, res) => {
  const client = await pool.connect();
  try {
    const { user_id, amount, note } = req.body;
    const amountNumber = Number(amount);
    if (!user_id || !Number.isFinite(amountNumber) || amountNumber <= 0) {
      return res.status(400).json({ error: "ID de usuario y cantidad mayor a 0 son obligatorios" });
    }

    await client.query('BEGIN');
    const targetResult = await client.query(
      `SELECT id, name, email, balance, owner_user_id FROM users
       WHERE id = $1 AND ($2::int IS NULL OR owner_user_id = $2)
       FOR UPDATE`,
      [user_id, req.isPanelAdmin ? req.user.id : null]
    );
    const target = targetResult.rows[0];
    if (!target) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: "Usuario no encontrado" });
    }
    const before = Number(target.balance || 0);
    if (before < amountNumber) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `Saldo insuficiente para descontar. Saldo actual: $${before.toFixed(2)}` });
    }
    const after = before - amountNumber;
    await client.query(`UPDATE users SET balance = $1 WHERE id = $2`, [after, user_id]);
    await recordBalanceLedger(client, {
      userId: user_id,
      ownerAdminId: req.isPanelAdmin ? req.user.id : null,
      actorUserId: req.user.id,
      movementType: 'retiro_admin', amount: -amountNumber,
      balanceBefore: before, balanceAfter: after,
      referenceType: 'admin_adjustment', note: note || 'Saldo descontado por administrador'
    });
    await recordAdminAudit(client, req, {
      action: 'balance_remove', entityType: 'user', entityId: user_id,
      summary: `Saldo descontado: $${amountNumber.toFixed(2)}`,
      metadata: { amount: amountNumber, before, after, note: note || '' }
    });
    await client.query('COMMIT');
    res.json({ message: `Saldo descontado correctamente${note ? ": " + note : ""}`, balance_before: before, balance_after: after });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error(err.message);
    res.status(500).json({ error: "Error descontando saldo" });
  } finally { client.release(); }
});


// USUARIO: SOLICITAR CARGA DE SALDO
app.post("/api/balance-requests", authMiddleware, async (req, res) => {
  try {
    const userId = req.user.id;
    const { amount, bank, reference, account_holder, proof } = req.body;

    const amountNumber = Number(amount);

    if (!amountNumber || amountNumber <= 0) {
      return res.status(400).json({ error: "El monto debe ser mayor a 0" });
    }

    if (!bank || !reference || !account_holder) {
      return res.status(400).json({ error: "Banco, referencia y titular son obligatorios" });
    }

    const ownerInfo = await getOwnerAndNotificationForUser(userId);

    const insertResult = await pool.query(
      `INSERT INTO balance_requests
       (user_id, amount, bank, reference, account_holder, proof, status, admin_response, owner_admin_id)
       VALUES ($1, $2, $3, $4, $5, $6, 'pendiente', '', $7)
       RETURNING id`,
      [
        userId,
        amountNumber,
        String(bank).trim(),
        String(reference).trim(),
        String(account_holder).trim(),
        String(proof || '').trim(),
        ownerInfo.ownerAdminId
      ]
    );

    const requestId = insertResult.rows[0].id;

    const customerResult = await pool.query(
      `SELECT name, email FROM users WHERE id = $1`,
      [userId]
    );

    const customer = customerResult.rows[0] || {};

    sendBalanceRequestEmail({
      requestId,
      customerName: customer.name || "Cliente",
      customerEmail: customer.email || "Sin correo",
      amount: amountNumber,
      bank,
      reference,
      accountHolder: account_holder,
      proof: proof || "",
      notifyToOverride: ownerInfo.notificationEmail
    });

    res.json({
      message: "Solicitud enviada. El administrador revisará tu transferencia y aprobará el saldo si el pago llegó."
    });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error enviando solicitud de saldo" });
  }
});



// ALIAS COMPATIBLE: SOLICITUD DE SALDO DESDE FRONTEND ANTERIOR
app.post("/api/user/solicitud-saldo", authMiddleware, async (req, res) => {
  try {
    const userId = req.user.id;
    const amountNumber = Number(req.body.monto || req.body.amount || 0);
    const bank = String(req.body.banco || req.body.bank || "").trim();
    const reference = String(req.body.referencia || req.body.reference || "No proporcionada").trim();
    const accountHolder = String(req.body.titular || req.body.account_holder || "").trim();
    const proof = String(req.body.comprobante || req.body.proof || "").trim();

    if (!amountNumber || amountNumber <= 0) {
      return res.status(400).json({ error: "El monto debe ser mayor a 0" });
    }

    if (!bank || !accountHolder) {
      return res.status(400).json({ error: "Banco y nombre de quien transfirió son obligatorios" });
    }

    const ownerInfo = await getOwnerAndNotificationForUser(userId);

    const insertResult = await pool.query(
      `INSERT INTO balance_requests
       (user_id, amount, bank, reference, account_holder, proof, status, admin_response, owner_admin_id)
       VALUES ($1, $2, $3, $4, $5, $6, 'pendiente', '', $7)
       RETURNING id`,
      [userId, amountNumber, bank, reference || "No proporcionada", accountHolder, proof, ownerInfo.ownerAdminId]
    );

    const requestId = insertResult.rows[0].id;
    const customerResult = await pool.query(`SELECT name, email FROM users WHERE id = $1`, [userId]);
    const customer = customerResult.rows[0] || {};

    sendBalanceRequestEmail({
      requestId,
      customerName: customer.name || "Cliente",
      customerEmail: customer.email || "Sin correo",
      amount: amountNumber,
      bank,
      reference: reference || "No proporcionada",
      accountHolder,
      proof,
      notifyToOverride: ownerInfo.notificationEmail
    });

    res.json({ message: "Solicitud enviada. El administrador revisará tu transferencia y aprobará el saldo si el pago llegó." });
  } catch (err) {
    console.error("Error enviando solicitud de saldo:", err.message);
    res.status(500).json({ error: "Error enviando solicitud de saldo" });
  }
});

// USUARIO: MIS SOLICITUDES DE SALDO
app.get("/api/my-balance-requests", authMiddleware, async (req, res) => {
  try {
    const { page, limit, offset } = getPaginationParams(req, 20, 100);
    const status = String(req.query.status || "").trim().toLowerCase();
    const params = [req.user.id, status];

    const totalResult = await pool.query(
      `SELECT COUNT(*)::int AS total
       FROM balance_requests
       WHERE user_id = $1
         AND ($2::text = '' OR lower(COALESCE(status, '')) = $2)`,
      params
    );
    const total = Number(totalResult.rows[0]?.total || 0);

    const result = await pool.query(
      `SELECT id, amount, bank, reference, account_holder,
              CASE WHEN COALESCE(proof, '') <> '' THEN 1 ELSE 0 END AS has_proof,
              status, admin_response, created_at, reviewed_at
       FROM balance_requests
       WHERE user_id = $1
         AND ($2::text = '' OR lower(COALESCE(status, '')) = $2)
       ORDER BY id DESC
       LIMIT $3 OFFSET $4`,
      [...params, limit, offset]
    );

    res.json(buildPaginationPayload(result.rows, page, limit, total));
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error cargando solicitudes de saldo" });
  }
});

app.get("/api/my-balance-requests/:requestId/proof", authMiddleware, async (req, res) => {
  try {
    const requestId = Number(req.params.requestId || 0);
    if (!requestId) return res.status(400).json({ error: "Solicitud inválida" });
    const result = await pool.query(
      `SELECT proof FROM balance_requests WHERE id = $1 AND user_id = $2 LIMIT 1`,
      [requestId, req.user.id]
    );
    const proof = String(result.rows[0]?.proof || "").trim();
    if (!proof) return res.status(404).json({ error: "Esta solicitud no tiene comprobante" });
    const meta = getInlineAttachmentMeta(proof, "proof");
    res.json({ value: proof, mime_type: meta?.mime_type || "", is_image: Boolean(meta?.is_image), is_pdf: Boolean(meta?.is_pdf) });
  } catch (err) {
    console.error("Error cargando comprobante de saldo:", err.message);
    res.status(500).json({ error: "Error cargando comprobante" });
  }
});

// ADMIN: SOLICITUDES DE SALDO
app.get("/api/admin/balance-requests", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { page, limit, offset } = getPaginationParams(req, 20, 100);
    const status = String(req.query.status || "").trim().toLowerCase();
    const ownerId = req.isPanelAdmin ? Number(req.user.id) : null;
    const params = [ownerId, status];
    const whereSql = `WHERE ($1::int IS NULL OR balance_requests.owner_admin_id = $1)
                        AND ($2::text = '' OR lower(COALESCE(balance_requests.status, '')) = $2)`;

    const totalResult = await pool.query(
      `SELECT COUNT(*)::int AS total FROM balance_requests ${whereSql}`,
      params
    );
    const total = Number(totalResult.rows[0]?.total || 0);

    const result = await pool.query(
      `SELECT
        balance_requests.id,
        balance_requests.user_id,
        balance_requests.amount,
        balance_requests.bank,
        balance_requests.reference,
        balance_requests.account_holder,
        CASE WHEN COALESCE(balance_requests.proof, '') <> '' THEN 1 ELSE 0 END AS has_proof,
        balance_requests.status,
        balance_requests.admin_response,
        balance_requests.created_at,
        balance_requests.reviewed_at,
        users.name AS customer_name,
        users.email AS customer_email
       FROM balance_requests
       JOIN users ON balance_requests.user_id = users.id
       ${whereSql}
       ORDER BY balance_requests.id DESC
       LIMIT $3 OFFSET $4`,
      [...params, limit, offset]
    );

    res.json(buildPaginationPayload(result.rows, page, limit, total));
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error cargando solicitudes de saldo" });
  }
});

app.get("/api/admin/balance-requests/:requestId/proof", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const requestId = Number(req.params.requestId || 0);
    if (!requestId) return res.status(400).json({ error: "Solicitud inválida" });
    const ownerId = req.isPanelAdmin ? Number(req.user.id) : null;
    const result = await pool.query(
      `SELECT proof
       FROM balance_requests
       WHERE id = $1 AND ($2::int IS NULL OR owner_admin_id = $2)
       LIMIT 1`,
      [requestId, ownerId]
    );
    const proof = String(result.rows[0]?.proof || "").trim();
    if (!proof) return res.status(404).json({ error: "Esta solicitud no tiene comprobante" });
    const meta = getInlineAttachmentMeta(proof, "proof");
    res.json({ value: proof, mime_type: meta?.mime_type || "", is_image: Boolean(meta?.is_image), is_pdf: Boolean(meta?.is_pdf) });
  } catch (err) {
    console.error("Error cargando comprobante de saldo admin:", err.message);
    res.status(500).json({ error: "Error cargando comprobante" });
  }
});

// ADMIN: APROBAR O RECHAZAR SOLICITUD DE SALDO
app.patch("/api/admin/balance-requests/:requestId/status", authMiddleware, adminMiddleware, async (req, res) => {
  const client = await pool.connect();
  let transactionStarted = false;

  try {
    const requestId = Number(req.params.requestId);
    const rawStatus = String(req.body.status || "").trim().toLowerCase();
    const admin_response = req.body.admin_response || "";

    const statusMap = {
      pendiente: "pendiente",
      aprobado: "aprobado",
      aprobada: "aprobado",
      rechazada: "rechazado",
      rechazado: "rechazado"
    };

    const status = statusMap[rawStatus];

    if (!requestId) {
      return res.status(400).json({ error: "Solicitud inválida" });
    }

    if (!status) {
      return res.status(400).json({ error: "Estado inválido" });
    }

    await client.query("BEGIN");
    transactionStarted = true;

    const requestResult = await client.query(
      `SELECT * FROM balance_requests WHERE id = $1 AND ($2::int IS NULL OR owner_admin_id = $2) FOR UPDATE`,
      [requestId, req.isPanelAdmin ? req.user.id : null]
    );

    const request = requestResult.rows[0];

    if (!request) {
      await client.query("ROLLBACK");
      transactionStarted = false;
      return res.status(404).json({ error: "Solicitud no encontrada" });
    }

    const currentStatus = statusMap[String(request.status || "pendiente").trim().toLowerCase()] || "pendiente";
    const amountNumber = Number(request.amount || 0);

    if (!amountNumber || amountNumber <= 0) {
      await client.query("ROLLBACK");
      transactionStarted = false;
      return res.status(400).json({ error: "La solicitud no tiene un monto válido" });
    }

    if (currentStatus === "aprobado" && status === "aprobado") {
      await client.query("ROLLBACK");
      transactionStarted = false;
      return res.status(400).json({ error: "Esta solicitud ya fue aprobada antes" });
    }

    if (currentStatus === "aprobado" && status !== "aprobado") {
      await client.query("ROLLBACK");
      transactionStarted = false;
      return res.status(400).json({ error: "No se puede cambiar una solicitud ya aprobada para evitar movimientos duplicados" });
    }

    const userResult = await client.query(
      `SELECT id, name, email, balance FROM users WHERE id = $1 FOR UPDATE`,
      [request.user_id]
    );

    const user = userResult.rows[0];

    if (!user) {
      await client.query("ROLLBACK");
      transactionStarted = false;
      return res.status(404).json({ error: "Usuario de la solicitud no encontrado" });
    }

    if (status === "aprobado") {
      const before = Number(user.balance || 0);
      const after = before + amountNumber;
      await client.query(
        `UPDATE users SET balance = $1 WHERE id = $2`,
        [after, request.user_id]
      );
      await recordBalanceLedger(client, {
        userId: request.user_id,
        ownerAdminId: request.owner_admin_id || (req.isPanelAdmin ? req.user.id : null),
        actorUserId: req.user.id,
        movementType: 'solicitud_saldo_aprobada', amount: amountNumber,
        balanceBefore: before, balanceAfter: after,
        referenceType: 'balance_request', referenceId: requestId,
        note: admin_response || `Solicitud de saldo #${requestId} aprobada`
      });
    }

    await client.query(
      `UPDATE balance_requests
       SET status = $1, admin_response = $2, reviewed_at = NOW()
       WHERE id = $3`,
      [status, admin_response || "", requestId]
    );
    await recordAdminAudit(client, req, {
      action: `balance_request_${status}`,
      entityType: 'balance_request', entityId: requestId,
      summary: `Solicitud de saldo #${requestId}: ${status}`,
      metadata: { user_id: request.user_id, amount: amountNumber, status, admin_response: admin_response || '' }
    });

    await client.query("COMMIT");
    transactionStarted = false;

    if (status === "aprobado") {
      await sendDirectUserEmail({
        to: user.email,
        subject: `Saldo aprobado por $${amountNumber.toFixed(2)}`,
        text: `Hola ${user.name || "cliente"}.

Tu solicitud de saldo fue aprobada correctamente.

Monto agregado: $${amountNumber.toFixed(2)}
Respuesta del admin: ${admin_response || "Saldo aprobado y agregado a tu cuenta."}

Ya puedes ingresar a tu panel y realizar tus compras.`
      });

      return res.json({ message: `Solicitud aprobada. Se agregaron $${amountNumber.toFixed(2)} al cliente y se notificó por correo.` });
    }

    if (status === "rechazado") {
      await sendDirectUserEmail({
        to: user.email,
        subject: "Solicitud de saldo rechazada",
        text: `Hola ${user.name || "cliente"}.

Tu solicitud de saldo fue rechazada.

Respuesta del admin: ${admin_response || "Por favor revisa los datos del comprobante o contacta al administrador."}`
      });

      return res.json({ message: "Solicitud rechazada correctamente y se notificó por correo." });
    }

    res.json({ message: "Solicitud actualizada correctamente." });
  } catch (err) {
    if (transactionStarted) {
      try { await client.query("ROLLBACK"); } catch (_) {}
    }
    console.error("Error actualizando solicitud de saldo:", err.message);
    res.status(500).json({ error: "Error actualizando solicitud de saldo" });
  } finally {
    client.release();
  }
});




// ADMIN: NOTIFICAR AL USUARIO SOBRE SOLICITUD DE SALDO
app.post("/api/admin/balance-requests/:requestId/notify", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const requestId = Number(req.params.requestId || 0);

    const result = await pool.query(
      `SELECT br.*, u.name AS customer_name, u.email AS customer_email
       FROM balance_requests br
       JOIN users u ON u.id = br.user_id
       WHERE br.id = $1
         AND ($2::int IS NULL OR br.owner_admin_id = $2)
       LIMIT 1`,
      [requestId, req.isPanelAdmin ? req.user.id : null]
    );

    const row = result.rows[0];
    if (!row) return res.status(404).json({ error: "Solicitud no encontrada" });

    const subject = String(row.status || "").toLowerCase() === "aprobado"
      ? `Saldo aprobado por $${Number(row.amount || 0).toFixed(2)}`
      : "Actualización de solicitud de saldo";

    const text = `Hola ${row.customer_name || "cliente"}.

Tu solicitud de saldo #${row.id} fue actualizada.

Estado: ${row.status || "pendiente"}
Monto: $${Number(row.amount || 0).toFixed(2)}
Respuesta: ${row.admin_response || "Tu solicitud fue revisada por el administrador."}

Entra a tu panel para verificar tu saldo.`;

    const sent = await sendDirectUserEmail({ to: row.customer_email, subject, text });

    res.json({
      message: sent ? "Notificación de saldo enviada al usuario." : "No se pudo enviar correo. Revisa variables de Resend.",
      sent
    });
  } catch (err) {
    console.error("Error notificando saldo:", err.message);
    res.status(500).json({ error: "Error notificando saldo" });
  }
});

// ADMIN: NOTIFICAR AL USUARIO SOBRE REPORTE DE FALLA
app.post("/api/admin/account-reports/:reportId/notify", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const reportId = Number(req.params.reportId || 0);

    const result = await pool.query(
      `SELECT ar.*, u.name AS customer_name, u.email AS customer_email
       FROM account_reports ar
       JOIN users u ON u.id = ar.user_id
       WHERE ar.id = $1
         AND ($2::int IS NULL OR ar.owner_admin_id = $2)
       LIMIT 1`,
      [reportId, req.isPanelAdmin ? req.user.id : null]
    );

    const row = result.rows[0];
    if (!row) return res.status(404).json({ error: "Reporte no encontrado" });

    const text = `Hola ${row.customer_name || "cliente"}.

Tu reporte de falla #${row.id} ya fue atendido.

Correo reportado: ${row.email || ""}
Estado: ${row.status || ""}
Respuesta del admin:

${row.admin_response || "Tu reporte fue revisado por el administrador."}

Entra a tu panel en Respuesta de fallos para ver/copiar los datos.`;

    const sent = await sendDirectUserEmail({
      to: row.customer_email,
      subject: `Tu reporte de falla #${row.id} fue atendido`,
      text
    });

    res.json({
      message: sent ? "Notificación de reporte enviada al usuario." : "No se pudo enviar correo. Revisa variables de Resend.",
      sent
    });
  } catch (err) {
    console.error("Error notificando reporte:", err.message);
    res.status(500).json({ error: "Error notificando reporte" });
  }
});


// USUARIO: CUENTAS REPORTABLES
// Permite seleccionar cuenta exacta cuando un pedido/combo trae varias plataformas.
app.get("/api/reportable-accounts", authMiddleware, async (req, res) => {
  try {
    const result = await pool.query(
      `${ORDER_ACCOUNT_LINKS_CTE}
       SELECT
         pa.id,
         roa.order_id,
         pa.platform,
         pa.product_name,
         pa.account_email,
         pa.profile_name,
         pa.profile_pin,
         pa.delivered_at,
         pa.expires_at,
         pa.official_purchase_date,
         o.created_at AS order_created_at,
         COALESCE(NULLIF(o.product_name_snapshot, ''), p.name, '') AS order_product_name,
         CASE WHEN roa.relation_type = 'replacement' OR EXISTS (
           SELECT 1 FROM account_reports rr
           WHERE rr.order_id = o.id AND rr.replacement_account_id = pa.id
         ) THEN true ELSE false END AS is_replacement
       FROM resolved_order_accounts roa
       JOIN platform_accounts pa ON pa.id = roa.platform_account_id
       JOIN orders o ON o.id = roa.order_id
       LEFT JOIN products p ON p.id = o.product_id
       WHERE o.user_id = $1
         AND o.status = 'exito'
         AND COALESCE(o.refunded,0) = 0
         AND lower(COALESCE(pa.status,'')) NOT IN ('failed','discarded','recovery_pending')
         AND NOT EXISTS (
           SELECT 1
           FROM account_reports replaced_report
           WHERE replaced_report.user_id = $1
             AND replaced_report.order_id = o.id
             AND replaced_report.reported_account_id = pa.id
             AND NULLIF(replaced_report.replacement_account_id, 0) IS NOT NULL
         )
       ORDER BY o.id DESC, pa.id, CASE WHEN roa.relation_type = 'replacement' THEN 0 ELSE 1 END, roa.linked_at DESC`,
      [req.user.id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error("Error cargando cuentas reportables:", err.message);
    res.status(500).json({ error: "Error cargando cuentas reportables" });
  }
});



// USUARIO: REPORTAR PROBLEMA DE CUENTA
async function createAccountReportHandler(req, res) {
  try {
    const userId = req.user.id;
    const reportedAccountId = Number(req.body.reported_account_id || 0);
    const requestedOrderId = Number(req.body.order_id || 0);
    let email = String(req.body.email || req.body.correo || "").trim();
    const issue_type = String(req.body.issue_type || req.body.tipo || "otro").trim();
    const description = String(req.body.description || req.body.explicacion || "").trim();
// --- NUEVO: ATRAPAMOS LA FOTO ---
    const evidence_image = req.body.evidence_image || null;

// 👇 PON ESTE DETECTOR AQUÍ 👇
console.log("📸 FOTO RECIBIDA EN SERVER:", evidence_image ? "SÍ LLEGÓ, longitud: " + evidence_image.length : "NO LLEGÓ NADA");
    // --------------------------------

    if (!description) {
      return res.status(400).json({ error: "La explicación de la falla es obligatoria" });
    }

    let purchase = null;

    if (reportedAccountId > 0) {
      const selectedResult = await pool.query(
        `${ORDER_ACCOUNT_LINKS_CTE}
         SELECT
           o.id AS order_id,
           o.user_id,
           o.amount,
           o.created_at AS order_created_at,
           o.refunded,
           o.assigned_platform_account_id,
           p.id AS product_id,
           COALESCE(NULLIF(o.product_name_snapshot,''), p.name, '') AS product_name,
           p.category AS product_category,
           p.product_type,
           pa.id AS account_id,
           pa.platform,
           pa.product_name AS account_product_name,
           pa.account_email,
           pa.status AS account_status,
           COALESCE(pa.owner_admin_id, o.owner_admin_id) AS owner_admin_id
         FROM resolved_order_accounts roa
         JOIN platform_accounts pa ON pa.id = roa.platform_account_id
         JOIN orders o ON o.id = roa.order_id
         LEFT JOIN products p ON p.id = o.product_id
         WHERE roa.platform_account_id = $1
           AND o.user_id = $2
           AND ($3::int = 0 OR o.id = $3)
           AND o.status = 'exito'
           AND lower(COALESCE(pa.status,'')) NOT IN ('failed','discarded','recovery_pending')
           AND NOT EXISTS (
             SELECT 1
             FROM account_reports replaced_report
             WHERE replaced_report.user_id = $2
               AND replaced_report.order_id = o.id
               AND replaced_report.reported_account_id = pa.id
               AND NULLIF(replaced_report.replacement_account_id, 0) IS NOT NULL
           )
         ORDER BY CASE WHEN pa.id = o.assigned_platform_account_id THEN 0 ELSE 1 END,
                  CASE WHEN roa.relation_type = 'replacement' THEN 0 ELSE 1 END,
                  roa.linked_at DESC,
                  o.id DESC
         LIMIT 1`,
        [reportedAccountId, userId, requestedOrderId]
      );
      purchase = selectedResult.rows[0] || null;
      if (!purchase) {
        return res.status(400).json({ error: "No se encontró ese perfil vigente dentro de tus pedidos o reemplazos." });
      }

      // La relación histórica vive en order_platform_accounts.
      // No modificamos orders.assigned_platform_account_id aquí porque una cuenta
      // reutilizable puede pertenecer legítimamente a muchos pedidos distintos.
      email = purchase.account_email || email;
    }

    if (!email) {
      return res.status(400).json({ error: "Selecciona la cuenta del combo o escribe el correo con falla" });
    }

    if (!purchase) purchase = await findReportedPurchase(pool, userId, email);

    // Si no existe en inventario automático, busca cuentas entregadas manualmente
    // dentro del pedido del usuario. Esto permite reportar cuentas manuales
    // siempre que el correo aparezca en delivered_account_data o admin_response.
    if (!purchase) {
      const manualResult = await pool.query(
        `SELECT
           o.id AS order_id,
           o.user_id,
           o.amount,
           o.created_at AS order_created_at,
           o.refunded,
           p.id AS product_id,
           p.name AS product_name,
           p.category AS product_category,
           manual_account.id AS account_id,
           COALESCE(manual_account.platform,p.name) AS platform,
           COALESCE(manual_account.product_name,p.name) AS account_product_name,
           $2::text AS account_email,
           COALESCE(manual_account.status,'manual') AS account_status,
           manual_account.owner_admin_id
         FROM orders o
         JOIN products p ON p.id = o.product_id
         LEFT JOIN LATERAL (
           SELECT pa.id,pa.platform,pa.product_name,pa.status,pa.owner_admin_id
           FROM platform_accounts pa
           WHERE lower(trim(COALESCE(pa.account_email,'')))=lower(trim($2))
             AND (COALESCE(pa.owner_admin_id,0)=COALESCE(o.owner_admin_id,0) OR pa.owner_admin_id IS NULL)
             AND (pa.assigned_order_id IS NULL OR pa.assigned_order_id=o.id OR COALESCE(pa.reusable,0)=1)
             AND (lower(COALESCE(pa.product_name,pa.platform,''))=lower(COALESCE(p.name,''))
                  OR lower(COALESCE(pa.product_name,pa.platform,'')) LIKE '%'||lower(COALESCE(p.name,''))||'%'
                  OR lower(COALESCE(p.name,'')) LIKE '%'||lower(COALESCE(pa.product_name,pa.platform,''))||'%')
           ORDER BY CASE WHEN pa.assigned_order_id=o.id THEN 0 WHEN pa.status IN ('available','disponible') THEN 1 ELSE 2 END, pa.id DESC
           LIMIT 1
         ) manual_account ON TRUE
         WHERE o.user_id = $1
           AND o.status = 'exito'
           AND (
             COALESCE(o.delivered_account_data, '') ILIKE $3
             OR COALESCE(o.admin_response, '') ILIKE $3
           )
         ORDER BY o.id DESC
         LIMIT 1`,
        [userId, email, `%${email}%`]
      );

      purchase = manualResult.rows[0] || null;
    }

    if (!purchase) {
      return res.status(400).json({
        error: "Solo puedes reportar un correo que hayas comprado y que fue entregado por el sistema o manualmente. Revisa que el correo esté escrito igual al de Mis pedidos."
      });
    }

    // Si el acceso salió del inventario pero la entrega manual no dejó el vínculo,
    // reconstruimos la relación exacta pedido-perfil antes de registrar la falla.
    if (Number(purchase.account_id || 0) > 0) {
      await pool.query(
        `UPDATE platform_accounts
         SET status=CASE WHEN status IN ('available','disponible') THEN 'delivered' ELSE status END,
             assigned_order_id=CASE WHEN assigned_order_id IS NULL OR assigned_order_id=$2 THEN $2 ELSE assigned_order_id END,
             assigned_user_id=CASE WHEN assigned_user_id IS NULL OR assigned_order_id IS NULL OR assigned_order_id=$2 THEN $3 ELSE assigned_user_id END,
             delivered_at=COALESCE(delivered_at,NOW())
         WHERE id=$1 AND (assigned_order_id IS NULL OR assigned_order_id=$2 OR COALESCE(reusable,0)=1)`,
        [purchase.account_id,purchase.order_id,userId]
      );
      await linkOrderPlatformAccount(pool,purchase.order_id,purchase.account_id,userId,'purchase');
    }

// === INICIO DE NUEVA VALIDACIÓN: Bloquear reportes duplicados ===
    const checkDuplicate = Number(purchase.account_id || 0) > 0
      ? await pool.query(
          `SELECT id
           FROM account_reports
           WHERE reported_account_id = $1
             AND user_id = $2
             AND order_id = $3
             AND lower(COALESCE(status, '')) IN ('pendiente', 'en_revision', 'en revisión')
           LIMIT 1`,
          [purchase.account_id, userId, purchase.order_id]
        )
      : { rows: [] };

    if (checkDuplicate.rows.length > 0) {
      return res.status(400).json({ 
        error: "Ya existe un reporte pendiente para este perfil exacto. Cuando se entregue un reemplazo, el perfil nuevo podrá reportarse con su propio ID." 
      });
    }
    // === FIN DE NUEVA VALIDACIÓN ===    

const insertResult = await pool.query(
      `INSERT INTO account_reports
       (user_id, email, issue_type, description, status, admin_response, order_id, reported_account_id, refund_amount, resolution_type, reported_platform, owner_admin_id, evidence_image)
       VALUES ($1, $2, $3, $4, 'pendiente', '', $5, $6, 0, '', $7, $8, $9)
       RETURNING id`,
      [
        userId,
        email,
        issue_type || "otro",
        description,
        purchase.order_id,
        purchase.account_id,
        purchase.platform || purchase.account_product_name || purchase.product_name || "",
        purchase.owner_admin_id || null,
        evidence_image // <-- Aquí inyectamos la foto en la base de datos
      ]
    );

    const reportId = insertResult.rows[0].id;

    await pool.query(`UPDATE account_reports ar
      SET provider_name_snapshot = COALESCE(NULLIF(ma.provider_name,''),'')
      FROM platform_accounts pa
      LEFT JOIN mother_accounts ma ON ma.id = pa.mother_account_id
      WHERE ar.id=$1 AND pa.id=ar.reported_account_id`, [reportId]);

    const customerResult = await pool.query(
      `SELECT name, email FROM users WHERE id = $1`,
      [userId]
    );

    const customer = customerResult.rows[0] || {};

    sendAccountReportEmail({
      reportId,
      customerName: customer.name || "Cliente",
      customerEmail: customer.email || "Sin correo",
      email,
      issueType: issue_type || "otro",
      description
    });


res.json({
      message: evidence_image ? "Reporte registrado correctamente con evidencia adjunta." : "Reporte registrado correctamente.",
      report_id: Number(reportId),
      order_id: Number(purchase.order_id),
      reported_account_id: Number(purchase.account_id || 0)
    });
  } catch (err) {
    console.error("Error enviando reporte de cuenta:", err.message);
    res.status(500).json({ error: "Error enviando reporte de cuenta" });
  }
}


app.post("/api/account-reports", authMiddleware, createAccountReportHandler);
app.post("/api/user/reporte-cuenta", authMiddleware, createAccountReportHandler);

// USUARIO: MIS REPORTES DE CUENTA
app.get("/api/my-account-reports", authMiddleware, async (req, res) => {
  try {
    const { page, limit, offset } = getPaginationParams(req, 20, 100);
    const totalResult = await pool.query(
      `SELECT COUNT(*)::int AS total FROM account_reports WHERE user_id = $1`,
      [req.user.id]
    );
    const total = Number(totalResult.rows[0]?.total || 0);

    const result = await pool.query(
      `SELECT id, email, issue_type, description, status, admin_response, created_at, reviewed_at,
              order_id, reported_account_id, replacement_account_id, refund_amount, resolution_type,
              CASE WHEN COALESCE(evidence_image, '') <> '' THEN 1 ELSE 0 END AS has_evidence
       FROM account_reports
       WHERE user_id = $1
       ORDER BY id DESC
       LIMIT $2 OFFSET $3`,
      [req.user.id, limit, offset]
    );

    res.json(buildPaginationPayload(result.rows, page, limit, total));
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error cargando reportes de cuenta" });
  }
});

app.get("/api/my-account-reports/:reportId/evidence", authMiddleware, async (req, res) => {
  try {
    const reportId = Number(req.params.reportId || 0);
    if (!reportId) return res.status(400).json({ error: "ID de reporte inválido" });
    const result = await pool.query(
      `SELECT evidence_image FROM account_reports WHERE id = $1 AND user_id = $2 LIMIT 1`,
      [reportId, req.user.id]
    );
    const evidence = String(result.rows[0]?.evidence_image || "").trim();
    if (!evidence) return res.status(404).json({ error: "Este reporte no tiene evidencia" });
    const meta = getInlineAttachmentMeta(evidence, "evidence_image");
    res.json({ evidence_image: evidence, mime_type: meta?.mime_type || "", is_image: Boolean(meta?.is_image), is_pdf: Boolean(meta?.is_pdf) });
  } catch (err) {
    console.error("Error cargando evidencia del usuario:", err.message);
    res.status(500).json({ error: "Error cargando evidencia" });
  }
});

// ADMIN: CUENTAS DE COMPRAS PROPIAS ENTREGADAS, REPORTABLES DESDE EL PANEL
// Este endpoint es distinto de la Venta rápida: aquí el administrador es el comprador
// real del pedido (orders.user_id = req.user.id). Se devuelve el ID exacto de cada
// cuenta para que un correo repetido entre plataformas nunca mezcle la trazabilidad.
app.get('/api/admin/my-purchase/order-accounts', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const orderId = Number(req.query.order_id || 0);
    if (!orderId) return res.status(400).json({ error: 'Pedido inválido' });
    const ownerId = req.isPanelAdmin ? Number(req.user.id) : null;
    const result = await pool.query(`
      ${ORDER_ACCOUNT_LINKS_CTE}
      SELECT pa.id, pa.platform, pa.product_name, pa.account_email, pa.account_password,
             pa.profile_name, pa.profile_pin, pa.status, pa.delivered_at, pa.expires_at,
             pa.official_purchase_date, pa.access_url, pa.mother_account_id,
             roa.order_id AS assigned_order_id
      FROM resolved_order_accounts roa
      JOIN platform_accounts pa ON pa.id = roa.platform_account_id
      JOIN orders o ON o.id = roa.order_id
      WHERE roa.order_id = $1
        AND o.user_id = $2
        AND COALESCE(o.admin_quick_sale, FALSE) = FALSE
        AND o.status = 'exito'
        AND ($3::int IS NULL OR o.owner_admin_id = $3 OR pa.owner_admin_id = $3 OR o.user_id = $3)
        AND lower(COALESCE(pa.status, '')) NOT IN ('failed','discarded','recovery_pending')
        AND NOT EXISTS (
          SELECT 1 FROM account_reports ar
          WHERE ar.order_id = o.id
            AND ar.reported_account_id = pa.id
            AND NULLIF(ar.replacement_account_id,0) IS NOT NULL
        )
      ORDER BY CASE WHEN pa.id = o.assigned_platform_account_id THEN 0 ELSE 1 END, roa.linked_at ASC`, [orderId, req.user.id, ownerId]);
    res.json({ order_id: orderId, rows: result.rows });
  } catch (err) {
    console.error('Error cargando cuentas de compra propia del admin:', err.message);
    res.status(500).json({ error: 'No se pudieron cargar las cuentas de esa compra' });
  }
});

// MASTER: CUENTAS ENTREGADAS EN VENTA DIRECTA PARA REPORTAR FALLAS
app.get('/api/admin/master/quick-sale/order-accounts', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const orderId = Number(req.query.order_id || 0);
    if (!orderId) return res.status(400).json({ error: 'Pedido inválido' });
    const ownerId = req.isPanelAdmin ? Number(req.user.id) : null;
    const result = await pool.query(`
      ${ORDER_ACCOUNT_LINKS_CTE}
      SELECT pa.id, pa.platform, pa.product_name, pa.account_email, pa.profile_name, pa.profile_pin,
             pa.status, pa.delivered_at, pa.expires_at, roa.order_id AS assigned_order_id
      FROM resolved_order_accounts roa
      JOIN platform_accounts pa ON pa.id = roa.platform_account_id
      JOIN orders o ON o.id = roa.order_id
      WHERE roa.order_id = $1
        AND o.admin_quick_sale = TRUE
        AND ($2::int IS NULL OR o.owner_admin_id = $2 OR pa.owner_admin_id = $2 OR o.user_id = $2)
        AND lower(COALESCE(pa.status, '')) NOT IN ('failed','discarded','recovery_pending')
        AND NOT EXISTS (
          SELECT 1 FROM account_reports ar
          WHERE ar.order_id = o.id
            AND ar.reported_account_id = pa.id
            AND NULLIF(ar.replacement_account_id,0) IS NOT NULL
        )
      ORDER BY CASE WHEN pa.id = o.assigned_platform_account_id THEN 0 ELSE 1 END, roa.linked_at ASC`, [orderId, ownerId]);
    res.json({ order_id: orderId, rows: result.rows });
  } catch (err) {
    console.error('Error cargando cuentas de venta directa:', err.message);
    res.status(500).json({ error: 'No se pudieron cargar las cuentas de esa venta' });
  }
});

// MASTER: REPORTAR FALLA DE UNA CUENTA VENDIDA DIRECTAMENTE A UN CLIENTE FINAL
app.post('/api/admin/master/direct-account-reports', authMiddleware, adminMiddleware, async (req, res) => {
  const client = await pool.connect();
  try {
    const orderId = Number(req.body?.order_id || 0);
    const accountId = Number(req.body?.reported_account_id || 0);
    const issueType = String(req.body?.issue_type || 'otro').trim().slice(0, 120) || 'otro';
    const description = String(req.body?.description || '').trim().slice(0, 2000);
    const evidenceImage = req.body?.evidence_image ? String(req.body.evidence_image) : '';
    if (!orderId || !accountId) return res.status(400).json({ error: 'Pedido y cuenta son obligatorios' });
    if (!description) return res.status(400).json({ error: 'Describe la falla antes de enviar el reporte' });

    await client.query('BEGIN');
    const ownerId = req.isPanelAdmin ? Number(req.user.id) : null;
    const result = await client.query(`
      ${ORDER_ACCOUNT_LINKS_CTE}
      SELECT o.id AS order_id, o.user_id, o.owner_admin_id, o.status, o.admin_quick_sale,
             o.order_data, o.product_id, COALESCE(NULLIF(o.product_name_snapshot,''),p.name,'') AS product_name,
             p.category AS product_category,
             pa.id AS account_id, pa.platform, pa.product_name AS account_product_name,
             pa.account_email, pa.profile_name, pa.profile_pin, pa.status AS account_status,
             pa.owner_admin_id AS account_owner_admin_id, ma.provider_name
      FROM resolved_order_accounts roa
      JOIN orders o ON o.id = roa.order_id
      LEFT JOIN products p ON p.id = o.product_id
      JOIN platform_accounts pa ON pa.id = roa.platform_account_id
      LEFT JOIN mother_accounts ma ON ma.id = pa.mother_account_id
      WHERE o.id = $1
        AND o.admin_quick_sale = TRUE
        AND ($2::int IS NULL OR o.owner_admin_id = $2 OR pa.owner_admin_id = $2 OR o.user_id = $2)
        AND roa.platform_account_id = $3
        AND lower(COALESCE(pa.status,'')) NOT IN ('failed','discarded','recovery_pending')
        AND NOT EXISTS (
          SELECT 1 FROM account_reports ar
          WHERE ar.order_id = o.id AND ar.reported_account_id = pa.id
            AND NULLIF(ar.replacement_account_id,0) IS NOT NULL
        )
      LIMIT 1 FOR UPDATE OF o, pa`, [orderId, ownerId, accountId]);
    const row = result.rows[0];
    if (!row) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No se encontró esa cuenta dentro de una venta directa administrada por ti' });
    }
    // Las cuentas reutilizables pueden conservar estado 'available'/'disponible'
    // después de una venta, pero siguen ligadas al pedido y son reportables.
    // No debemos exigir exclusivamente 'delivered' para estos casos.
    // La relación con el pedido es la fuente de verdad. Una compra reutilizable
    // puede conservar 'available', una compra normal puede quedar en 'delivered',
    // y registros históricos pueden tener otro estado operativo. Lo único que
    // debemos impedir aquí son cuentas ya descartadas o en recuperación.
    const blockedReportStatuses = new Set(['failed','discarded','recovery_pending']);
    if (blockedReportStatuses.has(String(row.account_status || '').toLowerCase())) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Esa cuenta ya fue marcada como fallida, descartada o está en recuperación.' });
    }

    const duplicate = await client.query(`
      SELECT id, status FROM account_reports
      WHERE direct_customer_report = TRUE
        AND order_id = $1
        AND reported_account_id = $2
        AND lower(COALESCE(status,'')) IN ('pendiente','proveedor_reportado')
      ORDER BY id DESC LIMIT 1`, [orderId, accountId]);
    if (duplicate.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: `Ya existe un reporte abierto (#${duplicate.rows[0].id}) para esa cuenta` });
    }

    let orderData = {};
    try { orderData = typeof row.order_data === 'string' ? JSON.parse(row.order_data || '{}') : (row.order_data || {}); } catch (_) {}
    const customerName = String(orderData._cliente_final_nombre || '').trim().slice(0, 160) || 'Cliente final';
    const customerPhone = String(orderData._cliente_final_whatsapp || '').trim().slice(0, 80);
    const customerEmail = String(orderData._cliente_final_email || '').trim().slice(0, 180);
    const reportOwner = row.owner_admin_id != null ? Number(row.owner_admin_id) : (req.isPanelAdmin ? Number(req.user.id) : null);

    const insert = await client.query(`
      INSERT INTO account_reports
        (user_id, email, issue_type, description, status, admin_response, order_id,
         reported_account_id, refund_amount, resolution_type, reported_platform, owner_admin_id,
         evidence_image, direct_customer_report, direct_customer_name, direct_customer_phone, direct_customer_email,
         provider_name_snapshot)
      VALUES ($1,$2,$3,$4,'pendiente','',$5,$6,0,'',$7,$8,$9,TRUE,$10,$11,$12,$13)
      RETURNING id, created_at`, [
        req.user.id,
        row.account_email || '',
        issueType,
        description,
        orderId,
        accountId,
        row.platform || row.account_product_name || row.product_name || '',
        reportOwner,
        evidenceImage,
        customerName,
        customerPhone,
        customerEmail,
        String(row.provider_name || '').trim()
      ]);
    const reportId = Number(insert.rows[0].id);
    await client.query('COMMIT');
    res.json({
      message: `Reporte #${reportId} creado. Quedó pendiente de reportar al proveedor.`,
      report_id: reportId,
      customer_name: customerName,
      customer_phone: customerPhone,
      customer_email: customerEmail,
      product_name: row.product_name,
      account_id: accountId
    });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error('Error creando reporte directo:', err.message);
    res.status(500).json({ error: 'No se pudo registrar el reporte de falla' });
  } finally { client.release(); }
});

// ADMIN: REPORTES DE CUENTA
app.get("/api/admin/account-reports", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { page, limit, offset } = getPaginationParams(req, 20, 100);
    const ownerId = req.isPanelAdmin ? Number(req.user.id) : null;
    const scopeSql = `($1::int IS NULL OR account_reports.owner_admin_id = $1 OR account_reports.user_id = $1 OR account_reports.user_id IN (SELECT id FROM users WHERE owner_user_id = $1) OR (account_reports.direct_customer_report = TRUE AND EXISTS (SELECT 1 FROM orders scoped_direct_order WHERE scoped_direct_order.id = account_reports.order_id AND scoped_direct_order.admin_quick_sale = TRUE AND scoped_direct_order.owner_admin_id = $1)))`;

    const totalsResult = await pool.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE lower(COALESCE(account_reports.status, '')) = 'pendiente')::int AS pending_total,
              COUNT(*) FILTER (WHERE account_reports.provider_reported_at IS NOT NULL)::int AS provider_reports_total,
              COUNT(*) FILTER (WHERE account_reports.provider_responded_at IS NOT NULL)::int AS provider_responses_total,
              COUNT(*) FILTER (WHERE account_reports.provider_reported_at IS NOT NULL AND account_reports.provider_responded_at IS NULL)::int AS provider_pending_total,
              COUNT(*) FILTER (WHERE lower(COALESCE(account_reports.provider_outcome,'')) = 'cuenta_reemplazo')::int AS provider_replacements_total,
              COUNT(*) FILTER (WHERE lower(COALESCE(account_reports.provider_outcome,'')) = 'reembolso')::int AS provider_refunds_total,
              COUNT(*) FILTER (WHERE lower(COALESCE(account_reports.provider_outcome,'')) = 'sin_solucion')::int AS provider_no_solution_total
       FROM account_reports
       WHERE ${scopeSql}`,
      [ownerId]
    );
    const total = Number(totalsResult.rows[0]?.total || 0);
    const pendingTotal = Number(totalsResult.rows[0]?.pending_total || 0);
    const providerSummary = {
      reports: Number(totalsResult.rows[0]?.provider_reports_total || 0),
      responses: Number(totalsResult.rows[0]?.provider_responses_total || 0),
      pending: Number(totalsResult.rows[0]?.provider_pending_total || 0),
      replacements: Number(totalsResult.rows[0]?.provider_replacements_total || 0),
      refunds: Number(totalsResult.rows[0]?.provider_refunds_total || 0),
      no_solution: Number(totalsResult.rows[0]?.provider_no_solution_total || 0)
    };

    const result = await pool.query(
      `SELECT
        account_reports.id,
        account_reports.user_id,
        account_reports.email,
        account_reports.issue_type,
        account_reports.description,
        account_reports.status,
        account_reports.admin_response,
        account_reports.created_at,
        account_reports.reviewed_at,
        account_reports.order_id,
        account_reports.reported_account_id,
        account_reports.replacement_account_id,
        account_reports.refund_amount,
        account_reports.resolution_type,
        CASE WHEN COALESCE(account_reports.evidence_image, '') <> '' THEN 1 ELSE 0 END AS has_evidence,
        COALESCE(NULLIF(account_reports.direct_customer_name, ''), users.name) AS customer_name,
        COALESCE(NULLIF(account_reports.direct_customer_email, ''), users.email) AS customer_email,
        account_reports.direct_customer_phone,
        account_reports.direct_customer_report,
        account_reports.provider_name_snapshot,
        account_reports.provider_reported_at,
        account_reports.provider_responded_at,
        account_reports.provider_response,
        account_reports.provider_outcome,
        account_reports.provider_outcome_note,
        account_reports.provider_refund_amount,
        account_reports.provider_replacement_details,
        account_reports.provider_response_updated_at,
        CASE WHEN account_reports.provider_reported_at IS NOT NULL THEN ROUND((EXTRACT(EPOCH FROM (COALESCE(account_reports.provider_responded_at, NOW()) - account_reports.provider_reported_at))/3600.0)::numeric, 1) ELSE NULL END AS provider_response_hours,
        CASE WHEN account_reports.provider_reported_at IS NOT NULL THEN ROUND((EXTRACT(EPOCH FROM (account_reports.provider_reported_at - account_reports.created_at))/3600.0)::numeric, 1) ELSE NULL END AS report_to_provider_hours,
        orders.amount AS order_amount,
        orders.created_at AS order_created_at,
        products.name AS product_name,
        products.category AS product_category,
        platform_accounts.platform AS platform,
        platform_accounts.product_name AS account_product_name,
        platform_accounts.account_email AS current_account_email,
        platform_accounts.account_password AS current_account_password,
        platform_accounts.profile_name AS account_profile_name,
        platform_accounts.profile_pin AS account_profile_pin,
        platform_accounts.status AS account_status,
        platform_accounts.assigned_order_id AS account_original_order_id
       FROM account_reports
       JOIN users ON account_reports.user_id = users.id
       LEFT JOIN orders ON orders.id = account_reports.order_id
       LEFT JOIN products ON products.id = orders.product_id
       LEFT JOIN platform_accounts ON platform_accounts.id = account_reports.reported_account_id
       WHERE ${scopeSql}
       ORDER BY account_reports.id DESC
       LIMIT $2 OFFSET $3`,
      [ownerId, limit, offset]
    );

    res.json(buildPaginationPayload(result.rows, page, limit, total, { pendingTotal, providerSummary }));
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error cargando reportes de cuenta" });
  }
});

app.get("/api/admin/account-reports/:reportId/evidence", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const reportId = Number(req.params.reportId || 0);
    if (!reportId) return res.status(400).json({ error: "ID de reporte inválido" });
    const ownerId = req.isPanelAdmin ? Number(req.user.id) : null;
    const result = await pool.query(
      `SELECT evidence_image
       FROM account_reports
       WHERE id = $1
         AND ($2::int IS NULL OR owner_admin_id = $2 OR user_id = $2 OR user_id IN (SELECT id FROM users WHERE owner_user_id = $2))
       LIMIT 1`,
      [reportId, ownerId]
    );

    const evidence = String(result.rows[0]?.evidence_image || "").trim();
    if (!evidence) return res.status(404).json({ error: "Este reporte no tiene evidencia adjunta" });
    const meta = getInlineAttachmentMeta(evidence, "evidence_image");
    res.json({ evidence_image: evidence, mime_type: meta?.mime_type || "", is_image: Boolean(meta?.is_image), is_pdf: Boolean(meta?.is_pdf) });
  } catch (err) {
    console.error("Error cargando evidencia de reporte:", err.message);
    res.status(500).json({ error: "Error cargando evidencia" });
  }
});


// CUENTAS DEL PEDIDO DE UN REPORTE
// CUENTAS DEL PEDIDO DE UN REPORTE
app.get("/api/admin/account-reports/:reportId/order-accounts", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const reportId = Number(req.params.reportId || 0);
    const reportResult = await pool.query(
      `SELECT id, order_id, reported_account_id, replacement_account_id
       FROM account_reports WHERE id = $1 LIMIT 1`,
      [reportId]
    );
    const report = reportResult.rows[0];
    if (!report || !report.order_id) return res.status(404).json({ error: "Reporte sin pedido ligado" });

    const accountsResult = await pool.query(
      `SELECT pa.id, pa.platform, pa.product_name, pa.account_email, pa.profile_name, pa.profile_pin,
              pa.status, pa.delivered_at,
              CASE WHEN opa.relation_type='replacement' OR EXISTS(
                SELECT 1 FROM account_reports rr WHERE rr.order_id=opa.order_id AND rr.replacement_account_id=pa.id
              ) THEN true ELSE false END AS is_replacement
       FROM order_platform_accounts opa
       JOIN platform_accounts pa ON pa.id = opa.platform_account_id
       WHERE opa.order_id = $1
         AND lower(COALESCE(pa.status,'')) NOT IN ('failed','discarded','recovery_pending')
       ORDER BY CASE WHEN pa.id = $2 THEN 0 WHEN opa.relation_type='replacement' THEN 1 ELSE 2 END,
                opa.id ASC`,
      [report.order_id, Number(report.reported_account_id || 0)]
    );

    res.json({
      report_id: report.id,
      order_id: report.order_id,
      reported_account_id: report.reported_account_id,
      replacement_account_id: report.replacement_account_id || null,
      accounts: accountsResult.rows
    });
  } catch (err) {
    console.error("Error cargando cuentas del reporte:", err.message);
    res.status(500).json({ error: "Error cargando cuentas del reporte" });
  }
});

// OPCIONES DE REEMPLAZO PARA REPORTE
app.get("/api/admin/account-reports/:reportId/replacement-options", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const reportId = req.params.reportId;
    const selectedAccountId = Number(req.query.reported_account_id || 0);

    const reportResult = await pool.query(
      `SELECT ar.*, o.owner_admin_id AS order_owner_admin_id,
              p.name AS product_name, p.category AS product_category,
              pa.platform, pa.product_name AS account_product_name, pa.account_email,
              COALESCE(ar.owner_admin_id, o.owner_admin_id, pa.owner_admin_id, p.owner_admin_id) AS resolved_owner_admin_id
       FROM account_reports ar
       JOIN orders o ON o.id = ar.order_id
       JOIN products p ON p.id = o.product_id
       LEFT JOIN platform_accounts pa ON pa.id = COALESCE(NULLIF(ar.reported_account_id,0), NULLIF($2,0))
       WHERE ar.id = $1
         AND (pa.id IS NULL OR EXISTS (SELECT 1 FROM order_platform_accounts opa WHERE opa.order_id = ar.order_id AND opa.platform_account_id = pa.id))
       LIMIT 1`,
      [reportId, selectedAccountId]
    );

    const report = reportResult.rows[0];
    if (!report) return res.status(404).json({ error: "Reporte no encontrado" });

    const ownerAdminId = report.resolved_owner_admin_id || null;
    const platform = report.platform || report.account_product_name || report.reported_platform || report.product_name || report.product_category || "";
    const failedAccountEmail = String(report.account_email || "").trim();

    const optionsResult = await pool.query(
      `SELECT id, platform, product_name, account_email, profile_name, profile_pin, created_at
       FROM platform_accounts
       WHERE status = 'available'
         AND (
           $3::text = ''
           OR lower(regexp_replace(trim(COALESCE(account_email, '')), '\\s+', '', 'g')) <>
              lower(regexp_replace(trim($3), '\\s+', '', 'g'))
         )
         AND (
           lower(platform) = lower($1)
           OR lower(product_name) = lower($1)
           OR lower(platform) LIKE '%' || lower($1) || '%'
           OR lower($1) LIKE '%' || lower(platform) || '%'
           OR lower(product_name) LIKE '%' || lower($1) || '%'
           OR lower($1) LIKE '%' || lower(product_name) || '%'
         )
         AND (
           owner_admin_id = $2
           OR owner_admin_id IS NULL
           OR owner_admin_id = 0
           OR $2::int IS NULL
         )
       ORDER BY id ASC
       LIMIT 30`,
      [platform, ownerAdminId, failedAccountEmail]
    );

    res.json({ report_id: reportId, platform, options: optionsResult.rows });
  } catch (err) {
    console.error("Error cargando opciones de reemplazo:", err.message);
    res.status(500).json({ error: "Error cargando opciones de reemplazo" });
  }
});


// ADMIN: REEMPLAZAR CUENTA REPORTADA (CON CÁLCULO DE DÍAS RESTANTES)
app.post("/api/admin/account-reports/:reportId/replace", authMiddleware, adminMiddleware, async (req, res) => {
  const client = await pool.connect();
  let transactionStarted = false;

  try {
    const reportId = req.params.reportId;
    const {
      manual,
      account_email,
      account_password,
      profile_name,
      profile_pin,
      access_url,
      extra_data,
      official_purchase_date,
      reported_account_id,
      replacement_account_id,
      replacement_reason,
      previous_account_action
    } = req.body || {};

    await client.query("BEGIN");
    transactionStarted = true;

    const selectedReportedAccountId = Number(reported_account_id || 0);

    const reportResult = await client.query(
      `${ORDER_ACCOUNT_LINKS_CTE}
       SELECT ar.*, o.amount, o.product_id, o.created_at AS order_created_at,
              o.delivered_account_data AS original_delivered_account_data,
              o.owner_admin_id AS order_owner_admin_id,
              p.name AS product_name, p.category AS product_category,
              p.owner_admin_id AS product_owner_admin_id,
              pa.id AS matched_reported_account_id,
              pa.platform, pa.product_name AS account_product_name, pa.account_email,
              pa.owner_admin_id AS reported_account_owner_admin_id,
              pa.mother_account_id AS reported_mother_account_id,
              pa.official_purchase_date AS reported_official_purchase_date,
              pa.expires_at AS reported_expires_at,
              COALESCE(opa.purchase_date,roa.purchase_date) AS linked_purchase_date, COALESCE(opa.expires_at,roa.expires_at) AS linked_expires_at,
              (((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date) AS warranty_purchase_date,
              ((((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date) + 28) AS warranty_expiration_date,
              COALESCE(NULLIF(ar.reported_account_id, 0), NULLIF($2::int, 0)) AS resolved_reported_account_id,
              COALESCE(ar.owner_admin_id, o.owner_admin_id, p.owner_admin_id, pa.owner_admin_id) AS resolved_owner_admin_id
       FROM account_reports ar
       JOIN orders o ON o.id = ar.order_id
       JOIN products p ON p.id = o.product_id
       LEFT JOIN platform_accounts pa
         ON pa.id = COALESCE(NULLIF(ar.reported_account_id, 0), NULLIF($2::int, 0))
       LEFT JOIN resolved_order_accounts roa ON roa.order_id=ar.order_id AND roa.platform_account_id=pa.id
       LEFT JOIN order_platform_accounts opa ON opa.order_id=ar.order_id AND opa.platform_account_id=pa.id
       WHERE ar.id = $1 AND (pa.id IS NULL OR roa.platform_account_id IS NOT NULL)
       FOR UPDATE OF ar, o`,
      [reportId, selectedReportedAccountId]
    );

    const report = reportResult.rows[0];

    if (!report) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Reporte no encontrado" });
    }

    if (!report.order_id) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Este reporte no está ligado a un pedido" });
    }

    if (!Number(report.resolved_reported_account_id || 0) || !Number(report.matched_reported_account_id || 0)) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "No se pudo identificar el perfil exacto reportado dentro de este pedido" });
    }

    // La garantía nunca se reinicia al reemplazar. Primero recuperamos la fecha
    // que quedó escrita en el mensaje de la entrega original (por correo/perfil);
    // después usamos las fechas históricas estructuradas como respaldo.
    // Resolver el ID antes de cualquier consulta que pueda reparar el vínculo original.
    // Evita ReferenceError por zona temporal muerta cuando sí se detecta la fecha en el mensaje.
    const resolvedReportedAccountId = Number(report.resolved_reported_account_id || 0);
    const deliveryMessagePurchaseDate = parseOriginalDeliveryDateFromMessage(
      report.original_delivered_account_data,
      report.account_email
    );
    const warrantyPurchaseDate = deliveryMessagePurchaseDate
      || report.linked_purchase_date
      || report.reported_official_purchase_date
      || report.warranty_purchase_date
      || report.order_created_at;
    // Los productos con sufijo NM conservan N x 28 días desde la compra original, incluso al reemplazar.
    const warrantyExpirationDate = addServiceDaysToDate(warrantyPurchaseDate, getProductWarrantyDays(report.product_name))
      || report.linked_expires_at
      || report.reported_expires_at
      || report.warranty_expiration_date;
    if (deliveryMessagePurchaseDate) {
      // Repara la relación original para que trazabilidad y futuros reemplazos
      // lean las mismas fechas exactas sin borrar ni alterar el historial del pedido.
      await client.query(
        `UPDATE order_platform_accounts
         SET purchase_date = $3::date, expires_at = $4::date
         WHERE order_id = $1 AND platform_account_id = $2
           AND COALESCE(relation_type,'purchase') <> 'returned_inventory'`,
        [report.order_id, resolvedReportedAccountId, warrantyPurchaseDate, warrantyExpirationDate]
      );
    }
    const expirationForMessage = warrantyExpirationDate ? normalizeServiceDate(warrantyExpirationDate) : null;
    const now = new Date();
    const msPerDay = 24 * 60 * 60 * 1000;
    const daysRemaining = expirationForMessage && !Number.isNaN(expirationForMessage.getTime())
      ? Math.max(0, Math.ceil((expirationForMessage.getTime() - now.getTime()) / msPerDay))
      : 0;

    const ownerAdminId = report.resolved_owner_admin_id || null;
    const failedAccountOwnerAdminId = Number(report.reported_account_owner_admin_id || 0) || null;
    const failedAccountEmail = String(report.account_email || "").trim();
    const replacementProductName = report.account_product_name || report.product_name || "";
    const replacementPlatform = report.platform || report.product_category || report.product_name || "";
    const validReplacementReasons = new Set(['mother_failure','profile_failure','customer_device','other']);
    const reason = validReplacementReasons.has(String(replacement_reason || '')) ? String(replacement_reason) : 'other';
    const validPreviousActions = new Set(['return_inventory','keep_blocked','mark_failed']);
    const previousAction = validPreviousActions.has(String(previous_account_action || '')) ? String(previous_account_action) : 'keep_blocked';

    let newAccount = null;

    if (manual === true || manual === "true") {
      const cleanEmail = String(account_email || "").trim();
      const cleanPassword = String(account_password || "").trim();

      if (!cleanEmail || !cleanPassword) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Correo y contraseña de la cuenta nueva son obligatorios" });
      }

      const insertAccountResult = await client.query(
        `INSERT INTO platform_accounts
         (platform, product_name, account_email, account_password, profile_name, profile_pin,
          extra_data, access_url, status, assigned_order_id, assigned_user_id, delivered_at, owner_admin_id, expires_at, official_purchase_date, entry_source)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'delivered',$9,$10,NOW(),$11,$12,$13,'manual_replacement')
         RETURNING *`,
        [
          replacementPlatform,
          replacementProductName,
          cleanEmail,
          cleanPassword,
          String(profile_name || "").trim(),
          String(profile_pin || "").trim(),
          String(extra_data || "").trim(),
          String(access_url || "").trim(),
          report.order_id,
          report.user_id,
          ownerAdminId,
          warrantyExpirationDate,
          warrantyPurchaseDate
        ]
      );

      newAccount = insertAccountResult.rows[0];
      await linkOrderPlatformAccount(client, report.order_id, newAccount.id, report.user_id, 'replacement', warrantyPurchaseDate, warrantyExpirationDate);
    } else {
      let availableResult;

      if (Number(replacement_account_id || 0) > 0) {
        availableResult = await client.query(
          `SELECT * FROM platform_accounts
           WHERE id = $1 AND status = 'available'
             AND (
               $4::text = ''
               OR lower(regexp_replace(trim(COALESCE(account_email, '')), '\\s+', '', 'g')) <>
                  lower(regexp_replace(trim($4), '\\s+', '', 'g'))
             )
             AND (lower(platform) = lower($2) OR lower(product_name) = lower($2) OR lower(platform) LIKE '%' || lower($2) || '%' OR lower($2) LIKE '%' || lower(platform) || '%' OR lower(product_name) LIKE '%' || lower($2) || '%' OR lower($2) LIKE '%' || lower(product_name) || '%')
             AND (owner_admin_id = $3 OR owner_admin_id IS NULL OR owner_admin_id = 0 OR $3::int IS NULL)
           LIMIT 1 FOR UPDATE`,
          [Number(replacement_account_id), replacementPlatform, ownerAdminId, failedAccountEmail]
        );
      } else {
        availableResult = await client.query(
          `SELECT * FROM platform_accounts
           WHERE status = 'available'
             AND (
               $3::text = ''
               OR lower(regexp_replace(trim(COALESCE(account_email, '')), '\\s+', '', 'g')) <>
                  lower(regexp_replace(trim($3), '\\s+', '', 'g'))
             )
             AND (lower(platform) = lower($1) OR lower(product_name) = lower($1) OR lower(platform) LIKE '%' || lower($1) || '%' OR lower($1) LIKE '%' || lower(platform) || '%' OR lower(product_name) LIKE '%' || lower($1) || '%' OR lower($1) LIKE '%' || lower(product_name) || '%')
             AND (owner_admin_id = $2 OR owner_admin_id IS NULL OR owner_admin_id = 0 OR $2::int IS NULL)
           ORDER BY id ASC LIMIT 1 FOR UPDATE SKIP LOCKED`,
          [replacementPlatform, ownerAdminId, failedAccountEmail]
        );
      }

      newAccount = availableResult.rows[0];

      if (!newAccount) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "No hay cuenta disponible válida para esa plataforma. Puedes capturar una cuenta manual." });
      }

      const deliveredReplacementResult = await client.query(
        `UPDATE platform_accounts
         SET status = 'delivered',
             assigned_order_id = $1,
             assigned_user_id = $2,
             delivered_at = NOW(),
             expires_at = $4,
             official_purchase_date = $5
         WHERE id = $3
         RETURNING *`,
        [report.order_id, report.user_id, newAccount.id, warrantyExpirationDate, warrantyPurchaseDate]
      );
      newAccount = deliveredReplacementResult.rows[0] || newAccount;
      await linkOrderPlatformAccount(client, report.order_id, newAccount.id, report.user_id, 'replacement', warrantyPurchaseDate, warrantyExpirationDate);
    }
// Solo descontar stock cuando se toma una cuenta del inventario
if (!(manual === true || manual === "true")) {
  await client.query(
    `UPDATE products
     SET stock = stock - 1
     WHERE id = $1 AND stock > 0`,
    [report.product_id]
  );
}


      // ----------------------------------------------

    let failedGroupResult = { reportedAccountMarked: 0, availableSiblingsMarked: 0, totalMarked: 0, accountIds: [], motherAccountId: report.reported_mother_account_id || null, cycleDate: null };
    if (reason === 'mother_failure') {
      failedGroupResult = await markFailedAccountEmailGroup(client, { reportedAccountId: resolvedReportedAccountId, accountEmail: failedAccountEmail, ownerAdminId: failedAccountOwnerAdminId, scope: 'mother' });
    } else if (reason === 'profile_failure') {
      failedGroupResult = await markFailedAccountEmailGroup(client, { reportedAccountId: resolvedReportedAccountId, accountEmail: failedAccountEmail, ownerAdminId: failedAccountOwnerAdminId, scope: 'profile' });
    } else if (reason === 'customer_device') {
      if (previousAction === 'return_inventory') {
        await client.query(`UPDATE order_platform_accounts SET relation_type='returned_inventory' WHERE order_id=$1 AND platform_account_id=$2`, [report.order_id, resolvedReportedAccountId]);
        await client.query(`UPDATE platform_accounts SET status='available', assigned_order_id=NULL, assigned_user_id=NULL, delivered_at=NULL, official_purchase_date=NULL, expires_at=NULL WHERE id=$1`, [resolvedReportedAccountId]);
      } else if (previousAction === 'mark_failed') {
        await client.query(`UPDATE platform_accounts SET status='failed' WHERE id=$1`, [resolvedReportedAccountId]);
      } else {
        await client.query(`UPDATE platform_accounts SET status='recovery_pending' WHERE id=$1`, [resolvedReportedAccountId]);
      }
    } else {
      await client.query(`UPDATE platform_accounts SET status='recovery_pending' WHERE id=$1`, [resolvedReportedAccountId]);
    }

    const currentDeliveryState = await getCurrentOrderDeliveryState(client, report.order_id);
    const deliveredAccountData = currentDeliveryState.deliveredAccountData;
    if (!deliveredAccountData) {
      await client.query("ROLLBACK");
      transactionStarted = false;
      return res.status(500).json({ error: "No se pudo reconstruir la entrega vigente del pedido" });
    }

    await client.query(
      `UPDATE orders
       SET assigned_platform_account_id = $1,
           delivered_account_data = $2,
           admin_response = $2,
           status = 'exito',
           owner_admin_id = COALESCE(owner_admin_id, $4)
       WHERE id = $3`,
      [newAccount.id, deliveredAccountData, report.order_id, ownerAdminId]
    );

    await client.query(
      `UPDATE account_reports
       SET reported_account_id = COALESCE(NULLIF(reported_account_id, 0), $5),
           replacement_account_id = $1,
           owner_admin_id = COALESCE(owner_admin_id, $4),
           status = 'reemplazo',
           resolution_type = 'reemplazo',
           replacement_reason = $6,
           previous_account_action = $7,
           admin_response = $2,
           reviewed_at = NOW()
       WHERE id = $3`,
      [
        newAccount.id,
        `Cuenta reemplazada correctamente (Días restantes: ${daysRemaining}).\n\n${deliveredAccountData}`,
        reportId,
        ownerAdminId,
        resolvedReportedAccountId,
        reason,
        reason === 'customer_device' ? previousAction : (reason === 'mother_failure' ? 'mother_quarantine' : reason === 'profile_failure' ? 'profile_failed' : 'keep_blocked')
      ]
    );

    await client.query("COMMIT");
    transactionStarted = false;

    const baseMessage = manual === true || manual === "true"
      ? "Cuenta manual agregada y reemplazada correctamente"
      : "Cuenta reemplazada correctamente";
    const siblingMessage = failedGroupResult.availableSiblingsMarked > 0 ? ` Se retiraron también ${failedGroupResult.availableSiblingsMarked} perfil(es) disponibles de la misma cuenta madre.` : '';
    const dispositionMessage = reason === 'customer_device' ? (previousAction === 'return_inventory' ? ' El acceso anterior se devolvió al inventario.' : previousAction === 'mark_failed' ? ' El acceso anterior quedó marcado como fallido.' : ' El acceso anterior quedó en cuarentena para revisión.') : reason === 'profile_failure' ? ' Solo se bloqueó el perfil reportado.' : reason === 'mother_failure' ? ' Se aplicó bloqueo a la cuenta madre y sus perfiles disponibles.' : ' El acceso anterior quedó bloqueado para revisión.';

    res.json({
      message: `${baseMessage}.${siblingMessage}${dispositionMessage}`.replace("correctamente..", "correctamente."),
      replacement_reason: reason,
      previous_account_action: previousAction,
      delivered_account_data: deliveredAccountData,
      platform_account_id: newAccount.id,
      reported_account_id: resolvedReportedAccountId,
      replacement_account_id: newAccount.id,
      failed_email_group: {
        email: failedAccountEmail,
        mother_account_id: failedGroupResult.motherAccountId || null,
        cycle_date: failedGroupResult.cycleDate || null,
        reported_account_marked: failedGroupResult.reportedAccountMarked,
        available_siblings_marked: failedGroupResult.availableSiblingsMarked,
        total_marked: failedGroupResult.totalMarked
      },
      failed_account_group: {
        mother_account_id: failedGroupResult.motherAccountId || null,
        cycle_date: failedGroupResult.cycleDate || null,
        reported_account_marked: failedGroupResult.reportedAccountMarked,
        available_siblings_marked: failedGroupResult.availableSiblingsMarked,
        total_marked: failedGroupResult.totalMarked
      }
    });
  } catch (err) {
    if (transactionStarted) {
      try { await client.query("ROLLBACK"); } catch (_) {}
    }
    console.error("Error reemplazando cuenta:", err.message);
    res.status(500).json({ error: "Error reemplazando cuenta" });
  } finally {
    client.release();
  }
});
// ADMIN: REEMBOLSO PROPORCIONAL POR DÍAS RESTANTES
app.post("/api/admin/account-reports/:reportId/refund-proportional", authMiddleware, adminMiddleware, async (req, res) => {
  const client = await pool.connect();
  let transactionStarted = false;

  try {
    const reportId = req.params.reportId;
    await client.query("BEGIN");
    transactionStarted = true;

    const reportResult = await client.query(
      `SELECT ar.*, o.amount, o.created_at AS order_created_at, o.refunded
       FROM account_reports ar
       JOIN orders o ON o.id = ar.order_id
       WHERE ar.id = $1
         AND ($2::int IS NULL OR ar.owner_admin_id = $2 OR o.owner_admin_id = $2 OR ar.user_id = $2 OR ar.user_id IN (SELECT id FROM users WHERE owner_user_id = $2))
       FOR UPDATE`,
      [reportId, req.isPanelAdmin ? req.user.id : null]
    );

    const report = reportResult.rows[0];

    if (!report) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Reporte no encontrado" });
    }

    if (!report.order_id || !report.reported_account_id) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Este reporte no está ligado a un pedido entregado automáticamente" });
    }

    if (Number(report.refund_amount || 0) > 0 || String(report.resolution_type || "") === "reembolso" || Number(report.refunded || 0) === 1) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Este reporte o pedido ya tiene reembolso aplicado" });
    }

    const purchaseDate = new Date(report.order_created_at);
    const now = new Date();
    const msPerDay = 24 * 60 * 60 * 1000;
    const daysUsed = Math.max(0, Math.min(28, Math.ceil((now - purchaseDate) / msPerDay)));
    const daysRemaining = Math.max(0, 28 - daysUsed);
    const amountPaid = Number(report.amount || 0);
    const refundAmount = Math.round(((amountPaid / 28) * daysRemaining) * 100) / 100;

    if (refundAmount <= 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "No hay días restantes para reembolsar" });
    }

    const refundBalanceResult = await client.query(
      `UPDATE users SET balance = balance + $1 WHERE id = $2 RETURNING balance`,
      [refundAmount, report.user_id]
    );
    const refundAfter = Number(refundBalanceResult.rows[0]?.balance || 0);
    await recordBalanceLedger(client, {
      userId: report.user_id, ownerAdminId: report.owner_admin_id || null, actorUserId: req.user.id,
      movementType: 'reembolso_proporcional', amount: refundAmount,
      balanceBefore: refundAfter - refundAmount, balanceAfter: refundAfter,
      referenceType: 'account_report', referenceId: reportId,
      note: `Reembolso proporcional del reporte #${reportId}`
    });

    await client.query(
      `UPDATE orders SET refunded = 1 WHERE id = $1`,
      [report.order_id]
    );

    const distributorEarningsAdjustment = await recordDistributorRefundEarningAdjustment(client, {
      orderId: report.order_id,
      reportId,
      refundAmount,
      referenceKey: `refund-report:${Number(reportId)}`,
      note: `Reembolso proporcional del reporte #${Number(reportId)} · $${refundAmount.toFixed(2)}`
    });

    await markFailedAccountEmailGroup(client, {
      reportedAccountId: report.reported_account_id
    });

    await client.query(
      `UPDATE account_reports
       SET status = 'reembolso',
           resolution_type = 'reembolso',
           refund_amount = $1,
           admin_response = $2,
           reviewed_at = NOW()
       WHERE id = $3`,
      [refundAmount, `Reembolso proporcional aplicado: $${refundAmount.toFixed(2)}. Días usados: ${daysUsed}. Días restantes: ${daysRemaining}.${distributorEarningsAdjustment ? ` Ajuste de ganancia del distribuidor: $${Math.abs(Number(distributorEarningsAdjustment.adjustment_amount || 0)).toFixed(2)} (${Number(distributorEarningsAdjustment.refund_ratio || 0).toFixed(2)}%).` : ''}`, reportId]
    );

    await client.query("COMMIT");
    transactionStarted = false;

    const adjustmentValue = distributorEarningsAdjustment ? Math.abs(Number(distributorEarningsAdjustment.adjustment_amount || 0)) : 0;
    res.json({
      message: `Reembolso aplicado por $${refundAmount.toFixed(2)}${adjustmentValue > 0 ? ` · Ganancia distribuidor ajustada: -$${adjustmentValue.toFixed(2)}` : ''}`,
      refund_amount: refundAmount,
      days_used: daysUsed,
      days_remaining: daysRemaining,
      distributor_earnings_adjustment: distributorEarningsAdjustment || null
    });
  } catch (err) {
    if (transactionStarted) {
      try { await client.query("ROLLBACK"); } catch (_) {}
    }
    console.error("Error aplicando reembolso proporcional:", err.message);
    res.status(500).json({ error: "Error aplicando reembolso proporcional" });
  } finally {
    client.release();
  }
});

// ADMIN: REEMBOLSO COMPLETO (monto total pagado)
app.post("/api/admin/account-reports/:reportId/refund-full", authMiddleware, adminMiddleware, async (req, res) => {
  const client = await pool.connect();
  let transactionStarted = false;

  try {
    const reportId = req.params.reportId;
    await client.query("BEGIN");
    transactionStarted = true;

    const reportResult = await client.query(
      `SELECT ar.*, o.amount, o.created_at AS order_created_at, o.refunded
       FROM account_reports ar
       JOIN orders o ON o.id = ar.order_id
       WHERE ar.id = $1
         AND ($2::int IS NULL OR ar.owner_admin_id = $2 OR o.owner_admin_id = $2 OR ar.user_id = $2 OR ar.user_id IN (SELECT id FROM users WHERE owner_user_id = $2))
       FOR UPDATE`,
      [reportId, req.isPanelAdmin ? req.user.id : null]
    );

    const report = reportResult.rows[0];

    if (!report) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Reporte no encontrado" });
    }

    if (!report.order_id || !report.reported_account_id) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Este reporte no está ligado a un pedido entregado automáticamente" });
    }

    if (Number(report.refund_amount || 0) > 0 || String(report.resolution_type || "") === "reembolso" || Number(report.refunded || 0) === 1) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Este reporte o pedido ya tiene reembolso aplicado" });
    }

    const amountPaid = Number(report.amount || 0);
    if (amountPaid <= 0) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Monto inválido para reembolso" });
    }

    // Aplicar reembolso completo y registrarlo en el libro maestro
    const fullRefundBalanceResult = await client.query(`UPDATE users SET balance = balance + $1 WHERE id = $2 RETURNING balance`, [amountPaid, report.user_id]);
    const fullRefundAfter = Number(fullRefundBalanceResult.rows[0]?.balance || 0);
    await recordBalanceLedger(client, {
      userId: report.user_id, ownerAdminId: report.owner_admin_id || null, actorUserId: req.user.id,
      movementType: 'reembolso_completo', amount: amountPaid,
      balanceBefore: fullRefundAfter - amountPaid, balanceAfter: fullRefundAfter,
      referenceType: 'account_report', referenceId: reportId,
      note: `Reembolso completo del reporte #${reportId}`
    });

    await client.query(`UPDATE orders SET refunded = 1 WHERE id = $1`, [report.order_id]);

    const distributorEarningsAdjustment = await recordDistributorRefundEarningAdjustment(client, {
      orderId: report.order_id,
      reportId,
      refundAmount: amountPaid,
      referenceKey: `refund-report:${Number(reportId)}`,
      note: `Reembolso completo del reporte #${Number(reportId)} · $${amountPaid.toFixed(2)}`
    });

    await markFailedAccountEmailGroup(client, {
      reportedAccountId: report.reported_account_id
    });

    await client.query(
      `UPDATE account_reports
       SET status = 'reembolso',
           resolution_type = 'reembolso',
           refund_amount = $1,
           admin_response = $2,
           reviewed_at = NOW()
       WHERE id = $3`,
      [amountPaid, `Reembolso completo aplicado: $${amountPaid.toFixed(2)}${distributorEarningsAdjustment ? ` · Ajuste de ganancia del distribuidor: $${Math.abs(Number(distributorEarningsAdjustment.adjustment_amount || 0)).toFixed(2)}` : ''}`, reportId]
    );

    await client.query("COMMIT");
    transactionStarted = false;

    const adjustmentValue = distributorEarningsAdjustment ? Math.abs(Number(distributorEarningsAdjustment.adjustment_amount || 0)) : 0;
    res.json({
      message: `Reembolso completo aplicado por $${amountPaid.toFixed(2)}${adjustmentValue > 0 ? ` · Ganancia distribuidor ajustada: -$${adjustmentValue.toFixed(2)}` : ''}`,
      refund_amount: amountPaid,
      distributor_earnings_adjustment: distributorEarningsAdjustment || null
    });
  } catch (err) {
    if (transactionStarted) {
      try { await client.query("ROLLBACK"); } catch (_) {}
    }
    console.error("Error aplicando reembolso completo:", err.message);
    res.status(500).json({ error: "Error aplicando reembolso completo" });
  } finally {
    client.release();
  }
});

// ADMIN: REGISTRAR / EDITAR RESPUESTA DEL PROVEEDOR
app.patch("/api/admin/account-reports/:reportId/provider-response", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const reportId = Number(req.params.reportId || 0);
    const ownerId = req.isPanelAdmin ? Number(req.user.id) : null;
    const note = String(req.body?.provider_response || '').trim().slice(0, 2000);
    const rawDate = String(req.body?.provider_responded_at || '').trim();
    const outcome = String(req.body?.provider_outcome || '').trim().toLowerCase();
    const outcomeNote = String(req.body?.provider_outcome_note || '').trim().slice(0, 2000);
    const replacementDetails = String(req.body?.provider_replacement_details || '').trim().slice(0, 1000);
    const refundAmount = Math.max(0, Number(req.body?.provider_refund_amount || 0));

    const validOutcomes = ['', 'cuenta_reemplazo', 'reembolso', 'sin_solucion', 'otro'];
    if (!validOutcomes.includes(outcome)) return res.status(400).json({ error: 'Resultado del proveedor inválido' });
    if (!Number.isFinite(refundAmount)) return res.status(400).json({ error: 'Monto de reembolso inválido' });
    if (!reportId) return res.status(400).json({ error: 'Reporte inválido' });

    let respondedAt = null;
    if (rawDate) {
      const normalized = rawDate.includes('T') ? rawDate : rawDate.replace(' ', 'T');
      const parsed = new Date(normalized);
      if (Number.isNaN(parsed.getTime())) return res.status(400).json({ error: 'Fecha de respuesta inválida' });
      respondedAt = parsed.toISOString();
    }

    const q = await pool.query(`
      UPDATE account_reports ar
      SET provider_responded_at = COALESCE($1::timestamptz, ar.provider_responded_at, NOW()),
          provider_response = $2,
          provider_outcome = $3,
          provider_outcome_note = $4,
          provider_refund_amount = $5,
          provider_replacement_details = $6,
          provider_response_updated_at = NOW(),
          reviewed_at = COALESCE(ar.reviewed_at, NOW())
      WHERE ar.id=$7
        AND ($8::int IS NULL OR ar.owner_admin_id=$8 OR ar.user_id=$8 OR ar.user_id IN (SELECT id FROM users WHERE owner_user_id=$8)
             OR (ar.direct_customer_report=TRUE AND EXISTS (SELECT 1 FROM orders o WHERE o.id=ar.order_id AND o.admin_quick_sale=TRUE AND o.owner_admin_id=$8)))
      RETURNING id, provider_reported_at, provider_responded_at, provider_response,
                provider_outcome, provider_outcome_note, provider_refund_amount,
                provider_replacement_details, provider_response_updated_at`,
      [respondedAt, note, outcome, outcomeNote, refundAmount, replacementDetails, reportId, ownerId]);

    if (!q.rows[0]) return res.status(404).json({ error: 'Reporte no encontrado' });
    res.json({ message:'Respuesta del proveedor guardada', row:q.rows[0] });
  } catch (err) {
    console.error('Error guardando respuesta proveedor:', err.message);
    res.status(500).json({ error:'No se pudo guardar la respuesta del proveedor' });
  }
});

// ADMIN: DAR VEREDICTO A REPORTE DE CUENTA
app.patch("/api/admin/account-reports/:reportId/status", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const reportId = req.params.reportId;
    const { status, admin_response } = req.body;

    const validStatuses = ["pendiente", "proveedor_reportado", "resuelto", "reemplazo", "reembolso"];

    if (!validStatuses.includes(status)) {
      return res.status(400).json({ error: "Veredicto inválido" });
    }

    const ownerId = req.isPanelAdmin ? Number(req.user.id) : null;

    const previousReportResult = await pool.query(
      `SELECT admin_response
       FROM account_reports ar
       WHERE ar.id = $1
         AND ($2::int IS NULL OR ar.owner_admin_id = $2 OR ar.user_id = $2 OR ar.user_id IN (SELECT id FROM users WHERE owner_user_id = $2)
              OR (ar.direct_customer_report = TRUE AND EXISTS (SELECT 1 FROM orders o WHERE o.id=ar.order_id AND o.admin_quick_sale=TRUE AND o.owner_admin_id=$2)))
       LIMIT 1`,
      [reportId, ownerId]
    );

    if (previousReportResult.rowCount === 0) {
      return res.status(404).json({ error: "Reporte no encontrado" });
    }

    const previousReportResponse = String(previousReportResult.rows[0]?.admin_response || "").trim();

    const result = await pool.query(
      `UPDATE account_reports ar
       SET status = $1,
           admin_response = $2,
           reviewed_at = NOW(),
           provider_reported_at = CASE WHEN $1 = 'proveedor_reportado' AND ar.provider_reported_at IS NULL THEN NOW() ELSE ar.provider_reported_at END
       WHERE ar.id = $3
         AND ($4::int IS NULL OR ar.owner_admin_id = $4 OR ar.user_id = $4 OR ar.user_id IN (SELECT id FROM users WHERE owner_user_id = $4)
              OR (ar.direct_customer_report = TRUE AND EXISTS (SELECT 1 FROM orders o WHERE o.id=ar.order_id AND o.admin_quick_sale=TRUE AND o.owner_admin_id=$4)))
       RETURNING id, user_id, email, status, admin_response, order_id`,
      [status, admin_response || "", reportId, ownerId]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ error: "Reporte no encontrado" });
    }

    const updatedReport = result.rows[0];
    let reportEmailNotified = false;
    const reportResponse = String(updatedReport.admin_response || "").trim();

    if (reportResponse && reportResponse !== previousReportResponse) {
      const userResult = await pool.query(
        `SELECT name, email FROM users WHERE id = $1 LIMIT 1`,
        [updatedReport.user_id]
      );
      const reportUser = userResult.rows[0];
      reportEmailNotified = await sendAdminResponseEmail({
        type: "reporte",
        id: updatedReport.id,
        customerName: reportUser?.name,
        customerEmail: reportUser?.email,
        subject: `Respuesta a tu reporte de falla #${updatedReport.id}`,
        status: updatedReport.status,
        response: reportResponse
      });
    }

    res.json({ message: "Veredicto guardado correctamente", email_notified: reportEmailNotified });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error actualizando reporte de cuenta" });
  }
});

// ADMIN: PEDIDOS
app.get("/api/admin/orders", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const pageRaw = Number(req.query.page || 1);
    const limitRaw = Number(req.query.limit || 50);
    const page = Number.isFinite(pageRaw) && pageRaw > 0 ? Math.floor(pageRaw) : 1;
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(200, Math.floor(limitRaw)) : 50;
    const offset = (page - 1) * limit;
    const ownerId = req.isPanelAdmin ? req.user.id : null;

    const totalResult = await pool.query(
      `SELECT COUNT(*)::int AS total
       FROM orders
       WHERE ($1::int IS NULL OR orders.owner_admin_id = $1)`,
      [ownerId]
    );
    const total = Number(totalResult.rows[0]?.total || 0);
    const totalPages = Math.max(1, Math.ceil(total / limit));

    const result = await pool.query(
      `SELECT
        orders.id,
        orders.user_id,
        orders.product_id,
        orders.amount,
        orders.order_data,
        orders.status,
        orders.admin_response,
        orders.delivered_account_data,
        orders.charged,
        orders.refunded,
        orders.created_at,
        orders.product_name_snapshot,
        orders.product_category_snapshot,
        orders.assigned_platform_account_id,
        orders.admin_quick_sale,
        orders.payment_source,
        users.name AS customer_name,
        users.email AS customer_email,
        products.name AS product_name,
        products.category AS product_category,
        products.charge_mode AS charge_mode,
        products.product_type AS product_type
       FROM orders
       JOIN users ON orders.user_id = users.id
       JOIN products ON orders.product_id = products.id
       WHERE ($1::int IS NULL OR orders.owner_admin_id = $1)
       ORDER BY orders.id DESC
       LIMIT $2 OFFSET $3`,
      [ownerId, limit, offset]
    );

    res.json({
      rows: summarizeOrderRowsForList(result.rows),
      page,
      limit,
      total,
      totalPages
    });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error cargando pedidos de admin" });
  }
});


// MASTER V1.5: cola dedicada de pedidos que requieren intervención/entrega del administrador.
app.get('/api/admin/master/manual-deliveries', authMiddleware, adminMiddleware, async (req,res)=>{
  try{
    const ownerId=req.isPanelAdmin ? Number(req.user.id) : null;
    const orderId=Number(req.query.order_id||0)||0;
    const includeClosed=String(req.query.include_closed||'')==='1';
    const limit=Math.min(200,Math.max(1,Number(req.query.limit||100)));
    const result=await pool.query(`
      SELECT o.id,o.user_id,o.product_id,o.amount,o.order_data,o.status,o.admin_response,o.delivered_account_data,
             o.charged,o.refunded,o.created_at,o.product_name_snapshot,o.product_category_snapshot,o.payment_source,o.admin_quick_sale,
             u.name AS customer_name,u.email AS customer_email,COALESCE(u.is_subadmin,false) AS customer_is_distributor,
             du.name AS distributor_name,du.email AS distributor_email,
             p.name AS product_name,p.category AS product_category,p.charge_mode,p.product_type,
             CASE
               WHEN lower(COALESCE(p.product_type,'')) LIKE '%manual%' THEN 'entrega_manual'
               WHEN lower(COALESCE(p.product_type,'')) LIKE '%combo%' THEN 'combo_pendiente'
               ELSE 'revisar_entrega_automatica'
             END AS queue_reason
      FROM orders o
      JOIN users u ON u.id=o.user_id
      LEFT JOIN users du ON du.id=u.owner_user_id AND COALESCE(du.is_subadmin,false)=true
      JOIN products p ON p.id=o.product_id
      WHERE (($1::int IS NULL AND (o.owner_admin_id IS NULL OR o.owner_admin_id=0)) OR o.owner_admin_id=$1)
        AND ($3::boolean=true OR o.status IN ('accion_en_espera','en_proceso','pre_alta','pendiente'))
        AND ($2::int=0 OR o.id=$2)
      ORDER BY
        CASE WHEN lower(COALESCE(p.product_type,'')) LIKE '%manual%' THEN 0 ELSE 1 END,
        o.created_at ASC,o.id ASC
      LIMIT $4`,[ownerId,orderId,includeClosed,limit]);
    const rows=result.rows.map(r=>({
      ...r,
      buyer_type:r.customer_is_distributor ? 'distribuidor' : (r.distributor_name ? 'vendedor_de_distribuidor' : 'vendedor')
    }));
    res.json({rows,total:rows.length});
  }catch(err){
    console.error('Error cola de entregas:',err.message);
    res.status(500).json({error:'No se pudo cargar la cola de pedidos por entregar'});
  }
});

app.get("/api/admin/dashboard-counts", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const ownerId = req.isPanelAdmin ? req.user.id : null;

    const [usersCount, productsCount, ordersCount, inventoryCount, reportsPendingCount, balancePendingCount] = await Promise.all([
      req.isPanelAdmin
        ? pool.query(`SELECT COUNT(*)::int AS total FROM users WHERE owner_user_id = $1`, [req.user.id])
        : pool.query(`SELECT COUNT(*)::int AS total FROM users`),
      req.isPanelAdmin
        ? pool.query(`SELECT COUNT(*)::int AS total FROM products WHERE active = 1 AND owner_admin_id = $1`, [req.user.id])
        : pool.query(`SELECT COUNT(*)::int AS total FROM products WHERE active = 1 AND (owner_admin_id IS NULL OR owner_admin_id = 0)`),
      pool.query(`SELECT COUNT(*)::int AS total FROM orders WHERE ($1::int IS NULL OR owner_admin_id = $1)`, [ownerId]),
      pool.query(`SELECT COUNT(*)::int AS total FROM platform_accounts WHERE status = 'available' AND ($1::int IS NULL AND (owner_admin_id IS NULL OR owner_admin_id = 0) OR owner_admin_id = $1)`, [ownerId]),
      pool.query(`SELECT COUNT(*)::int AS total FROM account_reports WHERE status = 'pendiente' AND ($1::int IS NULL OR owner_admin_id = $1 OR user_id = $1 OR user_id IN (SELECT id FROM users WHERE owner_user_id = $1))`, [ownerId]),
      pool.query(`SELECT COUNT(*)::int AS total FROM balance_requests WHERE status = 'pendiente' AND ($1::int IS NULL OR owner_admin_id = $1)`, [ownerId])
    ]);

    res.json({
      users: Number(usersCount.rows[0]?.total || 0),
      products: Number(productsCount.rows[0]?.total || 0),
      orders: Number(ordersCount.rows[0]?.total || 0),
      inventory: Number(inventoryCount.rows[0]?.total || 0),
      reportsPending: Number(reportsPendingCount.rows[0]?.total || 0),
      balancePending: Number(balancePendingCount.rows[0]?.total || 0)
    });
  } catch (err) {
    console.error("Error dashboard counts:", err.message);
    res.status(500).json({ error: err.message || "Error obteniendo conteos de dashboard" });
  }
});


// ============================================================
// MASTER V1.4: VENTA RAPIDA + BUSCADOR + USUARIO 360 + PROVEEDORES
// ============================================================
async function getScopedAdminCustomer(client, req, userId, { forUpdate = false } = {}) {
  const id = Number(userId || 0);
  if (!id) return null;
  const result = await client.query(
    `SELECT id, name, email, role, balance, COALESCE(is_subadmin,false) AS is_subadmin,
            owner_user_id, COALESCE(is_enabled,true) AS is_enabled, created_at
     FROM users WHERE id=$1 ${forUpdate ? 'FOR UPDATE' : ''}`,
    [id]
  );
  const user = result.rows[0] || null;
  if (!user || user.role === 'admin') return null;
  const context = await getViewerContext(id, client);
  const expectedOwner = req.isPanelAdmin ? Number(req.user.id) : 0;
  const actualOwner = Number(context?.owner_admin_id || 0);
  if (actualOwner !== expectedOwner) return null;
  return { ...user, viewer_context: context };
}

function adminOwnerId(req) {
  return req.isPanelAdmin ? Number(req.user.id) : null;
}

async function listScopedBusinessUsers(req) {
  if (req.isPanelAdmin) {
    const result = await pool.query(`WITH RECURSIVE descendants AS (
                        SELECT id FROM users WHERE id=$1
                        UNION ALL
                        SELECT u.id FROM users u JOIN descendants d ON u.owner_user_id=d.id
                      )
                      SELECT u.id,u.name,u.email,u.balance,COALESCE(u.is_subadmin,false) AS is_subadmin,u.owner_user_id
                      FROM users u
                      WHERE u.id IN (SELECT id FROM descendants)
                        AND u.id<>$1 AND u.role<>'admin' AND COALESCE(u.is_enabled,true)=true
                      ORDER BY lower(COALESCE(u.name,u.email)),u.id`, [req.user.id]);
    return result.rows;
  }
  const result = await pool.query(`WITH RECURSIVE ancestry AS (
                        SELECT u.id AS root_id,u.id AS current_id,u.owner_user_id,0 AS depth FROM users u
                        UNION ALL
                        SELECT a.root_id,p.id,p.owner_user_id,a.depth+1
                        FROM ancestry a JOIN users p ON p.id=a.owner_user_id
                        WHERE a.owner_user_id IS NOT NULL AND a.depth<8
                      ), panel_bound AS (
                        SELECT DISTINCT a.root_id FROM ancestry a JOIN admin_panels ap ON ap.owner_user_id=a.current_id
                      )
                      SELECT u.id,u.name,u.email,u.balance,COALESCE(u.is_subadmin,false) AS is_subadmin,u.owner_user_id
                      FROM users u
                      WHERE u.role<>'admin' AND COALESCE(u.is_enabled,true)=true
                        AND NOT EXISTS (SELECT 1 FROM panel_bound pb WHERE pb.root_id=u.id)
                      ORDER BY lower(COALESCE(u.name,u.email)),u.id`);
  return result.rows;
}

app.get('/api/admin/master/quick-sale/options', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const ownerId = adminOwnerId(req);
    const productsResult = await pool.query(`SELECT p.id,p.name,p.category,p.price,p.cost_price,p.product_type,p.required_fields,p.stock_enabled,
                         ${effectiveStockExpression('p')} AS stock,
                         ${reusableStockFlagExpression('p')} AS reusable_stock
                  FROM products p
                  WHERE p.active=1
                    AND (($1::int IS NULL AND (p.owner_admin_id IS NULL OR p.owner_admin_id=0)) OR p.owner_admin_id=$1)
                  ORDER BY p.category,p.name`, [ownerId]);
    res.json({ products: productsResult.rows });
  } catch (err) {
    console.error('Error opciones venta rápida:', err.message);
    res.status(500).json({ error:'No se pudieron cargar los productos para venta rápida' });
  }
});

app.get('/api/admin/master/quick-sale/quote', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const productId = Number(req.query.product_id || 0);
    if (!productId) return res.status(400).json({ error:'Producto obligatorio' });
    const ownerId = adminOwnerId(req);
    const productResult = await pool.query(
      `SELECT p.*, ${effectiveStockExpression('p')} AS stock, ${reusableStockFlagExpression('p')} AS reusable_stock
       FROM products p WHERE p.id=$1 AND p.active=1
       AND (($2::int IS NULL AND (p.owner_admin_id IS NULL OR p.owner_admin_id=0)) OR p.owner_admin_id=$2)`,
      [productId, ownerId]
    );
    const product = productResult.rows[0];
    if (!product) return res.status(404).json({ error:'Producto no encontrado' });
    const adminResult = await pool.query(`SELECT id,name,email,role,balance,owner_user_id FROM users WHERE id=$1 LIMIT 1`, [req.user.id]);
    const buyer = adminResult.rows[0] || { id:req.user.id, role:'admin', balance:0 };
    const price = normalizeProductType(product.product_type)==='combo_auto'
      ? await calculateComboPrice(pool, buyer, product)
      : Number(product.price || 0);
    res.json({
      customer_mode:'final',
      product:{id:product.id,name:product.name,category:product.category,product_type:normalizeProductType(product.product_type),required_fields:safeJsonArray(product.required_fields),stock:Number(product.stock||0),stock_enabled:Number(product.stock_enabled||0)},
      amount:Number(price||0)
    });
  } catch (err) {
    console.error('Error cotización venta rápida:', err.message);
    res.status(500).json({ error:'No se pudo calcular el precio de la venta' });
  }
});

app.post('/api/admin/master/quick-sale', authMiddleware, adminMiddleware, async (req, res) => {
  const client = await pool.connect();
  try {
    const productId = Number(req.body?.product_id || 0);
    const autoDeliver = !(req.body?.auto_deliver === false || req.body?.auto_deliver === 'false' || req.body?.auto_deliver === 0);
    const markSuccess = !(req.body?.mark_success === false || req.body?.mark_success === 'false' || req.body?.mark_success === 0);
    const paymentMethod = String(req.body?.payment_method || 'externo').trim().slice(0,80);
    const note = String(req.body?.note || '').trim().slice(0,500);
    const orderData = safeJsonObject(req.body?.order_data);
    const finalCustomer = safeJsonObject(req.body?.final_customer);
    const finalCustomerName = String(finalCustomer.name || '').trim().slice(0,160);
    const finalCustomerPhone = String(finalCustomer.phone || '').trim().slice(0,80);
    const finalCustomerEmail = String(finalCustomer.email || '').trim().slice(0,180);
    if (!productId) return res.status(400).json({ error:'Producto obligatorio' });
    if (!finalCustomerName) return res.status(400).json({ error:'Nombre del cliente final obligatorio' });

    await client.query('BEGIN');
    const adminResult = await client.query(`SELECT id,name,email,role,balance,owner_user_id FROM users WHERE id=$1 FOR UPDATE`, [req.user.id]);
    const user = adminResult.rows[0];
    if (!user) { await client.query('ROLLBACK'); return res.status(404).json({ error:'Administrador no encontrado' }); }
    const userId = Number(user.id);
    const ownerId = adminOwnerId(req);
    const productResult = await client.query(
      `SELECT p.*, ${effectiveStockExpression('p')} AS stock, ${reusableStockFlagExpression('p')} AS reusable_stock
       FROM products p
       WHERE p.id=$1 AND p.active=1
         AND (($2::int IS NULL AND (p.owner_admin_id IS NULL OR p.owner_admin_id=0)) OR p.owner_admin_id=$2)
       FOR UPDATE OF p`,
      [productId, ownerId]
    );
    const product = productResult.rows[0];
    if (!product) { await client.query('ROLLBACK'); return res.status(404).json({ error:'Producto no encontrado' }); }

    const productType = normalizeProductType(product.product_type);
    const quoted = productType==='combo_auto'
      ? await calculateComboPrice(client, user, product)
      : Number(product.price || 0);
    const hasOverride = req.body?.amount !== undefined && req.body?.amount !== null && String(req.body.amount).trim() !== '';
    const amount = hasOverride ? Number(req.body.amount) : Number(quoted || 0);
    if (!Number.isFinite(amount) || amount < 0) { await client.query('ROLLBACK'); return res.status(400).json({ error:'Monto inválido' }); }

    const completeOrderData = {
      ...orderData,
      _venta_rapida_admin: true,
      _cliente_final: true,
      ...(finalCustomerName ? {_cliente_final_nombre:finalCustomerName} : {}),
      ...(finalCustomerPhone ? {_cliente_final_whatsapp:finalCustomerPhone} : {}),
      ...(finalCustomerEmail ? {_cliente_final_email:finalCustomerEmail} : {}),
      _metodo_pago: paymentMethod,
      ...(note ? {_nota_admin:note} : {})
    };
    let assignedAccounts = [];
    let deliveredAccountData = '';
    let status = markSuccess ? 'exito' : 'accion_en_espera';
    let productCost = Math.max(0, Number(product.cost_price || 0));

    if (productType === 'combo_auto' && autoDeliver) {
      const items = await getComboItems(client, product.combo_items);
      if (!items.length) { await client.query('ROLLBACK'); return res.status(400).json({ error:'El combo no tiene productos configurados' }); }
      for (const item of items) {
        const account = await findAvailableAccountForProduct(client, item, userId);
        if (!account) { await client.query('ROLLBACK'); return res.status(400).json({ error:`Falta inventario para ${item.name}` }); }
        assignedAccounts.push(account);
      }
      deliveredAccountData = buildComboDeliveredAccountData(assignedAccounts, product.name || '');
      productCost = assignedAccounts.reduce((sum, account, idx) => sum + getPlatformAccountPurchaseCost(account, items[idx]?.cost_price), 0);
      status = 'exito';
    } else if (productType === 'streaming_auto' && autoDeliver) {
      const account = await findAvailableAccountForProduct(client, product, userId);
      if (!account) { await client.query('ROLLBACK'); return res.status(400).json({ error:'No hay una cuenta disponible para entrega automática' }); }
      assignedAccounts = [account];
      deliveredAccountData = buildDeliveredAccountData(account, product.name, product.category, null, product.product_type);
      productCost = getPlatformAccountPurchaseCost(account, product.cost_price);
      status = 'exito';
    } else if ((productType === 'streaming_auto' || productType === 'combo_auto') && !autoDeliver) {
      status = 'accion_en_espera';
    }

    if (productType === 'manual' && Number(product.stock_enabled || 0) === 1 && status === 'exito' && Number(product.stock || 0) <= 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error:'Producto agotado' });
    }

    const orderResult = await client.query(
      `INSERT INTO orders
       (user_id,product_id,amount,order_data,status,admin_response,charged,refunded,assigned_platform_account_id,delivered_account_data,
        product_name_snapshot,product_category_snapshot,product_cost_snapshot,distributor_cost_snapshot,owner_admin_id,payment_source,admin_quick_sale,created_by_admin_id)
       VALUES ($1,$2,$3,$4,$5,$6,0,0,$7,$8,$9,$10,$11,0,$12,$13,true,$14)
       RETURNING id,created_at`,
      [userId,productId,amount,JSON.stringify(completeOrderData),status,deliveredAccountData,
       assignedAccounts[0]?.id || null,deliveredAccountData,product.name||'',product.category||'',productCost,ownerId,
       'external',req.user.id]
    );
    const orderId = Number(orderResult.rows[0].id);

    for (const account of assignedAccounts) {
      const reusable = Number(product.reusable_stock || 0) === 1 && productType !== 'combo_auto';
      await markAccountAsSold(client, account.id, orderId, userId, reusable);
    }
    if (productType === 'manual' && Number(product.stock_enabled || 0) === 1 && status === 'exito') {
      await client.query(`UPDATE products SET stock=stock-1 WHERE id=$1 AND stock>0`, [productId]);
    }
    await recordAdminAudit(client, req, {
      action:'quick_sale_final_customer', entityType:'order', entityId:orderId,
      summary:`Venta a cliente final #${orderId}: ${product.name} · $${amount.toFixed(2)}`,
      metadata:{product_id:productId,amount,auto_deliver:autoDeliver,payment_method:paymentMethod,status,customer_name:finalCustomerName||null,customer_phone:finalCustomerPhone||null}
    });
    await client.query('COMMIT');

    sendNewOrderEmail({orderId,customerName:finalCustomerName||'Cliente final',customerEmail:finalCustomerEmail||'',productName:product.name,amount,orderData:completeOrderData});
    res.json({
      message: assignedAccounts.length ? 'Venta a cliente final registrada y cuenta entregada correctamente' : 'Venta a cliente final registrada correctamente',
      order_id:orderId,status,amount,customer_name:finalCustomerName||'Cliente final',
      immediate_delivery:assignedAccounts.length>0,delivered_account_data:deliveredAccountData
    });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error('Error venta rápida cliente final:', err);
    res.status(500).json({ error:'No se pudo registrar la venta al cliente final' });
  } finally { client.release(); }
});

app.get('/api/admin/master/store-preview/options', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const users = await listScopedBusinessUsers(req);
    res.json({
      viewers: users.map(u => ({
        id:Number(u.id), name:u.name, email:u.email,
        type: u.is_subadmin ? 'Distribuidor' : (u.owner_user_id ? 'Vendedor de distribuidor' : 'Vendedor')
      }))
    });
  } catch (err) {
    console.error('Error opciones vista tienda:', err.message);
    res.status(500).json({ error:'No se pudieron cargar vendedores y distribuidores' });
  }
});

app.get('/api/admin/master/store-preview', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const userId = Number(req.query.user_id || 0);
    let viewer = null;
    if (userId) {
      viewer = await getScopedAdminCustomer(pool, req, userId);
      if (!viewer) return res.status(404).json({ error:'Usuario no encontrado dentro de tu negocio' });
    } else {
      const adminResult = await pool.query(`SELECT id,name,email,role,balance,owner_user_id,COALESCE(is_subadmin,false) AS is_subadmin FROM users WHERE id=$1 LIMIT 1`, [req.user.id]);
      viewer = adminResult.rows[0] || {id:req.user.id,role:'admin',name:'Administrador'};
    }
    const ownerId = adminOwnerId(req);
    const result = await pool.query(`SELECT p.id,p.name,p.description,p.price,p.category,p.required_fields,p.product_type,p.combo_items,p.combo_discount,p.stock_enabled,
                         ${effectiveStockExpression('p')} AS stock,
                         ${reusableStockFlagExpression('p')} AS reusable_stock
                  FROM products p
                  WHERE p.active=1
                    AND (($1::int IS NULL AND (p.owner_admin_id IS NULL OR p.owner_admin_id=0)) OR p.owner_admin_id=$1)
                  ORDER BY p.category,p.name`, [ownerId]);
    const products=[];
    for (const product of result.rows) {
      const effectivePrice = normalizeProductType(product.product_type)==='combo_auto'
        ? await calculateComboPrice(pool, viewer, product)
        : await getEffectiveProductPrice(pool, viewer, product);
      products.push({
        id:Number(product.id), name:product.name, description:product.description||'', category:product.category||'Otros',
        base_price:Number(product.price||0), price:Number(effectivePrice||0), stock:Number(product.stock||0),
        stock_enabled:Number(product.stock_enabled||0), reusable_stock:Number(product.reusable_stock||0), product_type:normalizeProductType(product.product_type)
      });
    }
    const viewerType = !userId ? 'Cliente final / precio base' : (viewer.is_subadmin ? 'Distribuidor' : (viewer.owner_user_id ? 'Vendedor de distribuidor' : 'Vendedor'));
    res.json({ viewer:{id:userId||null,name:userId?(viewer.name||viewer.email):'Cliente final / precio base',email:userId?viewer.email:'',type:viewerType}, products });
  } catch (err) {
    console.error('Error vista previa tienda:', err.message);
    res.status(500).json({ error:'No se pudo cargar la vista de precios' });
  }
});

app.get('/api/admin/master/global-search', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({query:q,users:[],products:[],orders:[],accounts:[],mother_accounts:[],reports:[]});
    const like = `%${q}%`;
    const numericId = /^\d+$/.test(q) ? Number(q) : 0;
    const ownerId = adminOwnerId(req);
    const ownerClause = alias => `((${ownerId===null?'NULL':ownerId}::int IS NULL AND (${alias}.owner_admin_id IS NULL OR ${alias}.owner_admin_id=0)) OR ${alias}.owner_admin_id=${ownerId===null?'NULL':ownerId}::int)`;

    let usersResult;
    if (req.isPanelAdmin) {
      usersResult = await pool.query(`WITH RECURSIVE descendants AS (SELECT id FROM users WHERE id=$1 UNION ALL SELECT u.id FROM users u JOIN descendants d ON u.owner_user_id=d.id)
        SELECT u.id,u.name,u.email,u.balance,COALESCE(u.is_subadmin,false) AS is_subadmin
        FROM users u WHERE u.id IN (SELECT id FROM descendants) AND u.id<>$1 AND u.role<>'admin'
          AND (u.name ILIKE $2 OR u.email ILIKE $2 OR ($3::int>0 AND u.id=$3)) ORDER BY u.id DESC LIMIT 10`, [req.user.id,like,numericId]);
    } else {
      usersResult = await pool.query(`WITH RECURSIVE ancestry AS (
          SELECT u.id root_id,u.id current_id,u.owner_user_id,0 depth FROM users u
          UNION ALL SELECT a.root_id,p.id,p.owner_user_id,a.depth+1 FROM ancestry a JOIN users p ON p.id=a.owner_user_id WHERE a.owner_user_id IS NOT NULL AND a.depth<8
        ), panel_bound AS (SELECT DISTINCT a.root_id FROM ancestry a JOIN admin_panels ap ON ap.owner_user_id=a.current_id)
        SELECT u.id,u.name,u.email,u.balance,COALESCE(u.is_subadmin,false) AS is_subadmin
        FROM users u WHERE u.role<>'admin' AND NOT EXISTS(SELECT 1 FROM panel_bound pb WHERE pb.root_id=u.id)
          AND (u.name ILIKE $1 OR u.email ILIKE $1 OR ($2::int>0 AND u.id=$2)) ORDER BY u.id DESC LIMIT 10`, [like,numericId]);
    }

    const [products, orders, accounts, mothers, reports] = await Promise.all([
      pool.query(`SELECT p.id,p.name,p.category,p.price,p.cost_price,p.active FROM products p WHERE ${ownerClause('p')} AND (p.name ILIKE $1 OR p.category ILIKE $1 OR ($2::int>0 AND p.id=$2)) ORDER BY p.id DESC LIMIT 10`,[like,numericId]),
      pool.query(`SELECT o.id,o.user_id,o.amount,o.status,o.created_at,o.order_data,COALESCE(NULLIF(o.product_name_snapshot,''),p.name,'Producto') AS product_name,u.name AS user_name,u.email AS user_email
                  FROM orders o LEFT JOIN products p ON p.id=o.product_id LEFT JOIN users u ON u.id=o.user_id
                  WHERE ${ownerClause('o')} AND (($2::int>0 AND o.id=$2) OR COALESCE(NULLIF(o.product_name_snapshot,''),p.name,'') ILIKE $1 OR COALESCE(o.order_data,'') ILIKE $1 OR u.name ILIKE $1 OR u.email ILIKE $1)
                  ORDER BY o.id DESC LIMIT 10`,[like,numericId]),
      pool.query(`SELECT pa.id,pa.platform,pa.product_name,pa.account_email,pa.profile_name,pa.status,pa.mother_account_id
                  FROM platform_accounts pa WHERE ${ownerClause('pa')} AND (pa.account_email ILIKE $1 OR pa.product_name ILIKE $1 OR pa.platform ILIKE $1 OR pa.profile_name ILIKE $1 OR ($2::int>0 AND pa.id=$2)) ORDER BY pa.id DESC LIMIT 10`,[like,numericId]),
      pool.query(`SELECT ma.id,ma.product_name,ma.account_email,ma.provider_name,ma.status,ma.expiration_date FROM mother_accounts ma
                  WHERE ${ownerClause('ma')} AND (ma.account_email ILIKE $1 OR ma.product_name ILIKE $1 OR ma.provider_name ILIKE $1 OR ($2::int>0 AND ma.id=$2)) ORDER BY ma.id DESC LIMIT 10`,[like,numericId]),
      pool.query(`SELECT ar.id,ar.user_id,ar.email,ar.issue_type,ar.status,ar.created_at,u.name AS user_name,u.email AS user_email
                  FROM account_reports ar LEFT JOIN users u ON u.id=ar.user_id WHERE ${ownerClause('ar')} AND (ar.email ILIKE $1 OR ar.issue_type ILIKE $1 OR u.name ILIKE $1 OR u.email ILIKE $1 OR ($2::int>0 AND ar.id=$2)) ORDER BY ar.id DESC LIMIT 10`,[like,numericId])
    ]);
    res.json({query:q,users:usersResult.rows,products:products.rows,orders:orders.rows,accounts:accounts.rows,mother_accounts:mothers.rows,reports:reports.rows});
  } catch (err) {
    console.error('Error buscador global:', err.message);
    res.status(500).json({ error:'No se pudo realizar la búsqueda global' });
  }
});

app.get('/api/admin/master/users/:userId/overview', authMiddleware, adminMiddleware, async (req,res)=>{
  try {
    const userId=Number(req.params.userId||0);
    const user=await getScopedAdminCustomer(pool,req,userId);
    if(!user) return res.status(404).json({error:'Usuario no encontrado dentro de tu negocio'});
    const ownerId=adminOwnerId(req);
    const [orderStats, orders, reports, balanceRequests, ledger] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS orders,
                         COUNT(*) FILTER (WHERE o.status='exito')::int AS successful_orders,
                         COUNT(*) FILTER (WHERE o.status IN ('accion_en_espera','en_proceso','pre_alta'))::int AS pending_orders,
                         COALESCE(SUM(o.amount) FILTER (WHERE o.status='exito'),0)::numeric AS revenue,
                         COALESCE(SUM(CASE WHEN EXISTS (
                           SELECT 1 FROM platform_accounts bpa WHERE lower(COALESCE(bpa.entry_source,'')) IN ('bulk_csv','bulk_inferred')
                             AND (bpa.assigned_order_id=o.id OR bpa.id=o.assigned_platform_account_id
                               OR EXISTS(SELECT 1 FROM account_recovery_log arl WHERE arl.order_id=o.id AND arl.account_id=bpa.id))
                         ) THEN COALESCE((SELECT SUM(${effectivePlatformAccountPurchaseCostSql('cpa','cma')}) FROM platform_accounts cpa
                           LEFT JOIN mother_accounts cma ON cma.id=cpa.mother_account_id
                           WHERE cpa.assigned_order_id=o.id OR cpa.id=o.assigned_platform_account_id
                             OR EXISTS(SELECT 1 FROM account_recovery_log arl WHERE arl.order_id=o.id AND arl.account_id=cpa.id)),0)
                         ELSE COALESCE(NULLIF(o.product_cost_snapshot,0),NULLIF(p.cost_price,0),0) END) FILTER (WHERE o.status='exito'),0)::numeric AS cost
                  FROM orders o LEFT JOIN products p ON p.id=o.product_id
                  WHERE o.user_id=$1 AND (($2::int IS NULL AND (o.owner_admin_id IS NULL OR o.owner_admin_id=0)) OR o.owner_admin_id=$2)`,[userId,ownerId]),
      pool.query(`SELECT o.id,o.amount,o.status,o.created_at,o.refunded,o.payment_source,o.admin_quick_sale,
                         COALESCE(NULLIF(o.product_name_snapshot,''),p.name,'Producto') AS product_name,
                         CASE WHEN EXISTS (
                           SELECT 1 FROM platform_accounts bpa WHERE lower(COALESCE(bpa.entry_source,'')) IN ('bulk_csv','bulk_inferred')
                             AND (bpa.assigned_order_id=o.id OR bpa.id=o.assigned_platform_account_id
                               OR EXISTS(SELECT 1 FROM account_recovery_log arl WHERE arl.order_id=o.id AND arl.account_id=bpa.id))
                         ) THEN COALESCE((SELECT SUM(${effectivePlatformAccountPurchaseCostSql('cpa','cma')}) FROM platform_accounts cpa
                           LEFT JOIN mother_accounts cma ON cma.id=cpa.mother_account_id
                           WHERE cpa.assigned_order_id=o.id OR cpa.id=o.assigned_platform_account_id
                             OR EXISTS(SELECT 1 FROM account_recovery_log arl WHERE arl.order_id=o.id AND arl.account_id=cpa.id)),0)
                         ELSE COALESCE(NULLIF(o.product_cost_snapshot,0),NULLIF(p.cost_price,0),0) END AS effective_cost
                  FROM orders o LEFT JOIN products p ON p.id=o.product_id
                  WHERE o.user_id=$1 AND (($2::int IS NULL AND (o.owner_admin_id IS NULL OR o.owner_admin_id=0)) OR o.owner_admin_id=$2)
                  ORDER BY o.id DESC LIMIT 80`,[userId,ownerId]),
      pool.query(`SELECT id,email,issue_type,status,created_at,admin_response FROM account_reports WHERE user_id=$1 AND (($2::int IS NULL AND (owner_admin_id IS NULL OR owner_admin_id=0)) OR owner_admin_id=$2) ORDER BY id DESC LIMIT 20`,[userId,ownerId]),
      pool.query(`SELECT id,amount,status,created_at,reference,bank FROM balance_requests WHERE user_id=$1 AND (($2::int IS NULL AND (owner_admin_id IS NULL OR owner_admin_id=0)) OR owner_admin_id=$2) ORDER BY id DESC LIMIT 20`,[userId,ownerId]),
      pool.query(`SELECT id,movement_type,amount,balance_before,balance_after,reference_type,reference_id,note,created_at FROM balance_ledger WHERE user_id=$1 AND (($2::int IS NULL AND (owner_admin_id IS NULL OR owner_admin_id=0)) OR owner_admin_id=$2) ORDER BY id DESC LIMIT 30`,[userId,ownerId])
    ]);
    const stats=orderStats.rows[0]||{};
    const revenue=Number(stats.revenue||0),cost=Number(stats.cost||0);
    const lastActivity=[...orders.rows,...reports.rows,...balanceRequests.rows,...ledger.rows].map(r=>r.created_at).filter(Boolean).sort((a,b)=>new Date(b)-new Date(a))[0]||user.created_at;
    res.json({
      user:{id:user.id,name:user.name,email:user.email,balance:Number(user.balance||0),is_subadmin:Boolean(user.is_subadmin),owner_user_id:user.owner_user_id,is_enabled:Boolean(user.is_enabled),created_at:user.created_at,last_activity_at:lastActivity},
      summary:{orders:Number(stats.orders||0),successful_orders:Number(stats.successful_orders||0),pending_orders:Number(stats.pending_orders||0),revenue,cost,profit:revenue-cost,reports:reports.rows.length,pending_reports:reports.rows.filter(r=>r.status==='pendiente').length,balance_requests:balanceRequests.rows.length},
      recent_orders:orders.rows.slice(0,15),recent_reports:reports.rows.slice(0,10),recent_balance_requests:balanceRequests.rows.slice(0,10),ledger:ledger.rows
    });
  } catch(err){ console.error('Error usuario 360:',err.message); res.status(500).json({error:'No se pudo cargar la ficha del usuario'}); }
});

app.get('/api/admin/master/suppliers', authMiddleware, adminMiddleware, async (req,res)=>{
  try{
    const ownerId=adminOwnerId(req);
    const result=await pool.query(`WITH agg AS (
        SELECT lower(trim(COALESCE(provider_name,''))) key,COUNT(*)::int mother_accounts,COALESCE(SUM(purchase_cost_total),0)::numeric invested
        FROM mother_accounts WHERE (($1::int IS NULL AND (owner_admin_id IS NULL OR owner_admin_id=0)) OR owner_admin_id=$1) AND trim(COALESCE(provider_name,''))<>'' GROUP BY 1
      ), purchases AS (
        SELECT lower(trim(COALESCE(supplier_name_snapshot,''))) key,COUNT(*)::int purchase_records,COALESCE(SUM(total_amount),0)::numeric purchases_total
        FROM inventory_purchases WHERE (($1::int IS NULL AND (owner_admin_id IS NULL OR owner_admin_id=0)) OR owner_admin_id=$1) GROUP BY 1
      ), service_cases AS (
        SELECT supplier_id,COUNT(*)::int service_cases FROM supplier_service_cases WHERE (($1::int IS NULL AND (owner_admin_id IS NULL OR owner_admin_id=0)) OR owner_admin_id=$1) GROUP BY supplier_id
      ), renewals AS (
        SELECT supplier_id,COUNT(*)::int renewals FROM mother_account_renewals WHERE (($1::int IS NULL AND (owner_admin_id IS NULL OR owner_admin_id=0)) OR owner_admin_id=$1) GROUP BY supplier_id
      ), cash AS (
        SELECT supplier_id,COUNT(*)::int cash_movements FROM admin_cash_movements WHERE (($1::int IS NULL AND (owner_admin_id IS NULL OR owner_admin_id=0)) OR owner_admin_id=$1) GROUP BY supplier_id
      )
      SELECT s.id,trim(s.name) name,s.contact_name,s.phone,s.email,s.notes,COALESCE(s.status,'activo') status,
             COALESCE(a.mother_accounts,0)::int mother_accounts,COALESCE(a.invested,0)::numeric invested,
             COALESCE(p.purchase_records,0)::int purchase_records,COALESCE(p.purchases_total,0)::numeric purchases_total,
             COALESCE(sc.service_cases,0)::int service_cases,COALESCE(r.renewals,0)::int renewals,COALESCE(c.cash_movements,0)::int cash_movements
      FROM suppliers s
      LEFT JOIN agg a ON a.key=lower(trim(s.name)) LEFT JOIN purchases p ON p.key=lower(trim(s.name))
      LEFT JOIN service_cases sc ON sc.supplier_id=s.id LEFT JOIN renewals r ON r.supplier_id=s.id LEFT JOIN cash c ON c.supplier_id=s.id
      WHERE (($1::int IS NULL AND (s.owner_admin_id IS NULL OR s.owner_admin_id=0)) OR s.owner_admin_id=$1)
      ORDER BY lower(trim(s.name))`,[ownerId]);
    const purchases=await pool.query(`SELECT ip.id,ip.purchase_date,ip.supplier_name_snapshot,ip.description,ip.item_count,ip.total_amount,ip.notes,ip.created_at
      FROM inventory_purchases ip WHERE (($1::int IS NULL AND (ip.owner_admin_id IS NULL OR ip.owner_admin_id=0)) OR ip.owner_admin_id=$1)
      ORDER BY ip.purchase_date DESC,ip.id DESC LIMIT 60`,[ownerId]);
    res.json({suppliers:result.rows,purchases:purchases.rows});
  }catch(err){console.error('Error proveedores:',err.message);res.status(500).json({error:'No se pudieron cargar proveedores'});}
});

app.post('/api/admin/master/suppliers', authMiddleware, adminMiddleware, async (req,res)=>{
  const client=await pool.connect();
  try{
    const name=String(req.body?.name||'').trim().slice(0,160);
    if(!name) return res.status(400).json({error:'Nombre del proveedor obligatorio'});
    const ownerId=adminOwnerId(req);
    await client.query('BEGIN');
    const supplierValues=[String(req.body?.contact_name||'').trim().slice(0,160),String(req.body?.phone||'').trim().slice(0,80),String(req.body?.email||'').trim().slice(0,200),String(req.body?.notes||'').trim().slice(0,1000)];
    const existing=await client.query(`SELECT id FROM suppliers WHERE COALESCE(owner_admin_id,0)=COALESCE($1::int,0) AND lower(name)=lower($2) LIMIT 1`,[ownerId,name]);
    const result=existing.rows[0]
      ? await client.query(`UPDATE suppliers SET name=$2,contact_name=$3,phone=$4,email=$5,notes=$6,status='activo',updated_at=NOW() WHERE id=$1 RETURNING *`,[existing.rows[0].id,name,...supplierValues])
      : await client.query(`INSERT INTO suppliers(owner_admin_id,name,contact_name,phone,email,notes,status,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,'activo',NOW(),NOW()) RETURNING *`,[ownerId,name,...supplierValues]);
    await recordAdminAudit(client,req,{action:'supplier_save',entityType:'supplier',entityId:result.rows[0].id,summary:`Proveedor guardado: ${name}`});
    await client.query('COMMIT');
    res.json({message:'Proveedor guardado',supplier:result.rows[0]});
  }catch(err){try{await client.query('ROLLBACK')}catch(_){};console.error('Error guardando proveedor:',err.message);if(String(err.code)==='23505')return res.status(400).json({error:'Ese proveedor ya existe'});res.status(500).json({error:'No se pudo guardar el proveedor'});}finally{client.release();}
});

app.put('/api/admin/master/suppliers/:id', authMiddleware, adminMiddleware, async (req,res)=>{
  const client=await pool.connect();
  try{
    const id=Number(req.params.id||0); if(!id)return res.status(400).json({error:'Proveedor inválido'});
    const ownerId=adminOwnerId(req);
    const name=String(req.body?.name||'').trim().slice(0,160); if(!name)return res.status(400).json({error:'Nombre del proveedor obligatorio'});
    const values=[name,String(req.body?.contact_name||'').trim().slice(0,160),String(req.body?.phone||'').trim().slice(0,80),String(req.body?.email||'').trim().slice(0,200),String(req.body?.notes||'').trim().slice(0,1000)];
    await client.query('BEGIN');
    const current=await client.query(`SELECT id,name FROM suppliers WHERE id=$1 AND (($2::int IS NULL AND (owner_admin_id IS NULL OR owner_admin_id=0)) OR owner_admin_id=$2) FOR UPDATE`,[id,ownerId]);
    if(!current.rows[0]){await client.query('ROLLBACK');return res.status(404).json({error:'Proveedor no encontrado'});}
    const oldName=current.rows[0].name;
    const duplicate=await client.query(`SELECT id FROM suppliers WHERE id<>$1 AND COALESCE(owner_admin_id,0)=COALESCE($2::int,0) AND lower(trim(name))=lower(trim($3)) LIMIT 1`,[id,ownerId,name]);
    if(duplicate.rows[0]){await client.query('ROLLBACK');return res.status(400).json({error:'Ya existe otro proveedor con ese nombre. Puedes borrar el duplicado si no tiene registros o usar otro nombre.'});}
    const updated=await client.query(`UPDATE suppliers SET name=$2,contact_name=$3,phone=$4,email=$5,notes=$6,updated_at=NOW() WHERE id=$1 RETURNING *`,[id,...values]);
    // Corregir el nombre canónico también en los registros que guardan el proveedor como texto.
    await client.query(`UPDATE mother_accounts SET provider_name=$2 WHERE (($3::int IS NULL AND (owner_admin_id IS NULL OR owner_admin_id=0)) OR owner_admin_id=$3) AND lower(trim(COALESCE(provider_name,'')))=lower(trim($1))`,[oldName,name,ownerId]);
    await client.query(`UPDATE inventory_purchases SET supplier_name_snapshot=$2 WHERE (($3::int IS NULL AND (owner_admin_id IS NULL OR owner_admin_id=0)) OR owner_admin_id=$3) AND lower(trim(COALESCE(supplier_name_snapshot,'')))=lower(trim($1))`,[oldName,name,ownerId]);
    await client.query(`UPDATE admin_cash_movements SET supplier_name_snapshot=$2 WHERE (($3::int IS NULL AND (owner_admin_id IS NULL OR owner_admin_id=0)) OR owner_admin_id=$3) AND lower(trim(COALESCE(supplier_name_snapshot,'')))=lower(trim($1))`,[oldName,name,ownerId]);
    await client.query(`UPDATE supplier_service_cases SET supplier_name_snapshot=$2 WHERE (($3::int IS NULL AND (owner_admin_id IS NULL OR owner_admin_id=0)) OR owner_admin_id=$3) AND lower(trim(COALESCE(supplier_name_snapshot,'')))=lower(trim($1))`,[oldName,name,ownerId]);
    await client.query(`UPDATE mother_account_renewals SET supplier_name_snapshot=$2 WHERE (($3::int IS NULL AND (owner_admin_id IS NULL OR owner_admin_id=0)) OR owner_admin_id=$3) AND lower(trim(COALESCE(supplier_name_snapshot,'')))=lower(trim($1))`,[oldName,name,ownerId]);
    await recordAdminAudit(client,req,{action:'supplier_update',entityType:'supplier',entityId:id,summary:`Proveedor corregido: ${oldName} → ${name}`});
    await client.query('COMMIT');
    res.json({message:'Proveedor actualizado',supplier:updated.rows[0]});
  }catch(err){try{await client.query('ROLLBACK')}catch(_){};console.error('Error actualizando proveedor:',err.message);if(String(err.code)==='23505')return res.status(400).json({error:'Ese proveedor ya existe'});res.status(500).json({error:'No se pudo actualizar el proveedor'});}finally{client.release();}
});

app.delete('/api/admin/master/suppliers/:id', authMiddleware, adminMiddleware, async (req,res)=>{
  const client=await pool.connect();
  try{
    const id=Number(req.params.id||0); if(!id)return res.status(400).json({error:'Proveedor inválido'});
    const ownerId=adminOwnerId(req);
    await client.query('BEGIN');
    const supplier=await client.query(`SELECT id,name FROM suppliers WHERE id=$1 AND (($2::int IS NULL AND (owner_admin_id IS NULL OR owner_admin_id=0)) OR owner_admin_id=$2) FOR UPDATE`,[id,ownerId]);
    if(!supplier.rows[0]){await client.query('ROLLBACK');return res.status(404).json({error:'Proveedor no encontrado'});}
    const [ma,pur,cash,cases,ren]=await Promise.all([
      client.query(`SELECT COUNT(*)::int n FROM mother_accounts WHERE supplier_id=$1 OR lower(trim(COALESCE(provider_name,'')))=lower(trim($2))`,[id,supplier.rows[0].name]),
      client.query(`SELECT COUNT(*)::int n FROM inventory_purchases WHERE supplier_id=$1`,[id]),
      client.query(`SELECT COUNT(*)::int n FROM admin_cash_movements WHERE supplier_id=$1`,[id]),
      client.query(`SELECT COUNT(*)::int n FROM supplier_service_cases WHERE supplier_id=$1`,[id]),
      client.query(`SELECT COUNT(*)::int n FROM mother_account_renewals WHERE supplier_id=$1`,[id])
    ]);
    const refs=Number(ma.rows[0].n)+Number(pur.rows[0].n)+Number(cash.rows[0].n)+Number(cases.rows[0].n)+Number(ren.rows[0].n);
    if(refs){await client.query('ROLLBACK');return res.status(409).json({error:`No se puede borrar “${supplier.rows[0].name}” porque tiene ${refs} registro(s) vinculados. Si solo está mal escrito, usa Editar para corregirlo sin perder la trazabilidad.`});}
    await client.query(`DELETE FROM suppliers WHERE id=$1`,[id]);
    await recordAdminAudit(client,req,{action:'supplier_delete',entityType:'supplier',entityId:id,summary:`Proveedor eliminado: ${supplier.rows[0].name}`});
    await client.query('COMMIT');res.json({message:'Proveedor borrado'});
  }catch(err){try{await client.query('ROLLBACK')}catch(_){};console.error('Error borrando proveedor:',err.message);res.status(500).json({error:'No se pudo borrar el proveedor'});}finally{client.release();}
});

app.post('/api/admin/master/inventory-purchases', authMiddleware, adminMiddleware, async (req,res)=>{
  const client=await pool.connect();
  try{
    const ownerId=adminOwnerId(req);
    const supplierId=Number(req.body?.supplier_id||0)||null;
    let supplierName=String(req.body?.supplier_name||'').trim().slice(0,160);
    const total=Number(req.body?.total_amount||0);
    const count=Math.max(1,Math.round(Number(req.body?.item_count||1)));
    if(!Number.isFinite(total)||total<0)return res.status(400).json({error:'Total de compra inválido'});
    await client.query('BEGIN');
    if(supplierId){const s=await client.query(`SELECT id,name FROM suppliers WHERE id=$1 AND (($2::int IS NULL AND (owner_admin_id IS NULL OR owner_admin_id=0)) OR owner_admin_id=$2)`,[supplierId,ownerId]);if(!s.rows[0]){await client.query('ROLLBACK');return res.status(404).json({error:'Proveedor no encontrado'});}supplierName=s.rows[0].name;}
    if(!supplierName){await client.query('ROLLBACK');return res.status(400).json({error:'Selecciona o escribe un proveedor'});}
    const purchase=await client.query(`INSERT INTO inventory_purchases(owner_admin_id,supplier_id,supplier_name_snapshot,purchase_date,description,item_count,total_amount,notes,created_by,created_at)
      VALUES($1,$2,$3,COALESCE($4::date,CURRENT_DATE),$5,$6,$7,$8,$9,NOW()) RETURNING *`,[ownerId,supplierId,supplierName,req.body?.purchase_date||null,String(req.body?.description||'').trim().slice(0,300),count,total,String(req.body?.notes||'').trim().slice(0,1000),req.user.id]);
    await recordAdminAudit(client,req,{action:'inventory_purchase_create',entityType:'inventory_purchase',entityId:purchase.rows[0].id,summary:`Compra a ${supplierName}: $${total.toFixed(2)}`,metadata:{item_count:count,purchase_date:purchase.rows[0].purchase_date}});
    await client.query('COMMIT');res.json({message:'Compra de inventario registrada',purchase:purchase.rows[0]});
  }catch(err){try{await client.query('ROLLBACK')}catch(_){};console.error('Error compra inventario:',err.message);res.status(500).json({error:'No se pudo registrar la compra'});}finally{client.release();}
});



// ============================================================
// MASTER V1.6: INTELIGENCIA DE INVENTARIO + FINANZAS
// ============================================================
app.get('/api/admin/master/inventory-intelligence', authMiddleware, adminMiddleware, mainAdminMiddleware, async (req,res)=>{
  try{
    const localToday = `(NOW() AT TIME ZONE 'America/Mexico_City')::date`;
    const result = await pool.query(`
      WITH velocity AS (
        SELECT o.product_id,
               COALESCE(SUM(GREATEST(COALESCE(o.quantity,1),1)) FILTER (
                 WHERE ((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date >= (${localToday} - 6)
               ),0)::numeric AS sold_7d,
               COALESCE(SUM(GREATEST(COALESCE(o.quantity,1),1)) FILTER (
                 WHERE ((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date >= (${localToday} - 29)
               ),0)::numeric AS sold_30d
        FROM orders o
        WHERE COALESCE(o.owner_admin_id,0)=0
          AND o.status='exito'
          AND COALESCE(o.refunded,0)=0
          AND ((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date >= (${localToday} - 29)
        GROUP BY o.product_id
      )
      SELECT p.id,p.name,p.category,p.product_type,p.stock_enabled,
             ${effectiveStockExpression('p')}::int AS current_stock,
             COALESCE(v.sold_7d,0)::numeric AS sold_7d,
             COALESCE(v.sold_30d,0)::numeric AS sold_30d
      FROM products p
      LEFT JOIN velocity v ON v.product_id=p.id
      WHERE COALESCE(p.owner_admin_id,0)=0
        AND COALESCE(p.active,1)=1
        AND COALESCE(p.stock_enabled,0)=1
        AND lower(trim(COALESCE(p.product_type,'streaming_auto'))) NOT LIKE '%combo%'
      ORDER BY p.name ASC
    `);

    const rows=result.rows.map(row=>{
      const stock=Math.max(0,Number(row.current_stock||0));
      const sold7=Math.max(0,Number(row.sold_7d||0));
      const sold30=Math.max(0,Number(row.sold_30d||0));
      const avg7=sold7/7;
      const avg30=sold30/30;
      // Damos mayor peso a la semana reciente; si no hubo ventas recientes usamos 30 días.
      const dailyRate=avg7>0 ? avg7 : avg30;
      const coverage=dailyRate>0 ? stock/dailyRate : null;
      const target7=Math.max(0,Math.ceil((dailyRate*7)-stock));
      const trend=avg30>0 ? ((avg7-avg30)/avg30)*100 : (avg7>0 ? 100 : 0);
      let risk='sin_movimiento',label='Sin movimiento reciente';
      if(dailyRate>0 && stock<=0){risk='sin_stock';label='Sin stock';}
      else if(coverage!==null && coverage<=1){risk='critico';label='Menos de 1 día';}
      else if(coverage!==null && coverage<=3){risk='alto';label='Hasta 3 días';}
      else if(coverage!==null && coverage<=7){risk='medio';label='Hasta 7 días';}
      else if(dailyRate>0){risk='estable';label='Stock estable';}
      return {
        id:Number(row.id),name:row.name,category:row.category,product_type:row.product_type,
        current_stock:stock,sold_7d:sold7,sold_30d:sold30,
        avg_daily_7d:Number(avg7.toFixed(2)),avg_daily_30d:Number(avg30.toFixed(2)),
        demand_rate:Number(dailyRate.toFixed(2)),coverage_days:coverage===null?null:Number(coverage.toFixed(1)),
        suggested_purchase_7d:target7,trend_percent:Number(trend.toFixed(1)),risk,risk_label:label
      };
    }).sort((a,b)=>{
      const rank={sin_stock:0,critico:1,alto:2,medio:3,estable:4,sin_movimiento:5};
      return (rank[a.risk]??9)-(rank[b.risk]??9) || (a.coverage_days??999)-(b.coverage_days??999) || a.name.localeCompare(b.name);
    });
    res.json({generated_at:new Date().toISOString(),target_days:7,risk_count:rows.filter(r=>['sin_stock','critico','alto'].includes(r.risk)).length,rows});
  }catch(err){console.error('Error inteligencia inventario:',err.message);res.status(500).json({error:'No se pudo calcular el pronóstico de inventario'});}
});

app.get('/api/admin/master/balance-reconciliation', authMiddleware, adminMiddleware, mainAdminMiddleware, async (req,res)=>{
  try{
    const result=await pool.query(`
      WITH RECURSIVE panel_tree(user_id) AS (
        SELECT owner_user_id FROM admin_panels WHERE owner_user_id IS NOT NULL
        UNION
        SELECT u2.id FROM users u2 JOIN panel_tree pt ON u2.owner_user_id=pt.user_id
      ), continuity AS (
        SELECT user_id,COUNT(*) FILTER (WHERE prev_after IS NOT NULL AND ABS(balance_before-prev_after)>0.009)::int AS breaks
        FROM (
          SELECT bl.user_id,bl.balance_before,bl.balance_after,
                 LAG(bl.balance_after) OVER(PARTITION BY bl.user_id ORDER BY bl.id) AS prev_after
          FROM balance_ledger bl
          WHERE COALESCE(bl.owner_admin_id,0)=0
        ) q GROUP BY user_id
      )
      SELECT u.id,u.name,u.email,u.balance,u.is_subadmin,u.owner_user_id,u.is_enabled,
             bl.id AS ledger_id,bl.balance_after AS ledger_balance,bl.created_at AS ledger_created_at,
             COALESCE(c.breaks,0)::int AS continuity_breaks,
             CASE WHEN bl.id IS NULL THEN NULL ELSE (u.balance-bl.balance_after) END AS difference
      FROM users u
      LEFT JOIN LATERAL (
        SELECT id,balance_after,created_at FROM balance_ledger
        WHERE user_id=u.id AND COALESCE(owner_admin_id,0)=0
        ORDER BY id DESC LIMIT 1
      ) bl ON TRUE
      LEFT JOIN continuity c ON c.user_id=u.id
      WHERE NOT EXISTS (SELECT 1 FROM panel_tree pt WHERE pt.user_id=u.id)
      ORDER BY CASE WHEN bl.id IS NULL THEN 2 WHEN ABS(u.balance-bl.balance_after)>0.009 OR COALESCE(c.breaks,0)>0 THEN 0 ELSE 1 END,
               ABS(COALESCE(u.balance-bl.balance_after,0)) DESC,u.name ASC,u.id ASC
    `);
    const rows=result.rows.map(r=>{
      const diff=r.difference===null?null:Number(r.difference||0);
      const breaks=Number(r.continuity_breaks||0);
      const status=r.ledger_id===null?'sin_historial':(Math.abs(diff||0)>0.009||breaks>0?'diferencia':'correcto');
      return {id:Number(r.id),name:r.name,email:r.email,balance:Number(r.balance||0),is_subadmin:Boolean(r.is_subadmin),owner_user_id:r.owner_user_id,is_enabled:Boolean(r.is_enabled),ledger_balance:r.ledger_id===null?null:Number(r.ledger_balance||0),ledger_created_at:r.ledger_created_at,difference:diff,continuity_breaks:breaks,status};
    });
    res.json({generated_at:new Date().toISOString(),summary:{users:rows.length,correct:rows.filter(r=>r.status==='correcto').length,mismatch:rows.filter(r=>r.status==='diferencia').length,no_history:rows.filter(r=>r.status==='sin_historial').length},rows});
  }catch(err){console.error('Error conciliacion saldos:',err.message);res.status(500).json({error:'No se pudo conciliar los saldos'});}
});

app.get('/api/admin/master/cash-movements', authMiddleware, adminMiddleware, mainAdminMiddleware, async (req,res)=>{
  try{
    const {startDate,endDate}=normalizeAnalyticsDateRange(req.query.start_date,req.query.end_date);
    const limit=Math.min(300,Math.max(1,Number(req.query.limit||120)));
    const result=await pool.query(`SELECT acm.*,s.name AS supplier_name
      FROM admin_cash_movements acm LEFT JOIN suppliers s ON s.id=acm.supplier_id
      WHERE COALESCE(acm.owner_admin_id,0)=0 AND acm.movement_date BETWEEN $1::date AND $2::date
      ORDER BY acm.movement_date DESC,acm.id DESC LIMIT $3`,[startDate,endDate,limit]);
    res.json({start_date:startDate,end_date:endDate,rows:result.rows});
  }catch(err){console.error('Error movimientos caja:',err.message);res.status(500).json({error:err.message||'No se pudieron cargar movimientos de caja'});}
});

app.post('/api/admin/master/cash-movements', authMiddleware, adminMiddleware, mainAdminMiddleware, async (req,res)=>{
  const client=await pool.connect();
  try{
    const type=String(req.body?.movement_type||'').trim().toLowerCase();
    if(!['ingreso','gasto'].includes(type)) return res.status(400).json({error:'Tipo de movimiento inválido'});
    const amount=Number(req.body?.amount||0);
    if(!Number.isFinite(amount)||amount<=0) return res.status(400).json({error:'El monto debe ser mayor a cero'});
    const supplierId=Number(req.body?.supplier_id||0)||null;
    let supplierName=String(req.body?.supplier_name||'').trim().slice(0,160);
    await client.query('BEGIN');
    if(supplierId){const q=await client.query(`SELECT id,name FROM suppliers WHERE id=$1 AND COALESCE(owner_admin_id,0)=0`,[supplierId]);if(!q.rows[0]){await client.query('ROLLBACK');return res.status(404).json({error:'Proveedor no encontrado'});}supplierName=q.rows[0].name;}
    const movement=await client.query(`INSERT INTO admin_cash_movements
      (owner_admin_id,movement_date,movement_type,category,amount,description,payment_method,supplier_id,supplier_name_snapshot,affects_profit,notes,created_by,created_at)
      VALUES(NULL,COALESCE($1::date,(NOW() AT TIME ZONE 'America/Mexico_City')::date),$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW()) RETURNING *`,[
        req.body?.movement_date||null,type,String(req.body?.category||'otros').trim().slice(0,80)||'otros',amount,
        String(req.body?.description||'').trim().slice(0,300),String(req.body?.payment_method||'').trim().slice(0,80),supplierId,supplierName,
        req.body?.affects_profit!==false && String(req.body?.affects_profit||'true').toLowerCase()!=='false',String(req.body?.notes||'').trim().slice(0,1000),req.user.id
      ]);
    await recordAdminAudit(client,req,{action:'cash_movement_create',entityType:'cash_movement',entityId:movement.rows[0].id,summary:`${type==='ingreso'?'Ingreso':'Gasto'} de caja: $${amount.toFixed(2)}`,metadata:{category:movement.rows[0].category,affects_profit:movement.rows[0].affects_profit}});
    await client.query('COMMIT');res.json({message:'Movimiento de caja registrado',movement:movement.rows[0]});
  }catch(err){try{await client.query('ROLLBACK')}catch(_){};console.error('Error movimiento caja:',err.message);res.status(500).json({error:'No se pudo guardar el movimiento'});}finally{client.release();}
});

app.delete('/api/admin/master/cash-movements/:id', authMiddleware, adminMiddleware, mainAdminMiddleware, async (req,res)=>{
  const client=await pool.connect();
  try{
    const id=Number(req.params.id||0);if(!id)return res.status(400).json({error:'Movimiento inválido'});
    await client.query('BEGIN');
    const q=await client.query(`DELETE FROM admin_cash_movements WHERE id=$1 AND COALESCE(owner_admin_id,0)=0 RETURNING *`,[id]);
    if(!q.rows[0]){await client.query('ROLLBACK');return res.status(404).json({error:'Movimiento no encontrado'});}
    await recordAdminAudit(client,req,{action:'cash_movement_delete',entityType:'cash_movement',entityId:id,summary:`Movimiento de caja eliminado: $${Number(q.rows[0].amount||0).toFixed(2)}`,metadata:{movement_type:q.rows[0].movement_type,category:q.rows[0].category}});
    await client.query('COMMIT');res.json({message:'Movimiento eliminado'});
  }catch(err){try{await client.query('ROLLBACK')}catch(_){};console.error('Error eliminando movimiento caja:',err.message);res.status(500).json({error:'No se pudo eliminar el movimiento'});}finally{client.release();}
});

async function getMasterRefundActivity(startDate, endDate, limit = 150) {
  const safeLimit = Math.min(300, Math.max(1, Number(limit || 150)));
  const result = await pool.query(`
    WITH report_refunds AS (
      SELECT ar.order_id,
             COALESCE(SUM(ar.refund_amount),0)::numeric AS refund_amount,
             MAX(COALESCE(ar.reviewed_at,ar.created_at)) AS refund_at,
             STRING_AGG(ar.id::text, ',' ORDER BY ar.id) AS report_ids,
             STRING_AGG(DISTINCT COALESCE(NULLIF(ar.resolution_type,''),'reembolso'), ', ') AS resolution_types
      FROM account_reports ar
      WHERE COALESCE(ar.owner_admin_id,0)=0
        AND COALESCE(ar.refund_amount,0)>0
      GROUP BY ar.order_id
    ), order_ledger AS (
      SELECT CASE WHEN bl.reference_id ~ '^[0-9]+$' THEN bl.reference_id::int END AS order_id,
             MAX(bl.created_at) AS refund_at,
             STRING_AGG(DISTINCT bl.movement_type, ', ') AS movement_types
      FROM balance_ledger bl
      WHERE COALESCE(bl.owner_admin_id,0)=0
        AND bl.reference_type='order'
        AND bl.reference_id ~ '^[0-9]+$'
        AND bl.movement_type LIKE 'reembolso%'
      GROUP BY CASE WHEN bl.reference_id ~ '^[0-9]+$' THEN bl.reference_id::int END
    ), base AS (
      SELECT o.id AS order_id,o.amount,o.refunded,o.status,o.created_at,o.admin_quick_sale,o.payment_source,
             u.id AS user_id,u.name AS customer_name,u.email AS customer_email,COALESCE(u.is_subadmin,false) AS customer_is_distributor,
             du.id AS distributor_id,du.name AS distributor_name,du.email AS distributor_email,
             p.id AS product_id,p.name AS product_name,p.category AS product_category,
             COALESCE(rr.refund_amount,CASE WHEN COALESCE(o.refunded,0)=1 THEN o.amount ELSE 0 END)::numeric AS refund_amount,
             COALESCE(rr.refund_at,ol.refund_at,o.created_at) AS refund_at,
             rr.report_ids,rr.resolution_types,ol.movement_types
      FROM orders o
      JOIN users u ON u.id=o.user_id
      LEFT JOIN users du ON du.id=u.owner_user_id AND COALESCE(du.is_subadmin,false)=true
      LEFT JOIN products p ON p.id=o.product_id
      LEFT JOIN report_refunds rr ON rr.order_id=o.id
      LEFT JOIN order_ledger ol ON ol.order_id=o.id
      WHERE COALESCE(o.owner_admin_id,0)=0
        AND (COALESCE(rr.refund_amount,0)>0 OR COALESCE(o.refunded,0)=1)
    ), filtered AS (
      SELECT *,
             CASE
               WHEN refund_amount >= amount - 0.009 THEN 'Completo'
               WHEN refund_amount > 0 THEN 'Proporcional'
               ELSE 'Sin monto'
             END AS refund_type,
             CASE
               WHEN COALESCE(admin_quick_sale,false)=true THEN 'Cliente final'
               WHEN customer_is_distributor THEN 'Distribuidor'
               WHEN distributor_id IS NOT NULL THEN 'Vendedor de distribuidor'
               ELSE 'Vendedor'
             END AS customer_type,
             (((refund_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')) AS refund_at_mx
      FROM base
      WHERE (((refund_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date BETWEEN $1::date AND $2::date)
    )
    SELECT *, COUNT(*) OVER()::int AS total_refunds,
           COALESCE(SUM(refund_amount) OVER(),0)::numeric AS total_refund_amount
    FROM filtered
    ORDER BY refund_at DESC,order_id DESC
    LIMIT $3
  `,[startDate,endDate,safeLimit]);
  const rows=result.rows.map(r=>({
    ...r,
    order_id:Number(r.order_id||0),user_id:Number(r.user_id||0),product_id:Number(r.product_id||0),
    distributor_id:r.distributor_id?Number(r.distributor_id):null,
    amount:Number(r.amount||0),refund_amount:Number(r.refund_amount||0),
    report_ids:String(r.report_ids||'').split(',').map(x=>Number(x)).filter(Boolean)
  }));
  const first=result.rows[0]||{};
  return {rows,summary:{refunds:Number(first.total_refunds||0),amount:Number(first.total_refund_amount||0)}};
}

app.get('/api/admin/master/finance-summary', authMiddleware, adminMiddleware, mainAdminMiddleware, async (req,res)=>{
  try{
    const {startDate,endDate}=normalizeAnalyticsDateRange(req.query.start_date,req.query.end_date);
    const [sales,replacements,cash,purchases,categories,refundActivity,distributorMovements]=await Promise.all([
      pool.query(`WITH base AS (
        SELECT o.id,o.amount,GREATEST(COALESCE(o.quantity,1),1)::int AS qty,o.product_cost_snapshot,COALESCE(p.cost_price,0) AS product_cost,
               COALESCE((SELECT SUM(${effectivePlatformAccountCostSql('pa','ma')}) FROM platform_accounts pa LEFT JOIN mother_accounts ma ON ma.id=pa.mother_account_id
                 WHERE COALESCE(pa.owner_admin_id,0)=0 AND (pa.assigned_order_id=o.id OR pa.id=o.assigned_platform_account_id OR EXISTS(SELECT 1 FROM account_recovery_log arl WHERE arl.order_id=o.id AND arl.account_id=pa.id))),0) AS inventory_cost,
               EXISTS(SELECT 1 FROM platform_accounts pa WHERE COALESCE(pa.owner_admin_id,0)=0 AND lower(COALESCE(pa.entry_source,'')) IN ('bulk_csv','bulk_inferred')
                 AND (pa.assigned_order_id=o.id OR pa.id=o.assigned_platform_account_id OR EXISTS(SELECT 1 FROM account_recovery_log arl WHERE arl.order_id=o.id AND arl.account_id=pa.id))) AS has_bulk_inventory
        FROM orders o LEFT JOIN products p ON p.id=o.product_id
        WHERE o.status='exito' AND COALESCE(o.owner_admin_id,0)=0
          AND ((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date BETWEEN $1::date AND $2::date
      ), calc AS (
        SELECT *,CASE WHEN has_bulk_inventory THEN COALESCE(inventory_cost,0)
                      ELSE COALESCE(NULLIF(inventory_cost,0),NULLIF(product_cost_snapshot,0),NULLIF(product_cost,0)*qty,0) END AS effective_cost FROM base
      )
      SELECT COUNT(*)::int orders,COALESCE(SUM(amount),0)::numeric gross_sales,COALESCE(SUM(effective_cost),0)::numeric sale_cost FROM calc`,[startDate,endDate]),
      pool.query(`SELECT COALESCE(SUM(${effectivePlatformAccountCostSql('pa','ma')}),0)::numeric replacement_cost,COUNT(*)::int replacements
        FROM account_reports ar JOIN platform_accounts pa ON pa.id=ar.replacement_account_id LEFT JOIN mother_accounts ma ON ma.id=pa.mother_account_id
        WHERE COALESCE(ar.owner_admin_id,0)=0 AND ar.replacement_account_id IS NOT NULL
          AND ((ar.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date BETWEEN $1::date AND $2::date`,[startDate,endDate]),
      pool.query(`SELECT COALESCE(SUM(amount) FILTER(WHERE movement_type='ingreso'),0)::numeric manual_income,
                         COALESCE(SUM(amount) FILTER(WHERE movement_type='gasto'),0)::numeric manual_expenses,
                         COALESCE(SUM(amount) FILTER(WHERE movement_type='ingreso' AND affects_profit),0)::numeric profit_income,
                         COALESCE(SUM(amount) FILTER(WHERE movement_type='gasto' AND affects_profit),0)::numeric profit_expenses
                  FROM admin_cash_movements WHERE COALESCE(owner_admin_id,0)=0 AND movement_date BETWEEN $1::date AND $2::date`,[startDate,endDate]),
      pool.query(`SELECT COALESCE(SUM(total_amount),0)::numeric invested,COALESCE(SUM(item_count),0)::int units,COUNT(*)::int purchases
                  FROM inventory_purchases WHERE COALESCE(owner_admin_id,0)=0 AND purchase_date BETWEEN $1::date AND $2::date`,[startDate,endDate]),
      pool.query(`SELECT movement_type,category,COALESCE(SUM(amount),0)::numeric total,COUNT(*)::int movements
                  FROM admin_cash_movements WHERE COALESCE(owner_admin_id,0)=0 AND movement_date BETWEEN $1::date AND $2::date
                  GROUP BY movement_type,category ORDER BY movement_type,ABS(SUM(amount)) DESC`,[startDate,endDate]),
      getMasterRefundActivity(startDate,endDate,1),
      pool.query(`SELECT COALESCE(SUM(del.amount),0)::numeric distributor_earnings
                  FROM distributor_earnings_ledger del JOIN orders o ON o.id=del.order_id
                  WHERE COALESCE(o.owner_admin_id,0)=0 AND del.movement_type IN ('venta','ajuste_reembolso')
                    AND (((del.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date BETWEEN $1::date AND $2::date)`,[startDate,endDate])
    ]);
    const s=sales.rows[0]||{},r=replacements.rows[0]||{},c=cash.rows[0]||{},p=purchases.rows[0]||{};
    const refundAmount=Number(refundActivity?.summary?.amount||0),refundOrders=Number(refundActivity?.summary?.refunds||0);
    const distributorEarnings=Number(distributorMovements.rows[0]?.distributor_earnings||0),grossSales=Number(s.gross_sales||0);
    const adminRevenue=grossSales-refundAmount-distributorEarnings;
    const saleCost=Number(s.sale_cost||0),replacementCost=Number(r.replacement_cost||0);
    const operatingExpenses=Number(c.profit_expenses||0),otherIncome=Number(c.profit_income||0);
    const operatingProfit=adminRevenue-saleCost-replacementCost,netProfit=operatingProfit-operatingExpenses+otherIncome;
    res.json({start_date:startDate,end_date:endDate,timezone:'America/Mexico_City',summary:{
      orders:Number(s.orders||0),refund_orders:refundOrders,gross_sales:grossSales,refunds:refundAmount,distributor_earnings:distributorEarnings,
      admin_revenue:adminRevenue,sale_cost:saleCost,replacement_cost:replacementCost,replacements:Number(r.replacements||0),operating_profit:operatingProfit,
      other_income:otherIncome,operating_expenses:operatingExpenses,net_profit:netProfit,
      inventory_investment:Number(p.invested||0),inventory_purchase_units:Number(p.units||0),inventory_purchases:Number(p.purchases||0),
      manual_cash_income:Number(c.manual_income||0),manual_cash_expenses:Number(c.manual_expenses||0),manual_cash_balance:Number(c.manual_income||0)-Number(c.manual_expenses||0),
      margin_percent:adminRevenue!==0?Number(((netProfit/Math.abs(adminRevenue))*100).toFixed(2)):0
    },categories:categories.rows.map(x=>({movement_type:x.movement_type,category:x.category,total:Number(x.total||0),movements:Number(x.movements||0)}))});
  }catch(err){console.error('Error resumen financiero:',err.message);res.status(500).json({error:err.message||'No se pudo calcular el resumen financiero'});}
});


// MASTER V1.6.1: historial visible de reembolsos del negocio principal.
app.get('/api/admin/master/refunds', authMiddleware, adminMiddleware, mainAdminMiddleware, async (req,res)=>{
  try{
    const {startDate,endDate}=normalizeAnalyticsDateRange(req.query.start_date,req.query.end_date);
    const limit=Math.min(300,Math.max(1,Number(req.query.limit||150)));
    const data=await getMasterRefundActivity(startDate,endDate,limit);
    res.json({start_date:startDate,end_date:endDate,timezone:'America/Mexico_City',summary:data.summary,rows:data.rows});
  }catch(err){console.error('Error historial de reembolsos:',err.message);res.status(500).json({error:err.message||'No se pudo cargar reembolsos'});}
});

// ============================================================
// VERSIÓN MAESTRA: CENTRO DE OPERACIONES + LIBRO + AUDITORÍA
// ============================================================
app.get("/api/admin/master/operations", authMiddleware, adminMiddleware, mainAdminMiddleware, async (req, res) => {
  try {
    const ownScope = `(owner_admin_id IS NULL OR owner_admin_id = 0)`;
    const localToday = `(NOW() AT TIME ZONE 'America/Mexico_City')::date`;
    const renewalCountSql = `WITH renewal_orders AS (
      SELECT o.id,
             (((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date + 30) AS expires_at
      FROM orders o
      WHERE (o.owner_admin_id IS NULL OR o.owner_admin_id=0)
        AND o.status='exito'
        AND COALESCE(o.refunded,0)=0
        AND (
          NULLIF(TRIM(COALESCE(o.delivered_account_data,'')),'') IS NOT NULL
          OR EXISTS (
          SELECT 1 FROM platform_accounts pa_check
          WHERE COALESCE(pa_check.owner_admin_id,0)=0
            AND (
              pa_check.assigned_order_id=o.id
              OR pa_check.id=o.assigned_platform_account_id
              OR EXISTS (
                SELECT 1 FROM account_recovery_log arl_check
                WHERE arl_check.order_id=o.id AND arl_check.account_id=pa_check.id
              )
            )
          )
        )
    )
    SELECT COUNT(*)::int AS total
    FROM renewal_orders
    WHERE expires_at BETWEEN ${localToday} AND (${localToday} + 3)`;

    const [
      sales, pendingOrders, manualDeliveries, pendingReports, pendingBalance,
      inventory, quarantine, renewals3d, motherExpiring5d, motherExpired,
      motherExpiringList, urgentOrders, urgentReports, urgentBalance, lowStock
    ] = await Promise.all([
      pool.query(`WITH todays AS (
                    SELECT o.*, COALESCE(p.price, 0) AS admin_list_price, COALESCE(p.cost_price, 0) AS current_product_cost,
                           p.category AS current_product_category, p.name AS current_product_name
                    FROM orders o
                    LEFT JOIN products p ON p.id = o.product_id
                    WHERE (o.owner_admin_id IS NULL OR o.owner_admin_id = 0)
                      AND o.status='exito'
                      AND ((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date
                          = (NOW() AT TIME ZONE 'America/Mexico_City')::date
                  ), costs AS (
                    SELECT o.id,
                           CASE
                             WHEN (
                               translate(lower(COALESCE(NULLIF(TRIM(o.product_category_snapshot), ''), NULLIF(TRIM(o.current_product_category), ''), '')), 'áéíóúü', 'aeiouu') LIKE '%tramite%'
                               OR translate(lower(COALESCE(NULLIF(TRIM(o.product_name_snapshot), ''), NULLIF(TRIM(o.current_product_name), ''), '')), 'áéíóúü', 'aeiouu') LIKE '%tramite%'
                             )
                             THEN COALESCE(NULLIF(o.product_cost_snapshot, 0), NULLIF(o.current_product_cost, 0), 0)
                             WHEN EXISTS (
                               SELECT 1 FROM platform_accounts bulk_pa
                               WHERE COALESCE(bulk_pa.owner_admin_id,0)=0
                                 AND lower(COALESCE(bulk_pa.entry_source,'')) IN ('bulk_csv','bulk_inferred')
                                 AND (bulk_pa.assigned_order_id=o.id OR bulk_pa.id=o.assigned_platform_account_id
                                   OR EXISTS (SELECT 1 FROM account_recovery_log arl WHERE arl.order_id=o.id AND arl.account_id=bulk_pa.id))
                             ) THEN COALESCE((
                               SELECT SUM(${effectivePlatformAccountCostSql('pa','ma')})
                               FROM platform_accounts pa LEFT JOIN mother_accounts ma ON ma.id=pa.mother_account_id
                               WHERE COALESCE(pa.owner_admin_id,0)=0
                                 AND (pa.assigned_order_id=o.id OR pa.id=o.assigned_platform_account_id
                                   OR EXISTS (SELECT 1 FROM account_recovery_log arl WHERE arl.order_id=o.id AND arl.account_id=pa.id))
                             ),0)
                             ELSE COALESCE(
                               NULLIF((SELECT SUM(${effectivePlatformAccountCostSql('pa','ma')})
                                 FROM platform_accounts pa LEFT JOIN mother_accounts ma ON ma.id=pa.mother_account_id
                                 WHERE COALESCE(pa.owner_admin_id,0)=0
                                   AND (pa.assigned_order_id=o.id OR pa.id=o.assigned_platform_account_id
                                     OR EXISTS (SELECT 1 FROM account_recovery_log arl WHERE arl.order_id=o.id AND arl.account_id=pa.id))),0),
                               NULLIF(o.product_cost_snapshot,0), NULLIF(o.current_product_cost,0), 0
                             )
                           END AS effective_cost
                    FROM todays o
                  )
                  SELECT COUNT(*)::int AS orders,
                         COALESCE(SUM(o.amount),0)::numeric AS revenue,
                         COALESCE(SUM(
                           (CASE
                              WHEN o.distributor_cost_snapshot IS NOT NULL AND o.distributor_cost_snapshot > 0
                                THEN o.distributor_cost_snapshot
                              ELSE o.amount
                           END) - COALESCE(c.effective_cost,0)
                         ),0)::numeric AS gross_profit
                  FROM todays o
                  LEFT JOIN costs c ON c.id=o.id`),
      pool.query(`SELECT COUNT(*)::int AS total FROM orders WHERE ${ownScope} AND status IN ('accion_en_espera','en_proceso','pre_alta','pendiente')`),
      pool.query(`SELECT COUNT(*)::int AS total FROM orders o JOIN products p ON p.id=o.product_id WHERE (o.owner_admin_id IS NULL OR o.owner_admin_id=0) AND o.status IN ('accion_en_espera','en_proceso','pre_alta','pendiente') AND lower(COALESCE(p.product_type,'')) LIKE '%manual%'`),
      pool.query(`SELECT COUNT(*)::int AS total FROM account_reports ar WHERE ((${ownScope}) OR (ar.direct_customer_report = TRUE AND EXISTS (SELECT 1 FROM orders odr WHERE odr.id=ar.order_id AND odr.admin_quick_sale=TRUE AND (odr.owner_admin_id IS NULL OR odr.owner_admin_id=0)))) AND ar.status='pendiente'`),
      pool.query(`SELECT COUNT(*)::int AS total, COALESCE(SUM(amount),0)::numeric AS amount FROM balance_requests WHERE ${ownScope} AND status='pendiente'`),
      pool.query(`SELECT COUNT(*)::int AS available FROM platform_accounts WHERE ${ownScope} AND status IN ('available','disponible')`),
      pool.query(`WITH latest_mothers AS (
                    SELECT DISTINCT ON (COALESCE(ma.owner_admin_id,0), lower(regexp_replace(trim(COALESCE(ma.account_email,'')), '\\s+', '', 'g')))
                           ma.id, COALESCE(ma.owner_admin_id,0) AS owner_scope
                    FROM mother_accounts ma
                    WHERE NULLIF(trim(COALESCE(ma.account_email,'')),'') IS NOT NULL
                    ORDER BY COALESCE(ma.owner_admin_id,0), lower(regexp_replace(trim(COALESCE(ma.account_email,'')), '\\s+', '', 'g')), ma.created_at DESC NULLS LAST, ma.id DESC
                  )
                  SELECT COUNT(*)::int AS total
                  FROM platform_accounts pa
                  LEFT JOIN mother_accounts ma ON ma.id=pa.mother_account_id
                  LEFT JOIN latest_mothers lm ON lm.id=ma.id AND lm.owner_scope=COALESCE(pa.owner_admin_id,0)
                  WHERE (pa.owner_admin_id IS NULL OR pa.owner_admin_id=0)
                    AND pa.status='recovery_pending'
                    AND pa.mother_account_id IS NOT NULL
                    AND lm.id=pa.mother_account_id
                    AND ma.status='active'
                    AND ma.expiration_date IS NOT NULL
                    AND ma.expiration_date > ${localToday}
                    AND EXISTS (
                      SELECT 1 FROM account_reports ar
                      WHERE ar.reported_account_id=pa.id
                        AND ar.replacement_account_id IS NOT NULL
                        AND ar.replacement_account_id > 0
                        AND ar.resolution_type='reemplazo'
                        AND ar.status='reemplazo'
                        AND COALESCE(ar.owner_admin_id,0)=COALESCE(pa.owner_admin_id,0)
                    )`),
      pool.query(renewalCountSql),
      pool.query(`SELECT COUNT(*)::int AS total
                  FROM mother_accounts
                  WHERE ${ownScope} AND status='active' AND expiration_date IS NOT NULL
                    AND expiration_date BETWEEN ${localToday} AND (${localToday} + 5)`),
      pool.query(`SELECT COUNT(*)::int AS total
                  FROM mother_accounts
                  WHERE ${ownScope} AND status='active' AND expiration_date IS NOT NULL
                    AND expiration_date < ${localToday}`),
      pool.query(`SELECT ma.id,ma.product_name,ma.account_email,ma.provider_name,ma.expiration_date,
                         (ma.expiration_date - ${localToday})::int AS days_remaining,
                         COUNT(pa.id)::int AS profile_count,
                         COUNT(pa.id) FILTER (WHERE pa.status IN ('available','disponible'))::int AS available_profiles
                  FROM mother_accounts ma
                  LEFT JOIN platform_accounts pa ON pa.mother_account_id=ma.id
                  WHERE (ma.owner_admin_id IS NULL OR ma.owner_admin_id=0)
                    AND ma.status='active' AND ma.expiration_date IS NOT NULL
                    AND ma.expiration_date BETWEEN ${localToday} AND (${localToday} + 5)
                  GROUP BY ma.id
                  ORDER BY ma.expiration_date ASC, ma.id ASC
                  LIMIT 8`),
      pool.query(`SELECT o.id, o.created_at, o.status, o.amount, COALESCE(NULLIF(o.product_name_snapshot,''),p.name,'Pedido') AS title, u.name AS user_name, u.email AS user_email
                  FROM orders o LEFT JOIN products p ON p.id=o.product_id LEFT JOIN users u ON u.id=o.user_id
                  WHERE (o.owner_admin_id IS NULL OR o.owner_admin_id=0) AND o.status IN ('accion_en_espera','en_proceso','pre_alta','pendiente')
                  ORDER BY o.created_at ASC LIMIT 5`),
      pool.query(`SELECT ar.id, ar.created_at, ar.issue_type, ar.email, u.name AS user_name, u.email AS user_email
                  FROM account_reports ar LEFT JOIN users u ON u.id=ar.user_id
                  WHERE ((ar.owner_admin_id IS NULL OR ar.owner_admin_id=0) OR (ar.direct_customer_report = TRUE AND EXISTS (SELECT 1 FROM orders odu WHERE odu.id=ar.order_id AND odu.admin_quick_sale=TRUE AND (odu.owner_admin_id IS NULL OR odu.owner_admin_id=0)))) AND ar.status='pendiente'
                  ORDER BY ar.created_at ASC LIMIT 5`),
      pool.query(`SELECT br.id, br.created_at, br.amount, u.name AS user_name, u.email AS user_email
                  FROM balance_requests br LEFT JOIN users u ON u.id=br.user_id
                  WHERE (br.owner_admin_id IS NULL OR br.owner_admin_id=0) AND br.status='pendiente'
                  ORDER BY br.created_at ASC LIMIT 5`),
      pool.query(`SELECT p.id,p.name,p.category,${effectiveStockExpression('p')} AS stock
                  FROM products p
                  WHERE p.active=1 AND (p.owner_admin_id IS NULL OR p.owner_admin_id=0)
                    AND COALESCE(p.stock_enabled,0)=1
                    AND lower(trim(COALESCE(p.product_type,'streaming_auto'))) NOT LIKE '%combo%'
                    AND ${effectiveStockExpression('p')} <= 2
                  ORDER BY ${effectiveStockExpression('p')} ASC,p.name ASC LIMIT 8`)
    ]);

    const now = Date.now();
    const ageMinutes = value => Math.max(0, Math.round((now - new Date(value).getTime()) / 60000));
    const urgent = [
      ...motherExpiringList.rows.map(r => ({
        type:'mother_expiry', id:r.id,
        title:`Cuenta madre #${r.id} · ${r.product_name || 'Streaming'}`,
        detail:`${r.provider_name || 'Sin proveedor'} · ${Number(r.available_profiles||0)}/${Number(r.profile_count||0)} perfiles disponibles`,
        days_remaining:Number(r.days_remaining||0),
        recommendation:Number(r.available_profiles||0) <= 1 ? 'Renovar / reponer ya' : 'Revisar renovación',
        expiration_date:r.expiration_date,
        age_minutes:0, created_at:new Date().toISOString()
      })),
      ...urgentOrders.rows.map(r => ({ type:'pedido', id:r.id, title:`Pedido #${r.id} · ${r.title}`, detail:`${r.user_name || r.user_email || 'Cliente'} · $${Number(r.amount||0).toFixed(2)}`, age_minutes:ageMinutes(r.created_at), created_at:r.created_at })),
      ...urgentReports.rows.map(r => ({ type:'reporte', id:r.id, title:`Reporte #${r.id} · ${r.issue_type || 'Falla'}`, detail:`${r.user_name || r.user_email || 'Cliente'} · ${r.email || ''}`, age_minutes:ageMinutes(r.created_at), created_at:r.created_at })),
      ...urgentBalance.rows.map(r => ({ type:'saldo', id:r.id, title:`Solicitud de saldo #${r.id}`, detail:`${r.user_name || r.user_email || 'Cliente'} · $${Number(r.amount||0).toFixed(2)}`, age_minutes:ageMinutes(r.created_at), created_at:r.created_at })),
      ...lowStock.rows.map(r => ({ type:'stock', id:r.id, title:`Stock crítico · ${r.name}`, detail:`${Number(r.stock||0)} disponible(s) · ${r.category || 'Producto'}`, age_minutes:0, created_at:new Date().toISOString() }))
    ].sort((a,b) => {
      const priority={mother_expiry:0,stock:1,reporte:2,pedido:3,saldo:4};
      const pa=priority[a.type] ?? 9, pb=priority[b.type] ?? 9;
      if(pa!==pb) return pa-pb;
      if(a.type==='mother_expiry' && b.type==='mother_expiry') return Number(a.days_remaining||0)-Number(b.days_remaining||0);
      return Number(b.age_minutes||0)-Number(a.age_minutes||0);
    }).slice(0,12);

    res.json({
      generated_at: new Date().toISOString(),
      sales_today: { orders:Number(sales.rows[0]?.orders||0), revenue:Number(sales.rows[0]?.revenue||0), gross_profit:Number(sales.rows[0]?.gross_profit||0) },
      pending_orders: Number(pendingOrders.rows[0]?.total||0),
      manual_delivery_pending: Number(manualDeliveries.rows[0]?.total||0),
      pending_reports: Number(pendingReports.rows[0]?.total||0),
      pending_balance_requests: Number(pendingBalance.rows[0]?.total||0),
      pending_balance_amount: Number(pendingBalance.rows[0]?.amount||0),
      inventory_available: Number(inventory.rows[0]?.available||0),
      quarantine: Number(quarantine.rows[0]?.total||0),
      renewals_expiring_3d: Number(renewals3d.rows[0]?.total||0),
      mother_accounts_expiring_5d: Number(motherExpiring5d.rows[0]?.total||0),
      mother_accounts_expired: Number(motherExpired.rows[0]?.total||0),
      mother_accounts_expiring: motherExpiringList.rows.map(r=>({
        id:Number(r.id), product_name:r.product_name, account_email:r.account_email,
        provider_name:r.provider_name, expiration_date:r.expiration_date,
        days_remaining:Number(r.days_remaining||0), profile_count:Number(r.profile_count||0),
        available_profiles:Number(r.available_profiles||0)
      })),
      low_stock_count: lowStock.rows.length,
      low_stock: lowStock.rows.map(r=>({id:Number(r.id),name:r.name,category:r.category,stock:Number(r.stock||0)})),
      urgent
    });
  } catch (err) {
    console.error('Error centro de operaciones:', err.message);
    res.status(500).json({ error:'No se pudo cargar el centro de operaciones' });
  }
});

app.get("/api/admin/master/balance-ledger", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const ownerId = getOwnerScopeFromRequest(req);
    const limit = Math.min(200, Math.max(20, Number(req.query.limit || 80)));
    const result = await pool.query(
      `SELECT bl.id, bl.user_id, bl.movement_type, bl.amount, bl.balance_before, bl.balance_after,
              bl.reference_type, bl.reference_id, bl.note, bl.created_at,
              u.name AS user_name, u.email AS user_email,
              actor.name AS actor_name, actor.email AS actor_email
       FROM balance_ledger bl
       LEFT JOIN users u ON u.id=bl.user_id
       LEFT JOIN users actor ON actor.id=bl.actor_user_id
       WHERE (($1::int IS NULL AND (bl.owner_admin_id IS NULL OR bl.owner_admin_id=0)) OR bl.owner_admin_id=$1)
       ORDER BY bl.id DESC LIMIT $2`,
      [ownerId, limit]
    );
    const totals = result.rows.reduce((acc,row) => {
      const value=Number(row.amount||0); if(value>0) acc.in+=value; else acc.out+=Math.abs(value); return acc;
    }, {in:0,out:0});
    res.json({ rows:result.rows, totals, tracking_since:'master_v1' });
  } catch (err) {
    console.error('Error libro de saldo:', err.message);
    res.status(500).json({ error:'No se pudo cargar el libro de movimientos' });
  }
});

app.get("/api/admin/master/audit-log", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const ownerId = getOwnerScopeFromRequest(req);
    const limit = Math.min(200, Math.max(20, Number(req.query.limit || 80)));
    const result = await pool.query(
      `SELECT id, actor_user_id, actor_email, action, entity_type, entity_id, summary, metadata, created_at
       FROM admin_audit_log
       WHERE (($1::int IS NULL AND (owner_admin_id IS NULL OR owner_admin_id=0)) OR owner_admin_id=$1)
       ORDER BY id DESC LIMIT $2`, [ownerId, limit]
    );
    res.json({ rows:result.rows, tracking_since:'master_v1' });
  } catch (err) {
    console.error('Error bitácora admin:', err.message);
    res.status(500).json({ error:'No se pudo cargar la bitácora administrativa' });
  }
});

const MINI_BANNERS_FILE = path.join(__dirname, "mini-banners.json");
let miniBannersCache = null;
let miniBannersLoadPromise = null;
let miniBannersMutationQueue = Promise.resolve();

function cloneMiniBannersList(list) {
  return (Array.isArray(list) ? list : []).map(item => ({ ...item }));
}

async function readMiniBannersFile() {
  if (miniBannersCache) return cloneMiniBannersList(miniBannersCache);
  if (miniBannersLoadPromise) return cloneMiniBannersList(await miniBannersLoadPromise);

  miniBannersLoadPromise = (async () => {
    try {
      const raw = await fsp.readFile(MINI_BANNERS_FILE, "utf8");
      const list = JSON.parse(raw);
      miniBannersCache = Array.isArray(list) ? list : [];
    } catch (e) {
      if (e?.code !== "ENOENT") {
        console.error("Error leyendo mini-banners:", e.message);
      }
      miniBannersCache = [];
    }
    return miniBannersCache;
  })();

  try {
    return cloneMiniBannersList(await miniBannersLoadPromise);
  } finally {
    miniBannersLoadPromise = null;
  }
}

async function persistMiniBannersFile(list) {
  const cleanList = cloneMiniBannersList(list);
  const tempFile = `${MINI_BANNERS_FILE}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tempFile, JSON.stringify(cleanList), "utf8");
  try {
    await fsp.rename(tempFile, MINI_BANNERS_FILE);
  } catch (err) {
    // En Windows rename no siempre reemplaza un archivo existente.
    if (["EEXIST", "EPERM", "ENOTEMPTY"].includes(err?.code)) {
      await fsp.unlink(MINI_BANNERS_FILE).catch(() => {});
      await fsp.rename(tempFile, MINI_BANNERS_FILE);
    } else {
      await fsp.unlink(tempFile).catch(() => {});
      throw err;
    }
  }
  miniBannersCache = cleanList;
}

function mutateMiniBannersFile(mutator) {
  const operation = miniBannersMutationQueue.then(async () => {
    const current = await readMiniBannersFile();
    const result = await mutator(current);
    if (!result || !Array.isArray(result.list)) {
      throw new Error("Mutación de mini banners inválida");
    }
    await persistMiniBannersFile(result.list);
    return result.value;
  });

  miniBannersMutationQueue = operation.catch(() => {});
  return operation;
}

function normalizeMiniBanner(item) {
  const id = Number(item?.id || 0);
  const image_url = String(item?.image_url || item?.image_data || "").trim();
  const title = String(item?.title || "").trim();
  const link_url = String(item?.link_url || "").trim();
  const active = item?.active === false || item?.active === 0 || item?.active === "false" ? false : true;
  const created_at = item?.created_at || new Date().toISOString();
  return { id, image_url, title, link_url, active, created_at };
}

app.get("/api/mini-banners", authMiddleware, async (req, res) => {
  try {
    // Los paneles rentados/propietarios empiezan limpios: los mini banners
    // del administrador principal NO se comparten entre tenants.
    const viewer = await getViewerContext(req.user.id);
    if (viewer?.is_panel_admin) return res.json({ banners: [] });

    const banners = (await readMiniBannersFile())
      .map(normalizeMiniBanner)
      .filter(b => b.id > 0 && b.image_url && b.active)
      .sort((a, b) => b.id - a.id);
    res.json({ banners });
  } catch (err) {
    console.error("Error cargando mini-banners:", err.message);
    res.status(500).json({ error: "Error cargando mini-banners" });
  }
});

app.get("/api/admin/mini-banners", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    // Hasta que exista almacenamiento de banners por tenant, no exponemos
    // los banners globales al administrador de un panel rentado.
    if (req.isPanelAdmin) return res.json({ banners: [] });

    const includeImages = String(req.query.with_images || "0") === "1";
    const banners = (await readMiniBannersFile())
      .map(normalizeMiniBanner)
      .filter(b => b.id > 0 && b.image_url)
      .map(b => {
        const rawImage = String(b.image_url || "");
        const isDataUrl = /^data:image\//i.test(rawImage);
        return {
          id: b.id,
          title: b.title,
          link_url: b.link_url,
          active: b.active,
          created_at: b.created_at,
          has_image: !!rawImage,
          image_url: includeImages ? rawImage : (isDataUrl ? "" : rawImage)
        };
      })
      .sort((a, b) => b.id - a.id);
    res.json({ banners });
  } catch (err) {
    console.error("Error cargando mini-banners admin:", err.message);
    res.status(500).json({ error: "Error cargando mini-banners" });
  }
});

app.post("/api/admin/mini-banners", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const imageData = String(req.body?.image_data || req.body?.image_url || "").trim();
    const title = String(req.body?.title || "").trim();
    const linkUrl = String(req.body?.link_url || "").trim();
    const active = !(req.body?.active === false || req.body?.active === 0 || req.body?.active === "false");

    if (!imageData) {
      return res.status(400).json({ error: "La imagen del banner es obligatoria" });
    }

    if (!/^data:image\/(png|jpe?g|webp|gif);base64,/i.test(imageData) && !/^https?:\/\//i.test(imageData)) {
      return res.status(400).json({ error: "Formato de imagen inválido" });
    }

    if (/^data:image\//i.test(imageData) && imageData.length > 1_500_000) {
      return res.status(400).json({ error: "La imagen es demasiado grande. Usa una imagen menor a 1 MB." });
    }

    const banner = await mutateMiniBannersFile(currentRaw => {
      const current = currentRaw.map(normalizeMiniBanner);
      const nextId = current.reduce((max, b) => Math.max(max, Number(b.id || 0)), 0) + 1;
      const created = {
        id: nextId,
        image_url: imageData,
        title,
        link_url: linkUrl,
        active,
        created_at: new Date().toISOString()
      };
      current.push(created);
      return { list: current, value: created };
    });

    res.json({ message: "Mini banner guardado", banner });
  } catch (err) {
    console.error("Error guardando mini-banner:", err.message);
    res.status(500).json({ error: "Error guardando mini-banner" });
  }
});

app.patch("/api/admin/mini-banners/:id", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const id = Number(req.params.id || 0);
    if (!id) return res.status(400).json({ error: "ID inválido" });

    const updatedBanner = await mutateMiniBannersFile(currentRaw => {
      const list = currentRaw.map(normalizeMiniBanner);
      const idx = list.findIndex(b => Number(b.id) === id);
      if (idx < 0) {
        const error = new Error("Banner no encontrado");
        error.statusCode = 404;
        throw error;
      }

      const next = { ...list[idx] };
      if (req.body?.title !== undefined) next.title = String(req.body.title || "").trim();
      if (req.body?.link_url !== undefined) next.link_url = String(req.body.link_url || "").trim();
      if (req.body?.active !== undefined) next.active = !(req.body.active === false || req.body.active === 0 || req.body.active === "false");

      list[idx] = normalizeMiniBanner(next);
      return { list, value: list[idx] };
    });

    res.json({ message: "Mini banner actualizado", banner: updatedBanner });
  } catch (err) {
    if (err?.statusCode === 404) return res.status(404).json({ error: err.message });
    console.error("Error actualizando mini-banner:", err.message);
    res.status(500).json({ error: "Error actualizando mini-banner" });
  }
});

app.delete("/api/admin/mini-banners/:id", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const id = Number(req.params.id || 0);
    if (!id) return res.status(400).json({ error: "ID inválido" });

    await mutateMiniBannersFile(currentRaw => {
      const list = currentRaw.map(normalizeMiniBanner);
      const next = list.filter(b => Number(b.id) !== id);
      if (next.length === list.length) {
        const error = new Error("Banner no encontrado");
        error.statusCode = 404;
        throw error;
      }
      return { list: next, value: true };
    });

    res.json({ message: "Mini banner eliminado" });
  } catch (err) {
    if (err?.statusCode === 404) return res.status(404).json({ error: err.message });
    console.error("Error eliminando mini-banner:", err.message);
    res.status(500).json({ error: "Error eliminando mini-banner" });
  }
});

// ADMIN: ABRIR UN PEDIDO DIRECTAMENTE DESDE LOS RESULTADOS DE BÚSQUEDA.
app.get("/api/admin/orders/:orderId", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const orderId = Number(req.params.orderId || 0);
    if (!Number.isInteger(orderId) || orderId <= 0) return res.status(400).json({ error: "Número de pedido inválido." });
    const ownerId = req.isPanelAdmin ? Number(req.user.id) : null;
    const result = await pool.query(
      `SELECT orders.*, users.name AS customer_name, users.email AS customer_email,
              products.name AS product_name, products.category AS product_category,
              products.charge_mode, products.product_type
       FROM orders
       JOIN users ON users.id = orders.user_id
       LEFT JOIN products ON products.id = orders.product_id
       WHERE orders.id = $1
         AND (($2::int IS NULL AND (orders.owner_admin_id IS NULL OR orders.owner_admin_id = 0))
              OR orders.owner_admin_id = $2)
       LIMIT 1`,
      [orderId, ownerId]
    );
    if (!result.rows[0]) return res.status(404).json({ error: "Pedido no encontrado dentro de tu panel." });
    res.json(summarizeOrderRowsForList(result.rows)[0]);
  } catch (err) {
    console.error("Error abriendo pedido directo:", err.message);
    res.status(500).json({ error: "No se pudo abrir el pedido." });
  }
});

// ADMIN: ACTUALIZAR PEDIDO
app.patch("/api/admin/orders/:orderId/status", authMiddleware, adminMiddleware, async (req, res) => {
  const client = await pool.connect();

  try {
    const orderId = req.params.orderId;
    const { status, response_message, refund_if_rejected, manual_account } = req.body;

    const validStatuses = ["accion_en_espera", "en_proceso", "pre_alta", "exito", "rechazado"];

    if (!validStatuses.includes(status)) {
      return res.status(400).json({ error: "Estado inválido" });
    }

    await client.query("BEGIN");

    const orderResult = await client.query(
      `SELECT
        orders.*,
        products.name AS product_name,
        products.category AS product_category,
        products.charge_mode AS charge_mode,
        products.product_type AS product_type
       FROM orders
       JOIN products ON orders.product_id = products.id
       WHERE orders.id = $1
         AND ($2::int IS NULL OR orders.owner_admin_id = $2)
       FOR UPDATE`,
      [orderId, req.isPanelAdmin ? req.user.id : null]
    );

    const order = orderResult.rows[0];

    if (!order) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Pedido no encontrado" });
    }

    // La etapa PRE-ALTA es exclusiva del trámite de Altas IMSS.
    // No cambia cobros ni marca el trámite como concluido.
    const imssAltaLabel = normalizeFieldName([
      order.product_name, order.product_category,
      order.product_name_snapshot, order.product_category_snapshot
    ].filter(Boolean).join(' '));
    const isImssAltaOrder = imssAltaLabel.includes('imss') && imssAltaLabel.includes('alta');
    if (status === 'pre_alta' && !isImssAltaOrder) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "El estado Pre-alta solo está disponible para el trámite de Altas IMSS." });
    }

    const userResult = await client.query(
      `SELECT id, name, email, balance FROM users WHERE id = $1 FOR UPDATE`,
      [order.user_id]
    );

    const user = userResult.rows[0];

    if (!user) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Usuario no encontrado" });
    }

    const amount = Number(order.amount);
    const charged = Number(order.charged || 0);
    const refunded = Number(order.refunded || 0);
    const balance = Number(user.balance);

    const shouldChargeOnSuccess =
      status === "exito" &&
      charged === 0 &&
      String(order.payment_source || 'balance').toLowerCase() !== 'external';

    if (shouldChargeOnSuccess && balance < amount) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: `No se puede marcar Éxito. El cliente no tiene saldo suficiente. Saldo: $${balance.toFixed(2)}, costo: $${amount.toFixed(2)}`
      });
    }

    const shouldRefund =
      status === "rechazado" &&
      refund_if_rejected === true &&
      charged === 1 &&
      refunded === 0 &&
      String(order.payment_source || 'balance').toLowerCase() !== 'external';

    if (shouldChargeOnSuccess) {
      await client.query(`UPDATE users SET balance = balance - $1 WHERE id = $2`, [amount, order.user_id]);
      await client.query(`UPDATE orders SET charged = 1 WHERE id = $1`, [orderId]);
      await recordBalanceLedger(client, {
        userId: order.user_id, ownerAdminId: order.owner_admin_id || null, actorUserId: req.user.id,
        movementType: 'cobro_pedido_admin', amount: -amount,
        balanceBefore: balance, balanceAfter: balance - amount,
        referenceType: 'order', referenceId: orderId,
        note: `Cobro al marcar pedido #${orderId} como éxito`
      });
    }

    if (shouldRefund) {
      await client.query(`UPDATE users SET balance = balance + $1 WHERE id = $2`, [amount, order.user_id]);
      await client.query(`UPDATE orders SET refunded = 1 WHERE id = $1`, [orderId]);
      await recordBalanceLedger(client, {
        userId: order.user_id, ownerAdminId: order.owner_admin_id || null, actorUserId: req.user.id,
        movementType: 'reembolso_pedido', amount,
        balanceBefore: balance, balanceAfter: balance + amount,
        referenceType: 'order', referenceId: orderId,
        note: `Reembolso por pedido #${orderId} rechazado`
      });

      await recordDistributorRefundEarningAdjustment(client, {
        orderId,
        refundAmount: amount,
        referenceKey: `refund-order:${Number(orderId)}`,
        note: `Reembolso completo por pedido rechazado #${Number(orderId)}`
      });
    }

    let finalResponseMessage = response_message || "";
    let deliveredAccountDataToSave = null;

    // Cuando el admin marca Éxito en un pedido manual, puede registrar la cuenta
    // entregada en platform_accounts para que después el usuario pueda reportarla
    // como cualquier cuenta automática.
    if (
      status === "exito" &&
      String(order.product_type || "").toLowerCase() === "manual" &&
      manual_account &&
      String(manual_account.account_email || "").trim() &&
      String(manual_account.account_password || "").trim()
    ) {
      const selectedProductId = Number(manual_account.product_id || manual_account.platform_product_id || order.product_id);
      const platformProductResult = await client.query(
        `SELECT id, name, category FROM products WHERE id = $1 AND ($2::int IS NULL OR owner_admin_id = $2)`,
        [selectedProductId, req.isPanelAdmin ? req.user.id : null]
      );

      const platformProduct = platformProductResult.rows[0];

      if (!platformProduct) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Selecciona una plataforma válida para registrar la cuenta manual." });
      }

      const accountEmail = String(manual_account.account_email || "").trim();
      const accountPassword = String(manual_account.account_password || "").trim();
      const profileName = String(manual_account.profile_name || "").trim();
      const profilePin = String(manual_account.profile_pin || "").trim();
      const accessUrl = String(manual_account.access_url || "").trim();
      const extraData = String(manual_account.extra_data || "").trim();

      const existingAccountResult = await client.query(
        `SELECT id FROM platform_accounts WHERE assigned_order_id = $1 ORDER BY id DESC LIMIT 1`,
        [orderId]
      );

      let platformAccountId;

      if (existingAccountResult.rows[0]) {
        platformAccountId = existingAccountResult.rows[0].id;
        await client.query(
          `UPDATE platform_accounts
           SET platform = $1,
               product_name = $2,
               account_email = $3,
               account_password = $4,
               profile_name = $5,
               profile_pin = $6,
               access_url = $7,
               extra_data = $8,
               status = 'delivered',
               assigned_order_id = $9,
               assigned_user_id = $10,
               delivered_at = COALESCE(delivered_at, NOW())
           WHERE id = $11`,
          [
            platformProduct.name,
            platformProduct.name,
            accountEmail,
            accountPassword,
            profileName,
            profilePin,
            accessUrl,
            extraData,
            orderId,
            order.user_id,
            platformAccountId
          ]
        );
      } else {
        const insertedAccountResult = await client.query(
          `INSERT INTO platform_accounts
           (platform, product_name, account_email, account_password, profile_name, profile_pin, extra_data, terms_conditions, access_url, status, assigned_order_id, assigned_user_id, delivered_at, entry_source)
           VALUES ($1, $2, $3, $4, $5, $6, $7, '', $8, 'delivered', $9, $10, NOW(), 'manual_delivery')
           RETURNING id`,
          [
            platformProduct.name,
            platformProduct.name,
            accountEmail,
            accountPassword,
            profileName,
            profilePin,
            extraData,
            accessUrl,
            orderId,
            order.user_id
          ]
        );
        platformAccountId = insertedAccountResult.rows[0].id;
      }

      deliveredAccountDataToSave = buildDeliveredAccountData(
        {
          platform: platformProduct.name,
          product_name: platformProduct.name,
          account_email: accountEmail,
          account_password: accountPassword,
          profile_name: profileName,
          profile_pin: profilePin,
          access_url: accessUrl
        },
        platformProduct.name,
        platformProduct.category || platformProduct.name
      );

      finalResponseMessage = deliveredAccountDataToSave;

      await client.query(
        `UPDATE orders
         SET assigned_platform_account_id = $1,
             delivered_account_data = $2
         WHERE id = $3`,
        [platformAccountId, deliveredAccountDataToSave, orderId]
      );
      await linkOrderPlatformAccount(client, orderId, platformAccountId, order.user_id, 'purchase');
    }

    await client.query(
      `UPDATE orders
       SET status = $1,
           admin_response = $2,
           delivered_account_data = COALESCE($4, delivered_account_data)
       WHERE id = $3`,
      [status, finalResponseMessage, orderId, deliveredAccountDataToSave]
    );

    if (status === "exito") {
      await ensureDistributorSaleEarningForOrder(client, orderId);
    }
    await recordAdminAudit(client, req, {
      action:'order_status_update', entityType:'order', entityId:orderId,
      summary:`Pedido #${orderId} actualizado a ${status}`,
      metadata:{ status, charged:shouldChargeOnSuccess, refunded:shouldRefund, user_id:order.user_id, amount }
    });

    await client.query("COMMIT");

    // Notificar automáticamente al vendedor cuando el administrador realmente deja una respuesta nueva.
    const previousOrderResponse = String(order.admin_response || "").trim();
    const currentOrderResponse = String(finalResponseMessage || "").trim();
    const shouldNotifyOrder = Boolean(currentOrderResponse) && currentOrderResponse !== previousOrderResponse;
    let orderEmailNotified = false;
    if (shouldNotifyOrder) {
      orderEmailNotified = await sendAdminResponseEmail({
        type: "pedido",
        id: orderId,
        customerName: user.name,
        customerEmail: user.email,
        subject: `Respuesta a tu pedido #${orderId}`,
        status,
        response: currentOrderResponse,
        productName: order.product_name,
        amount
      });
    }

    if (shouldChargeOnSuccess) {
      return res.json({
        message: `Pedido actualizado correctamente. Se descontaron $${amount.toFixed(2)} del saldo del cliente.`,
        email_notified: orderEmailNotified
      });
    }

    if (shouldRefund) {
      return res.json({
        message: `Pedido actualizado correctamente. Se devolvieron $${amount.toFixed(2)} al cliente.`,
        email_notified: orderEmailNotified
      });
    }

    res.json({ message: "Pedido actualizado correctamente", email_notified: orderEmailNotified });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error(err.message);
    res.status(500).json({ error: "Error actualizando pedido" });
  } finally {
    client.release();
  }
});






// ADMIN: activar/desactivar usuario como admin independiente
app.patch("/api/admin/users/:userId/subadmin", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const userId = Number(req.params.userId);
    const isSubadmin = req.body.is_subadmin === true;

    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(400).json({ error: "Usuario inválido" });
    }

    const targetResult = await pool.query(
      `SELECT u.id, u.name, u.email, u.role, u.owner_user_id,
              owner.name AS owner_name,
              own_panel.id AS owner_panel_id,
              own_panel.business_name AS owner_panel_name,
              ap.id AS target_panel_id
       FROM users u
       LEFT JOIN users owner ON owner.id = u.owner_user_id
       LEFT JOIN admin_panels own_panel ON own_panel.owner_user_id = owner.id
       LEFT JOIN admin_panels ap ON ap.owner_user_id = u.id
       WHERE u.id = $1
       LIMIT 1`,
      [userId]
    );

    const target = targetResult.rows[0];
    if (!target || target.role === "admin" || target.target_panel_id) {
      return res.status(404).json({ error: "Usuario no encontrado o no se puede modificar" });
    }

    // Si quien modifica es Panel propietario, solo puede convertir/desactivar a sus propios vendedores.
    if (req.isPanelAdmin && Number(target.owner_user_id || 0) !== Number(req.user.id)) {
      return res.status(403).json({ error: "Solo puedes modificar vendedores de tu propio panel" });
    }

    const result = await pool.query(
      `UPDATE users SET is_subadmin = $1 WHERE id = $2 AND role <> 'admin'
       RETURNING id, name, email, role, balance, COALESCE(is_subadmin, false) AS is_subadmin, owner_user_id`,
      [isSubadmin, userId]
    );

    const isPanelSeller = Boolean(target.owner_panel_id);
    const label = isPanelSeller ? "distribuidor del panel" : "admin distribuidor";
    res.json({
      message: isSubadmin ? `Usuario convertido en ${label}` : `${label.charAt(0).toUpperCase() + label.slice(1)} desactivado`,
      user: result.rows[0]
    });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error actualizando distribuidor" });
  }
});

// V1.4.7: costo de compra dinámico desde inventario cargado por CSV.
// ADMIN: precios que tú le das a un admin independiente
app.get("/api/admin/subadmin-prices/:userId", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const userId = req.params.userId;

    const result = await pool.query(
      `SELECT
         products.id AS product_id,
         products.name,
         products.category,
         products.price AS general_price,
         COALESCE(latest_inventory.purchase_price, products.cost_price, 0) AS cost_price,
         COALESCE(user_product_prices.sale_price, products.price) AS sale_price
       FROM products
       LEFT JOIN LATERAL (
         SELECT ${effectivePlatformAccountPurchaseCostSql('pa','ma')} AS purchase_price
         FROM platform_accounts pa
         LEFT JOIN mother_accounts ma ON ma.id = pa.mother_account_id
         WHERE lower(trim(COALESCE(pa.product_name,''))) = lower(trim(products.name))
           AND COALESCE(pa.owner_admin_id,0)=0
         ORDER BY pa.created_at DESC, pa.id DESC
         LIMIT 1
       ) latest_inventory ON TRUE
       LEFT JOIN user_product_prices
         ON user_product_prices.product_id = products.id
        AND user_product_prices.user_id = $1
       WHERE products.active = 1
       ORDER BY products.category ASC, products.name ASC`,
      [userId]
    );

    res.json(result.rows);
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error cargando precios del admin independiente" });
  }
});

app.patch("/api/admin/subadmin-prices", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { user_id, product_id, sale_price } = req.body;
    const priceNumber = Number(sale_price);

    if (!user_id || !product_id || !priceNumber || priceNumber <= 0) {
      return res.status(400).json({ error: "Usuario, producto y precio válido son obligatorios" });
    }

    const updateResult = await pool.query(
      `UPDATE user_product_prices
       SET sale_price = $3, updated_at = NOW()
       WHERE user_id = $1 AND product_id = $2`,
      [user_id, product_id, priceNumber]
    );

    if (updateResult.rowCount === 0) {
      await pool.query(
        `INSERT INTO user_product_prices (user_id, product_id, sale_price, created_at, updated_at)
         VALUES ($1, $2, $3, NOW(), NOW())`,
        [user_id, product_id, priceNumber]
      );
    }

    res.json({ message: "Precio del admin independiente actualizado" });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error guardando precio" });
  }
});

// DISTRIBUIDOR: vendedores y precios para vendedores
app.get("/api/distributor/resellers", authMiddleware, distributorMiddleware, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT
         u.id,
         u.name,
         u.email,
         u.role,
         u.balance,
         u.owner_user_id,
         u.created_at,
         COALESCE(u.is_enabled, TRUE) AS is_enabled,
         activity.last_activity_at,
         COALESCE(activity.movements_2m, 0)::int AS movements_2m,
         CASE
           WHEN activity.last_activity_at IS NULL THEN TRUE
           WHEN activity.last_activity_at < NOW() - INTERVAL '2 months' THEN TRUE
           ELSE FALSE
         END AS inactive_2m
       FROM users u
       LEFT JOIN LATERAL (
         SELECT
           MAX(m.ts) AS last_activity_at,
           COUNT(*) FILTER (WHERE m.ts >= NOW() - INTERVAL '2 months')::int AS movements_2m
         FROM (
           SELECT o.created_at AS ts FROM orders o WHERE o.user_id = u.id
           UNION ALL
           SELECT br.created_at AS ts FROM balance_requests br WHERE br.user_id = u.id
           UNION ALL
           SELECT ar.created_at AS ts FROM account_reports ar WHERE ar.user_id = u.id
         ) m
       ) activity ON TRUE
       WHERE u.owner_user_id = $1
       ORDER BY COALESCE(activity.last_activity_at, u.created_at) DESC, u.id DESC`,
      [req.user.id]
    );

    res.json(result.rows);
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error cargando vendedores" });
  }
});

app.post("/api/distributor/resellers", authMiddleware, distributorMiddleware, async (req, res) => {
  try {
    const { name, email, password } = req.body;
    const cleanName = String(name || "").trim();
    const cleanEmail = String(email || "").trim().toLowerCase();

    if (!cleanName || !cleanEmail || !password) {
      return res.status(400).json({ error: "Nombre, correo y contraseña son obligatorios" });
    }

    if (String(password).length < 6) {
      return res.status(400).json({ error: "La contraseña debe tener mínimo 6 caracteres" });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    // Si el correo ya existe, no lo duplicamos. Lo validamos y, si pertenece al mismo panel,
    // actualizamos su acceso para que pueda iniciar sesión correctamente.
    const existing = await pool.query(
      `SELECT id, name, email, owner_user_id
       FROM users
       WHERE lower(trim(email)) = lower($1)
       LIMIT 1`,
      [cleanEmail]
    );

    let user;

    if (existing.rows[0]) {
      const existingUser = existing.rows[0];

      if (existingUser.owner_user_id && Number(existingUser.owner_user_id) !== Number(req.user.id)) {
        return res.status(400).json({ error: "Ese correo ya pertenece a otro panel" });
      }

      const updated = await pool.query(
        `UPDATE users
         SET name = $1,
             email = $5,
             password = $2,
             role = 'user',
             owner_user_id = $3,
             is_subadmin = FALSE,
             is_enabled = TRUE
         WHERE id = $4
         RETURNING id, name, email, role, balance, owner_user_id, COALESCE(is_enabled, TRUE) AS is_enabled`,
        [cleanName, hashedPassword, req.user.id, existingUser.id, cleanEmail]
      );

      user = updated.rows[0];
      return res.json({ message: "Vendedor actualizado y acceso habilitado correctamente", user });
    }

    const result = await pool.query(
      `INSERT INTO users (name, email, password, role, balance, owner_user_id, is_subadmin, is_enabled)
       VALUES ($1, $2, $3, 'user', 0, $4, FALSE, TRUE)
       RETURNING id, name, email, role, balance, owner_user_id, COALESCE(is_enabled, TRUE) AS is_enabled`,
      [cleanName, cleanEmail, hashedPassword, req.user.id]
    );

    user = result.rows[0];
    res.json({ message: "Vendedor creado correctamente y acceso de login habilitado", user });
  } catch (err) {
    console.error("Error creando vendedor:", err.message);
    res.status(400).json({ error: "No se pudo crear vendedor. Revisa si el correo ya existe." });
  }
});


app.delete("/api/distributor/resellers/:id", authMiddleware, distributorMiddleware, async (req, res) => {
  const client = await pool.connect();
  try {
    const resellerId = Number(req.params.id);

    if (!resellerId) {
      return res.status(400).json({ error: "ID de vendedor inválido" });
    }

    await client.query("BEGIN");

    const sellerResult = await client.query(
      `SELECT id, name, email, owner_user_id
       FROM users
       WHERE id = $1 AND owner_user_id = $2
       LIMIT 1`,
      [resellerId, req.user.id]
    );

    const seller = sellerResult.rows[0];
    if (!seller) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Vendedor no encontrado en tu panel" });
    }

    const usage = await client.query(
      `SELECT
         (SELECT COUNT(*)::int FROM orders WHERE user_id = $1) AS orders_count,
         (SELECT COUNT(*)::int FROM balance_requests WHERE user_id = $1) AS balance_count,
         (SELECT COUNT(*)::int FROM account_reports WHERE user_id = $1) AS reports_count`,
      [resellerId]
    );

    const counts = usage.rows[0] || {};
    const hasMovements = Number(counts.orders_count || 0) > 0 || Number(counts.balance_count || 0) > 0 || Number(counts.reports_count || 0) > 0;

    if (hasMovements) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: "No se puede eliminar porque este vendedor ya tiene pedidos, solicitudes de saldo o reportes. Así se evita perder historial."
      });
    }

    await client.query(`DELETE FROM subadmin_reseller_prices WHERE owner_user_id = $1`, [resellerId]);
    await client.query(`DELETE FROM user_product_prices WHERE user_id = $1`, [resellerId]);
    await client.query(`DELETE FROM users WHERE id = $1 AND owner_user_id = $2`, [resellerId, req.user.id]);

    await client.query("COMMIT");
    res.json({ message: "Vendedor eliminado correctamente" });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Error eliminando vendedor:", err.message);
    res.status(500).json({ error: "Error eliminando vendedor" });
  } finally {
    client.release();
  }
});

app.post("/api/distributor/resellers/:id/reset-access", authMiddleware, distributorMiddleware, async (req, res) => {
  try {
    const resellerId = Number(req.params.id);
    const { password } = req.body;

    if (!resellerId || !password || String(password).length < 6) {
      return res.status(400).json({ error: "ID y contraseña mínima de 6 caracteres son obligatorios" });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const result = await pool.query(
      `UPDATE users
       SET email = lower(trim(email)),
           password = $1,
           role = 'user',
           owner_user_id = $2,
           is_subadmin = FALSE,
           is_enabled = TRUE
       WHERE id = $3
         AND (owner_user_id = $2 OR owner_user_id IS NULL OR owner_user_id = 0)
       RETURNING id, name, email, role, balance, owner_user_id, COALESCE(is_enabled, TRUE) AS is_enabled`,
      [hashedPassword, req.user.id, resellerId]
    );

    if (!result.rows[0]) {
      return res.status(404).json({ error: "Vendedor no encontrado en tu panel" });
    }

    res.json({ message: "Acceso del vendedor reparado correctamente", user: result.rows[0] });
  } catch (err) {
    console.error("Error reparando acceso de vendedor:", err.message);
    res.status(500).json({ error: "Error reparando acceso del vendedor" });
  }
});



// Repara acceso por correo exacto desde el panel independiente.
// Útil cuando el vendedor fue creado antes pero no quedó ligado correctamente.
app.post("/api/distributor/resellers/repair-by-email", authMiddleware, distributorMiddleware, async (req, res) => {
  try {
    const cleanEmail = String(req.body.email || "").trim().toLowerCase();
    const cleanName = String(req.body.name || "").trim() || cleanEmail;
    const password = String(req.body.password || "");

    if (!cleanEmail || !password || password.length < 6) {
      return res.status(400).json({ error: "Correo y contraseña mínima de 6 caracteres son obligatorios" });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const existing = await pool.query(
      `SELECT id, owner_user_id
       FROM users
       WHERE lower(regexp_replace(trim(email), '\s+', '', 'g')) = lower(regexp_replace($1, '\s+', '', 'g'))
       ORDER BY id DESC
       LIMIT 1`,
      [cleanEmail]
    );

    let result;

    if (existing.rows[0]) {
      const existingUser = existing.rows[0];
      if (existingUser.owner_user_id && Number(existingUser.owner_user_id) !== Number(req.user.id)) {
        return res.status(400).json({ error: "Ese correo ya pertenece a otro panel" });
      }
      result = await pool.query(
        `UPDATE users
         SET name = $1,
             email = $2,
             password = $3,
             role = 'user',
             owner_user_id = $4,
             is_subadmin = FALSE,
             is_enabled = TRUE
         WHERE id = $5
         RETURNING id, name, email, role, balance, owner_user_id, COALESCE(is_enabled, TRUE) AS is_enabled`,
        [cleanName, cleanEmail, hashedPassword, req.user.id, existingUser.id]
      );
    } else {
      result = await pool.query(
        `INSERT INTO users (name, email, password, role, balance, owner_user_id, is_subadmin, is_enabled)
         VALUES ($1, $2, $3, 'user', 0, $4, FALSE, TRUE)
         RETURNING id, name, email, role, balance, owner_user_id, COALESCE(is_enabled, TRUE) AS is_enabled`,
        [cleanName, cleanEmail, hashedPassword, req.user.id]
      );
    }

    res.json({ message: "Acceso reparado correctamente. Ya puede iniciar sesión con esa contraseña.", user: result.rows[0] });
  } catch (err) {
    console.error("Error reparando acceso por correo:", err.message);
    res.status(500).json({ error: "Error reparando acceso por correo" });
  }
});

app.patch("/api/distributor/resellers/:id/status", authMiddleware, distributorMiddleware, async (req, res) => {
  try {
    const resellerId = Number(req.params.id);
    const { enabled } = req.body;

    if (!resellerId || typeof enabled !== "boolean") {
      return res.status(400).json({ error: "ID y estado habilitado son obligatorios" });
    }

    const result = await pool.query(
      `UPDATE users
       SET is_enabled = $1
       WHERE id = $2 AND owner_user_id = $3
       RETURNING id, name, email, COALESCE(is_enabled, TRUE) AS is_enabled`,
      [enabled, resellerId, req.user.id]
    );

    if (!result.rows[0]) {
      return res.status(404).json({ error: "Vendedor no encontrado en tu panel" });
    }

    res.json({ message: enabled ? "Vendedor habilitado correctamente" : "Vendedor deshabilitado correctamente", user: result.rows[0] });
  } catch (err) {
    console.error("Error cambiando estado de vendedor:", err.message);
    res.status(500).json({ error: "Error cambiando estado del vendedor" });
  }
});

app.post("/api/distributor/resellers/disable-inactive", authMiddleware, distributorMiddleware, async (req, res) => {
  try {
    const result = await pool.query(
      `UPDATE users u
       SET is_enabled = FALSE
       WHERE u.owner_user_id = $1
         AND COALESCE(u.is_enabled, TRUE) = TRUE
         AND NOT EXISTS (
           SELECT 1
           FROM (
             SELECT o.created_at AS ts FROM orders o WHERE o.user_id = u.id AND o.created_at >= NOW() - INTERVAL '2 months'
             UNION ALL
             SELECT br.created_at AS ts FROM balance_requests br WHERE br.user_id = u.id AND br.created_at >= NOW() - INTERVAL '2 months'
             UNION ALL
             SELECT ar.created_at AS ts FROM account_reports ar WHERE ar.user_id = u.id AND ar.created_at >= NOW() - INTERVAL '2 months'
           ) mov
         )
       RETURNING u.id`,
      [req.user.id]
    );

    res.json({ message: `Se deshabilitaron ${result.rowCount || 0} vendedores sin movimientos en los últimos 2 meses`, affected: Number(result.rowCount || 0) });
  } catch (err) {
    console.error("Error deshabilitando vendedores inactivos:", err.message);
    res.status(500).json({ error: "Error deshabilitando vendedores inactivos" });
  }
});

app.get("/api/distributor/prices", authMiddleware, distributorMiddleware, async (req, res) => {
  try {
    const viewer = await getViewerContext(req.user.id);

    // Si es panel vendido/rentado: solo sus productos propios.
    if (viewer && viewer.is_panel_admin) {
      const result = await pool.query(
        `SELECT
           products.id AS product_id,
           products.name,
           products.category,
           products.price AS general_price,
           COALESCE(products.cost_price, products.price, 0) AS owner_price,
           COALESCE(subadmin_reseller_prices.sale_price, products.price) AS reseller_price
         FROM products
         LEFT JOIN subadmin_reseller_prices
           ON subadmin_reseller_prices.product_id = products.id
          AND subadmin_reseller_prices.owner_user_id = $1
         WHERE products.active = 1
           AND products.owner_admin_id = $1
         ORDER BY products.category ASC, products.name ASC`,
        [req.user.id]
      );
      return res.json(result.rows);
    }

    // Si es usuario convertido a distribuidor independiente: depende del admin global.
    // Ve productos globales y los precios especiales que el admin principal le asignó.
    const result = await pool.query(
      `SELECT
         products.id AS product_id,
         products.name,
         products.category,
         products.price AS general_price,
         COALESCE(user_product_prices.sale_price, products.price) AS owner_price,
         COALESCE(subadmin_reseller_prices.sale_price, user_product_prices.sale_price, products.price) AS reseller_price
       FROM products
       LEFT JOIN user_product_prices
         ON user_product_prices.product_id = products.id
        AND user_product_prices.user_id = $1
       LEFT JOIN subadmin_reseller_prices
         ON subadmin_reseller_prices.product_id = products.id
        AND subadmin_reseller_prices.owner_user_id = $1
       WHERE products.active = 1
         AND (products.owner_admin_id IS NULL OR products.owner_admin_id = 0)
       ORDER BY products.category ASC, products.name ASC`,
      [req.user.id]
    );

    res.json(result.rows);
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error cargando precios para vendedores" });
  }
});

app.patch("/api/distributor/prices", authMiddleware, distributorMiddleware, async (req, res) => {
  try {
    const { product_id, sale_price } = req.body;
    const priceNumber = Number(sale_price);

    if (!product_id || !priceNumber || priceNumber <= 0) {
      return res.status(400).json({ error: "Producto y precio válido son obligatorios" });
    }

    const viewer = await getViewerContext(req.user.id);
    const productParams = viewer?.is_panel_admin ? [product_id, req.user.id] : [product_id];
    const productWhere = viewer?.is_panel_admin
      ? `id = $1 AND active = 1 AND owner_admin_id = $2`
      : `id = $1 AND active = 1 AND (owner_admin_id IS NULL OR owner_admin_id = 0)`;

    const productCheck = await pool.query(`SELECT id FROM products WHERE ${productWhere} LIMIT 1`, productParams);
    if (!productCheck.rows.length) {
      return res.status(404).json({ error: "Producto no disponible para este panel" });
    }

    const updateResult = await pool.query(
      `UPDATE subadmin_reseller_prices
       SET sale_price = $3, updated_at = NOW()
       WHERE owner_user_id = $1 AND product_id = $2`,
      [req.user.id, product_id, priceNumber]
    );

    if (updateResult.rowCount === 0) {
      await pool.query(
        `INSERT INTO subadmin_reseller_prices (owner_user_id, product_id, sale_price, created_at, updated_at)
         VALUES ($1, $2, $3, NOW(), NOW())`,
        [req.user.id, product_id, priceNumber]
      );
    }

    res.json({ message: "Precio para vendedores actualizado" });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error guardando precio para vendedores" });
  }
});

// DISTRIBUIDOR: REPORTE DE GANANCIAS DE SUS VENDEDORES
app.get("/api/distributor/earnings", authMiddleware, distributorMiddleware, async (req, res) => {
  try {
    const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
    const defaultsResult = await pool.query(
      `SELECT
         date_trunc('month', NOW() AT TIME ZONE 'America/Mexico_City')::date::text AS month_start,
         (NOW() AT TIME ZONE 'America/Mexico_City')::date::text AS today`
    );

    const defaults = defaultsResult.rows[0] || {};
    const requestedStart = String(req.query.start_date || '').trim();
    const requestedEnd = String(req.query.end_date || '').trim();
    const startDate = dateRegex.test(requestedStart) ? requestedStart : defaults.month_start;
    const endDate = dateRegex.test(requestedEnd) ? requestedEnd : defaults.today;

    if (!startDate || !endDate || startDate > endDate) {
      return res.status(400).json({ error: 'El rango de fechas no es válido' });
    }

    const rangeResult = await pool.query(
      `SELECT ($2::date - $1::date)::int AS total_days`,
      [startDate, endDate]
    );
    if (Number(rangeResult.rows[0]?.total_days || 0) > 366) {
      return res.status(400).json({ error: 'Selecciona un rango máximo de 366 días' });
    }

    const distributor = await getFullUser(req.user.id);
    if (!distributor || distributor.is_subadmin !== true) {
      return res.status(403).json({ error: 'Distribuidor requerido' });
    }

    // Inicializa el historial anterior a esta versión una sola vez. Después, cada venta
    // y reembolso se registra al momento de ocurrir.
    const wallet = await getDistributorEarningsWallet(pool, req.user.id, 80);

    const ordersResult = await pool.query(
      `SELECT
         o.id,
         o.user_id,
         o.product_id,
         o.amount,
         o.refunded,
         o.distributor_cost_snapshot,
         sale_ledger.distributor_cost AS ledger_distributor_cost,
         o.product_name_snapshot,
         o.product_category_snapshot,
         o.created_at,
         u.name AS seller_name,
         u.email AS seller_email,
         p.name,
         p.category,
         p.price,
         p.cost_price,
         p.product_type,
         p.combo_items,
         p.combo_discount,
         p.owner_admin_id,
         CASE WHEN COALESCE(refunds.refund_amount, 0) > 0 THEN refunds.refund_amount WHEN COALESCE(o.refunded, 0) = 1 THEN o.amount ELSE 0 END AS refund_amount_total,
         to_char(((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City'), 'DD/MM/YYYY HH24:MI:SS') AS created_at_mx
       FROM orders o
       INNER JOIN users u ON u.id = o.user_id
       INNER JOIN products p ON p.id = o.product_id
       LEFT JOIN distributor_earnings_ledger sale_ledger
         ON sale_ledger.order_id = o.id
        AND sale_ledger.movement_type = 'venta'
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(ar.refund_amount), 0) AS refund_amount
         FROM account_reports ar
         WHERE ar.order_id = o.id
           AND COALESCE(ar.refund_amount, 0) > 0
           AND lower(COALESCE(ar.resolution_type, '')) = 'reembolso'
       ) refunds ON TRUE
       WHERE u.owner_user_id = $1
         AND o.status = 'exito'
         AND ((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date >= $2::date
         AND ((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date <= $3::date
       ORDER BY o.created_at DESC, o.id DESC`,
      [req.user.id, startDate, endDate]
    );

    const currentCostCache = new Map();
    const details = [];
    const sellerMap = new Map();
    const productMap = new Map();
    let grossSales = 0;
    let totalRefunds = 0;
    let totalSales = 0;
    let totalCost = 0;
    let totalProfit = 0;
    let refundedOrders = 0;
    let estimatedCostOrders = 0;

    for (const row of ordersResult.rows) {
      const grossSaleAmount = Math.max(0, roundMoney(row.amount));
      let distributorCost = row.distributor_cost_snapshot === null || row.distributor_cost_snapshot === undefined
        ? null
        : Number(row.distributor_cost_snapshot);
      let costSource = 'snapshot';

      if (!Number.isFinite(distributorCost) && row.ledger_distributor_cost !== null && row.ledger_distributor_cost !== undefined) {
        distributorCost = Number(row.ledger_distributor_cost);
        costSource = 'historial_ganancias';
      }

      if (!Number.isFinite(distributorCost)) {
        const productId = Number(row.product_id || 0);
        if (!currentCostCache.has(productId)) {
          const currentCost = normalizeProductType(row.product_type) === 'combo_auto'
            ? await calculateComboPrice(pool, distributor, row)
            : await getEffectiveProductPrice(pool, distributor, row);
          currentCostCache.set(productId, Math.max(0, Number(currentCost || 0)));
        }
        distributorCost = currentCostCache.get(productId) || 0;
        costSource = 'precio_actual';
        estimatedCostOrders += 1;
      }

      distributorCost = Math.max(0, roundMoney(distributorCost));
      const refundAmount = Math.max(0, Math.min(grossSaleAmount, roundMoney(row.refund_amount_total)));
      const refundRatio = grossSaleAmount > 0 ? Math.max(0, Math.min(1, refundAmount / grossSaleAmount)) : 0;
      const netSaleAmount = roundMoney(grossSaleAmount - refundAmount);
      const netDistributorCost = roundMoney(distributorCost * (1 - refundRatio));
      const originalProfit = roundMoney(grossSaleAmount - distributorCost);
      const profitAdjustment = roundMoney(originalProfit * refundRatio);
      const profit = roundMoney(originalProfit - profitAdjustment);
      const productName = String(row.product_name_snapshot || row.name || 'Producto').trim();
      const productCategory = String(row.product_category_snapshot || row.category || 'Otros').trim();
      const sellerId = Number(row.user_id || 0);

      grossSales += grossSaleAmount;
      totalRefunds += refundAmount;
      totalSales += netSaleAmount;
      totalCost += netDistributorCost;
      totalProfit += profit;
      if (refundAmount > 0) refundedOrders += 1;

      details.push({
        id: Number(row.id),
        seller_id: sellerId,
        seller_name: row.seller_name || 'Vendedor',
        seller_email: row.seller_email || '',
        product_id: Number(row.product_id || 0),
        product_name: productName,
        product_category: productCategory,
        gross_sale_amount: roundMoney(grossSaleAmount),
        refund_amount: roundMoney(refundAmount),
        sale_amount: roundMoney(netSaleAmount),
        original_distributor_cost: roundMoney(distributorCost),
        distributor_cost: roundMoney(netDistributorCost),
        original_profit: roundMoney(originalProfit),
        refund_profit_adjustment: roundMoney(profitAdjustment),
        refund_percent: Number((refundRatio * 100).toFixed(2)),
        profit,
        cost_source: costSource,
        created_at: row.created_at,
        created_at_mx: row.created_at_mx || ''
      });

      const sellerKey = String(sellerId);
      const sellerSummary = sellerMap.get(sellerKey) || {
        seller_id: sellerId,
        seller_name: row.seller_name || 'Vendedor',
        seller_email: row.seller_email || '',
        total_orders: 0,
        gross_sales: 0,
        total_refunds: 0,
        total_sales: 0,
        total_cost: 0,
        total_profit: 0
      };
      sellerSummary.total_orders += 1;
      sellerSummary.gross_sales += grossSaleAmount;
      sellerSummary.total_refunds += refundAmount;
      sellerSummary.total_sales += netSaleAmount;
      sellerSummary.total_cost += netDistributorCost;
      sellerSummary.total_profit += profit;
      sellerMap.set(sellerKey, sellerSummary);

      const productKey = `${Number(row.product_id || 0)}:${productName}`;
      const productSummary = productMap.get(productKey) || {
        product_id: Number(row.product_id || 0),
        product_name: productName,
        product_category: productCategory,
        total_orders: 0,
        gross_sales: 0,
        total_refunds: 0,
        total_sales: 0,
        total_cost: 0,
        total_profit: 0
      };
      productSummary.total_orders += 1;
      productSummary.gross_sales += grossSaleAmount;
      productSummary.total_refunds += refundAmount;
      productSummary.total_sales += netSaleAmount;
      productSummary.total_cost += netDistributorCost;
      productSummary.total_profit += profit;
      productMap.set(productKey, productSummary);
    }

    const roundSummary = (row) => ({
      ...row,
      gross_sales: roundMoney(row.gross_sales),
      total_refunds: roundMoney(row.total_refunds),
      total_sales: roundMoney(row.total_sales),
      total_cost: roundMoney(row.total_cost),
      total_profit: roundMoney(row.total_profit)
    });

    totalSales = roundMoney(totalSales);
    totalCost = roundMoney(totalCost);
    totalProfit = roundMoney(totalProfit);
    const bySeller = Array.from(sellerMap.values())
      .map(roundSummary)
      .sort((a, b) => b.total_profit - a.total_profit || b.total_sales - a.total_sales);
    const byProduct = Array.from(productMap.values())
      .map(roundSummary)
      .sort((a, b) => b.total_profit - a.total_profit || b.total_sales - a.total_sales);

    res.json({
      start_date: startDate,
      end_date: endDate,
      timezone: 'America/Mexico_City',
      wallet,
      summary: {
        total_orders: details.length,
        refunded_orders: refundedOrders,
        gross_sales: roundMoney(grossSales),
        total_refunds: roundMoney(totalRefunds),
        total_sales: totalSales,
        total_cost: totalCost,
        total_profit: totalProfit,
        margin_percent: totalSales > 0 ? Number(((totalProfit / totalSales) * 100).toFixed(2)) : 0,
        estimated_cost_orders: estimatedCostOrders
      },
      by_seller: bySeller,
      by_product: byProduct,
      details
    });
  } catch (err) {
    console.error('Error generando reporte de ganancias del distribuidor:', err.message);
    res.status(500).json({ error: 'Error generando reporte de ganancias' });
  }
});

// DISTRIBUIDOR: CUENTA DE GANANCIAS (independiente del saldo de compra)
app.get("/api/distributor/earnings/wallet", authMiddleware, distributorMiddleware, async (req, res) => {
  try {
    const wallet = await getDistributorEarningsWallet(pool, req.user.id, 80);
    res.json(wallet);
  } catch (err) {
    console.error('Error cargando cuenta de ganancias:', err.message);
    res.status(500).json({ error: 'Error cargando cuenta de ganancias' });
  }
});

// DISTRIBUIDOR: TRANSFERIR GANANCIAS A SU SALDO DE COMPRA
app.post("/api/distributor/earnings/transfer", authMiddleware, distributorMiddleware, async (req, res) => {
  const client = await pool.connect();
  let transactionStarted = false;

  try {
    const amount = roundMoney(req.body?.amount);
    const note = String(req.body?.note || '').trim().slice(0, 300);

    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Ingresa una cantidad mayor a 0' });
    }

    await client.query('BEGIN');
    transactionStarted = true;

    const distributorResult = await client.query(
      `SELECT id, balance, COALESCE(is_subadmin, false) AS is_subadmin
       FROM users
       WHERE id = $1
       FOR UPDATE`,
      [req.user.id]
    );
    const distributor = distributorResult.rows[0];

    if (!distributor || distributor.is_subadmin !== true) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(403).json({ error: 'Distribuidor requerido' });
    }

    await ensureDistributorEarningsInitialized(client, req.user.id);

    const availableResult = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS available
       FROM distributor_earnings_ledger
       WHERE distributor_id = $1`,
      [req.user.id]
    );
    const available = roundMoney(availableResult.rows[0]?.available || 0);

    if (available <= 0 || amount > available) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(400).json({
        error: `Ganancias disponibles insuficientes. Disponible: $${available.toFixed(2)}`,
        earnings_available: available
      });
    }

    await client.query(
      `UPDATE users SET balance = COALESCE(balance, 0) + $1 WHERE id = $2`,
      [amount, req.user.id]
    );

    await client.query(
      `INSERT INTO distributor_earnings_ledger
       (distributor_id, movement_type, amount, sale_amount, distributor_cost, refund_amount, note, created_at)
       VALUES ($1, 'transferencia_saldo', $2, 0, 0, 0, $3, NOW())`,
      [req.user.id, -amount, note || `Transferencia de ganancias a saldo por $${amount.toFixed(2)}`]
    );

    await client.query('COMMIT');
    transactionStarted = false;

    const wallet = await getDistributorEarningsWallet(pool, req.user.id, 80);
    res.json({
      message: `Se transfirieron $${amount.toFixed(2)} de Ganancias a tu Saldo de compra`,
      transferred_amount: amount,
      wallet
    });
  } catch (err) {
    if (transactionStarted) {
      try { await client.query('ROLLBACK'); } catch (_) {}
    }
    console.error('Error transfiriendo ganancias a saldo:', err.message);
    res.status(500).json({ error: 'Error transfiriendo ganancias a saldo' });
  } finally {
    client.release();
  }
});

// SEGURIDAD: los distribuidores no pueden crear ni descontar saldo de vendedores.
// El saldo solo puede ajustarlo el administrador mediante /api/admin/add-balance
// o /api/admin/remove-balance, protegidos por authMiddleware + adminMiddleware.
// Se conserva esta ruta para responder explícitamente a clientes antiguos sin modificar datos.
app.post("/api/distributor/add-balance", authMiddleware, distributorMiddleware, async (req, res) => {
  return res.status(403).json({
    error: "No tienes permiso para agregar saldo a tus vendedores. Solicita la recarga al administrador principal.",
    code: "ADMIN_BALANCE_ONLY"
  });
});



// ============================================================
// ADMIN PRINCIPAL: RENTABILIDAD Y CALIDAD
// ============================================================
function normalizeAnalyticsDateRange(startValue, endValue) {
  const clean = (value) => String(value || '').trim();
  const today = new Date();
  const mxParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Mexico_City', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(today).reduce((acc, part) => { acc[part.type] = part.value; return acc; }, {});
  const todayMx = `${mxParts.year}-${mxParts.month}-${mxParts.day}`;
  const firstOfMonth = `${mxParts.year}-${mxParts.month}-01`;
  const startDate = clean(startValue) || firstOfMonth;
  const endDate = clean(endValue) || todayMx;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
    throw new Error('Rango de fechas inválido. Usa YYYY-MM-DD.');
  }
  if (startDate > endDate) throw new Error('La fecha inicial no puede ser posterior a la final.');
  return { startDate, endDate };
}

app.patch('/api/admin/mother-accounts/:id/analytics-meta', authMiddleware, adminMiddleware, mainAdminMiddleware, async (req, res) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id || 0);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Cuenta madre inválida' });

    const providerName = String(req.body?.provider_name || '').trim().slice(0, 160);
    const rawCost = req.body?.purchase_cost_total;
    const purchaseCost = rawCost === null || rawCost === undefined || String(rawCost).trim() === '' ? null : Number(rawCost);
    const sellByProfile = req.body?.sell_by_profile === true || req.body?.sell_by_profile === 1 || req.body?.sell_by_profile === '1' || String(req.body?.sell_by_profile || '').toLowerCase() === 'true';
    const rawProfileCount = req.body?.configured_profile_count;
    const configuredProfileCount = rawProfileCount === null || rawProfileCount === undefined || String(rawProfileCount).trim() === '' ? null : Number(rawProfileCount);
    const rawProfileCost = req.body?.profile_cost_override;
    const profileCostOverride = rawProfileCost === null || rawProfileCost === undefined || String(rawProfileCost).trim() === '' ? null : Number(rawProfileCost);
    const rawSalePriceFull = req.body?.sale_price_full;
    const salePriceFull = rawSalePriceFull === null || rawSalePriceFull === undefined || String(rawSalePriceFull).trim() === '' ? null : Number(rawSalePriceFull);
    const rawSalePriceProfile = req.body?.sale_price_profile;
    const salePriceProfile = rawSalePriceProfile === null || rawSalePriceProfile === undefined || String(rawSalePriceProfile).trim() === '' ? null : Number(rawSalePriceProfile);
    const partialUpdate = req.body?.partial_update === true || req.body?.partial_update === 1 || String(req.body?.partial_update || '').toLowerCase() === 'true';
    const clearProfileCostOverride = req.body?.clear_profile_cost_override === true || req.body?.clear_profile_cost_override === 1 || String(req.body?.clear_profile_cost_override || '').toLowerCase() === 'true';

    if (purchaseCost !== null && (!Number.isFinite(purchaseCost) || purchaseCost < 0)) {
      return res.status(400).json({ error: 'El costo total debe ser mayor o igual a 0' });
    }
    if (configuredProfileCount !== null && (!Number.isInteger(configuredProfileCount) || configuredProfileCount <= 0 || configuredProfileCount > 500)) {
      return res.status(400).json({ error: 'La cantidad de perfiles debe ser un entero entre 1 y 500' });
    }
    if (profileCostOverride !== null && (!Number.isFinite(profileCostOverride) || profileCostOverride < 0)) {
      return res.status(400).json({ error: 'El costo manual por perfil debe ser mayor o igual a 0' });
    }
    if (salePriceFull !== null && (!Number.isFinite(salePriceFull) || salePriceFull < 0)) {
      return res.status(400).json({ error: 'El precio de venta de cuenta completa debe ser mayor o igual a 0' });
    }
    if (salePriceProfile !== null && (!Number.isFinite(salePriceProfile) || salePriceProfile < 0)) {
      return res.status(400).json({ error: 'El precio de venta por perfil debe ser mayor o igual a 0' });
    }
    if (sellByProfile && profileCostOverride === null && purchaseCost !== null && !configuredProfileCount) {
      return res.status(400).json({ error: 'Si vendes por perfil, indica cuántos perfiles tiene la cuenta o captura un costo manual por perfil' });
    }

    await client.query('BEGIN');
    const beforeResult = await client.query(
      `SELECT id, provider_name, purchase_cost_total, sell_by_profile, configured_profile_count, profile_cost_override, sale_price_full, sale_price_profile
       FROM mother_accounts
       WHERE id = $1 AND COALESCE(owner_admin_id, 0) = 0
       FOR UPDATE`,
      [id]
    );
    const before = beforeResult.rows[0];
    if (!before) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Cuenta madre no encontrada' });
    }

    // En edición rápida desde 'Cuentas pendientes' solo se corrigen los campos
    // financieros/proveedor capturados; nunca se borran precios de venta existentes.
    const effectiveProvider = partialUpdate && !providerName ? before.provider_name : providerName;
    const effectivePurchaseCost = partialUpdate && purchaseCost === null ? before.purchase_cost_total : purchaseCost;
    const effectiveSellByProfile = partialUpdate ? (configuredProfileCount !== null ? sellByProfile : !!before.sell_by_profile) : sellByProfile;
    const effectiveProfileCount = partialUpdate && configuredProfileCount === null ? before.configured_profile_count : (effectiveSellByProfile ? configuredProfileCount : null);
    const effectiveProfileOverride = clearProfileCostOverride ? null : (partialUpdate && profileCostOverride === null ? before.profile_cost_override : (effectiveSellByProfile ? profileCostOverride : null));
    const effectiveSaleFull = partialUpdate && salePriceFull === null ? before.sale_price_full : salePriceFull;
    const effectiveSaleProfile = partialUpdate && salePriceProfile === null ? before.sale_price_profile : (effectiveSellByProfile ? salePriceProfile : null);

    const result = await client.query(
      `UPDATE mother_accounts
       SET provider_name = $2,
           purchase_cost_total = $3,
           sell_by_profile = $4,
           configured_profile_count = $5,
           profile_cost_override = $6,
           sale_price_full = $7,
           sale_price_profile = $8,
           updated_at = NOW()
       WHERE id = $1 AND COALESCE(owner_admin_id, 0) = 0
       RETURNING id, provider_name, purchase_cost_total, sell_by_profile, configured_profile_count, profile_cost_override, sale_price_full, sale_price_profile`,
      [id, effectiveProvider, effectivePurchaseCost, effectiveSellByProfile, effectiveSellByProfile ? effectiveProfileCount : null, effectiveSellByProfile ? effectiveProfileOverride : null, effectiveSaleFull, effectiveSellByProfile ? effectiveSaleProfile : null]
    );

    const actualProfilesResult = await client.query(
      `SELECT COUNT(*)::int AS total FROM platform_accounts WHERE mother_account_id = $1 AND COALESCE(owner_admin_id, 0) = 0`,
      [id]
    );
    const actualProfiles = Number(actualProfilesResult.rows[0]?.total || 0);
    const effectiveUnitCost = deriveMotherUnitCost(result.rows[0], actualProfiles);

    // IMPORTANTE: nunca propagamos el costo de la cuenta madre a
    // platform_accounts.purchase_price. Cada unidad conserva el precio_compra
    // que llegó en su propia carga masiva. La cuenta madre solo sirve como
    // respaldo para inventario legacy sin costo unitario.

    await recordAdminAudit(client, req, {
      action: 'mother_account_cost_config',
      entityType: 'mother_account',
      entityId: id,
      summary: `Configuración de costo actualizada para cuenta madre #${id}`,
      metadata: {
        before,
        provider_name: providerName,
        purchase_cost_total: purchaseCost,
        sell_by_profile: sellByProfile,
        configured_profile_count: sellByProfile ? configuredProfileCount : null,
        profile_cost_override: sellByProfile ? profileCostOverride : null,
        clear_profile_cost_override: clearProfileCostOverride,
        sale_price_full: salePriceFull,
        sale_price_profile: sellByProfile ? salePriceProfile : null,
        effective_unit_cost: effectiveUnitCost
      }
    });

    await client.query('COMMIT');
    res.json({
      message: 'Configuración financiera de cuenta madre actualizada',
      mother_account: { ...result.rows[0], actual_profile_count: actualProfiles, effective_unit_cost: effectiveUnitCost }
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error actualizando metadatos de cuenta madre:', err.message);
    res.status(500).json({ error: err.message || 'Error actualizando proveedor/costo de cuenta madre' });
  } finally {
    client.release();
  }
});


app.patch('/api/admin/profit-quality/orders/:id/provider', authMiddleware, adminMiddleware, mainAdminMiddleware, async (req, res) => {
  const client = await pool.connect();
  try {
    const orderId = Number(req.params.id || 0);
    const providerName = String(req.body?.provider_name || '').trim().slice(0, 160);
    const motherAccountId = Number(req.body?.mother_account_id || 0);
    if (!Number.isInteger(orderId) || orderId <= 0) return res.status(400).json({ error: 'Venta inválida' });
    if (!providerName) return res.status(400).json({ error: 'Selecciona o escribe un proveedor' });

    await client.query('BEGIN');
    const orderResult = await client.query(
      `SELECT id, assigned_platform_account_id, delivered_account_data, profitability_provider_override
       FROM orders WHERE id = $1 AND status = 'exito' AND COALESCE(owner_admin_id, 0) = 0 FOR UPDATE`,
      [orderId]
    );
    const order = orderResult.rows[0];
    if (!order) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Venta no encontrada' }); }

    let linkedMotherId = motherAccountId > 0 ? motherAccountId : 0;
    if (!linkedMotherId) {
      const linkResult = await client.query(
        `SELECT pa.mother_account_id
         FROM platform_accounts pa
         LEFT JOIN mother_accounts ma ON ma.id = pa.mother_account_id
         WHERE pa.mother_account_id IS NOT NULL
           AND COALESCE(pa.owner_admin_id, 0) = 0
           AND COALESCE(ma.owner_admin_id, 0) = 0
           AND (
             pa.assigned_order_id = $1
             OR pa.id = $2
             OR EXISTS (SELECT 1 FROM account_recovery_log arl WHERE arl.order_id = $1 AND arl.account_id = pa.id)
           )
         ORDER BY CASE WHEN pa.id = $2 THEN 0 ELSE 1 END, CASE WHEN pa.assigned_order_id = $1 THEN 0 ELSE 1 END, pa.id DESC
         LIMIT 1`,
        [orderId, Number(order.assigned_platform_account_id || 0)]
      );
      linkedMotherId = Number(linkResult.rows[0]?.mother_account_id || 0);
    }

    if (linkedMotherId > 0) {
      const mother = await client.query(
        `SELECT id, provider_name FROM mother_accounts WHERE id = $1 AND COALESCE(owner_admin_id, 0) = 0 FOR UPDATE`,
        [linkedMotherId]
      );
      if (!mother.rows[0]) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Cuenta madre no encontrada' }); }
      await client.query(`UPDATE mother_accounts SET provider_name = $2, updated_at = NOW() WHERE id = $1`, [linkedMotherId, providerName]);
      await client.query(`UPDATE orders SET profitability_provider_override = '' WHERE id = $1`, [orderId]);
      await recordAdminAudit(client, req, {
        action: 'profitability_provider_assign', entityType: 'mother_account', entityId: linkedMotherId,
        summary: `Proveedor asignado desde Rentabilidad a cuenta madre #${linkedMotherId}: ${providerName}`,
        metadata: { order_id: orderId, provider_name: providerName, mode: 'mother_account' }
      });
      await client.query('COMMIT');
      return res.json({ message: `Proveedor asignado a la cuenta madre #${linkedMotherId}`, mode: 'mother_account', mother_account_id: linkedMotherId, provider_name: providerName });
    }

    await client.query(`UPDATE orders SET profitability_provider_override = $2 WHERE id = $1`, [orderId, providerName]);
    await recordAdminAudit(client, req, {
      action: 'profitability_provider_assign', entityType: 'order', entityId: orderId,
      summary: `Proveedor asignado desde Rentabilidad a venta #${orderId}: ${providerName}`,
      metadata: { order_id: orderId, provider_name: providerName, mode: 'order_override' }
    });
    await client.query('COMMIT');
    res.json({ message: `Proveedor asignado a la venta #${orderId}`, mode: 'order_override', order_id: orderId, provider_name: providerName });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error asignando proveedor desde rentabilidad:', err.message);
    res.status(500).json({ error: err.message || 'No se pudo asignar el proveedor' });
  } finally { client.release(); }
});

app.get('/api/admin/profit-quality', authMiddleware, adminMiddleware, mainAdminMiddleware, async (req, res) => {
  try {
    const { startDate, endDate } = normalizeAnalyticsDateRange(req.query.start_date, req.query.end_date);

    // Trámites digitales no forman parte de la rentabilidad por proveedor/inventario.
    // No llevan cuenta madre, proveedor ni perfiles, por lo que deben quedar fuera de
    // los totales de rentabilidad y de la bandeja de ventas sin proveedor.
    // Se usa la categoría como fuente principal y el nombre/categoría histórica como
    // respaldo para pedidos antiguos.
    const nonProfitabilityTramiteSql = `
      (
        translate(lower(COALESCE(NULLIF(TRIM(o.product_category_snapshot), ''), NULLIF(TRIM(p.category), ''), '')), 'áéíóúü', 'aeiouu') LIKE '%tramite%'
        OR translate(lower(COALESCE(NULLIF(TRIM(o.product_name_snapshot), ''), NULLIF(TRIM(p.name), ''), '')), 'áéíóúü', 'aeiouu') LIKE '%tramite%'
      )
    `;
    const salesResult = await pool.query(
      `SELECT
         o.id, o.user_id, o.product_id, o.amount, o.product_cost_snapshot, o.distributor_cost_snapshot,
         o.product_name_snapshot, o.product_category_snapshot, o.created_at, o.profitability_provider_override,
         u.name AS seller_name, u.email AS seller_email, u.owner_user_id AS distributor_id,
         distributor.name AS distributor_name,
         p.name AS current_product_name,
         COALESCE(p.price, 0) AS admin_list_price,
         COALESCE(p.cost_price, 0) AS current_product_cost,
         CASE WHEN COALESCE(sale_inventory_cost.bulk_inventory_count,0) > 0
              THEN COALESCE(sale_inventory_cost.inventory_cost,0)
              ELSE COALESCE(NULLIF(sale_inventory_cost.inventory_cost, 0), NULLIF(o.product_cost_snapshot, 0), 0) END AS effective_inventory_cost,
         COALESCE(refunds.refund_amount, 0) AS refund_amount,
         COALESCE(earnings.final_earning, 0) AS distributor_final_earning,
         COALESCE(earnings.movement_count, 0)::int AS distributor_earning_movements
       FROM orders o
       JOIN users u ON u.id = o.user_id
       LEFT JOIN users distributor ON distributor.id = u.owner_user_id
       LEFT JOIN products p ON p.id = o.product_id
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(${effectivePlatformAccountPurchaseCostSql('pa','ma')}), 0)::numeric AS inventory_cost,
                COUNT(*) FILTER (WHERE lower(COALESCE(pa.entry_source,'')) IN ('bulk_csv','bulk_inferred'))::int AS bulk_inventory_count
         FROM platform_accounts pa
         LEFT JOIN mother_accounts ma ON ma.id = pa.mother_account_id
         WHERE pa.assigned_order_id = o.id
            OR pa.id = o.assigned_platform_account_id
       ) sale_inventory_cost ON TRUE
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(ar.refund_amount), 0) AS refund_amount
         FROM account_reports ar
         WHERE ar.order_id = o.id AND COALESCE(ar.refund_amount, 0) > 0
       ) refunds ON TRUE
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(del.amount), 0) AS final_earning, COUNT(*)::int AS movement_count
         FROM distributor_earnings_ledger del
         WHERE del.order_id = o.id
           AND del.movement_type IN ('venta', 'ajuste_reembolso')
       ) earnings ON TRUE
       WHERE o.status = 'exito'
         AND COALESCE(o.owner_admin_id, 0) = 0
         AND NOT ${nonProfitabilityTramiteSql}
         AND ((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date BETWEEN $1::date AND $2::date
       ORDER BY o.created_at DESC, o.id DESC`,
      [startDate, endDate]
    );

    const linksResult = await pool.query(
      `SELECT DISTINCT o.id AS order_id, pa.id AS account_id, pa.mother_account_id,
              COALESCE(NULLIF(TRIM(ma.provider_name), ''), 'Sin proveedor') AS provider_name,
              COALESCE(NULLIF(TRIM(pa.platform), ''), NULLIF(TRIM(pa.product_name), ''), ma.product_name, 'Sin plataforma') AS platform_name,
              COALESCE(NULLIF(TRIM(pa.product_name), ''), ma.product_name, 'Sin producto') AS account_product_name,
              ma.product_name AS mother_product_name
       FROM orders o
       LEFT JOIN products p ON p.id = o.product_id
       JOIN platform_accounts pa ON (
         pa.assigned_order_id = o.id
         OR pa.id = o.assigned_platform_account_id
         OR EXISTS (
           SELECT 1
           FROM account_recovery_log arl
           WHERE arl.order_id = o.id AND arl.account_id = pa.id
         )
       )
       LEFT JOIN mother_accounts ma ON ma.id = pa.mother_account_id
       WHERE o.status = 'exito'
         AND COALESCE(o.owner_admin_id, 0) = 0
         AND COALESCE(pa.owner_admin_id, 0) = 0
         AND NOT ${nonProfitabilityTramiteSql}
         AND ((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date BETWEEN $1::date AND $2::date
         AND pa.mother_account_id IS NOT NULL`,
      [startDate, endDate]
    );

    const reportsResult = await pool.query(
      `SELECT
         ar.id, ar.order_id, ar.user_id, ar.issue_type, ar.status, ar.resolution_type,
         ar.refund_amount, ar.created_at, ar.reviewed_at, ar.reported_account_id, ar.replacement_account_id,
         COALESCE(NULLIF(TRIM(ar.reported_platform), ''), NULLIF(TRIM(rpa.product_name), ''), NULLIF(TRIM(rpa.platform), ''), NULLIF(TRIM(o.product_name_snapshot), ''), p.name, 'Sin plataforma') AS platform_name,
         COALESCE(NULLIF(TRIM(o.product_name_snapshot), ''), p.name, 'Sin producto') AS product_name,
         COALESCE(NULLIF(TRIM(rma.provider_name), ''), 'Sin proveedor') AS provider_name,
         rpa.mother_account_id AS reported_mother_account_id,
         seller.name AS seller_name, seller.email AS seller_email, seller.owner_user_id AS distributor_id,
         distributor.name AS distributor_name,
         ${effectivePlatformAccountCostSql('repl','repma')} AS replacement_cost,
         CASE WHEN ar.replacement_account_id IS NOT NULL
                   AND COALESCE(NULLIF(repl.purchase_price, 0), ${effectiveMotherUnitCostSql('repma')}) IS NULL
              THEN true ELSE false END AS replacement_cost_missing,
         COALESCE(NULLIF(TRIM(repma.provider_name), ''), 'Sin proveedor') AS replacement_provider_name
       FROM account_reports ar
       LEFT JOIN orders o ON o.id = ar.order_id
       LEFT JOIN products p ON p.id = o.product_id
       LEFT JOIN users seller ON seller.id = ar.user_id
       LEFT JOIN users distributor ON distributor.id = seller.owner_user_id
       LEFT JOIN platform_accounts rpa ON rpa.id = ar.reported_account_id
       LEFT JOIN mother_accounts rma ON rma.id = rpa.mother_account_id
       LEFT JOIN platform_accounts repl ON repl.id = ar.replacement_account_id
       LEFT JOIN mother_accounts repma ON repma.id = repl.mother_account_id
       WHERE COALESCE(ar.owner_admin_id, o.owner_admin_id, p.owner_admin_id, rpa.owner_admin_id, 0) = 0
         AND ((ar.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date BETWEEN $1::date AND $2::date
       ORDER BY ar.created_at DESC, ar.id DESC`,
      [startDate, endDate]
    );

    const mothersResult = await pool.query(
      `SELECT ma.id, ma.product_name, ma.account_email, ma.provider_name, ma.purchase_cost_total,
              ma.sell_by_profile, ma.configured_profile_count, ma.profile_cost_override, ma.sale_price_full, ma.sale_price_profile,
              ma.original_purchase_date, ma.expiration_date, ma.status,
              COUNT(pa.id)::int AS profile_count,
              COUNT(pa.id) FILTER (WHERE pa.status = 'available')::int AS available_profiles,
              COUNT(pa.id) FILTER (WHERE pa.status = 'delivered')::int AS delivered_profiles,
              COUNT(pa.id) FILTER (WHERE pa.status = 'failed')::int AS failed_profiles,
              CASE WHEN NULLIF(TRIM(COALESCE(ma.provider_name,'')),'') IS NULL THEN TRUE ELSE FALSE END AS provider_missing,
              CASE WHEN ma.purchase_cost_total IS NULL OR ma.purchase_cost_total <= 0 THEN TRUE ELSE FALSE END AS full_cost_missing,
              CASE WHEN ma.sell_by_profile = TRUE
                         AND (ma.configured_profile_count IS NULL OR ma.configured_profile_count <= 0)
                   THEN TRUE ELSE FALSE END AS profile_count_missing,
              CASE WHEN ma.sell_by_profile = TRUE
                         AND (ma.sale_price_profile IS NULL OR ma.sale_price_profile < 0)
                   THEN TRUE ELSE FALSE END AS profile_sale_missing,
              CASE WHEN ma.sell_by_profile = FALSE
                         AND (ma.sale_price_full IS NULL OR ma.sale_price_full < 0)
                   THEN TRUE ELSE FALSE END AS full_sale_missing,
              CASE WHEN ma.sell_by_profile = TRUE
                         AND ma.profile_cost_override IS NOT NULL
                   THEN TRUE ELSE FALSE END AS manual_profile_cost_configured
       FROM mother_accounts ma
       LEFT JOIN platform_accounts pa ON pa.mother_account_id = ma.id
       WHERE COALESCE(ma.owner_admin_id, 0) = 0
       GROUP BY ma.id
       ORDER BY ma.id DESC`,
      []
    );

    // Ventas históricas que sí conservan vínculo con una cuenta madre, pero cuya cuenta madre
    // todavía no tiene proveedor. Esta bandeja es independiente del periodo seleccionado para
    // permitir corregir también ventas antiguas y que el proveedor quede bien asignado en todo
    // el histórico de la cuenta.
    const missingProviderSalesResult = await pool.query(
      `SELECT
         o.id AS order_id, o.created_at, o.amount, o.product_cost_snapshot,
         o.product_name_snapshot, o.delivered_account_data, o.profitability_provider_override,
         u.name AS seller_name, u.email AS seller_email,
         link.account_id, link.mother_account_id, link.account_email,
         link.account_platform, link.account_product_name, link.mother_product_name,
         link.provider_name, link.purchase_cost_total, link.sell_by_profile,
         link.configured_profile_count, link.effective_unit_cost
       FROM orders o
       JOIN users u ON u.id = o.user_id
       LEFT JOIN products p ON p.id = o.product_id
       LEFT JOIN LATERAL (
         SELECT
           pa.id AS account_id, pa.mother_account_id, pa.account_email,
           pa.platform AS account_platform, pa.product_name AS account_product_name,
           ma.product_name AS mother_product_name, ma.provider_name,
           ma.purchase_cost_total, ma.sell_by_profile, ma.configured_profile_count,
           pa.purchase_price AS account_purchase_price,
           ${effectivePlatformAccountCostSql('pa','ma')} AS effective_unit_cost
         FROM platform_accounts pa
         LEFT JOIN mother_accounts ma ON ma.id = pa.mother_account_id
         WHERE pa.mother_account_id IS NOT NULL
           AND COALESCE(pa.owner_admin_id, 0) = 0
           AND COALESCE(ma.owner_admin_id, 0) = 0
           AND (
             pa.assigned_order_id = o.id
             OR pa.id = o.assigned_platform_account_id
             OR EXISTS (
               SELECT 1 FROM account_recovery_log arl
               WHERE arl.order_id = o.id AND arl.account_id = pa.id
             )
           )
         ORDER BY CASE WHEN pa.id = o.assigned_platform_account_id THEN 0 ELSE 1 END,
                  CASE WHEN pa.assigned_order_id = o.id THEN 0 ELSE 1 END,
                  pa.id DESC
         LIMIT 1
       ) link ON TRUE
       WHERE o.status = 'exito'
         AND COALESCE(o.owner_admin_id, 0) = 0
         AND NOT ${nonProfitabilityTramiteSql}
         AND NULLIF(TRIM(COALESCE(o.profitability_provider_override, '')), '') IS NULL
         AND NULLIF(TRIM(COALESCE(link.provider_name, '')), '') IS NULL
       ORDER BY o.created_at DESC, o.id DESC`,
      []
    );

    // Referencias actuales de Productos para mostrar/configurar cuentas históricas.
    const productRefsResult = await pool.query(
      `SELECT name, COALESCE(price, 0) AS sale_price, COALESCE(cost_price, 0) AS cost_price
       FROM products
       WHERE COALESCE(owner_admin_id, 0) = 0`,
      []
    );

    // Vínculos históricos de TODA la vida de cada cuenta madre. No dependen del rango
    // seleccionado arriba; sirven para que una venta de ayer/mes pasado siga visible
    // en la ficha financiera de la cuenta.
    const lifetimeLinksResult = await pool.query(
      `WITH links AS (
         SELECT DISTINCT pa.id AS account_id, pa.mother_account_id, o.id AS order_id
         FROM orders o
         LEFT JOIN products p ON p.id = o.product_id
         JOIN platform_accounts pa ON (
           pa.assigned_order_id = o.id
           OR pa.id = o.assigned_platform_account_id
           OR EXISTS (
             SELECT 1 FROM account_recovery_log arl
             WHERE arl.order_id = o.id AND arl.account_id = pa.id
           )
         )
         WHERE o.status = 'exito'
           AND COALESCE(o.owner_admin_id, 0) = 0
           AND COALESCE(pa.owner_admin_id, 0) = 0
           AND NOT ${nonProfitabilityTramiteSql}
           AND pa.mother_account_id IS NOT NULL
       )
       SELECT l.account_id, l.mother_account_id, l.order_id,
              o.user_id, o.product_id, o.amount, o.product_cost_snapshot, o.distributor_cost_snapshot,
              pa.purchase_price AS account_purchase_price,
              u.owner_user_id AS distributor_id,
              COALESCE(p.price, 0) AS admin_list_price,
              COALESCE(p.cost_price, 0) AS current_product_cost,
              COALESCE(refunds.refund_amount, 0) AS refund_amount,
              COALESCE(earnings.final_earning, 0) AS distributor_final_earning,
              COALESCE(earnings.movement_count, 0)::int AS distributor_earning_movements
       FROM links l
       JOIN orders o ON o.id = l.order_id
       JOIN platform_accounts pa ON pa.id = l.account_id
       JOIN users u ON u.id = o.user_id
       LEFT JOIN products p ON p.id = o.product_id
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(ar.refund_amount), 0) AS refund_amount
         FROM account_reports ar
         WHERE ar.order_id = o.id AND COALESCE(ar.refund_amount, 0) > 0
       ) refunds ON TRUE
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(del.amount), 0) AS final_earning, COUNT(*)::int AS movement_count
         FROM distributor_earnings_ledger del
         WHERE del.order_id = o.id AND del.movement_type IN ('venta', 'ajuste_reembolso')
       ) earnings ON TRUE
       ORDER BY l.order_id, l.account_id`,
      []
    );

    const recoveryCountsResult = await pool.query(
      `SELECT pa.mother_account_id, COUNT(*)::int AS recovered_sales
       FROM account_recovery_log arl
       JOIN platform_accounts pa ON pa.id = arl.account_id
       JOIN orders o ON o.id = arl.order_id AND o.status = 'exito'
       WHERE COALESCE(pa.owner_admin_id, 0) = 0
         AND COALESCE(o.owner_admin_id, 0) = 0
         AND pa.mother_account_id IS NOT NULL
       GROUP BY pa.mother_account_id`,
      []
    );

    const money = (value) => roundMoney(value);
    const orderMap = new Map();
    const sellerSales = new Map();
    const productSales = new Map();
    let grossSales = 0, refunds = 0, distributorEarnings = 0, adminRevenue = 0, saleCost = 0;
    let productCostFallbackOrders = 0, inventoryDerivedCostOrders = 0, snapshotCostOrders = 0;
    let unlinkedInventoryOrders = 0;

    for (const row of salesResult.rows) {
      const gross = Math.max(0, money(row.amount));
      const refund = Math.max(0, Math.min(gross, money(row.refund_amount)));
      let distEarn = money(row.distributor_final_earning);
      if (Number(row.distributor_id || 0) > 0 && Number(row.distributor_earning_movements || 0) === 0 && row.distributor_cost_snapshot !== null && row.distributor_cost_snapshot !== undefined) {
        const distributorCost = Math.max(0, money(row.distributor_cost_snapshot));
        const originalMargin = money(gross - distributorCost);
        const refundRatio = gross > 0 ? Math.max(0, Math.min(1, refund / gross)) : 0;
        distEarn = money(originalMargin * (1 - refundRatio));
      }
      // Rentabilidad REAL del administrador:
      // el ingreso base siempre es lo que el administrador cobra por esa venta,
      // no el precio de lista del producto.
      //
      // Ejemplo:
      //   costo proveedor Disney perfil = $11
      //   venta a vendedor = $30  -> utilidad admin = $19
      //   venta a distribuidor = $20 -> utilidad admin = $9
      // Si el pedido pertenece a un vendedor de un distribuidor,
      // distributor_cost_snapshot conserva el precio que ese distribuidor paga
      // al administrador (por ejemplo $20), aunque el vendedor final haya pagado $30.
      const adminSalePrice = Math.max(0, money(
        row.distributor_cost_snapshot !== null && row.distributor_cost_snapshot !== undefined
          && Number(row.distributor_cost_snapshot) > 0
          ? row.distributor_cost_snapshot
          : gross
      ));
      const refundRatio = gross > 0 ? Math.max(0, Math.min(1, refund / gross)) : 0;
      const revenue = money(adminSalePrice * (1 - refundRatio));
      const snapshotCost = Math.max(0, money(row.effective_inventory_cost || row.product_cost_snapshot));
      const currentProductCost = Math.max(0, money(row.current_product_cost));
      const productName = String(row.product_name_snapshot || row.current_product_name || 'Sin producto').trim();
      const item = { ...row, gross, refund, distributor_earning: distEarn, admin_revenue: revenue, sale_cost_snapshot: snapshotCost, current_product_cost: currentProductCost, sale_cost: snapshotCost, cost_source: snapshotCost > 0 ? 'snapshot' : 'pending', product_name: productName };
      orderMap.set(Number(row.id), item);
      grossSales += gross; refunds += refund; distributorEarnings += distEarn; adminRevenue += revenue;
      const sellerKey = String(Number(row.user_id || 0));
      if (!sellerSales.has(sellerKey)) sellerSales.set(sellerKey, new Set());
      sellerSales.get(sellerKey).add(Number(row.id));
      const productKey = productName.toLowerCase();
      if (!productSales.has(productKey)) productSales.set(productKey, new Set());
      productSales.get(productKey).add(Number(row.id));
    }

    const orderLinks = new Map();
    const providerSales = new Map();
    const platformSales = new Map();
    const accountProductSales = new Map();
    for (const link of linksResult.rows) {
      const oid = Number(link.order_id || 0);
      if (!orderLinks.has(oid)) orderLinks.set(oid, new Map());
      orderLinks.get(oid).set(Number(link.account_id || link.mother_account_id), link);
      const providerKey = String(link.provider_name || 'Sin proveedor').trim().toLowerCase();
      if (!providerSales.has(providerKey)) providerSales.set(providerKey, new Set());
      providerSales.get(providerKey).add(oid);
      const platformKey = String(link.platform_name || 'Sin plataforma').trim().toLowerCase();
      if (!platformSales.has(platformKey)) platformSales.set(platformKey, new Set());
      platformSales.get(platformKey).add(oid);
      const accountProductKey = String(link.account_product_name || 'Sin producto').trim().toLowerCase();
      if (!accountProductSales.has(accountProductKey)) accountProductSales.set(accountProductKey, new Set());
      accountProductSales.get(accountProductKey).add(oid);
    }

    const productRefMap = new Map(productRefsResult.rows.map(row => [
      String(row.name || '').trim().toLowerCase(),
      { sale_price: money(row.sale_price), cost_price: money(row.cost_price) }
    ]));
    const recoveredSalesMap = new Map(recoveryCountsResult.rows.map(row => [Number(row.mother_account_id), Number(row.recovered_sales || 0)]));

    const motherStats = new Map(mothersResult.rows.map(row => {
      const actualProfileCount = Number(row.profile_count || 0);
      const effectiveUnitCost = deriveMotherUnitCost(row, actualProfileCount);
      return [Number(row.id), {
        id: Number(row.id), product_name: row.product_name || 'Sin producto', account_email: row.account_email || '',
        provider_name: row.provider_name || '', purchase_cost_total: row.purchase_cost_total === null ? null : money(row.purchase_cost_total),
        sell_by_profile: row.sell_by_profile === true,
        configured_profile_count: row.configured_profile_count === null ? null : Number(row.configured_profile_count),
        profile_cost_override: row.profile_cost_override === null ? null : money(row.profile_cost_override),
        sale_price_full: row.sale_price_full === null ? null : money(row.sale_price_full),
        sale_price_profile: row.sale_price_profile === null ? null : money(row.sale_price_profile),
        product_sale_price: productRefMap.get(String(row.product_name || '').trim().toLowerCase())?.sale_price || 0,
        product_cost_price: productRefMap.get(String(row.product_name || '').trim().toLowerCase())?.cost_price || 0,
        effective_unit_cost: effectiveUnitCost,
        cost_profile_count: Number(row.configured_profile_count || 0) || actualProfileCount,
        original_purchase_date: row.original_purchase_date, expiration_date: row.expiration_date, status: row.status || '',
        profile_count: actualProfileCount, available_profiles: Number(row.available_profiles || 0),
        delivered_profiles: Number(row.delivered_profiles || 0), failed_profiles: Number(row.failed_profiles || 0),
        provider_missing: row.provider_missing === true || row.provider_missing === 'true',
        full_cost_missing: row.full_cost_missing === true || row.full_cost_missing === 'true',
        profile_cost_missing: row.profile_cost_missing === true || row.profile_cost_missing === 'true',
        orders: new Set(), admin_revenue: 0, sale_cost: 0, replacement_cost: 0, failures: 0, replacements: 0, refunds: 0, refund_amount: 0,
        recovered_sales: recoveredSalesMap.get(Number(row.id)) || 0,
        lifetime_orders: new Set(), lifetime_linked_units: 0, lifetime_admin_revenue_actual: 0, lifetime_sale_cost_actual: 0
      }];
    }));
    const unassignedMother = { id: 0, product_name: 'Sin cuenta madre', account_email: '', provider_name: '', purchase_cost_total: null,
      sell_by_profile:false, configured_profile_count:null, profile_cost_override:null, sale_price_full:null, sale_price_profile:null, product_sale_price:0, product_cost_price:0, effective_unit_cost:null, cost_profile_count:0,
      original_purchase_date: null, expiration_date: null, status: '', profile_count: 0, available_profiles: 0, delivered_profiles: 0, failed_profiles: 0,
      orders: new Set(), admin_revenue: 0, sale_cost: 0, replacement_cost: 0, failures: 0, replacements: 0, refunds: 0, refund_amount: 0 };

    for (const [orderId, order] of orderMap.entries()) {
      const links = Array.from((orderLinks.get(orderId) || new Map()).values());
      const derivedCost = links.reduce((sum, link) => {
        const stat = motherStats.get(Number(link.mother_account_id));
        return sum + Math.max(0, Number(stat?.effective_unit_cost || 0));
      }, 0);
      const snapshotCost = Math.max(0, Number(order.sale_cost_snapshot || 0));
      const productFallbackCost = Math.max(0, Number(order.current_product_cost || 0));
      if (snapshotCost > 0) {
        order.sale_cost = money(snapshotCost);
        order.cost_source = 'snapshot';
        snapshotCostOrders += 1;
      } else if (derivedCost > 0) {
        order.sale_cost = money(derivedCost);
        order.cost_source = 'inventario';
        inventoryDerivedCostOrders += 1;
      } else {
        order.sale_cost = money(productFallbackCost);
        order.cost_source = productFallbackCost > 0 ? 'producto_actual' : 'sin_costo';
        if (productFallbackCost > 0) productCostFallbackOrders += 1;
      }
      saleCost += order.sale_cost;

      if (!links.length) {
        unlinkedInventoryOrders += 1;
        unassignedMother.orders.add(orderId); unassignedMother.admin_revenue += order.admin_revenue; unassignedMother.sale_cost += order.sale_cost;
        continue;
      }
      const share = 1 / links.length;
      for (const link of links) {
        const stat = motherStats.get(Number(link.mother_account_id));
        if (!stat) continue;
        stat.orders.add(orderId);
        stat.admin_revenue += order.admin_revenue * share;
        if (order.cost_source === 'inventario') stat.sale_cost += Math.max(0, Number(stat.effective_unit_cost || 0));
        else stat.sale_cost += order.sale_cost * share;
      }
    }

    // Histórico acumulado por cuenta madre (independiente del rango seleccionado).
    // Se reparte el ingreso real entre las unidades/cuentas ligadas a cada pedido.
    const lifetimeByOrder = new Map();
    for (const link of lifetimeLinksResult.rows) {
      const oid = Number(link.order_id || 0);
      if (!lifetimeByOrder.has(oid)) lifetimeByOrder.set(oid, []);
      lifetimeByOrder.get(oid).push(link);
    }
    for (const [orderId, links] of lifetimeByOrder.entries()) {
      if (!links.length) continue;
      const base = links[0];
      const gross = Math.max(0, money(base.amount));
      const refund = Math.max(0, Math.min(gross, money(base.refund_amount)));
      let distEarn = money(base.distributor_final_earning);
      if (Number(base.distributor_id || 0) > 0 && Number(base.distributor_earning_movements || 0) === 0 && base.distributor_cost_snapshot !== null && base.distributor_cost_snapshot !== undefined) {
        const distributorCost = Math.max(0, money(base.distributor_cost_snapshot));
        const originalMargin = money(gross - distributorCost);
        const refundRatio = gross > 0 ? Math.max(0, Math.min(1, refund / gross)) : 0;
        distEarn = money(originalMargin * (1 - refundRatio));
      }
      // Histórico: usa el ingreso REAL del administrador.
      // Para una venta a vendedor directo es el importe del pedido.
      // Para una venta de un vendedor perteneciente a un distribuidor,
      // es distributor_cost_snapshot (el precio que el distribuidor paga al admin).
      const adminSalePrice = Math.max(0, money(
        base.distributor_cost_snapshot !== null && base.distributor_cost_snapshot !== undefined
          && Number(base.distributor_cost_snapshot) > 0
          ? base.distributor_cost_snapshot
          : gross
      ));
      const refundRatio = gross > 0 ? Math.max(0, Math.min(1, refund / gross)) : 0;
      const adminRev = money(adminSalePrice * (1 - refundRatio));
      const snapshotCost = Math.max(0, money(base.product_cost_snapshot));
      const currentProductCost = Math.max(0, money(base.current_product_cost));
      const unitCosts = links.map(link => {
        const accountCost = Number(link.account_purchase_price);
        if (Number.isFinite(accountCost) && accountCost > 0) return accountCost;
        return Math.max(0, Number(motherStats.get(Number(link.mother_account_id))?.effective_unit_cost || 0));
      });
      const derivedTotal = unitCosts.reduce((a,b)=>a+b,0);
      const fallbackPerLink = links.length ? currentProductCost / links.length : 0;
      const revenuePerLink = links.length ? adminRev / links.length : 0;
      links.forEach((link, idx) => {
        const stat = motherStats.get(Number(link.mother_account_id));
        if (!stat) return;
        stat.lifetime_orders.add(orderId);
        stat.lifetime_linked_units += 1;
        stat.lifetime_admin_revenue_actual += revenuePerLink;
        if (derivedTotal > 0) stat.lifetime_sale_cost_actual += unitCosts[idx] || 0;
        else if (snapshotCost > 0) stat.lifetime_sale_cost_actual += snapshotCost / links.length;
        else stat.lifetime_sale_cost_actual += fallbackPerLink;
      });
    }

    const qualityMaps = { platform: new Map(), provider: new Map(), seller: new Map(), product: new Map() };
    const addQuality = (map, key, label, report, salesCount) => {
      const safeKey = String(key || 'sin-dato').toLowerCase();
      const row = map.get(safeKey) || { label: label || 'Sin dato', reports: 0, replacements: 0, refunds: 0, refund_amount: 0, replacement_cost: 0, replacement_cost_missing: 0, sales: Number(salesCount || 0), affected_orders: new Set() };
      row.sales = Math.max(Number(row.sales || 0), Number(salesCount || 0));
      row.reports += 1;
      row.affected_orders.add(Number(report.order_id || report.id || 0));
      const isReplacement = Number(report.replacement_account_id || 0) > 0 || String(report.resolution_type || '').toLowerCase() === 'reemplazo';
      const isRefund = Number(report.refund_amount || 0) > 0 || String(report.resolution_type || '').toLowerCase() === 'reembolso';
      if (isReplacement) row.replacements += 1;
      if (isRefund) { row.refunds += 1; row.refund_amount += Number(report.refund_amount || 0); }
      row.replacement_cost += Number(report.replacement_cost || 0);
      if (report.replacement_cost_missing) row.replacement_cost_missing += 1;
      map.set(safeKey, row);
    };

    let replacementCost = 0, replacementCostMissing = 0, replacementCount = 0, refundReportCount = 0;
    for (const report of reportsResult.rows) {
      const isReplacement = Number(report.replacement_account_id || 0) > 0 || String(report.resolution_type || '').toLowerCase() === 'reemplazo';
      const isRefund = Number(report.refund_amount || 0) > 0 || String(report.resolution_type || '').toLowerCase() === 'reembolso';
      if (isReplacement) { replacementCount += 1; replacementCost += Number(report.replacement_cost || 0); if (report.replacement_cost_missing) replacementCostMissing += 1; }
      if (isRefund) refundReportCount += 1;
      const platformKey = String(report.platform_name || 'Sin plataforma').trim().toLowerCase();
      const productKey = String(report.product_name || 'Sin producto').trim().toLowerCase();
      const providerKey = String(report.provider_name || 'Sin proveedor').trim().toLowerCase();
      const sellerKey = String(Number(report.user_id || 0));
      addQuality(qualityMaps.platform, platformKey, report.platform_name, report, platformSales.get(platformKey)?.size || productSales.get(platformKey)?.size || productSales.get(productKey)?.size || 0);
      addQuality(qualityMaps.product, productKey, report.product_name, report, accountProductSales.get(productKey)?.size || productSales.get(productKey)?.size || 0);
      addQuality(qualityMaps.provider, providerKey, report.provider_name || 'Sin proveedor', report, providerSales.get(providerKey)?.size || 0);
      const sellerLabel = `${report.seller_name || report.seller_email || `Usuario #${report.user_id}`}${report.distributor_name ? ` · Dist: ${report.distributor_name}` : ''}`;
      addQuality(qualityMaps.seller, sellerKey, sellerLabel, report, sellerSales.get(sellerKey)?.size || 0);

      const mid = Number(report.reported_mother_account_id || 0);
      const m = mid ? motherStats.get(mid) : unassignedMother;
      if (m) {
        m.failures += 1;
        if (isReplacement) { m.replacements += 1; m.replacement_cost += Number(report.replacement_cost || 0); }
        if (isRefund) { m.refunds += 1; m.refund_amount += Number(report.refund_amount || 0); }
      }
    }

    const finalizeQuality = (map) => Array.from(map.values()).map(row => ({
      label: row.label,
      reports: row.reports,
      affected_sales: row.affected_orders.size,
      replacements: row.replacements,
      refunds: row.refunds,
      refund_amount: money(row.refund_amount),
      replacement_cost: money(row.replacement_cost),
      replacement_cost_missing: row.replacement_cost_missing,
      sales: row.sales,
      failure_rate: row.sales > 0 ? Number(((row.affected_orders.size / row.sales) * 100).toFixed(2)) : null
    })).sort((a, b) => (b.failure_rate ?? -1) - (a.failure_rate ?? -1) || b.reports - a.reports);

    const motherRows = Array.from(motherStats.values());
    if (unassignedMother.orders.size || unassignedMother.failures) motherRows.push(unassignedMother);
    const finalizedMothers = motherRows.map(row => {
      const profit = money(row.admin_revenue - row.sale_cost - row.replacement_cost);
      const revenue = money(row.admin_revenue);
      const linkedUnits = Math.max(0, Number(row.lifetime_linked_units || 0));
      const explicitInventoryCycles = row.id ? Math.max(0, Number(row.delivered_profiles || 0) + Number(row.recovered_sales || 0)) : 0;
      const configuredDepletion = row.id && row.sell_by_profile && Number(row.configured_profile_count || 0) > 0
        ? Math.max(0, Number(row.configured_profile_count || 0) - Number(row.available_profiles || 0) - Number(row.failed_profiles || 0))
        : 0;
      const inventorySaleCycles = Math.max(explicitInventoryCycles, configuredDepletion);
      let inferredUnits = 0;
      if (row.id && row.sell_by_profile) inferredUnits = Math.max(0, inventorySaleCycles - linkedUnits);
      else if (row.id && !row.sell_by_profile && linkedUnits === 0 && Number(row.profile_count || 0) > 0 && Number(row.available_profiles || 0) === 0) inferredUnits = 1;
      const referenceSalePrice = row.sell_by_profile
        ? (row.sale_price_profile !== null ? Number(row.sale_price_profile) : Number(row.product_sale_price || 0))
        : (row.sale_price_full !== null ? Number(row.sale_price_full) : Number(row.product_sale_price || 0));
      const inferredRevenue = referenceSalePrice > 0 ? money(inferredUnits * referenceSalePrice) : 0;
      const inferredCost = Number(row.effective_unit_cost || 0) > 0 ? money(inferredUnits * Number(row.effective_unit_cost || 0)) : 0;
      const lifetimeRevenue = money(Number(row.lifetime_admin_revenue_actual || 0) + inferredRevenue);
      const lifetimeCost = money(Number(row.lifetime_sale_cost_actual || 0) + inferredCost);
      const lifetimeProfit = money(lifetimeRevenue - lifetimeCost);
      return {
        ...row, orders: row.orders.size, admin_revenue: revenue, sale_cost: money(row.sale_cost), replacement_cost: money(row.replacement_cost),
        refund_amount: money(row.refund_amount), profit,
        margin_percent: revenue > 0 ? Number(((profit / revenue) * 100).toFixed(2)) : 0,
        profitability_status: profit < 0 ? 'perdida' : (revenue > 0 && profit / revenue < 0.15 ? 'margen_bajo' : 'rentable'),
        lifetime_orders: row.lifetime_orders?.size || 0,
        lifetime_linked_units: linkedUnits,
        inventory_sale_cycles: inventorySaleCycles,
        inferred_unlinked_units: inferredUnits,
        reference_sale_price: referenceSalePrice > 0 ? money(referenceSalePrice) : null,
        lifetime_admin_revenue_actual: money(row.lifetime_admin_revenue_actual || 0),
        lifetime_inferred_revenue: inferredRevenue,
        lifetime_revenue: lifetimeRevenue,
        lifetime_sale_cost: lifetimeCost,
        lifetime_profit: lifetimeProfit,
        lifetime_margin_percent: lifetimeRevenue > 0 ? Number(((lifetimeProfit / lifetimeRevenue) * 100).toFixed(2)) : 0,
        data_complete: !(row.provider_missing || row.full_cost_missing || row.profile_count_missing || row.profile_sale_missing || row.full_sale_missing),
        profile_count_missing: !!row.profile_count_missing,
        profile_sale_missing: !!row.profile_sale_missing,
        full_sale_missing: !!row.full_sale_missing,
        manual_profile_cost_configured: !!row.manual_profile_cost_configured
      };
    }).sort((a, b) => a.profit - b.profit || b.failures - a.failures);

    const providerMap = new Map();
    for (const row of finalizedMothers) {
      const label = String(row.provider_name || 'Sin proveedor').trim() || 'Sin proveedor';
      const key = label.toLowerCase();
      const p = providerMap.get(key) || { provider_name: label, mother_accounts: 0, orders: 0, admin_revenue: 0, sale_cost: 0, replacement_cost: 0, profit: 0, failures: 0, replacements: 0, refunds: 0, refund_amount: 0, registered_mother_cost: 0, mother_cost_missing: 0, lifetime_units: 0, lifetime_revenue: 0, lifetime_sale_cost: 0, lifetime_profit: 0, inferred_units: 0 };
      if (row.id) p.mother_accounts += 1;
      p.orders += row.orders; p.admin_revenue += row.admin_revenue; p.sale_cost += row.sale_cost; p.replacement_cost += row.replacement_cost; p.profit += row.profit;
      p.lifetime_units += Number(row.inventory_sale_cycles || row.lifetime_linked_units || 0);
      p.lifetime_revenue += Number(row.lifetime_revenue || 0);
      p.lifetime_sale_cost += Number(row.lifetime_sale_cost || 0);
      p.lifetime_profit += Number(row.lifetime_profit || 0);
      p.inferred_units += Number(row.inferred_unlinked_units || 0);
      p.failures += row.failures; p.replacements += row.replacements; p.refunds += row.refunds; p.refund_amount += row.refund_amount;
      if (row.purchase_cost_total === null) p.mother_cost_missing += row.id ? 1 : 0; else p.registered_mother_cost += Number(row.purchase_cost_total || 0);
      providerMap.set(key, p);
    }
    // Las ventas históricas sin vínculo a cuenta madre también deben aparecer en Rentabilidad.
    // Si el administrador asigna un proveedor manualmente, se conserva a nivel de la venta.
    for (const order of orderMap.values()) {
      const hasLinkedMother = (orderLinks.get(Number(order.id))?.size || 0) > 0;
      if (hasLinkedMother) continue;
      const label = String(order.profitability_provider_override || 'Sin proveedor').trim() || 'Sin proveedor';
      const key = label.toLowerCase();
      const p = providerMap.get(key) || { provider_name: label, mother_accounts: 0, orders: 0, admin_revenue: 0, sale_cost: 0, replacement_cost: 0, profit: 0, failures: 0, replacements: 0, refunds: 0, refund_amount: 0, registered_mother_cost: 0, mother_cost_missing: 0, lifetime_units: 0, lifetime_revenue: 0, lifetime_sale_cost: 0, lifetime_profit: 0, inferred_units: 0 };
      p.orders += 1;
      p.admin_revenue += Number(order.admin_revenue || 0);
      p.sale_cost += Number(order.sale_cost || 0);
      p.profit += Number(order.admin_revenue || 0) - Number(order.sale_cost || 0);
      providerMap.set(key, p);
    }

    const providers = Array.from(providerMap.values()).map(p => ({
      ...p, admin_revenue: money(p.admin_revenue), sale_cost: money(p.sale_cost), replacement_cost: money(p.replacement_cost), profit: money(p.profit), refund_amount: money(p.refund_amount), registered_mother_cost: money(p.registered_mother_cost),
      lifetime_revenue: money(p.lifetime_revenue), lifetime_sale_cost: money(p.lifetime_sale_cost), lifetime_profit: money(p.lifetime_profit),
      lifetime_margin_percent: p.lifetime_revenue > 0 ? Number(((p.lifetime_profit / p.lifetime_revenue) * 100).toFixed(2)) : 0,
      margin_percent: p.admin_revenue > 0 ? Number(((p.profit / p.admin_revenue) * 100).toFixed(2)) : 0,
      failure_rate: (() => {
        const key = String(p.provider_name).toLowerCase();
        const linkedSold = providerSales.get(key)?.size || 0;
        const overrideSold = Array.from(orderMap.values()).filter(o => !orderLinks.has(Number(o.id)) && String(o.profitability_provider_override || '').trim().toLowerCase() === key).length;
        const sold = linkedSold + overrideSold;
        const affected = qualityMaps.provider.get(key)?.affected_orders?.size || 0;
        return sold > 0 ? Number(((affected / sold) * 100).toFixed(2)) : null;
      })()
    })).sort((a,b) => a.profit - b.profit || b.failures - a.failures);

    const missingAccounts = finalizedMothers.filter(r => r.id && (r.provider_missing || r.full_cost_missing || r.profile_count_missing || r.profile_sale_missing || r.full_sale_missing)).map(r => ({
      id: r.id, product_name: r.product_name, account_email: r.account_email,
      provider_name: r.provider_name || '', profile_count: Number(r.profile_count || 0),
      provider_missing: !!r.provider_missing, full_cost_missing: !!r.full_cost_missing,
      profile_count_missing: !!r.profile_count_missing, profile_sale_missing: !!r.profile_sale_missing,
      full_sale_missing: !!r.full_sale_missing,
      manual_profile_cost_configured: !!r.manual_profile_cost_configured,
      purchase_cost_total: r.purchase_cost_total === null ? null : money(r.purchase_cost_total),
      effective_unit_cost: r.effective_unit_cost === null ? null : money(r.effective_unit_cost),
      configured_profile_count: r.configured_profile_count === null ? null : Number(r.configured_profile_count),
      profile_cost_override: r.profile_cost_override === null ? null : money(r.profile_cost_override),
      sell_by_profile: !!r.sell_by_profile,
      sale_price_full: r.sale_price_full === null ? null : money(r.sale_price_full),
      sale_price_profile: r.sale_price_profile === null ? null : money(r.sale_price_profile)
    }));
    const missingSummary = {
      total: missingAccounts.length,
      provider_missing: missingAccounts.filter(r=>r.provider_missing).length,
      full_cost_missing: missingAccounts.filter(r=>r.full_cost_missing).length,
      profile_count_missing: missingAccounts.filter(r=>r.profile_count_missing).length,
      profile_sale_missing: missingAccounts.filter(r=>r.profile_sale_missing).length,
      full_sale_missing: missingAccounts.filter(r=>r.full_sale_missing).length,
      manual_profile_cost_configured: finalizedMothers.filter(r=>r.id && r.manual_profile_cost_configured).length,
      sales_missing_provider: missingProviderSalesResult.rows.length
    };

    const missingProviderSales = missingProviderSalesResult.rows.map(row => {
      const snapshotCost = Math.max(0, money(row.product_cost_snapshot));
      const accountCost = row.account_purchase_price === null || row.account_purchase_price === undefined
        ? null : money(row.account_purchase_price);
      const unitCost = row.effective_unit_cost === null || row.effective_unit_cost === undefined
        ? null : money(row.effective_unit_cost);
      const productName = String(row.product_name_snapshot || row.account_product_name || row.mother_product_name || 'Sin producto').trim();
      return {
        order_id: Number(row.order_id),
        created_at: row.created_at,
        amount: money(row.amount),
        product_name: productName,
        seller_name: row.seller_name || row.seller_email || 'Usuario',
        seller_email: row.seller_email || '',
        account_id: Number(row.account_id || 0),
        mother_account_id: Number(row.mother_account_id || 0),
        mother_product_name: row.mother_product_name || 'Sin producto',
        account_email: row.account_email || '',
        account_platform: row.account_platform || '',
        sell_by_profile: row.sell_by_profile === true,
        purchase_cost_total: row.purchase_cost_total === null ? null : money(row.purchase_cost_total),
        configured_profile_count: row.configured_profile_count === null ? null : Number(row.configured_profile_count),
        sale_cost: accountCost !== null && accountCost > 0 ? accountCost : (snapshotCost > 0 ? snapshotCost : (unitCost === null ? 0 : unitCost)),
        cost_source: accountCost !== null && accountCost > 0 ? 'Costo de compra de la cuenta (carga masiva)' : (snapshotCost > 0 ? 'Costo guardado en la venta' : (unitCost !== null && unitCost > 0 ? 'Costo actual de la cuenta madre' : 'Sin costo')),
        assignment_type: Number(row.mother_account_id || 0) > 0 ? 'mother' : 'order',
        has_mother_account: Number(row.mother_account_id || 0) > 0,
        delivered_account_data: row.delivered_account_data || '',
        current_provider: String(row.provider_name || '').trim()
      };
    });

    const adjustedProfit = money(adminRevenue - saleCost - replacementCost);
    res.json({
      start_date: startDate, end_date: endDate, timezone: 'America/Mexico_City',
      summary: {
        orders: salesResult.rows.length, gross_sales: money(grossSales), refunds: money(refunds), distributor_earnings: money(distributorEarnings),
        admin_revenue: money(adminRevenue), sale_cost: money(saleCost), replacement_cost: money(replacementCost), replacement_cost_missing: replacementCostMissing,
        cost_sources: { snapshot_orders: snapshotCostOrders, inventory_orders: inventoryDerivedCostOrders, product_current_orders: productCostFallbackOrders, unlinked_inventory_orders: unlinkedInventoryOrders },
        profit: adjustedProfit, margin_percent: adminRevenue > 0 ? Number(((adjustedProfit / adminRevenue) * 100).toFixed(2)) : 0,
        failures: reportsResult.rows.length, replacements: replacementCount, refund_reports: refundReportCount,
        missing_mother_accounts: missingSummary
      },
      profitability: { providers, mother_accounts: finalizedMothers, missing_mother_accounts: missingAccounts, missing_provider_sales: missingProviderSales },
      quality: {
        by_platform: finalizeQuality(qualityMaps.platform), by_provider: finalizeQuality(qualityMaps.provider),
        by_seller: finalizeQuality(qualityMaps.seller), by_product: finalizeQuality(qualityMaps.product),
        recent_reports: reportsResult.rows.slice(0, 80).map(r => ({ ...r, replacement_cost: money(r.replacement_cost), refund_amount: money(r.refund_amount) }))
      }
    });
  } catch (err) {
    console.error('Error generando rentabilidad y calidad:', err.message);
    const status = /fecha|rango/i.test(err.message || '') ? 400 : 500;
    res.status(status).json({ error: err.message || 'Error generando rentabilidad y calidad' });
  }
});

function getReportScopeOwnerId(req) {
  try {
    if (req.isPanelAdmin) return Number(req.user.id);
    if (req.adminUser && (req.adminUser.is_subadmin === true || req.adminUser.is_subadmin === 'true' || req.adminUser.is_subadmin === 1)) return Number(req.user.id);
    return null;
  } catch {
    return null;
  }
}

function getScopedOrdersCondition() {
  return `($2::int IS NULL OR orders.owner_admin_id = $2 OR orders.user_id = $2 OR orders.user_id IN (SELECT id FROM users WHERE owner_user_id = $2))`;
}

function getScopedReportsCondition() {
  return `($3::int IS NULL OR account_reports.owner_admin_id = $3 OR account_reports.user_id = $3 OR account_reports.user_id IN (SELECT id FROM users WHERE owner_user_id = $3))`;
}

// REPORTE AVANZADO DE RENDIMIENTO POR VENDEDOR
app.get('/api/admin/seller-performance-report', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const from = String(req.query.from || '').trim();
    const to = String(req.query.to || '').trim();
    const userId = Number(req.query.user_id || 0) || null;
    const bucket = ['day','month','year'].includes(String(req.query.bucket || 'day')) ? String(req.query.bucket || 'day') : 'day';
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    if (!dateRe.test(from) || !dateRe.test(to)) return res.status(400).json({error:'Selecciona una fecha inicial y final válidas.'});
    if (from > to) return res.status(400).json({error:'La fecha inicial no puede ser posterior a la final.'});
    const scopeOwnerId = getReportScopeOwnerId(req);
    const params = [from, to, userId, scopeOwnerId];
    const dateExpr = `((o.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date`;
    const bucketExpr = bucket === 'year'
      ? `to_char(date_trunc('year', ${dateExpr}), 'YYYY')`
      : bucket === 'month'
        ? `to_char(date_trunc('month', ${dateExpr}), 'YYYY-MM')`
        : `to_char(${dateExpr}, 'YYYY-MM-DD')`;
    const saleProductName = `COALESCE(NULLIF(o.product_name_snapshot,''),p.name,'Producto')`;
    const inventoryCostJoin = `LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(${effectivePlatformAccountPurchaseCostSql('pa','ma')}),0)::numeric AS inventory_cost,
             COUNT(*) FILTER (WHERE lower(COALESCE(pa.entry_source,'')) IN ('bulk_csv','bulk_inferred'))::int AS bulk_inventory_count
      FROM (SELECT DISTINCT pa0.id FROM platform_accounts pa0
        WHERE (pa0.assigned_order_id=o.id OR pa0.id=o.assigned_platform_account_id OR pa0.id IN (SELECT arl.account_id FROM account_recovery_log arl WHERE arl.order_id=o.id))
          AND lower(trim(COALESCE(NULLIF(pa0.product_name,''),NULLIF(pa0.platform,''),'')))=lower(trim(${saleProductName}))
      ) picked JOIN platform_accounts pa ON pa.id=picked.id
      LEFT JOIN mother_accounts ma ON ma.id=pa.mother_account_id
    ) sale_inventory_cost ON TRUE`;
    const costExpr = `CASE
      WHEN COALESCE(sale_inventory_cost.bulk_inventory_count,0) > 0 THEN COALESCE(sale_inventory_cost.inventory_cost,0)
      ELSE COALESCE(NULLIF(sale_inventory_cost.inventory_cost,0),NULLIF(o.product_cost_snapshot,0),NULLIF(p.cost_price,0),0)
    END`;
    const base = `FROM orders o JOIN users u ON u.id=o.user_id JOIN products p ON p.id=o.product_id
      ${inventoryCostJoin}
      WHERE o.status='exito' AND COALESCE(o.refunded,0)=0
        AND ${dateExpr} BETWEEN $1::date AND $2::date
        AND ($3::int IS NULL OR o.user_id=$3)
        AND ($4::int IS NULL OR o.owner_admin_id=$4 OR o.user_id=$4 OR u.owner_user_id=$4)`;
    const summary = await pool.query(`SELECT COUNT(*)::int AS total_orders,
      COALESCE(SUM(GREATEST(COALESCE(o.quantity,1),1)),0)::int AS total_products,
      COALESCE(SUM(o.amount),0)::numeric AS total_sales,
      COALESCE(SUM(${costExpr}),0)::numeric AS total_cost,
      COALESCE(SUM(o.amount-${costExpr}),0)::numeric AS total_profit
      ${base}`, params);
    const timeline = await pool.query(`SELECT ${bucketExpr} AS period,
      COALESCE(SUM(GREATEST(COALESCE(o.quantity,1),1)),0)::int AS products,
      COUNT(*)::int AS orders, COALESCE(SUM(o.amount),0)::numeric AS sales,
      COALESCE(SUM(${costExpr}),0)::numeric AS cost,
      COALESCE(SUM(o.amount-${costExpr}),0)::numeric AS profit
      ${base} GROUP BY period ORDER BY period`, params);
    const products = await pool.query(`SELECT ${saleProductName} AS product_name,
      COALESCE(SUM(GREATEST(COALESCE(o.quantity,1),1)),0)::int AS units, COUNT(*)::int AS orders,
      COALESCE(SUM(o.amount),0)::numeric AS sales,
      COALESCE(SUM(${costExpr}),0)::numeric AS cost
      ${base} GROUP BY 1 ORDER BY units DESC, sales DESC`, params);
    const details = await pool.query(`SELECT o.id, ${saleProductName} AS product_name,
      GREATEST(COALESCE(o.quantity,1),1)::int AS quantity, o.amount AS sales,
      ${costExpr} AS cost,
      to_char(${dateExpr},'DD/MM/YYYY') AS date_mx
      ${base} ORDER BY o.created_at DESC LIMIT 500`, params);
    res.json({from,to,bucket,user_id:userId,summary:summary.rows[0]||{},timeline:timeline.rows,products:products.rows,details:details.rows});
  } catch (err) {
    console.error('Error en rendimiento de vendedor:', err);
    res.status(500).json({error:'No se pudo generar el reporte de rendimiento del vendedor.'});
  }
});

// ADMIN: REPORTE DE VENTAS (fecha local México) - con costo y ganancia
app.get("/api/admin/sales-report", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const requestedDate = String(req.query.date || "").trim();
    const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
    const useDate = dateRegex.test(requestedDate) ? requestedDate : null;

    const mexicoTodayResult = await pool.query(
      `SELECT ((NOW() AT TIME ZONE 'America/Mexico_City')::date)::text AS today`
    );

    const selectedDate = useDate || mexicoTodayResult.rows[0].today;
    const scopeOwnerId = getReportScopeOwnerId(req);
    const params = [selectedDate, scopeOwnerId];
    const scopeCondition = getScopedOrdersCondition();

    const saleProductNameExpr = `
      COALESCE(
        NULLIF(orders.product_name_snapshot, ''),
        NULLIF(substring(orders.delivered_account_data from 'Producto: ([^\n\r]+)'), ''),
        products.name
      )
    `;

    const saleProductCategoryExpr = `
      COALESCE(
        NULLIF(orders.product_category_snapshot, ''),
        products.category,
        'Otros'
      )
    `;

    // Rentabilidad del admin: primero usa el costo configurado en la cuenta madre.
    // Si es venta por perfil, usa costo por perfil; si es cuenta completa, el costo total.
    // Solo si no existe vínculo con inventario se usan los snapshots/fallbacks.
    const inventoryCostJoin = `
      LEFT JOIN LATERAL (
        SELECT COALESCE(SUM(${effectivePlatformAccountPurchaseCostSql('pa','ma')}), 0)::numeric AS inventory_cost,
               COUNT(*) FILTER (WHERE lower(COALESCE(pa.entry_source,'')) IN ('bulk_csv','bulk_inferred'))::int AS bulk_inventory_count
        FROM (
          SELECT DISTINCT pa0.id
          FROM platform_accounts pa0
          WHERE (
            pa0.assigned_order_id = orders.id
            OR pa0.id = orders.assigned_platform_account_id
            OR pa0.id IN (
              SELECT arl.account_id
              FROM account_recovery_log arl
              WHERE arl.order_id = orders.id
            )
          )
          -- MUY IMPORTANTE: el costo debe pertenecer al MISMO producto real vendido.
          -- No basta con que sea de la misma plataforma/categoría:
          -- "Disney perfil" y "Disney Premium + 7 ESPN Perfil" son productos distintos.
          AND lower(trim(COALESCE(NULLIF(pa0.product_name, ''), NULLIF(pa0.platform, ''), ''))) =
              lower(trim(${saleProductNameExpr}))
        ) picked
        JOIN platform_accounts pa ON pa.id = picked.id
        LEFT JOIN mother_accounts ma ON ma.id = pa.mother_account_id
      ) sale_inventory_cost ON TRUE
    `;
    // Los trámites SÍ forman parte de la contabilidad de ventas.
    // Para un trámite no existe inventario de cuentas, así que su costo real
    // proviene del costo guardado en la orden y, si el histórico no lo tiene,
    // del costo de compra configurado en el producto.
    // Para streaming/perfiles se mantiene la prioridad del inventario real.
    const tramiteExpr = `(
      translate(lower(COALESCE(NULLIF(TRIM(orders.product_category_snapshot), ''), NULLIF(TRIM(products.category), ''), '')), 'áéíóúü', 'aeiouu') LIKE '%tramite%'
      OR translate(lower(COALESCE(NULLIF(TRIM(orders.product_name_snapshot), ''), NULLIF(TRIM(products.name), ''), '')), 'áéíóúü', 'aeiouu') LIKE '%tramite%'
    )`;
    const costExpr = `CASE
      WHEN ${tramiteExpr}
        THEN COALESCE(NULLIF(orders.product_cost_snapshot, 0), NULLIF(products.cost_price, 0), 0)
      WHEN COALESCE(sale_inventory_cost.bulk_inventory_count,0) > 0
        THEN COALESCE(sale_inventory_cost.inventory_cost,0)
      WHEN lower(COALESCE(products.product_type, '')) IN ('streaming_auto','combo_auto')
        THEN COALESCE(NULLIF(sale_inventory_cost.inventory_cost, 0), NULLIF(orders.product_cost_snapshot, 0), 0)
      ELSE COALESCE(NULLIF(sale_inventory_cost.inventory_cost, 0), NULLIF(orders.product_cost_snapshot, 0), NULLIF(products.cost_price, 0), 0)
    END`;
    // Si la venta es de un vendedor perteneciente a un distribuidor, el ingreso
    // real del admin es el precio del distribuidor; la diferencia es del distribuidor.
    const adminSaleExpr = `CASE
      WHEN users.owner_user_id IS NOT NULL AND orders.distributor_cost_snapshot IS NOT NULL
        THEN orders.distributor_cost_snapshot
      ELSE orders.amount
    END`;
    const dateCondition = `((orders.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date = $1::date`;

    const summaryResult = await pool.query(
      `SELECT
         COUNT(*)::int AS total_orders,
         COALESCE(SUM(${adminSaleExpr}), 0)::numeric AS total_sales,
         COALESCE(SUM(${costExpr}), 0)::numeric AS total_cost,
         COALESCE(SUM(${adminSaleExpr} - ${costExpr}), 0)::numeric AS total_profit
       FROM orders
       LEFT JOIN users ON users.id = orders.user_id
       JOIN products ON products.id = orders.product_id
       ${inventoryCostJoin}
       WHERE orders.status = 'exito'
         AND ${dateCondition}
         AND ${scopeCondition}`,
      params
    );

    const byUserResult = await pool.query(
      `SELECT
         users.id AS user_id,
         users.name AS customer_name,
         users.email AS customer_email,
         COUNT(orders.id)::int AS total_orders,
         COALESCE(SUM(GREATEST(COALESCE(orders.quantity,1),1)),0)::int AS total_products,
         COALESCE(SUM(${adminSaleExpr}), 0)::numeric AS total_sales,
         COALESCE(SUM(${costExpr}), 0)::numeric AS total_cost,
         COALESCE(SUM(${adminSaleExpr} - ${costExpr}), 0)::numeric AS total_profit
       FROM orders
       JOIN users ON users.id = orders.user_id
       JOIN products ON products.id = orders.product_id
       ${inventoryCostJoin}
       WHERE orders.status = 'exito'
         AND ${dateCondition}
         AND ${scopeCondition}
       GROUP BY users.id, users.name, users.email
       ORDER BY total_products DESC, total_sales DESC, total_profit DESC`,
      params
    );

    const byProductResult = await pool.query(
      `SELECT
         ${saleProductNameExpr} AS product_name,
         ${saleProductCategoryExpr} AS product_category,
         COUNT(orders.id)::int AS total_orders,
         COALESCE(SUM(${adminSaleExpr}), 0)::numeric AS total_sales,
         COALESCE(SUM(${costExpr}), 0)::numeric AS total_cost,
         COALESCE(SUM(${adminSaleExpr} - ${costExpr}), 0)::numeric AS total_profit
       FROM orders
       LEFT JOIN users ON users.id = orders.user_id
       JOIN products ON products.id = orders.product_id
       ${inventoryCostJoin}
       WHERE orders.status = 'exito'
         AND ${dateCondition}
         AND ${scopeCondition}
       GROUP BY ${saleProductNameExpr}, ${saleProductCategoryExpr}
       ORDER BY total_profit DESC, total_sales DESC, total_orders DESC`,
      params
    );

    const detailsResult = await pool.query(
      `SELECT
         orders.id,
         users.name AS customer_name,
         users.email AS customer_email,
         ${saleProductNameExpr} AS product_name,
         ${saleProductCategoryExpr} AS product_category,
         ${adminSaleExpr} AS amount,
         ${costExpr} AS cost_price,
         CASE
           WHEN lower(COALESCE(products.product_type, '')) IN ('streaming_auto','combo_auto')
                AND NULLIF(sale_inventory_cost.inventory_cost, 0) IS NOT NULL THEN 'inventario:precio_compra'
           WHEN lower(COALESCE(products.product_type, '')) IN ('streaming_auto','combo_auto')
                AND NULLIF(orders.product_cost_snapshot, 0) IS NOT NULL THEN 'snapshot_de_entrega'
           WHEN ${tramiteExpr} AND NULLIF(orders.product_cost_snapshot, 0) IS NOT NULL THEN 'tramite:snapshot'
           WHEN ${tramiteExpr} AND NULLIF(products.cost_price, 0) IS NOT NULL THEN 'tramite:producto'
           WHEN ${tramiteExpr} THEN 'tramite:sin_costo'
           ELSE 'producto'
         END AS cost_source,
         (${adminSaleExpr} - ${costExpr}) AS profit,
         orders.status,
         orders.created_at,
         to_char(((orders.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City'), 'DD/MM/YYYY HH24:MI:SS') AS created_at_mx
       FROM orders
       JOIN users ON users.id = orders.user_id
       JOIN products ON products.id = orders.product_id
       ${inventoryCostJoin}
       WHERE orders.status = 'exito'
         AND ${dateCondition}
         AND ${scopeCondition}
       ORDER BY orders.created_at DESC`,
      params
    );

    res.json({
      date: selectedDate,
      timezone: "America/Mexico_City",
      summary: summaryResult.rows[0] || { total_orders: 0, total_sales: 0, total_cost: 0, total_profit: 0 },
      by_user: byUserResult.rows,
      by_product: byProductResult.rows,
      details: detailsResult.rows
    });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error generando reporte de ventas" });
  }
});


// ==========================================
// RUTA PARA EL HISTORIAL DE INVENTARIO
// ==========================================
app.get('/api/admin/inventory-history', authMiddleware, inventoryHistoryAccessMiddleware, async (req, res) => {
  try {
    const search = String(req.query.q || '').trim();
    if (!search) {
      return res.status(400).json({ error: 'Se requiere q=texto de búsqueda' });
    }

    const lowerSearch = search.toLowerCase();
    const normalizedSearch = lowerSearch.replace(/\s+/g, '');
    const likeSearch = `%${lowerSearch}%`;
    const likeNormalizedSearch = `%${normalizedSearch}%`;
    const isEmailSearch = search.includes('@');
    const isNumericSearch = /^\d+$/.test(search);
    const numericSearch = isNumericSearch ? Number(search) : null;
    const requestedMotherAccountId = Number(req.query.mother_account_id || 0) || null;

    // La trazabilidad pertenece al inventario efectivo del usuario actual.
    // Admin principal y distribuidores convertidos usan owner 0/global;
    // paneles independientes usan su propio owner_admin_id.
    const viewer = await getViewerContext(req.user.id);
    const scopeOwnerId = Number(viewer?.owner_admin_id || 0) || null;

    const officialDateExpression = `COALESCE(ma.original_purchase_date, pa.official_purchase_date)`;
    const expirationDateExpression = `COALESCE(
      ma.expiration_date,
      pa.expires_at::date,
      CASE
        WHEN COALESCE(ma.original_purchase_date, pa.official_purchase_date) IS NULL THEN NULL
        ELSE (COALESCE(ma.original_purchase_date, pa.official_purchase_date) + INTERVAL '30 days')::date
      END
    )`;

    const includeBuyer = String(req.query.include_buyer || '') === '1';
    const selectSql = `
      SELECT
        pa.id AS perfil_id,
        pa.platform,
        pa.product_name,
        pa.account_email AS cuenta_madre,
        pa.account_password AS contrasena,
        pa.profile_name,
        pa.profile_pin,
        pa.status,
        pa.created_at AS fecha_ingreso,
        pa.created_at AS created_at,
        ${officialDateExpression} AS fecha_compra,
        ${officialDateExpression} AS official_purchase_date,
        ${officialDateExpression} AS cycle_official_purchase_date,
        pa.official_purchase_date AS stored_official_purchase_date,
        pa.expires_at,
        pa.delivered_at AS fecha_entrega,
        pa.assigned_order_id,
        pa.assigned_user_id,
        pa.mother_account_id AS cuenta_madre_id,
        COALESCE(NULLIF(pa.entry_source,''), 'legacy') AS entry_source,
        COALESCE(pa.entry_batch_id,'') AS entry_batch_id,
        CASE
          WHEN COALESCE(NULLIF(pa.entry_source,''),'legacy') = 'manual' THEN 'Ingreso manual'
          WHEN COALESCE(NULLIF(pa.entry_source,''),'legacy') = 'bulk_csv' THEN 'Carga masiva CSV'
          WHEN COALESCE(NULLIF(pa.entry_source,''),'legacy') = 'manual_delivery' THEN 'Entrega manual desde pedido'
          WHEN COALESCE(NULLIF(pa.entry_source,''),'legacy') = 'manual_replacement' THEN 'Reemplazo manual'
          WHEN COALESCE(NULLIF(pa.entry_source,''),'legacy') = 'bulk_inferred' THEN 'Carga masiva (histórico inferido)'
          ELSE 'Histórico / origen no registrado'
        END AS ingreso_origen,
        ma.original_purchase_date AS fecha_original_cuenta_madre,
        ${expirationDateExpression} AS vencimiento_cuenta_madre,
        ma.status AS mother_account_status,
        ma.replaces_mother_account_id AS reemplaza_cuenta_madre_id,
        ma.replaced_by_mother_account_id AS reemplazada_por_cuenta_madre_id,
        COALESCE(ma.sell_by_profile,false) AS vende_por_perfiles,
        ma.configured_profile_count AS perfiles_configurados,
        ma.purchase_cost_total AS costo_compra_cuenta_madre,
        COALESCE(ma.provider_name, '') AS proveedor,
        ma.sale_price_full AS precio_venta_cuenta_completa,
        ma.sale_price_profile AS precio_venta_perfil,
        CASE
          WHEN COALESCE(ma.sell_by_profile,false) THEN 'perfil'
          WHEN lower(COALESCE(NULLIF(o.product_name_snapshot,''), pa.product_name, '')) LIKE '%perfil%' THEN 'perfil'
          ELSE 'cuenta_completa'
        END AS modalidad_venta,
        CASE
          WHEN pa.mother_account_id IS NOT NULL THEN (
            SELECT COUNT(*)::int
            FROM platform_accounts pa_total
            WHERE pa_total.mother_account_id = pa.mother_account_id
          )
          ELSE (
            SELECT COUNT(*)::int
            FROM platform_accounts pa_total
            WHERE pa_total.mother_account_id IS NULL
              AND lower(regexp_replace(trim(COALESCE(pa_total.account_email, '')), '\\s+', '', 'g')) =
                  lower(regexp_replace(trim(COALESCE(pa.account_email, '')), '\\s+', '', 'g'))
              AND pa_total.official_purchase_date IS NOT DISTINCT FROM pa.official_purchase_date
              AND COALESCE(pa_total.owner_admin_id, 0) = COALESCE(pa.owner_admin_id, 0)
          )
        END AS total_perfiles,
        COALESCE(u.name, '') AS comprador_nombre,
        COALESCE(u.email, '') AS comprador_email,
        COALESCE(u.role, '') AS comprador_rol,
        COALESCE(u.is_subadmin,false) AS comprador_es_distribuidor,
        COALESCE(distributor_u.name, '') AS distribuidor_nombre,
        COALESCE(distributor_u.email, '') AS distribuidor_email,
        CASE
          WHEN COALESCE(u.is_subadmin,false) THEN 'distribuidor'
          WHEN u.id IS NOT NULL AND distributor_u.id IS NOT NULL THEN 'vendedor_de_distribuidor'
          WHEN u.id IS NOT NULL THEN 'vendedor'
          ELSE ''
        END AS comprador_tipo,
        o.id AS orden_id,
        o.status AS orden_status,
        o.created_at AS orden_creada,
        o.amount AS orden_amount,
        COALESCE((
          SELECT json_agg(sale_row ORDER BY sale_row.orden_creada DESC, sale_row.orden_id DESC)
          FROM (
            SELECT DISTINCT
              oh.id AS orden_id,
              oh.status AS orden_status,
              oh.created_at AS orden_creada,
              oh.amount AS orden_amount,
              COALESCE(NULLIF(oh.product_name_snapshot,''), ph.name, pa.product_name, 'Producto') AS producto,
              pa.profile_name AS perfil,
              pa.profile_pin AS pin,
              CASE
                WHEN COALESCE(ma.sell_by_profile,false) THEN 'perfil'
                WHEN lower(COALESCE(NULLIF(oh.product_name_snapshot,''),ph.name,'')) LIKE '%perfil%' THEN 'perfil'
                ELSE 'cuenta_completa'
              END AS modalidad,
              bu.id AS comprador_id,
              COALESCE(bu.name,'') AS comprador_nombre,
              COALESCE(bu.email,'') AS comprador_email,
              CASE
                WHEN COALESCE(bu.is_subadmin,false) THEN 'distribuidor'
                WHEN du.id IS NOT NULL THEN 'vendedor_de_distribuidor'
                ELSE 'vendedor'
              END AS comprador_tipo,
              COALESCE(du.name,'') AS distribuidor_nombre,
              COALESCE(du.email,'') AS distribuidor_email,
              EXISTS(SELECT 1 FROM account_recovery_log arlx WHERE arlx.account_id=pa.id AND arlx.order_id=oh.id) AS venta_recuperada
            FROM orders oh
            LEFT JOIN products ph ON ph.id=oh.product_id
            LEFT JOIN users bu ON bu.id=oh.user_id
            LEFT JOIN users du ON du.id=bu.owner_user_id AND COALESCE(du.is_subadmin,false)=true
            WHERE oh.id=pa.assigned_order_id
               OR EXISTS(SELECT 1 FROM account_recovery_log arl WHERE arl.account_id=pa.id AND arl.order_id=oh.id)
          ) sale_row
        ), '[]'::json) AS ventas_historial,
        COALESCE((
          SELECT json_agg(json_build_object(
            'id', ar.id,
            'issue_type', ar.issue_type,
            'status', ar.status,
            'created_at', ar.created_at,
            'reviewed_at', ar.reviewed_at,
            'resolution_type', ar.resolution_type,
            'order_id', ar.order_id,
            'reported_account_id', ar.reported_account_id,
            'replacement_account_id', ar.replacement_account_id,
            'provider_name_snapshot', ar.provider_name_snapshot,
            'provider_reported_at', ar.provider_reported_at,
            'provider_responded_at', ar.provider_responded_at,
            'provider_response', ar.provider_response,
            'papel', CASE WHEN ar.reported_account_id=pa.id THEN 'reportada' WHEN ar.replacement_account_id=pa.id THEN 'usada_como_reemplazo' ELSE 'relacionada' END
          ) ORDER BY ar.created_at DESC)
          FROM account_reports ar
          WHERE COALESCE(ar.owner_admin_id,0)=COALESCE(pa.owner_admin_id,0)
            AND (
              ar.reported_account_id=pa.id
              OR ar.replacement_account_id=pa.id
              OR (ar.reported_account_id IS NULL AND ar.replacement_account_id IS NULL AND lower(trim(COALESCE(ar.email,'')))=lower(trim(COALESCE(pa.account_email,''))))
            )
        ), '[]'::json) AS reportes_historial,
        COALESCE((
          SELECT json_agg(json_build_object(
            'order_id', arl.order_id,
            'user_id', arl.user_id,
            'delivered_at', arl.delivered_at,
            'recovered_at', arl.recovered_at
          ) ORDER BY arl.recovered_at DESC)
          FROM account_recovery_log arl WHERE arl.account_id=pa.id
        ), '[]'::json) AS recuperaciones_historial,
        COALESCE((
          SELECT json_agg(json_build_object(
            'event_type', tr.event_type,
            'description', tr.description,
            'order_id', tr.order_id,
            'report_id', tr.report_id,
            'created_at', tr.created_at,
            'metadata', tr.metadata
          ) ORDER BY tr.created_at DESC)
          FROM account_traceability tr WHERE tr.platform_account_id=pa.id
        ), '[]'::json) AS eventos_trazabilidad
      FROM platform_accounts pa
      LEFT JOIN mother_accounts ma ON ma.id = pa.mother_account_id
      LEFT JOIN orders o ON pa.assigned_order_id = o.id
      LEFT JOIN users u ON pa.assigned_user_id = u.id
      LEFT JOIN users distributor_u ON distributor_u.id = u.owner_user_id AND COALESCE(distributor_u.is_subadmin,false)=true
    `;

    let result;
    let accountChoices = [];

    // IMPORTANTE: las opciones de cuenta madre deben calcularse también cuando
    // include_buyer=1, porque la búsqueda global usa ese modo. El correo puede
    // pertenecer a varias plataformas/cuentas madre y nunca debe resolverse con
    // el último registro solamente.
    if (isEmailSearch) {
      const choicesQuery = `
        SELECT
          ma.id,
          COALESCE(NULLIF(ma.product_name,''), MAX(pa.product_name), MAX(pa.platform), 'Cuenta madre') AS product_name,
          ma.account_email,
          COALESCE(NULLIF(ma.provider_name,''), 'Sin proveedor') AS provider_name,
          ma.status,
          ma.original_purchase_date,
          ma.expiration_date,
          COUNT(pa.id)::int AS profile_count,
          COUNT(pa.id) FILTER (WHERE lower(COALESCE(pa.status,'')) IN ('available','disponible'))::int AS available_profiles
        FROM mother_accounts ma
        LEFT JOIN platform_accounts pa ON pa.mother_account_id = ma.id
        WHERE COALESCE(ma.owner_admin_id,0) = COALESCE($2::int,0)
          AND (
            lower(regexp_replace(trim(COALESCE(ma.account_email,'')), '\\s+', '', 'g')) = $1
            OR EXISTS (
              SELECT 1
              FROM platform_accounts pa_email
              WHERE pa_email.mother_account_id = ma.id
                AND COALESCE(pa_email.owner_admin_id,0) = COALESCE($2::int,0)
                AND lower(regexp_replace(trim(COALESCE(pa_email.account_email,'')), '\\s+', '', 'g')) = $1
            )
          )
        GROUP BY ma.id
        ORDER BY ma.expiration_date DESC NULLS LAST, ma.id DESC
      `;
      const choicesResult = await pool.query(choicesQuery, [normalizedSearch, scopeOwnerId]);
      accountChoices = choicesResult.rows;

      if (requestedMotherAccountId) {
        const selectedExists = accountChoices.some(row => Number(row.id) === requestedMotherAccountId);
        if (!selectedExists) {
          return res.status(404).json({ error: 'La cuenta madre seleccionada no pertenece a este inventario.' });
        }
        const selectedQuery = `
          ${selectSql}
          WHERE COALESCE(pa.owner_admin_id, 0) = COALESCE($1::int, 0)
            AND pa.mother_account_id = $2
          ORDER BY
            ${officialDateExpression} DESC NULLS LAST,
            pa.created_at DESC NULLS LAST,
            pa.delivered_at DESC NULLS LAST,
            pa.id DESC;
        `;
        result = await pool.query(selectedQuery, [scopeOwnerId, requestedMotherAccountId]);
      } else {
      // Un correo se interpreta exclusivamente como correo de CUENTA MADRE.
      // Primero localizamos sus mother_account_id exactos y después seguimos
      // únicamente la cadena de reemplazos relacionada con esos IDs.
      // Nunca se usa el correo del comprador/vendedor para ampliar resultados.
      const emailQuery = `
        WITH RECURSIVE anchor_mothers AS (
          SELECT DISTINCT pa_anchor.mother_account_id AS id
          FROM platform_accounts pa_anchor
          WHERE pa_anchor.mother_account_id IS NOT NULL
            AND lower(regexp_replace(trim(COALESCE(pa_anchor.account_email, '')), '\\s+', '', 'g')) = $1
            AND COALESCE(pa_anchor.owner_admin_id, 0) = COALESCE($2::int, 0)

          UNION

          SELECT ma_anchor.id
          FROM mother_accounts ma_anchor
          WHERE lower(regexp_replace(trim(COALESCE(ma_anchor.account_email, '')), '\\s+', '', 'g')) = $1
            AND COALESCE(ma_anchor.owner_admin_id, 0) = COALESCE($2::int, 0)
        ),
        mother_family(id) AS (
          SELECT id FROM anchor_mothers

          UNION

          SELECT linked.id
          FROM mother_family mf
          JOIN mother_accounts current_ma ON current_ma.id = mf.id
          JOIN mother_accounts linked
            ON linked.id = current_ma.replaces_mother_account_id
            OR linked.id = current_ma.replaced_by_mother_account_id
            OR linked.replaces_mother_account_id = current_ma.id
            OR linked.replaced_by_mother_account_id = current_ma.id
          WHERE COALESCE(linked.owner_admin_id, 0) = COALESCE($2::int, 0)
        )
        ${selectSql}
        WHERE COALESCE(pa.owner_admin_id, 0) = COALESCE($2::int, 0)
          AND (
            pa.mother_account_id IN (SELECT id FROM mother_family)
            OR (
              pa.mother_account_id IS NULL
              AND lower(regexp_replace(trim(COALESCE(pa.account_email, '')), '\\s+', '', 'g')) = $1
            )
          )
        ORDER BY
          ${officialDateExpression} DESC NULLS LAST,
          pa.created_at DESC NULLS LAST,
          pa.delivered_at DESC NULLS LAST,
          pa.id DESC;
      `;
      result = await pool.query(emailQuery, [normalizedSearch, scopeOwnerId]);
      }
    } else if (isNumericSearch) {
      // Para números priorizamos coincidencia exacta de pedido, ID de perfil o PIN.
      // Ya no usamos LIKE sobre pedidos porque #12 no debe traer #120, #312, etc.
      const numericQuery = `
        ${selectSql}
        WHERE COALESCE(pa.owner_admin_id, 0) = COALESCE($2::int, 0)
          AND (
            pa.assigned_order_id = $1::int
            OR o.id = $1::int
            OR EXISTS (SELECT 1 FROM account_recovery_log arl_search WHERE arl_search.account_id=pa.id AND arl_search.order_id=$1::int)
            OR pa.id = $1::int
            OR regexp_replace(lower(COALESCE(pa.profile_pin, '')), '\\s+', '', 'g') = $3
          )
        ORDER BY
          ${officialDateExpression} DESC NULLS LAST,
          pa.created_at DESC NULLS LAST,
          pa.delivered_at DESC NULLS LAST,
          pa.id DESC;
      `;
      result = await pool.query(numericQuery, [numericSearch, scopeOwnerId, normalizedSearch]);
    } else {
      // Búsqueda textual: solo campos propios de la cuenta/perfil.
      // Se excluyen nombre y correo del comprador para impedir mezclar sus otras compras.
      const textQuery = `
        ${selectSql}
        WHERE COALESCE(pa.owner_admin_id, 0) = COALESCE($3::int, 0)
          AND (
            lower(COALESCE(pa.account_email, '')) LIKE $1
            OR regexp_replace(lower(COALESCE(pa.account_email, '')), '\\s+', '', 'g') LIKE $2
            OR lower(COALESCE(pa.profile_name, '')) LIKE $1
            OR regexp_replace(lower(COALESCE(pa.profile_name, '')), '\\s+', '', 'g') LIKE $2
            OR lower(COALESCE(pa.profile_pin, '')) LIKE $1
            OR regexp_replace(lower(COALESCE(pa.profile_pin, '')), '\\s+', '', 'g') LIKE $2
            OR lower(COALESCE(pa.product_name, '')) LIKE $1
            OR lower(COALESCE(pa.platform, '')) LIKE $1
            OR (${includeBuyer ? 'true' : 'false'} AND (
              lower(COALESCE(u.name,'')) LIKE $1
              OR lower(COALESCE(u.email,'')) LIKE $1
              OR lower(COALESCE(distributor_u.name,'')) LIKE $1
              OR lower(COALESCE(distributor_u.email,'')) LIKE $1
              OR EXISTS (
                SELECT 1
                FROM account_recovery_log arlb
                JOIN orders ob ON ob.id=arlb.order_id
                JOIN users ub ON ub.id=ob.user_id
                LEFT JOIN users dub ON dub.id=ub.owner_user_id AND COALESCE(dub.is_subadmin,false)=true
                WHERE arlb.account_id=pa.id AND (
                  lower(COALESCE(ub.name,'')) LIKE $1 OR lower(COALESCE(ub.email,'')) LIKE $1
                  OR lower(COALESCE(dub.name,'')) LIKE $1 OR lower(COALESCE(dub.email,'')) LIKE $1
                )
              )
            ))
          )
        ORDER BY
          ${officialDateExpression} DESC NULLS LAST,
          pa.created_at DESC NULLS LAST,
          pa.delivered_at DESC NULLS LAST,
          pa.id DESC
        ${includeBuyer ? 'LIMIT 80' : ''};
      `;
      result = await pool.query(textQuery, [likeSearch, likeNormalizedSearch, scopeOwnerId]);
    }

    res.json({
      events: result.rows || [],
      search_mode: (isEmailSearch && !includeBuyer) ? 'mother_email' : (isNumericSearch ? 'exact_number' : (includeBuyer ? 'global_trace' : 'account_fields')),
      include_buyer: includeBuyer,
      query: search,
      account_choices: accountChoices
    });
  } catch (error) {
    console.error('Error en historial de inventario:', error.message);
    res.status(500).json({ error: 'Error interno obteniendo el historial de inventario.' });
  }
});

// ADMIN: REPORTE MENSUAL CSV (respeta admin global, distribuidor o panel independiente)
app.get("/api/admin/monthly-report", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const month = String(req.query.month || "").trim();
    if (!/^\d{4}-\d{2}$/.test(month)) {
      return res.status(400).json({ error: "Mes inválido. Usa YYYY-MM" });
    }
    const scopeOwnerId = getReportScopeOwnerId(req);
    const startDate = `${month}-01`;
    const result = await pool.query(
      `SELECT
         orders.id,
         users.name AS customer_name,
         users.email AS customer_email,
         COALESCE(NULLIF(orders.product_name_snapshot, ''), products.name) AS product_name,
         COALESCE(NULLIF(orders.product_category_snapshot, ''), products.category, 'Otros') AS product_category,
         orders.amount,
         COALESCE(NULLIF(orders.product_cost_snapshot, 0), NULLIF(products.cost_price, 0), 0) AS cost_price,
         (orders.amount - COALESCE(NULLIF(orders.product_cost_snapshot, 0), NULLIF(products.cost_price, 0), 0)) AS profit,
         orders.status,
         to_char(((orders.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City'), 'YYYY-MM-DD HH24:MI:SS') AS fecha_mexico
       FROM orders
       JOIN users ON users.id = orders.user_id
       JOIN products ON products.id = orders.product_id
       WHERE orders.status = 'exito'
         AND ((orders.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date >= $1::date
         AND ((orders.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date < ($1::date + INTERVAL '1 month')
         AND ($2::int IS NULL OR orders.owner_admin_id = $2 OR orders.user_id = $2 OR orders.user_id IN (SELECT id FROM users WHERE owner_user_id = $2))
       ORDER BY orders.created_at DESC`,
      [startDate, scopeOwnerId]
    );

    const headers = ['Pedido','Cliente','Correo','Producto','Categoria','Venta','Costo','Ganancia','Estado','Fecha Mexico'];
    const rows = result.rows.map(r => [
      r.id,
      r.customer_name || '',
      r.customer_email || '',
      r.product_name || '',
      r.product_category || '',
      Number(r.amount || 0).toFixed(2),
      Number(r.cost_price || 0).toFixed(2),
      Number(r.profit || 0).toFixed(2),
      r.status || '',
      r.fecha_mexico || ''
    ]);
    const csv = [headers, ...rows].map(row => row.map(v => `"${String(v).replace(/"/g,'""')}"`).join(',')).join('\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="reporte_mensual_${month}.csv"`);
    res.send('\ufeff' + csv);
  } catch (err) {
    console.error('Error generando reporte mensual:', err.message);
    res.status(500).json({ error: "Error generando reporte mensual" });
  }
});

// ADMIN: BUSCAR PEDIDOS O FALLAS POR RANGO DE FECHAS
app.get("/api/admin/search-records", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const type = String(req.query.type || 'orders');
    const startDate = String(req.query.start_date || '').trim();
    const endDate = String(req.query.end_date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      return res.status(400).json({ error: "Selecciona fecha inicial y fecha final válidas" });
    }
    const scopeOwnerId = getReportScopeOwnerId(req);
    if (type === 'reports') {
      const result = await pool.query(
        `SELECT account_reports.id, account_reports.order_id, account_reports.email, account_reports.issue_type, account_reports.description,
                account_reports.status, account_reports.admin_response, account_reports.created_at, account_reports.reviewed_at,
                users.name AS customer_name, users.email AS customer_email
         FROM account_reports
         JOIN users ON users.id = account_reports.user_id
         WHERE account_reports.created_at::date >= $1::date
           AND account_reports.created_at::date <= $2::date
           AND ($3::int IS NULL OR account_reports.owner_admin_id = $3 OR account_reports.user_id = $3 OR account_reports.user_id IN (SELECT id FROM users WHERE owner_user_id = $3))
         ORDER BY account_reports.created_at DESC`,
        [startDate, endDate, scopeOwnerId]
      );
      return res.json({ type, records: result.rows });
    }

    const result = await pool.query(
      `SELECT orders.id, orders.amount, orders.status, orders.admin_response, orders.created_at,
              COALESCE(NULLIF(orders.product_name_snapshot, ''), products.name) AS product_name,
              users.name AS customer_name, users.email AS customer_email
       FROM orders
       JOIN users ON users.id = orders.user_id
       JOIN products ON products.id = orders.product_id
       WHERE orders.created_at::date >= $1::date
         AND orders.created_at::date <= $2::date
         AND ($3::int IS NULL OR orders.owner_admin_id = $3 OR orders.user_id = $3 OR orders.user_id IN (SELECT id FROM users WHERE owner_user_id = $3))
       ORDER BY orders.created_at DESC`,
      [startDate, endDate, scopeOwnerId]
    );
    res.json({ type: 'orders', records: result.rows });
  } catch (err) {
    console.error('Error buscando registros:', err.message);
    res.status(500).json({ error: "Error buscando registros" });
  }
});

// ADMIN: HISTORIAL DE PEDIDOS POR USUARIO
app.get("/api/admin/user-history", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const userId = Number(req.query.user_id || 0);
    const startDate = String(req.query.start_date || '').trim();
    const endDate = String(req.query.end_date || '').trim();
    const { page, limit, offset } = getPaginationParams(req, 20, 100);
    if (!userId) return res.status(400).json({ error: "Selecciona un usuario" });
    const scopeOwnerId = getReportScopeOwnerId(req);
    const params = [userId, scopeOwnerId];
    let dateSql = '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(startDate) && /^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      params.push(startDate, endDate);
      dateSql = ' AND orders.created_at::date >= $3::date AND orders.created_at::date <= $4::date ';
    }
    const limitParam = params.length + 1;
    const offsetParam = params.length + 2;
    const whereSql = `WHERE orders.user_id = $1
         AND ($2::int IS NULL OR orders.owner_admin_id = $2 OR users.owner_user_id = $2 OR users.id = $2)
         ${dateSql}`;

    const totalResult = await pool.query(
      `SELECT COUNT(*)::int AS total
       FROM orders
       JOIN users ON users.id = orders.user_id
       ${whereSql}`,
      params
    );
    const total = Number(totalResult.rows[0]?.total || 0);

    const result = await pool.query(
      `SELECT orders.id, orders.amount, orders.status, orders.admin_response, orders.order_data, orders.delivered_account_data, orders.created_at,
              COALESCE(NULLIF(orders.product_name_snapshot, ''), products.name) AS product_name,
              users.name AS customer_name, users.email AS customer_email
       FROM orders
       JOIN users ON users.id = orders.user_id
       JOIN products ON products.id = orders.product_id
       ${whereSql}
       ORDER BY orders.created_at DESC
       LIMIT $${limitParam} OFFSET $${offsetParam}`,
      [...params, limit, offset]
    );
    res.json({
      records: summarizeOrderRowsForList(result.rows),
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit))
    });
  } catch (err) {
    console.error('Error cargando historial:', err.message);
    res.status(500).json({ error: "Error cargando historial de usuario" });
  }
});


// DATOS BANCARIOS SEGÚN PANEL / ADMIN
app.get("/api/bank-info", authMiddleware, async (req, res) => {
  try {
    const viewer = await getViewerContext(req.user.id);
    const ownerAdminId = Number(viewer?.owner_admin_id || 0);
    const saved = await pool.query(
      `SELECT bank_name, bank_holder, bank_clabe, payment_concept
       FROM bank_transfer_settings WHERE owner_admin_id = $1 LIMIT 1`,
      [ownerAdminId]
    );
    if (saved.rows[0]) return res.json(saved.rows[0]);

    // Compatibilidad con paneles creados antes de esta configuración.
    if (viewer?.is_panel_admin || viewer?.owner_is_panel_admin) {
      const panel = viewer.is_panel_admin
        ? await getAdminPanelForUserId(req.user.id)
        : await getAdminPanelForUserId(viewer.owner_user_id);
      if (panel) return res.json({
        bank_name: panel.bank_name || '', bank_holder: panel.bank_holder || '',
        bank_clabe: panel.bank_clabe || '', payment_concept: panel.payment_concept || ''
      });
    }
    return res.json({ bank_name: '', bank_holder: '', bank_clabe: '', payment_concept: '' });
  } catch (err) {
    console.error("Error cargando datos bancarios:", err.message);
    res.status(500).json({ error: "Error cargando datos bancarios" });
  }
});

// ADMIN: CONSULTAR Y MODIFICAR LOS DATOS BANCARIOS QUE VEN SUS VENDEDORES
app.get("/api/admin/bank-info", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const ownerAdminId = req.isPanelAdmin ? Number(req.user.id) : 0;
    const saved = await pool.query(
      `SELECT bank_name, bank_holder, bank_clabe, payment_concept
       FROM bank_transfer_settings WHERE owner_admin_id = $1 LIMIT 1`, [ownerAdminId]
    );
    if (saved.rows[0]) return res.json(saved.rows[0]);
    if (req.isPanelAdmin) {
      const panel = await getAdminPanelForUserId(req.user.id);
      return res.json({ bank_name: panel?.bank_name || '', bank_holder: panel?.bank_holder || '', bank_clabe: panel?.bank_clabe || '', payment_concept: panel?.payment_concept || '' });
    }
    return res.json({ bank_name: '', bank_holder: '', bank_clabe: '', payment_concept: '' });
  } catch (err) {
    console.error('Error consultando configuración bancaria:', err.message);
    res.status(500).json({ error: 'No se pudieron consultar los datos bancarios' });
  }
});

app.put("/api/admin/bank-info", authMiddleware, adminMiddleware, async (req, res) => {
  const bankName = String(req.body?.bank_name || '').trim().slice(0, 120);
  const bankHolder = String(req.body?.bank_holder || '').trim().slice(0, 160);
  const bankClabe = String(req.body?.bank_clabe || '').trim().slice(0, 80);
  const paymentConcept = String(req.body?.payment_concept || '').trim().slice(0, 160);
  if (!bankName || !bankHolder || !bankClabe) {
    return res.status(400).json({ error: 'Banco, titular y CLABE/cuenta son obligatorios' });
  }
  try {
    const ownerAdminId = req.isPanelAdmin ? Number(req.user.id) : 0;
    await pool.query(
      `INSERT INTO bank_transfer_settings (owner_admin_id, bank_name, bank_holder, bank_clabe, payment_concept, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (owner_admin_id) DO UPDATE SET
         bank_name = EXCLUDED.bank_name, bank_holder = EXCLUDED.bank_holder,
         bank_clabe = EXCLUDED.bank_clabe, payment_concept = EXCLUDED.payment_concept, updated_at = NOW()`,
      [ownerAdminId, bankName, bankHolder, bankClabe, paymentConcept]
    );
    // Mantener sincronizados los campos históricos de admin_panels.
    if (req.isPanelAdmin) {
      await pool.query(
        `UPDATE admin_panels SET bank_name = $1, bank_holder = $2, bank_clabe = $3, payment_concept = $4, updated_at = NOW()
         WHERE owner_user_id = $5`, [bankName, bankHolder, bankClabe, paymentConcept, ownerAdminId]
      );
    }
    res.json({ message: 'Datos bancarios actualizados. Tus vendedores ya verán la nueva información.', bank_name: bankName, bank_holder: bankHolder, bank_clabe: bankClabe, payment_concept: paymentConcept });
  } catch (err) {
    console.error('Error guardando configuración bancaria:', err.message);
    res.status(500).json({ error: 'No se pudieron guardar los datos bancarios' });
  }
});

// ADMIN: PROBAR CORREO DE NOTIFICACIÓN
app.post("/api/admin/test-email", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    await sendNewOrderEmail({
      orderId: "PRUEBA",
      customerName: "Prueba Admin",
      customerEmail: "prueba@correo.com",
      productName: "Correo de prueba",
      amount: 0,
      orderData: {
        mensaje: "Si recibes este correo, Resend está funcionando correctamente."
      }
    });

    res.json({ message: "Prueba de correo ejecutada con Resend. Revisa tu bandeja y los Logs de Render." });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: "Error probando correo" });
  }
});


// ===============================
// FASE 1: PANELES ADMIN SECUNDARIOS
// Solo el admin principal puede crear/listar/suspender paneles.
// ===============================
app.get("/api/admin/admin-panels", authMiddleware, adminMiddleware, mainAdminMiddleware, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, business_name, admin_name, email, phone, bank_name, bank_holder,
              bank_clabe, payment_concept, notification_email, status, plan_type,
              expires_at, slug, owner_user_id, created_at, updated_at
       FROM admin_panels
       ORDER BY id DESC`
    );

    res.json(result.rows.map(panel => ({
      ...panel,
      panel_url: panel.slug ? buildPanelUrl(panel.slug) : ""
    })));
  } catch (err) {
    console.error("Error listando paneles admin:", err.message);
    res.status(500).json({ error: "Error cargando paneles admin" });
  }
});

app.post("/api/admin/admin-panels", authMiddleware, adminMiddleware, mainAdminMiddleware, async (req, res) => {
  try {
    const {business_name,admin_name,email,password,phone,bank_name,bank_holder,bank_clabe,payment_concept,notification_email,status,plan_type,expires_at}=req.body||{};
    const cleanEmail=String(email||"").trim().toLowerCase(), cleanPassword=String(password||"").trim();
    if(!cleanEmail) return res.status(400).json({error:"El correo del admin es obligatorio"});
    if(isMainAdminEmail(cleanEmail)) return res.status(400).json({error:"El correo del administrador principal no puede convertirse en panel rentado."});
    if(cleanPassword.length<6) return res.status(400).json({error:"La contraseña debe tener mínimo 6 caracteres"});
    const exists=await pool.query(`SELECT id FROM admin_panels WHERE lower(email)=lower($1)`,[cleanEmail]);
    if(exists.rows.length) return res.status(400).json({error:"Este correo ya tiene un panel admin registrado"});
    let base=slugifyBusinessName(business_name)||`panel-${Date.now()}`, slug=base, n=2;
    while((await pool.query(`SELECT id FROM admin_panels WHERE lower(slug)=lower($1) LIMIT 1`,[slug])).rows.length){slug=`${base}-${n++}`;}
    const hash=await bcrypt.hash(cleanPassword,10);
    const result=await pool.query(`INSERT INTO admin_panels (business_name,admin_name,email,password,phone,bank_name,bank_holder,bank_clabe,payment_concept,notification_email,status,plan_type,expires_at,slug) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id,business_name,admin_name,email,phone,bank_name,bank_holder,bank_clabe,payment_concept,notification_email,status,plan_type,expires_at,slug,owner_user_id,created_at,updated_at`,[String(business_name||"").trim(),String(admin_name||"").trim(),cleanEmail,hash,String(phone||"").trim(),String(bank_name||"").trim(),String(bank_holder||"").trim(),String(bank_clabe||"").trim(),String(payment_concept||"").trim(),String(notification_email||"").trim(),String(status||"activo").trim()||"activo",String(plan_type||"renta").trim()||"renta",expires_at||null,slug]);
    const owner=await pool.query(`INSERT INTO users (name,email,password,role,balance,is_subadmin,owner_user_id,is_enabled) VALUES ($1,$2,$3,'admin',0,false,NULL,true) RETURNING id`,[String(admin_name||business_name||cleanEmail).trim()||cleanEmail,cleanEmail,hash]);
    await pool.query(`UPDATE admin_panels SET owner_user_id=$1,updated_at=NOW() WHERE id=$2`,[owner.rows[0].id,result.rows[0].id]);
    result.rows[0].owner_user_id=owner.rows[0].id;
    res.json({message:"Panel admin creado correctamente y acceso habilitado",panel:{...result.rows[0],panel_url:buildPanelUrl(slug)}});
  }catch(err){console.error("Error creando panel admin:",err.message);res.status(500).json({error:"Error creando panel admin"});}
});

app.post("/api/admin/admin-panels/invite", authMiddleware, adminMiddleware, mainAdminMiddleware, async (req,res)=>{
  try{
    const token=crypto.randomBytes(24).toString("hex"), planType=String(req.body?.plan_type||"renta").trim()||"renta", expiresAt=req.body?.expires_at||null;
    const result=await pool.query(`INSERT INTO panel_invites(token,plan_type,expires_at) VALUES($1,$2,$3) RETURNING id,token,plan_type,expires_at,invite_expires_at,status,created_at`,[token,planType,expiresAt]);
    const host=getRequestHost(req), protocol=String(req.headers["x-forwarded-proto"]||req.protocol||"https").split(",")[0], baseUrl=`${protocol}://${host}`;
    res.json({message:"Enlace de registro generado",invite:result.rows[0],registration_url:`${baseUrl}/?panel_invite=${encodeURIComponent(token)}`});
  }catch(err){console.error("Error generando invitación:",err.message);res.status(500).json({error:"No se pudo generar el enlace de registro"});}
});

app.patch("/api/admin/admin-panels/:id/status", authMiddleware, adminMiddleware, mainAdminMiddleware, async (req, res) => {
  try {
    const panelId = Number(req.params.id);
    const status = String(req.body.status || "").trim();

    if (!panelId) {
      return res.status(400).json({ error: "Panel inválido" });
    }

    if (!["activo", "inactivo", "suspendido"].includes(status)) {
      return res.status(400).json({ error: "Estado inválido" });
    }

    const result = await pool.query(
      `UPDATE admin_panels
       SET status = $1, updated_at = NOW()
       WHERE id = $2
       RETURNING id, business_name, admin_name, email, status`,
      [status, panelId]
    );

    if (!result.rows.length) {
      return res.status(404).json({ error: "Panel admin no encontrado" });
    }

    res.json({
      message: "Estado del panel actualizado",
      panel: result.rows[0]
    });
  } catch (err) {
    console.error("Error actualizando panel admin:", err.message);
    res.status(500).json({ error: "Error actualizando panel admin" });
  }
});
// ==========================================
// INGRESO MANUAL DIRECTO SIN BUSCAR INVENTARIO (VERSIÓN SEGURA)
// ==========================================
app.post("/api/admin/reemplazo-manual-seguro", authMiddleware, adminMiddleware, async (req, res) => {
  const client = await pool.connect();
  try {
    const { reportId, email, password, profile, pin, url } = req.body;
    if (!reportId || !email || !password) return res.status(400).json({ error: "Faltan datos obligatorios." });

    await client.query('BEGIN');
    const reportResult = await client.query(
      `SELECT ar.id, ar.user_id, ar.owner_admin_id
       FROM account_reports ar
       WHERE ar.id=$1
         AND ($2::int IS NULL OR ar.owner_admin_id=$2 OR ar.user_id=$2 OR ar.user_id IN (SELECT id FROM users WHERE owner_user_id=$2))
       FOR UPDATE`,
      [reportId, req.isPanelAdmin ? req.user.id : null]
    );
    if (!reportResult.rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: "Reporte no encontrado dentro de tu panel." });
    }

    const respuestaAdmin = `✅ REEMPLAZO MANUAL ENTREGADO:\n• Correo: ${email}\n• Contraseña: ${password}\n• Perfil: ${profile || 'N/A'}\n• PIN: ${pin || 'N/A'}\n• URL: ${url || 'N/A'}`;
    await client.query(
      "UPDATE account_reports SET status='reemplazo', resolution_type='reemplazo', admin_response=$1, reviewed_at=NOW() WHERE id=$2",
      [respuestaAdmin, reportId]
    );
    await recordAdminAudit(client, req, {
      action:'manual_replacement', entityType:'account_report', entityId:reportId,
      summary:`Reemplazo manual entregado en reporte #${reportId}`,
      metadata:{ replacement_email:String(email||''), profile:String(profile||''), url:String(url||'') }
    });
    await client.query('COMMIT');
    res.json({ success:true, message:"Cuenta entregada con éxito al cliente." });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error("Error en reemplazo manual:", err.message);
    res.status(500).json({ error:"Error interno al entregar reemplazo." });
  } finally { client.release(); }
});
// ==========================================
// ==========================================
// RECUPERACIÓN DE CONTRASEÑA CON CÓDIGO DE 6 DÍGITOS
// ==========================================
app.post("/api/solicitar-codigo", async (req, res) => {
console.log("ENTRO A SOLICITAR CODIGO");
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: "Ingresa un correo." });

    const userCheck = await pool.query("SELECT id FROM users WHERE email = $1", [email]);
    if (userCheck.rows.length === 0) return res.status(404).json({ error: "Cuenta no encontrada." });

    // 1. Generar código de 6 dígitos
    const codigo = Math.floor(100000 + Math.random() * 900000).toString();
    codigosRecuperacion.set(email, codigo);
setTimeout(() => {
  codigosRecuperacion.delete(email);
}, 15 * 60 * 1000);

    // 2. Configurar Gmail (IMPORTANTE: Usa una Contraseña de Aplicación de Google)
  const transporter = nodemailer.createTransport({
  host: "smtp.gmail.com",
  port: 587,
  secure: false,
  auth: {
    user: process.env.GMAIL_USER,
    pass: process.env.GMAIL_PASS
  },
  connectionTimeout: 10000,
  greetingTimeout: 10000,
  socketTimeout: 10000
});

    // 3. Enviar el correo
    await transporter.sendMail({
      from: '"Soporte Técnico" <' + (process.env.GMAIL_USER || 'tu_correo_de_soporte@gmail.com') + '>',
      to: email,
      subject: "Tu Código de Recuperación",
      html: `
        <div style="font-family: Arial; padding: 20px; color: #333; text-align: center;">
          <h2>Recuperación de Contraseña</h2>
          <p>Tu código de seguridad de 6 dígitos es:</p>
          <h1 style="background: #eef2ff; color: #6d5dfc; padding: 15px; letter-spacing: 5px; border-radius: 8px;">${codigo}</h1>
          <p>Ingresa este código en la página para crear tu nueva contraseña.</p>
        </div>`
    });

    res.json({ success: true, message: "Código enviado a tu correo." });
  } catch (err) {
  console.error("ERROR COMPLETO RECUPERACION:", err);

  res.status(500).json({
    error: err.message
  });
}
});

app.post("/api/cambiar-contrasena", async (req, res) => {
  try {
    const { email, codigo, nuevaContrasena } = req.body;
    
    // Verificamos que el código coincida
    if (codigosRecuperacion.get(email) !== codigo) {
       return res.status(400).json({ error: "Código incorrecto o expirado." });
    }
    
    // Si es correcto, guardamos la nueva clave
    const hashedPass = await bcrypt.hash(nuevaContrasena, 10);
    await pool.query("UPDATE users SET password = $1 WHERE email = $2", [hashedPass, email]);
    
    // Borramos el código para que no se pueda reusar
    codigosRecuperacion.delete(email); 

    res.json({ success: true, message: "Contraseña actualizada." });
  } catch (err) {
    res.status(500).json({ error: "Error actualizando contraseña." });
  }
});
// ==========================================
// ENDPOINT: CAMBIAR CONTRASEÑA DE CLIENTE
// ==========================================

app.post("/api/user/change-password", authMiddleware, async (req, res) => {
  try {
    const { currentPass, newPass } = req.body;
    const userId = req.user.id; // El authMiddleware nos asegura quién es el usuario

    // 1. Buscamos al usuario en la base de datos
    const userResult = await pool.query("SELECT * FROM users WHERE id = $1", [userId]);
    if (userResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: "Usuario no encontrado" });
    }
    const user = userResult.rows[0];

    // 2. Comparamos la contraseña actual que escribió con la que tenemos guardada
    const validPassword = await bcrypt.compare(currentPass, user.password);
    if (!validPassword) {
      return res.status(400).json({ success: false, error: "La contraseña actual es incorrecta" });
    }

    // 3. Si todo está bien, encriptamos la nueva contraseña para máxima seguridad
    const salt = await bcrypt.genSalt(10);
    const hashedNewPassword = await bcrypt.hash(newPass, salt);

    // 4. Reemplazamos la vieja por la nueva en PostgreSQL
    await pool.query("UPDATE users SET password = $1, must_change_password = FALSE WHERE id = $2", [hashedNewPassword, userId]);

    res.json({ success: true, message: "Contraseña actualizada con éxito" });
  } catch (err) {
    console.error("Error al cambiar contraseña:", err.message);
    res.status(500).json({ success: false, error: "Error interno del servidor al actualizar" });
  }
});

// ==========================================
// BOTÓN DE PÁNICO (CONTRASEÑA TEMPORAL ALEATORIA + CIERRE DE SESIONES)
// ==========================================
app.post("/api/admin/panic-reset", authMiddleware, adminMiddleware, async (req, res) => {
  const client = await pool.connect();
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!email) return res.status(400).json({ error:"Ingresa el correo del usuario." });

    await client.query('BEGIN');
    const targetResult = await client.query(
      `SELECT id, email, name, owner_user_id FROM users
       WHERE lower(email)=$1
         AND ($2::int IS NULL OR owner_user_id=$2)
       FOR UPDATE`,
      [email, req.isPanelAdmin ? req.user.id : null]
    );
    const target = targetResult.rows[0];
    if (!target) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error:"No se encontró una cuenta que puedas administrar con ese correo." });
    }
    if (Number(target.id) === Number(req.user.id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error:"Para tu propia cuenta usa la opción Cambiar contraseña." });
    }

    const temporaryPassword = `Tmp-${crypto.randomBytes(6).toString('base64url')}!`;
    const hashedPass = await bcrypt.hash(temporaryPassword, 10);
    await client.query(
      `UPDATE users SET password=$1, must_change_password=TRUE, token_version=COALESCE(token_version,0)+1 WHERE id=$2`,
      [hashedPass, target.id]
    );
    await recordAdminAudit(client, req, {
      action:'password_emergency_reset', entityType:'user', entityId:target.id,
      summary:`Contraseña temporal generada para ${target.email}`,
      metadata:{ target_email:target.email }
    });
    await client.query('COMMIT');
    res.json({ success:true, message:`Contraseña temporal generada para ${target.email}.`, temporary_password:temporaryPassword, must_change_password:true });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error("Error en reinicio de emergencia:", err.message);
    res.status(500).json({ error:"Error interno al intentar resetear la clave." });
  } finally { client.release(); }
});
// ==========================================
// ==========================================
// RUTA DE RECUPERACIÓN DE CUENTAS (CUARENTENA)
// ==========================================
app.post("/api/admin/system/check-expirations", authMiddleware, adminMiddleware, async (req, res) => {
  const client = await pool.connect();
  try {
    const ownerId = getOwnerScopeFromRequest(req);
    await client.query('BEGIN');
    const result = await client.query(
      `UPDATE platform_accounts pa
       SET status='recovery_pending'
       WHERE pa.status='delivered'
         AND COALESCE(
           (SELECT MAX(opa.expires_at) FROM order_platform_accounts opa WHERE opa.platform_account_id=pa.id AND COALESCE(opa.relation_type,'purchase') <> 'returned_inventory'),
           ((pa.expires_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date,
           pa.official_purchase_date + 28
         ) < (NOW() AT TIME ZONE 'America/Mexico_City')::date
         AND ($1::int IS NULL OR pa.owner_admin_id=$1)
       RETURNING pa.id, pa.platform, pa.account_email`, [ownerId]
    );
    await recordAdminAudit(client, req, { action:'quarantine_expiration_check', entityType:'platform_account', summary:`${result.rowCount} cuentas movidas a cuarentena`, metadata:{ count:result.rowCount } });
    await client.query('COMMIT');
    res.json({ message:`Se movieron ${result.rowCount} cuentas a cuarentena.`, cuentas:result.rows });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    res.status(500).json({ error:"Error verificando expiraciones." });
  } finally { client.release(); }
});

app.get("/api/admin/accounts/quarantine", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const ownerId = getOwnerScopeFromRequest(req);
    const result = await pool.query(
      `WITH latest_mothers AS (
         SELECT DISTINCT ON (
           COALESCE(ma.owner_admin_id,0),
           lower(regexp_replace(trim(COALESCE(ma.account_email,'')), '\\s+', '', 'g'))
         ) ma.id, COALESCE(ma.owner_admin_id,0) AS owner_scope,
           lower(regexp_replace(trim(COALESCE(ma.account_email,'')), '\\s+', '', 'g')) AS normalized_email
         FROM mother_accounts ma
         WHERE NULLIF(trim(COALESCE(ma.account_email,'')),'') IS NOT NULL
         ORDER BY COALESCE(ma.owner_admin_id,0),
           lower(regexp_replace(trim(COALESCE(ma.account_email,'')), '\\s+', '', 'g')),
           ma.created_at DESC NULLS LAST, ma.id DESC
       )
       SELECT pa.id, pa.platform, pa.account_email, pa.account_password, pa.profile_name, pa.profile_pin,
              pa.mother_account_id,
              COALESCE(warranty.purchase_date,pa.official_purchase_date) AS official_purchase_date,
              COALESCE(warranty.expires_at,((pa.expires_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date,pa.official_purchase_date+28) AS expires_at,
              (COALESCE(warranty.expires_at,((pa.expires_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Mexico_City')::date,pa.official_purchase_date+28) - (NOW() AT TIME ZONE 'America/Mexico_City')::date) AS dias_restantes,
              ma.expiration_date AS mother_expiration_date
       FROM platform_accounts pa
       LEFT JOIN mother_accounts ma ON ma.id=pa.mother_account_id
       LEFT JOIN latest_mothers lm ON lm.id=ma.id AND lm.owner_scope=COALESCE(pa.owner_admin_id,0)
       LEFT JOIN LATERAL (SELECT opa.purchase_date,opa.expires_at FROM order_platform_accounts opa WHERE opa.platform_account_id=pa.id AND COALESCE(opa.relation_type,'purchase') <> 'returned_inventory' ORDER BY opa.purchase_date DESC NULLS LAST,opa.id DESC LIMIT 1) warranty ON TRUE
       WHERE pa.status='recovery_pending'
         AND (($1::int IS NULL AND COALESCE(pa.owner_admin_id,0)=0) OR pa.owner_admin_id=$1)
         -- Solo perfiles originales que realmente fueron reemplazados.
         AND EXISTS (
           SELECT 1 FROM account_reports ar
           WHERE ar.reported_account_id=pa.id
             AND ar.replacement_account_id IS NOT NULL
             AND ar.replacement_account_id > 0
             AND ar.resolution_type='reemplazo'
             AND ar.status='reemplazo'
             AND COALESCE(ar.owner_admin_id,0)=COALESCE(pa.owner_admin_id,0)
         )
         -- Solo la cuenta madre más reciente del correo y con vigencia futura.
         AND pa.mother_account_id IS NOT NULL
         AND lm.id=pa.mother_account_id
         AND ma.status='active'
         AND ma.expiration_date IS NOT NULL
         AND ma.expiration_date > (NOW() AT TIME ZONE 'America/Mexico_City')::date
       ORDER BY ma.expiration_date ASC, COALESCE(warranty.expires_at,pa.expires_at::date) DESC, pa.id DESC`, [ownerId]
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error:"Error listando cuarentena." });
  }
});

app.post("/api/admin/accounts/:id/release", authMiddleware, adminMiddleware, async (req, res) => {
  const client = await pool.connect();
  try {
    const newPassword = String(req.body?.new_password || '').trim();
    const newPin = String(req.body?.new_pin || '').trim();
    const accountId = Number(req.params.id);
    if (!accountId || (!newPassword && !newPin)) return res.status(400).json({ error:'Captura una nueva contraseña o un nuevo PIN para recuperar la cuenta.' });
    const ownerId = getOwnerScopeFromRequest(req);
    await client.query('BEGIN');
    const currentResult = await client.query(
      `SELECT id, assigned_order_id, assigned_user_id, delivered_at, platform, account_email
       FROM platform_accounts
       WHERE id=$1 AND status='recovery_pending'
         AND ($2::int IS NULL OR owner_admin_id=$2)
       FOR UPDATE`, [accountId, ownerId]
    );
    const current=currentResult.rows[0];
    if(!current){ await client.query('ROLLBACK'); return res.status(404).json({error:'Cuenta de cuarentena no encontrada dentro de tu panel.'}); }
    if(current.assigned_order_id){
      await client.query(`INSERT INTO account_recovery_log (account_id, order_id, user_id, delivered_at, recovered_at) VALUES ($1,$2,$3,$4,NOW())`, [accountId,current.assigned_order_id,current.assigned_user_id,current.delivered_at]);
    }
    await client.query(
      `UPDATE platform_accounts
       SET status='available',
           account_password=COALESCE(NULLIF($1,''), account_password),
           profile_pin=COALESCE(NULLIF($2,''), profile_pin),
           assigned_order_id=NULL, assigned_user_id=NULL, delivered_at=NULL, expires_at=NULL
       WHERE id=$3`, [newPassword,newPin,accountId]);
    await recordAdminAudit(client, req, { action:'quarantine_release', entityType:'platform_account', entityId:accountId, summary:`Cuenta ${current.platform || ''} liberada de cuarentena`, metadata:{ account_email:current.account_email } });
    await client.query('COMMIT');
    res.json({ message:'Cuenta liberada. Historial archivado correctamente.' });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error('Error al liberar cuenta:', err.message);
    res.status(500).json({ error:'Error al archivar y liberar la cuenta.' });
  } finally { client.release(); }
});



// ============================================================
// MASTER V1.7 / V1.8 · CONTROL ADMINISTRATIVO Y MASTER ESTABLE
// ============================================================
function masterDateRange(req, defaultDays = 30) {
  const today = new Date();
  const end = String(req.query.to || '').match(/^\d{4}-\d{2}-\d{2}$/) ? String(req.query.to) : today.toISOString().slice(0,10);
  const startDate = new Date(`${end}T12:00:00Z`);
  startDate.setUTCDate(startDate.getUTCDate() - Math.max(0, defaultDays - 1));
  const start = String(req.query.from || '').match(/^\d{4}-\d{2}-\d{2}$/) ? String(req.query.from) : startDate.toISOString().slice(0,10);
  return { start, end };
}

async function loadSupplierPerformance(start, end) {
  const result = await pool.query(`
    WITH supplier_names AS (
      SELECT lower(trim(name)) AS skey, trim(name) AS name, id AS supplier_id
        FROM suppliers WHERE COALESCE(owner_admin_id,0)=0 AND status='activo'
      UNION
      SELECT lower(trim(provider_name)) AS skey, trim(provider_name) AS name, NULL::int AS supplier_id
        FROM mother_accounts WHERE COALESCE(owner_admin_id,0)=0 AND trim(COALESCE(provider_name,''))<>''
    ), supplier_base AS (
      SELECT skey, max(name) AS name, max(supplier_id) AS supplier_id FROM supplier_names GROUP BY skey
    ), mother AS (
      SELECT lower(trim(provider_name)) AS skey,
             COUNT(*)::int AS mother_accounts,
             COALESCE(SUM(purchase_cost_total),0)::numeric AS invested,
             COUNT(*) FILTER (WHERE status='active')::int AS active_mothers,
             COUNT(*) FILTER (WHERE expiration_date IS NOT NULL AND expiration_date < CURRENT_DATE AND status='active')::int AS expired_active
        FROM mother_accounts
       WHERE COALESCE(owner_admin_id,0)=0 AND trim(COALESCE(provider_name,''))<>''
       GROUP BY 1
    ), mapped_orders AS (
      SELECT o.id,o.amount,o.quantity,o.product_id,o.product_cost_snapshot,o.created_at,
             map.account_id
        FROM orders o
        LEFT JOIN LATERAL (
          SELECT account_id FROM (
            SELECT o.assigned_platform_account_id AS account_id,1 AS priority
            UNION ALL
            SELECT pa2.id,2 FROM platform_accounts pa2 WHERE pa2.assigned_order_id=o.id
            UNION ALL
            SELECT (SELECT arl.account_id FROM account_recovery_log arl WHERE arl.order_id=o.id ORDER BY arl.recovered_at DESC LIMIT 1),3
          ) q WHERE account_id IS NOT NULL ORDER BY priority LIMIT 1
        ) map ON TRUE
       WHERE o.status='exito' AND COALESCE(o.owner_admin_id,0)=0
         AND (o.created_at AT TIME ZONE 'America/Mexico_City')::date BETWEEN $1::date AND $2::date
    ), sales AS (
      SELECT lower(trim(COALESCE(ma.provider_name,''))) AS skey,
             COUNT(*)::int AS sales,
             COALESCE(SUM(mo.amount),0)::numeric AS revenue,
             COALESCE(SUM(CASE
               WHEN lower(COALESCE(pa.entry_source,'')) IN ('bulk_csv','bulk_inferred')
                 THEN COALESCE(${effectivePlatformAccountPurchaseCostSql('pa','ma')},0)
               ELSE COALESCE(NULLIF((${effectivePlatformAccountPurchaseCostSql('pa','ma')}),0), NULLIF(mo.product_cost_snapshot,0), NULLIF(p.cost_price,0),0)
             END),0)::numeric AS sold_cost
        FROM mapped_orders mo
        LEFT JOIN platform_accounts pa ON pa.id=mo.account_id
        LEFT JOIN mother_accounts ma ON ma.id=pa.mother_account_id
        LEFT JOIN products p ON p.id=mo.product_id
       WHERE trim(COALESCE(ma.provider_name,''))<>''
       GROUP BY 1
    ), failures AS (
      SELECT lower(trim(COALESCE(ma.provider_name,''))) AS skey,
             COUNT(*)::int AS failures,
             COUNT(*) FILTER (WHERE ar.provider_reported_at IS NOT NULL)::int AS provider_reports,
             COUNT(*) FILTER (WHERE ar.provider_responded_at IS NOT NULL)::int AS provider_responses,
             COUNT(*) FILTER (WHERE ar.provider_reported_at IS NOT NULL AND ar.provider_responded_at IS NULL)::int AS pending_provider_reports,
             COUNT(*) FILTER (WHERE lower(COALESCE(ar.provider_outcome,''))='cuenta_reemplazo')::int AS provider_replacements,
             COUNT(*) FILTER (WHERE lower(COALESCE(ar.provider_outcome,''))='reembolso')::int AS provider_refunds,
             COUNT(*) FILTER (WHERE lower(COALESCE(ar.provider_outcome,''))='sin_solucion')::int AS provider_no_solution,
             COUNT(*) FILTER (WHERE lower(COALESCE(ar.provider_outcome,''))='otro')::int AS provider_other,
             COALESCE(AVG(EXTRACT(EPOCH FROM (ar.provider_reported_at - ar.created_at))/3600.0) FILTER (WHERE ar.provider_reported_at IS NOT NULL),0)::numeric AS avg_report_to_provider_hours,
             COALESCE(AVG(EXTRACT(EPOCH FROM (ar.provider_responded_at - ar.provider_reported_at))/3600.0) FILTER (WHERE ar.provider_reported_at IS NOT NULL AND ar.provider_responded_at IS NOT NULL),0)::numeric AS avg_provider_response_hours,
             COUNT(*) FILTER (WHERE ar.provider_responded_at IS NOT NULL AND ar.provider_reported_at IS NOT NULL AND ar.provider_responded_at <= ar.provider_reported_at + INTERVAL '24 hours')::int AS responses_under_24h,
             COUNT(*) FILTER (WHERE ar.resolution_type='reemplazo' OR ar.status='reemplazo')::int AS replacements,
             COALESCE(SUM(CASE WHEN ar.replacement_account_id IS NOT NULL THEN COALESCE(NULLIF(rpa.purchase_price,0),
               CASE WHEN rma.sell_by_profile THEN COALESCE(NULLIF(rma.profile_cost_override,0),rma.purchase_cost_total/NULLIF(rma.configured_profile_count,0)) ELSE NULLIF(rma.purchase_cost_total,0) END,
               NULLIF(op.cost_price,0),0) ELSE 0 END),0)::numeric AS replacement_cost
        FROM account_reports ar
        JOIN platform_accounts pa ON pa.id=ar.reported_account_id
        JOIN mother_accounts ma ON ma.id=pa.mother_account_id
        LEFT JOIN platform_accounts rpa ON rpa.id=ar.replacement_account_id
        LEFT JOIN mother_accounts rma ON rma.id=rpa.mother_account_id
        LEFT JOIN orders oo ON oo.id=ar.order_id
        LEFT JOIN products op ON op.id=oo.product_id
       WHERE COALESCE(ar.owner_admin_id,0)=0
         AND (ar.created_at AT TIME ZONE 'America/Mexico_City')::date BETWEEN $1::date AND $2::date
         AND trim(COALESCE(ma.provider_name,''))<>''
       GROUP BY 1
    ), service AS (
      SELECT lower(trim(COALESCE(NULLIF(ssc.supplier_name_snapshot,''),s.name,''))) AS skey,
             COUNT(*)::int AS service_cases,
             COUNT(*) FILTER (WHERE ssc.status='resuelto')::int AS resolved_cases,
             COALESCE(AVG(ssc.attention_rating) FILTER (WHERE ssc.attention_rating BETWEEN 1 AND 5),0)::numeric AS avg_attention_rating,
             COALESCE(AVG(EXTRACT(EPOCH FROM (ssc.resolved_at-ssc.contacted_at))/3600.0) FILTER (WHERE ssc.resolved_at IS NOT NULL),0)::numeric AS avg_resolution_hours
        FROM supplier_service_cases ssc LEFT JOIN suppliers s ON s.id=ssc.supplier_id
       WHERE COALESCE(ssc.owner_admin_id,0)=0
       GROUP BY 1
    ), renew AS (
      SELECT lower(trim(COALESCE(NULLIF(mar.supplier_name_snapshot,''),s.name,''))) AS skey,
             COUNT(*)::int AS renewals,
             COUNT(*) FILTER (WHERE mar.result='renovada')::int AS successful_renewals,
             COALESCE(SUM(mar.renewal_cost),0)::numeric AS renewal_investment
        FROM mother_account_renewals mar LEFT JOIN suppliers s ON s.id=mar.supplier_id
       WHERE COALESCE(mar.owner_admin_id,0)=0 GROUP BY 1
    )
    SELECT sb.supplier_id,sb.name,
           COALESCE(m.mother_accounts,0)::int AS mother_accounts,
           COALESCE(m.active_mothers,0)::int AS active_mothers,
           COALESCE(m.expired_active,0)::int AS expired_active,
           COALESCE(m.invested,0)::numeric AS invested,
           COALESCE(sa.sales,0)::int AS sales,
           COALESCE(sa.revenue,0)::numeric AS revenue,
           COALESCE(sa.sold_cost,0)::numeric AS sold_cost,
           (COALESCE(sa.revenue,0)-COALESCE(sa.sold_cost,0)-COALESCE(f.replacement_cost,0))::numeric AS profit,
           COALESCE(f.replacement_cost,0)::numeric AS replacement_cost,
           COALESCE(f.failures,0)::int AS failures,
           COALESCE(f.provider_reports,0)::int AS provider_reports,
           COALESCE(f.provider_responses,0)::int AS provider_responses,
           COALESCE(f.pending_provider_reports,0)::int AS pending_provider_reports,
           COALESCE(f.provider_replacements,0)::int AS provider_replacements,
           COALESCE(f.provider_refunds,0)::int AS provider_refunds,
           COALESCE(f.provider_no_solution,0)::int AS provider_no_solution,
           COALESCE(f.provider_other,0)::int AS provider_other,
           COALESCE(f.avg_report_to_provider_hours,0)::numeric AS avg_report_to_provider_hours,
           COALESCE(f.avg_provider_response_hours,0)::numeric AS avg_provider_response_hours,
           COALESCE(f.responses_under_24h,0)::int AS responses_under_24h,
           COALESCE(f.replacements,0)::int AS replacements,
           COALESCE(se.service_cases,0)::int AS service_cases,
           COALESCE(se.resolved_cases,0)::int AS resolved_cases,
           COALESCE(se.avg_attention_rating,0)::numeric AS avg_attention_rating,
           COALESCE(se.avg_resolution_hours,0)::numeric AS avg_resolution_hours,
           COALESCE(r.renewals,0)::int AS renewals,
           COALESCE(r.successful_renewals,0)::int AS successful_renewals,
           COALESCE(r.renewal_investment,0)::numeric AS renewal_investment
      FROM supplier_base sb
      LEFT JOIN mother m ON m.skey=sb.skey
      LEFT JOIN sales sa ON sa.skey=sb.skey
      LEFT JOIN failures f ON f.skey=sb.skey
      LEFT JOIN service se ON se.skey=sb.skey
      LEFT JOIN renew r ON r.skey=sb.skey
     ORDER BY profit DESC, sb.name ASC`, [start,end]);
  return result.rows.map(row => ({...row, ...supplierScore(row)})).sort((a,b)=>Number(b.score)-Number(a.score));
}

app.get('/api/admin/master/provider-performance', authMiddleware, adminMiddleware, mainAdminMiddleware, async (req,res)=>{
  try { const {start,end}=masterDateRange(req,30); const providers=await loadSupplierPerformance(start,end); res.json({from:start,to:end,providers}); }
  catch(err){ console.error('Provider performance:',err.message); res.status(500).json({error:'No se pudo calcular el rendimiento de proveedores'}); }
});

app.get('/api/admin/master/provider-service-cases', authMiddleware, adminMiddleware, mainAdminMiddleware, async (req,res)=>{
  try {
    const rows=await pool.query(`SELECT ssc.*,COALESCE(s.name,ssc.supplier_name_snapshot) AS supplier_name,ma.product_name AS mother_product,ma.account_email AS mother_email
      FROM supplier_service_cases ssc LEFT JOIN suppliers s ON s.id=ssc.supplier_id LEFT JOIN mother_accounts ma ON ma.id=ssc.mother_account_id
      WHERE COALESCE(ssc.owner_admin_id,0)=0 ORDER BY ssc.id DESC LIMIT 200`);
    res.json({rows:rows.rows});
  } catch(err){res.status(500).json({error:'No se pudo cargar atención de proveedores'});}
});

app.post('/api/admin/master/provider-service-cases', authMiddleware, adminMiddleware, mainAdminMiddleware, async (req,res)=>{
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    const supplierId=Number(req.body?.supplier_id||0)||null;
    let supplierName=String(req.body?.supplier_name||'').trim().slice(0,160);
    if(supplierId){const q=await client.query(`SELECT name FROM suppliers WHERE id=$1 AND COALESCE(owner_admin_id,0)=0`,[supplierId]);if(!q.rows[0]){await client.query('ROLLBACK');return res.status(404).json({error:'Proveedor no encontrado'});}supplierName=q.rows[0].name;}
    if(!supplierName){await client.query('ROLLBACK');return res.status(400).json({error:'Selecciona un proveedor'});}
    const status=['pendiente','respondio','resuelto','no_resuelto'].includes(String(req.body?.status||''))?String(req.body.status):'pendiente';
    const rating=Math.max(0,Math.min(5,Number(req.body?.attention_rating||0)))||null;
    const nowRespond=status==='respondio'||status==='resuelto'; const nowResolved=status==='resuelto'||status==='no_resuelto';
    const q=await client.query(`INSERT INTO supplier_service_cases(owner_admin_id,supplier_id,supplier_name_snapshot,report_id,mother_account_id,issue,status,contacted_at,responded_at,resolved_at,attention_rating,notes,created_by,created_at,updated_at)
      VALUES(NULL,$1,$2,$3,$4,$5,$6,COALESCE($7::timestamp,NOW()),CASE WHEN $8 THEN NOW() ELSE NULL END,CASE WHEN $9 THEN NOW() ELSE NULL END,$10,$11,$12,NOW(),NOW()) RETURNING *`,
      [supplierId,supplierName,Number(req.body?.report_id||0)||null,Number(req.body?.mother_account_id||0)||null,String(req.body?.issue||'').trim().slice(0,500),status,req.body?.contacted_at||null,nowRespond,nowResolved,rating,String(req.body?.notes||'').trim().slice(0,1500),req.user.id]);
    await recordAdminAudit(client,req,{action:'supplier_service_case_create',entityType:'supplier_service_case',entityId:q.rows[0].id,summary:`Atención proveedor ${supplierName}: ${status}`});
    await client.query('COMMIT'); res.json({message:'Seguimiento guardado',row:q.rows[0]});
  }catch(err){try{await client.query('ROLLBACK')}catch(_){} console.error(err);res.status(500).json({error:'No se pudo guardar seguimiento'});}finally{client.release();}
});

app.patch('/api/admin/master/provider-service-cases/:id', authMiddleware, adminMiddleware, mainAdminMiddleware, async (req,res)=>{
  try{
    const id=Number(req.params.id||0); const status=String(req.body?.status||'').trim(); const rating=Math.max(0,Math.min(5,Number(req.body?.attention_rating||0)))||null;
    const q=await pool.query(`UPDATE supplier_service_cases SET status=CASE WHEN $2 IN ('pendiente','respondio','resuelto','no_resuelto') THEN $2 ELSE status END,
      responded_at=CASE WHEN $2 IN ('respondio','resuelto') AND responded_at IS NULL THEN NOW() ELSE responded_at END,
      resolved_at=CASE WHEN $2 IN ('resuelto','no_resuelto') AND resolved_at IS NULL THEN NOW() ELSE resolved_at END,
      attention_rating=COALESCE($3,attention_rating),notes=CASE WHEN trim($4)<>'' THEN $4 ELSE notes END,updated_at=NOW()
      WHERE id=$1 AND COALESCE(owner_admin_id,0)=0 RETURNING *`,[id,status,rating,String(req.body?.notes||'').trim().slice(0,1500)]);
    if(!q.rows[0]) return res.status(404).json({error:'Seguimiento no encontrado'}); res.json({message:'Seguimiento actualizado',row:q.rows[0]});
  }catch(err){res.status(500).json({error:'No se pudo actualizar seguimiento'});}
});

app.get('/api/admin/master/renewal-history', authMiddleware, adminMiddleware, mainAdminMiddleware, async (req,res)=>{
  try{
    const rows=await pool.query(`SELECT mar.*,ma.product_name,ma.account_email,COALESCE(s.name,mar.supplier_name_snapshot,ma.provider_name) AS supplier_name
      FROM mother_account_renewals mar JOIN mother_accounts ma ON ma.id=mar.mother_account_id LEFT JOIN suppliers s ON s.id=mar.supplier_id
      WHERE COALESCE(mar.owner_admin_id,0)=0 ORDER BY mar.id DESC LIMIT 300`);
    const mothers=await pool.query(`SELECT id,product_name,account_email,provider_name,expiration_date,status FROM mother_accounts WHERE COALESCE(owner_admin_id,0)=0 AND status='active' ORDER BY expiration_date NULLS LAST,id DESC LIMIT 500`);
    res.json({rows:rows.rows,mother_accounts:mothers.rows});
  }catch(err){res.status(500).json({error:'No se pudo cargar renovaciones'});}
});

app.post('/api/admin/master/renewal-history', authMiddleware, adminMiddleware, mainAdminMiddleware, async (req,res)=>{
  const client=await pool.connect();
  try{
    await client.query('BEGIN'); const motherId=Number(req.body?.mother_account_id||0); if(!motherId){await client.query('ROLLBACK');return res.status(400).json({error:'Selecciona cuenta madre'});}
    const maQ=await client.query(`SELECT * FROM mother_accounts WHERE id=$1 AND COALESCE(owner_admin_id,0)=0 FOR UPDATE`,[motherId]); const ma=maQ.rows[0]; if(!ma){await client.query('ROLLBACK');return res.status(404).json({error:'Cuenta madre no encontrada'});}
    const result=String(req.body?.result||'renovada'); const newExpiration=req.body?.new_expiration||null; const cost=Math.max(0,Number(req.body?.renewal_cost||0));
    if(result==='renovada'&&!newExpiration){await client.query('ROLLBACK');return res.status(400).json({error:'Indica nueva fecha de vencimiento'});}
    const sQ=ma.provider_name?await client.query(`SELECT id,name FROM suppliers WHERE COALESCE(owner_admin_id,0)=0 AND lower(name)=lower($1) LIMIT 1`,[ma.provider_name]):{rows:[]}; const supplier=sQ.rows[0]||null;
    const ins=await client.query(`INSERT INTO mother_account_renewals(owner_admin_id,mother_account_id,supplier_id,supplier_name_snapshot,previous_expiration,new_expiration,renewal_cost,result,notes,created_by,created_at)
      VALUES(NULL,$1,$2,$3,$4,$5,$6,$7,$8,$9,NOW()) RETURNING *`,[motherId,supplier?.id||null,supplier?.name||ma.provider_name||'',ma.expiration_date,newExpiration,cost,result,String(req.body?.notes||'').trim().slice(0,1200),req.user.id]);
    if(result==='renovada') await client.query(`UPDATE mother_accounts SET expiration_date=$2,status='active',updated_at=NOW() WHERE id=$1`,[motherId,newExpiration]);
    if(cost>0) await client.query(`INSERT INTO inventory_purchases(owner_admin_id,supplier_id,supplier_name_snapshot,purchase_date,description,item_count,total_amount,notes,created_by,created_at)
      VALUES(NULL,$1,$2,CURRENT_DATE,$3,1,$4,$5,$6,NOW())`,[supplier?.id||null,supplier?.name||ma.provider_name||'',`Renovación cuenta madre #${motherId} · ${ma.product_name||''}`,cost,`Registrada desde historial de renovaciones. ${String(req.body?.notes||'').trim()}`,req.user.id]);
    await recordAdminAudit(client,req,{action:'mother_account_renewal',entityType:'mother_account',entityId:motherId,summary:`${result}: ${ma.product_name||''} · $${cost.toFixed(2)}`,metadata:{previous_expiration:ma.expiration_date,new_expiration:newExpiration}});
    await client.query('COMMIT'); res.json({message:'Renovación registrada',row:ins.rows[0]});
  }catch(err){try{await client.query('ROLLBACK')}catch(_){}console.error(err);res.status(500).json({error:'No se pudo registrar renovación'});}finally{client.release();}
});

app.get('/api/admin/master/advanced-alerts', authMiddleware, adminMiddleware, mainAdminMiddleware, async (req,res)=>{
  try{
    const {start,end}=masterDateRange(req,30); const providers=await loadSupplierPerformance(start,end);
    const delayed=await pool.query(`SELECT ar.id,ar.created_at,ar.issue_type,u.name,u.email,EXTRACT(EPOCH FROM (NOW()-ar.created_at))/3600 AS age_hours
      FROM account_reports ar LEFT JOIN users u ON u.id=ar.user_id WHERE COALESCE(ar.owner_admin_id,0)=0 AND ar.status='pendiente' AND ar.created_at < NOW()-INTERVAL '12 hours' ORDER BY ar.created_at ASC LIMIT 30`);
    const balance=await pool.query(`WITH latest AS (SELECT DISTINCT ON(user_id) user_id,balance_after FROM balance_ledger WHERE COALESCE(owner_admin_id,0)=0 ORDER BY user_id,id DESC)
      SELECT u.id,u.name,u.email,u.balance,l.balance_after,(u.balance-l.balance_after) AS difference FROM users u JOIN latest l ON l.user_id=u.id WHERE u.role<>'admin' AND ABS(u.balance-l.balance_after)>0.009 ORDER BY ABS(u.balance-l.balance_after) DESC LIMIT 30`);
    const supplierAlerts=providers.filter(p=>Number(p.sales)>=3 && (Number(p.failure_rate)>=10 || Number(p.score)<55)).slice(0,20);
    res.json({from:start,to:end,supplier_alerts:supplierAlerts,delayed_reports:delayed.rows,balance_anomalies:balance.rows});
  }catch(err){res.status(500).json({error:'No se pudieron calcular alertas avanzadas'});}
});

app.get('/api/admin/master/sessions', authMiddleware, adminMiddleware, mainAdminMiddleware, async (req,res)=>{
  try{
    const rows=await pool.query(`SELECT s.id,s.session_id,s.user_id,s.ip_address,s.user_agent,s.created_at,s.last_seen_at,s.revoked_at,u.name,u.email,u.role
      FROM auth_sessions s JOIN users u ON u.id=s.user_id ORDER BY (s.revoked_at IS NULL) DESC,s.last_seen_at DESC LIMIT 300`);
    res.json({rows:rows.rows,current_session_id:req.user.sid||null});
  }catch(err){res.status(500).json({error:'No se pudieron cargar sesiones'});}
});

app.post('/api/admin/master/sessions/:id/revoke', authMiddleware, adminMiddleware, mainAdminMiddleware, async (req,res)=>{
  try{const id=Number(req.params.id||0);const q=await pool.query(`UPDATE auth_sessions SET revoked_at=COALESCE(revoked_at,NOW()),revoked_by=$2 WHERE id=$1 RETURNING user_id,session_id`,[id,req.user.id]);if(!q.rows[0])return res.status(404).json({error:'Sesión no encontrada'});await recordAdminAudit(pool,req,{action:'session_revoke',entityType:'auth_session',entityId:id,summary:`Sesión cerrada del usuario #${q.rows[0].user_id}`});res.json({message:'Sesión cerrada'});}catch(err){res.status(500).json({error:'No se pudo cerrar sesión'});}
});

app.post('/api/admin/master/users/:id/revoke-sessions', authMiddleware, adminMiddleware, mainAdminMiddleware, async (req,res)=>{
  const client=await pool.connect();try{await client.query('BEGIN');const uid=Number(req.params.id||0);await client.query(`UPDATE auth_sessions SET revoked_at=COALESCE(revoked_at,NOW()),revoked_by=$2 WHERE user_id=$1 AND revoked_at IS NULL`,[uid,req.user.id]);await client.query(`UPDATE users SET token_version=COALESCE(token_version,0)+1 WHERE id=$1`,[uid]);await recordAdminAudit(client,req,{action:'user_sessions_revoke_all',entityType:'user',entityId:uid,summary:'Todas las sesiones del usuario fueron cerradas'});await client.query('COMMIT');res.json({message:'Todas las sesiones fueron cerradas'});}catch(err){try{await client.query('ROLLBACK')}catch(_){}res.status(500).json({error:'No se pudieron cerrar las sesiones'});}finally{client.release();}
});

app.get('/api/admin/master/admin-permissions', authMiddleware, adminMiddleware, mainAdminMiddleware, async (req,res)=>{
  try{const rows=await pool.query(`SELECT id,name,email,role,COALESCE(is_subadmin,false) AS is_subadmin,COALESCE(admin_permissions,'{}'::jsonb) AS admin_permissions,is_enabled FROM users WHERE role='admin' ORDER BY id`);res.json({rows:rows.rows,available:['view_costs','view_profit','manage_balances','manage_suppliers','manage_inventory','manage_reports','manage_panels','export_data']});}catch(err){res.status(500).json({error:'No se pudieron cargar permisos'});}
});
app.put('/api/admin/master/admin-permissions/:id', authMiddleware, adminMiddleware, mainAdminMiddleware, async (req,res)=>{
  try{const id=Number(req.params.id||0);if(id===Number(req.user.id))return res.status(400).json({error:'Los permisos del administrador principal no se restringen desde aquí'});const allowed=['view_costs','view_profit','manage_balances','manage_suppliers','manage_inventory','manage_reports','manage_panels','export_data'];const raw=req.body?.permissions&&typeof req.body.permissions==='object'?req.body.permissions:{};const clean={};allowed.forEach(k=>clean[k]=Boolean(raw[k]));const q=await pool.query(`UPDATE users SET admin_permissions=$2::jsonb WHERE id=$1 AND role='admin' RETURNING id,name,email,admin_permissions`,[id,JSON.stringify(clean)]);if(!q.rows[0])return res.status(404).json({error:'Administrador no encontrado'});await recordAdminAudit(pool,req,{action:'admin_permissions_update',entityType:'user',entityId:id,summary:`Permisos administrativos actualizados: ${q.rows[0].email}`});res.json({message:'Permisos guardados',row:q.rows[0]});}catch(err){res.status(500).json({error:'No se pudieron guardar permisos'});}
});

app.get('/api/admin/master/data-diagnostics', authMiddleware, adminMiddleware, mainAdminMiddleware, async (req,res)=>{
  try{
    const checks=await Promise.all([
      pool.query(`SELECT COUNT(*)::int total,array_agg(id ORDER BY id DESC) FILTER(WHERE id IS NOT NULL) sample FROM orders WHERE status='exito' AND COALESCE(owner_admin_id,0)=0 AND product_id IS NULL AND trim(COALESCE(product_name_snapshot,''))=''`),
      pool.query(`SELECT COUNT(*)::int total,array_agg(o.id ORDER BY o.id DESC) sample FROM orders o LEFT JOIN products p ON p.id=o.product_id WHERE o.status='exito' AND COALESCE(o.owner_admin_id,0)=0 AND COALESCE(NULLIF(o.product_cost_snapshot,0),NULLIF(p.cost_price,0),0)=0`),
      pool.query(`SELECT COUNT(*)::int total,array_agg(id ORDER BY id DESC) sample FROM platform_accounts WHERE COALESCE(owner_admin_id,0)=0 AND mother_account_id IS NULL`),
      pool.query(`SELECT COUNT(*)::int total FROM (SELECT lower(account_email),lower(COALESCE(profile_name,'')),lower(COALESCE(profile_pin,'')),COUNT(*) c FROM platform_accounts WHERE COALESCE(owner_admin_id,0)=0 AND status='available' GROUP BY 1,2,3 HAVING COUNT(*)>1) d`),
      pool.query(`SELECT COUNT(*)::int total,array_agg(ar.id ORDER BY ar.id DESC) sample FROM account_reports ar LEFT JOIN orders o ON o.id=ar.order_id WHERE ar.order_id IS NOT NULL AND o.id IS NULL`),
      pool.query(`SELECT COUNT(*)::int total FROM admin_panels WHERE owner_user_id IS NULL`)
    ]);
    const labels=['Pedidos exitosos sin producto identificable','Ventas exitosas sin costo conocido','Cuentas de inventario sin cuenta madre','Credenciales/perfiles disponibles potencialmente duplicados','Reportes con pedido inexistente','Paneles sin propietario enlazado'];
    const severity=['high','medium','medium','high','high','high'];
    const rows=checks.map((q,i)=>({key:`check_${i+1}`,label:labels[i],severity:severity[i],total:Number(q.rows[0]?.total||0),sample:(q.rows[0]?.sample||[]).slice?.(0,20)||[]}));
    const penalty=rows.reduce((a,r)=>a+(r.total>0?(r.severity==='high'?12:r.severity==='medium'?6:3):0),0);res.json({health_score:Math.max(0,100-penalty),rows,generated_at:new Date().toISOString()});
  }catch(err){console.error('Diagnostics',err);res.status(500).json({error:'No se pudo ejecutar diagnóstico'});}
});

app.get('/api/admin/master/isolation-audit', authMiddleware, adminMiddleware, mainAdminMiddleware, async (req,res)=>{
  try{
    const q=await pool.query(`WITH RECURSIVE ancestry AS (
      SELECT u.id root_id,u.id current_id,u.owner_user_id,0 depth FROM users u
      UNION ALL SELECT a.root_id,p.id,p.owner_user_id,a.depth+1 FROM ancestry a JOIN users p ON p.id=a.owner_user_id WHERE a.owner_user_id IS NOT NULL AND a.depth<8
    ), panel_bound AS (SELECT DISTINCT a.root_id FROM ancestry a JOIN admin_panels ap ON ap.owner_user_id=a.current_id)
    SELECT
      (SELECT COUNT(*) FROM orders o JOIN panel_bound pb ON pb.root_id=o.user_id WHERE COALESCE(o.owner_admin_id,0)=0)::int AS panel_orders_in_global,
      (SELECT COUNT(*) FROM account_reports ar JOIN panel_bound pb ON pb.root_id=ar.user_id WHERE COALESCE(ar.owner_admin_id,0)=0)::int AS panel_reports_in_global,
      (SELECT COUNT(*) FROM balance_requests br JOIN panel_bound pb ON pb.root_id=br.user_id WHERE COALESCE(br.owner_admin_id,0)=0)::int AS panel_balance_in_global,
      (SELECT COUNT(*) FROM products WHERE owner_admin_id IS NOT NULL AND owner_admin_id<>0)::int AS tenant_products,
      (SELECT COUNT(*) FROM platform_accounts WHERE owner_admin_id IS NOT NULL AND owner_admin_id<>0)::int AS tenant_accounts`);
    const r=q.rows[0]||{};const leaks=Number(r.panel_orders_in_global||0)+Number(r.panel_reports_in_global||0)+Number(r.panel_balance_in_global||0);res.json({status:leaks===0?'ok':'review',potential_scope_leaks:leaks,details:r,note:'Auditoría de datos. La revisión final de código/endpoint se conserva en el checklist V1.8.'});
  }catch(err){res.status(500).json({error:'No se pudo ejecutar auditoría de aislamiento'});}
});

app.get('/api/admin/master/backup-checkpoints', authMiddleware, adminMiddleware, mainAdminMiddleware, async(req,res)=>{try{const rows=await pool.query(`SELECT * FROM backup_checkpoints ORDER BY backup_date DESC,id DESC LIMIT 100`);res.json({rows:rows.rows});}catch(err){res.status(500).json({error:'No se pudieron cargar respaldos registrados'});}});
app.post('/api/admin/master/backup-checkpoints', authMiddleware, adminMiddleware, mainAdminMiddleware, async(req,res)=>{try{const q=await pool.query(`INSERT INTO backup_checkpoints(backup_date,backup_type,location_label,size_label,verified,notes,created_by,created_at) VALUES(COALESCE($1::timestamp,NOW()),$2,$3,$4,$5,$6,$7,NOW()) RETURNING *`,[req.body?.backup_date||null,String(req.body?.backup_type||'pg_dump').slice(0,80),String(req.body?.location_label||'').slice(0,300),String(req.body?.size_label||'').slice(0,80),Boolean(req.body?.verified),String(req.body?.notes||'').slice(0,1200),req.user.id]);await recordAdminAudit(pool,req,{action:'backup_checkpoint_create',entityType:'backup',entityId:q.rows[0].id,summary:`Respaldo registrado: ${q.rows[0].location_label||q.rows[0].backup_type}`});res.json({message:'Respaldo registrado',row:q.rows[0]});}catch(err){res.status(500).json({error:'No se pudo registrar respaldo'});}});

app.get('/api/admin/master/migrations', authMiddleware, adminMiddleware, mainAdminMiddleware, async(req,res)=>{try{const rows=await pool.query(`SELECT * FROM schema_migrations ORDER BY applied_at DESC,version DESC`);res.json({rows:rows.rows});}catch(err){res.status(500).json({error:'No se pudo cargar estado de migraciones'});}});

app.get('/api/admin/master/export/:kind', authMiddleware, adminMiddleware, mainAdminMiddleware, async(req,res)=>{
  try{
    const kind=String(req.params.kind||'').toLowerCase();const {start,end}=masterDateRange(req,30);let rows=[],columns=[],filename=`${kind}-${start}-${end}.csv`;
    if(kind==='ventas'){
      const q=await pool.query(`SELECT o.id AS pedido,(o.created_at AT TIME ZONE 'America/Mexico_City') AS fecha,u.name AS comprador,u.email,COALESCE(NULLIF(o.product_name_snapshot,''),p.name,'Producto') AS producto,o.amount AS venta,COALESCE(NULLIF(o.product_cost_snapshot,0),NULLIF(p.cost_price,0),0) AS costo,o.status,o.payment_source FROM orders o LEFT JOIN users u ON u.id=o.user_id LEFT JOIN products p ON p.id=o.product_id WHERE COALESCE(o.owner_admin_id,0)=0 AND (o.created_at AT TIME ZONE 'America/Mexico_City')::date BETWEEN $1::date AND $2::date ORDER BY o.id DESC`,[start,end]);rows=q.rows;columns=['pedido','fecha','comprador','email','producto','venta','costo','status','payment_source'];
    }else if(kind==='inventario'){
      const q=await pool.query(`SELECT pa.id,pa.platform,pa.product_name,pa.account_email,pa.profile_name,pa.status,pa.entry_source,pa.official_purchase_date,pa.expires_at,ma.provider_name,ma.purchase_cost_total,ma.expiration_date AS mother_expiration FROM platform_accounts pa LEFT JOIN mother_accounts ma ON ma.id=pa.mother_account_id WHERE COALESCE(pa.owner_admin_id,0)=0 ORDER BY pa.id DESC`);rows=q.rows;
    }else if(kind==='proveedores'){
      rows=await loadSupplierPerformance(start,end);columns=['name','score','classification','mother_accounts','invested','sales','revenue','sold_cost','profit','roi_pct','failures','failure_rate','replacements','replacement_rate','avg_attention_rating','avg_resolution_hours','renewals','successful_renewals','recommendation'];
    }else if(kind==='saldos'){
      const q=await pool.query(`SELECT bl.id,bl.created_at,u.name,u.email,bl.movement_type,bl.amount,bl.balance_before,bl.balance_after,bl.reference_type,bl.reference_id,bl.note FROM balance_ledger bl LEFT JOIN users u ON u.id=bl.user_id WHERE COALESCE(bl.owner_admin_id,0)=0 AND (bl.created_at AT TIME ZONE 'America/Mexico_City')::date BETWEEN $1::date AND $2::date ORDER BY bl.id DESC`,[start,end]);rows=q.rows;
    }else if(kind==='renovaciones'){
      const q=await pool.query(`SELECT mar.id,mar.created_at,ma.product_name,ma.account_email,mar.supplier_name_snapshot,mar.previous_expiration,mar.new_expiration,mar.renewal_cost,mar.result,mar.notes FROM mother_account_renewals mar JOIN mother_accounts ma ON ma.id=mar.mother_account_id WHERE COALESCE(mar.owner_admin_id,0)=0 ORDER BY mar.id DESC`);rows=q.rows;
    }else if(kind==='reembolsos'){
      const q=await pool.query(`SELECT ar.id AS reporte,ar.order_id AS pedido,ar.reviewed_at AS fecha,u.name,u.email,ar.refund_amount,ar.resolution_type,ar.issue_type FROM account_reports ar LEFT JOIN users u ON u.id=ar.user_id WHERE COALESCE(ar.owner_admin_id,0)=0 AND COALESCE(ar.refund_amount,0)>0 AND (COALESCE(ar.reviewed_at,ar.created_at) AT TIME ZONE 'America/Mexico_City')::date BETWEEN $1::date AND $2::date ORDER BY COALESCE(ar.reviewed_at,ar.created_at) DESC`,[start,end]);rows=q.rows;
    }else return res.status(400).json({error:'Exportación no válida'});
    const csv=rowsToCsv(rows,columns);res.setHeader('Content-Type','text/csv; charset=utf-8');res.setHeader('Content-Disposition',`attachment; filename="${filename}"`);res.send(csv);
  }catch(err){console.error('Export',err);res.status(500).json({error:'No se pudo generar exportación'});}
});

initDatabase()
  .then(() => {
    startMotherExpirationNotificationScheduler();
    app.listen(PORT, () => {
      console.log(`Servidor corriendo en puerto ${PORT}`);
    });
  })
  .catch(err => {
  console.error("ERROR COMPLETO");
  console.error(err);
  process.exit(1);
});

app.get("/api/admin/recovery-history", authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const ownerId=getOwnerScopeFromRequest(req);
    const result=await pool.query(
      `SELECT l.recovered_at, pa.platform, pa.account_email, l.order_id
       FROM account_recovery_log l JOIN platform_accounts pa ON l.account_id=pa.id
       WHERE ($1::int IS NULL OR pa.owner_admin_id=$1)
       ORDER BY l.recovered_at DESC LIMIT 50`, [ownerId]
    );
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error:"Error al obtener historial" }); }
});

// ==========================================
// RUTA PARA DESECHAR CUENTAS (Eliminar de cuarentena)
// ==========================================
app.post("/api/admin/accounts/:id/discard", authMiddleware, adminMiddleware, async (req, res) => {
  const client=await pool.connect();
  try {
    const accountId=Number(req.params.id), ownerId=getOwnerScopeFromRequest(req);
    await client.query('BEGIN');
    const result=await client.query(
      `UPDATE platform_accounts SET status='discarded'
       WHERE id=$1 AND status='recovery_pending'
         AND ($2::int IS NULL OR owner_admin_id=$2)
       RETURNING id, platform, account_email`, [accountId,ownerId]
    );
    if(!result.rows[0]){ await client.query('ROLLBACK'); return res.status(404).json({error:'Cuenta no encontrada dentro de tu cuarentena.'}); }
    await recordAdminAudit(client, req, { action:'quarantine_discard', entityType:'platform_account', entityId:accountId, summary:`Cuenta desechada: ${result.rows[0].platform || ''}`, metadata:{account_email:result.rows[0].account_email} });
    await client.query('COMMIT');
    res.json({ message:'Cuenta desechada correctamente.' });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error('Error al desechar cuenta:', err.message);
    res.status(500).json({ error:'Error al desechar la cuenta.' });
  } finally { client.release(); }
});


// FIX GARANTIZADO VENTAS HOY Y PANELES ADMIN - 2026-06-08 03:14:33

// FIX VENTAS HOY SCROLL REPORTE MISMA PAGINA - 2026-06-08 03:25:07

// ROLES SEPARADOS: admin_global, admin_distribuidor, panel_propietario - 2026-06-08 03:36:19

// JERARQUIA PANEL PROPIETARIO - 2026-06-08 03:50:31

// REEMPLAZO MANUAL REPORTABLE - 2026-06-08 04:30:28

// FIX ESTABLE TIENDA COMBO REPORTES - 2026-06-09 02:15:25

// FIX CONTABILIZAR HISTORICO X2 COMO CUENTAS VENDIDAS - 2026-06-09 02:27:10

// BOTON COPIAR RESPUESTA DE FALLOS - 2026-06-09 02:38:18

// FIX BOTON COPIAR UNICO RESPUESTA FALLOS - 2026-06-09 03:02:58

// FIX SALDO PENDIENTE Y NOTIFICACIONES - 2026-06-09 04:01:41
