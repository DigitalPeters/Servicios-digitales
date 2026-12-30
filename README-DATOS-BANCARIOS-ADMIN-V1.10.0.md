# V1.10.0 — Datos bancarios editables por administrador

## Objetivo
Permitir que el administrador actualice desde el panel los datos bancarios que aparecen a sus vendedores en **Cargar saldo**, sin editar código.

## Cambios
- Nueva sección administrativa: **Datos bancarios para compra de saldo**.
- Campos editables: banco, titular, CLABE/número de cuenta y concepto.
- Nuevas rutas protegidas:
  - `GET /api/admin/bank-info`
  - `PUT /api/admin/bank-info`
- Tabla `bank_transfer_settings`, creada automáticamente por `initDatabase`.
- Separación por panel: `owner_admin_id = 0` para el administrador principal y el ID del dueño para cada panel rentado.
- `/api/bank-info` entrega al vendedor los datos configurados por el administrador que le corresponde.
- Para paneles rentados también se sincronizan los campos bancarios históricos de `admin_panels`.

## Actualización
1. Respaldar la base de datos y el proyecto actual.
2. Sustituir los archivos del proyecto por esta versión sin borrar el `.env` de producción.
3. Desplegar normalmente en Render.
4. Entrar como administrador y abrir **Panel admin → Datos bancarios para compra de saldo**.
5. Revisar banco, titular, CLABE/cuenta y concepto; guardar.
6. Iniciar sesión con un vendedor de prueba y verificar la sección **Cargar saldo**.

## Notas
- La tabla se crea automáticamente al iniciar el servidor.
- El administrador principal conserva los datos bancarios predeterminados existentes como valores iniciales, para evitar que los vendedores vean la sección vacía tras actualizar. Puede cambiarlos desde el panel.
- Los paneles rentados mantienen su configuración separada.
- El cambio no aprueba transferencias ni agrega saldo automáticamente; únicamente actualiza los datos de pago que se muestran a los vendedores.
- Se verificó sintaxis con `node --check server.js` y `node --check public/app.js`. La prueba final de persistencia y visualización debe hacerse en la base de datos real después del despliegue.
