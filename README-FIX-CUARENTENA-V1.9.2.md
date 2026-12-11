# Servicios Digitales Peters · Corrección de Cuarentena V1.9.2

## Regla funcional corregida

La sección Cuarentena y su contador del panel ahora muestran exclusivamente perfiles que cumplen TODAS estas condiciones:

1. El perfil está en estado `recovery_pending`.
2. Existe un registro en `account_reports` donde ese perfil es el `reported_account_id` y se entregó un reemplazo (`replacement_account_id` válido, `resolution_type='reemplazo'` y `status='reemplazo'`).
3. El perfil está vinculado a una cuenta madre (`mother_account_id`).
4. Esa cuenta madre es el registro más reciente para el mismo correo y propietario, según `created_at` y, en caso de empate, `id`.
5. La cuenta madre está activa, tiene `expiration_date` y su vencimiento es posterior a la fecha actual de Ciudad de México.

Los perfiles antiguos, perfiles vencidos que no fueron reemplazados, registros sin cuenta madre verificable y cuentas madres vencidas dejan de aparecer en la lista y en el contador.

## Trazabilidad y datos

- No se eliminan cuentas madres, perfiles, pedidos ni reportes históricos.
- No se alteran las fechas originales de compra o vencimiento.
- La corrección es un filtro de consulta; no requiere migración ni SQL manual.
- El proceso existente de expiraciones puede seguir marcando registros históricos como `recovery_pending`, pero esos registros no aparecerán en Cuarentena salvo que cumplan todos los criterios anteriores.

## Pruebas recomendadas en producción

1. Perfil reemplazado con cuenta madre vigente y más reciente: debe aparecer si está `recovery_pending`.
2. Perfil reemplazado con cuenta madre vencida ayer: no debe aparecer.
3. Perfil vencido sin registro de reemplazo: no debe aparecer.
4. Perfil de una cuenta madre anterior cuando existe otra más reciente con el mismo correo: no debe aparecer.
5. Perfil devuelto a inventario o marcado `failed`: no debe aparecer.
6. El número del indicador Cuarentena debe coincidir con el número de registros de la lista.

## Validación técnica

- `node --check server.js`
- Revisar los módulos JavaScript del navegador con `node --check`.
- La consulta SQL debe probarse contra la base PostgreSQL real después del despliegue; no se ejecutó contra producción desde este entorno.
