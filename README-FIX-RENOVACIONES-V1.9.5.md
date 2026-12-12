# Servicios Digitales Peters V1.9.5 — Ajuste de renovaciones

## Reglas aplicadas
- La cuenta aparece desde un día antes de vencer.
- La cuenta sigue apareciendo durante todo el día de vencimiento y puede renovarse ese día.
- A partir del día siguiente al vencimiento deja de aparecer y el servidor rechaza cualquier intento de renovación.
- La fecha se compara usando el calendario de `America/Mexico_City`.
- Se conserva la asignación actual del perfil (`platform_accounts.assigned_user_id`) para determinar qué vendedor puede renovarlo. Las cuentas de reemplazo que estén asignadas al vendedor y vinculadas al pedido/producto renovable también entran en la consulta, porque el reemplazo conserva `assigned_order_id` y `owner_admin_id`.

## Importante
La recomendación operativa sigue siendo renovar con anticipación, idealmente un día antes. El cambio permite como último día el propio día de vencimiento; no permite renovar después.

## Validaciones realizadas
- Revisión de la consulta de cuentas renovables y de la ruta de cobro.
- Revisión de la lógica de asignación usada por los reemplazos.
- `node --check server.js`
- `node --check public/app.js`

No se ejecutaron pruebas contra la base de datos de producción ni se envió un correo real desde Resend. Después de desplegar, probar con una cuenta que venza mañana, otra que venza hoy, una vencida ayer y una cuenta de reemplazo renovable.
