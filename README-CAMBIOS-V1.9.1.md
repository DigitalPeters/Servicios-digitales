# Servicios Digitales Peters · V1.9.1

## Cambios

- Se agrega el estado `pre_alta`, exclusivo de productos cuyo nombre/categoría identifica un trámite de Alta IMSS. No cobra saldo ni cierra el pedido; el cobro continúa reservado al estado `exito`.
- La búsqueda global abre el pedido exacto mediante un endpoint de detalle, mostrando sus datos capturados, respuestas y estado sin depender de la cola de entregas manuales.
- Cuarentena y su contador muestran únicamente perfiles en `recovery_pending` ligados a la cuenta madre más reciente por correo y propietario. Los registros históricos de cuentas madre anteriores no se eliminan. Para registros heredados sin cuenta madre, se conserva la visualización solo cuando no existe una cuenta madre registrada para ese correo.
- Se agrega `Pre-alta` a los estados pendientes en los contadores y bandejas correspondientes.

## Validación

- Ejecutar `node --check server.js`.
- Revisar sintaxis de los módulos JS del navegador.
- Probar Altas IMSS: En proceso → Pre-alta → Éxito.
- Confirmar que Pre-alta no descuenta saldo y que Éxito conserva el comportamiento de cobro actual.
- Buscar un producto/trámite y abrir el pedido desde el resultado.
- Crear dos cuentas madre con el mismo correo y comprobar que Cuarentena solo lista perfiles de la cuenta madre más reciente, sin borrar la trazabilidad anterior.
