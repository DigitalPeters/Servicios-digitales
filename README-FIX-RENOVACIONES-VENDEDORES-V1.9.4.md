# Servicios Digitales Peters · V1.9.4

## Corrección del flujo de renovaciones de vendedores

- La propiedad actual `platform_accounts.assigned_user_id` determina qué vendedor puede renovar la cuenta; se elimina la exigencia redundante de que el comprador histórico `orders.user_id` sea el mismo usuario, para no bloquear perfiles reasignados o reemplazados correctamente.
- La cuenta debe seguir en estado `delivered`, el pedido debe estar en `exito`, no reembolsado y el producto debe tener `renewable=1`.
- Se valida la vigencia con el día local de Ciudad de México y el servidor devuelve `can_renew`.
- El precio se obtiene con `getEffectiveProductPrice`, respetando precios especiales de vendedor/distribuidor. Precio cero o no configurado se rechaza para evitar renovaciones gratuitas accidentales.
- El débito se hace con `UPDATE ... WHERE balance >= price RETURNING balance`, dentro de la misma transacción que la actualización de vencimiento, ledger e historial.
- El movimiento contable se inserta directamente y ya no se silencian errores del ledger durante la renovación.
- Se actualiza `platform_accounts.expires_at` y la relación activa del pedido en `order_platform_accounts`.
- Se crea `platform_account_renewals` para historial auditable.
- Tras confirmar el COMMIT se envía correo al `notification_email` del panel propietario; si no existe, se usa `NOTIFY_EMAIL`. Un fallo de correo no revierte ni duplica el cobro. La API devuelve `notification_sent`.
- Se agrega endpoint `/api/my-renewals/history`.

## Variables de correo

Se requiere `RESEND_API_KEY` y `FROM_EMAIL`. El destinatario se resuelve desde `admin_panels.notification_email` del panel dueño o, como respaldo, `NOTIFY_EMAIL` / `ADMIN_EMAIL` / `EMAIL_USER`.

## Validación

1. Ejecutar `node --check server.js`.
2. Ejecutar `node --check public/app.js`.
3. Probar GET `/api/my-renewals` con vendedor que tenga un producto renovable.
4. Probar renovación con saldo suficiente y verificar descuento, vencimiento, `balance_ledger` e historial.
5. Probar saldo insuficiente y confirmar que no cambia saldo ni vencimiento.
6. Probar cuenta de otro vendedor y confirmar HTTP 404.
7. Probar producto no renovable y confirmar HTTP 400.
8. Confirmar correo de notificación y `notification_sent=true`; probar falta de configuración y verificar que la renovación sí queda registrada pero la API indica aviso no enviado.

Respaldar PostgreSQL antes del despliegue. La tabla nueva se crea al iniciar `initDatabase`; no requiere SQL manual. La prueba real de Resend y PostgreSQL requiere el entorno desplegado.
