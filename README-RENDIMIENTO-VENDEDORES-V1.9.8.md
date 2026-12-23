# Centro de rendimiento de vendedores — V1.9.8

## Qué incluye
- Selector de vendedor desde los usuarios del panel.
- Rango de fechas Desde/Hasta.
- Agrupación por día, mes o año.
- Indicadores de unidades vendidas, importe vendido, costo, ganancia estimada y pedidos exitosos.
- Gráfica comparativa de unidades e importe por periodo.
- Tabla de productos más vendidos e historial de pedidos (hasta 500 registros).
- Solo considera pedidos con estado `exito` y no reembolsados; las fechas se agrupan usando `America/Mexico_City`.
- Respeta el alcance de datos del panel/administrador autenticado.

## Costo y ganancia
El costo prioriza el costo de inventario vinculado a la cuenta vendida; si no existe, usa el costo guardado en la orden y después el costo configurado en el producto. La ganancia mostrada es venta menos ese costo calculado.

## Actualización
El reporte consulta la base de datos al cambiar vendedor, fechas, agrupación o al pulsar Actualizar. No es una transmisión automática push; muestra los datos actuales cada vez que consulta.

## Prueba recomendada
1. Respaldar la base de datos y conservar `.env`.
2. Desplegar la versión.
3. Abrir Panel administrativo → Reporte de ventas → Rendimiento de vendedores.
4. Seleccionar un vendedor y un rango pequeño que incluya ventas conocidas.
5. Comparar unidades, importes y costos con los pedidos exitosos no reembolsados del historial.
6. Cambiar agrupación entre Día, Mes y Año y verificar que los totales sean consistentes.

Las comprobaciones de sintaxis no sustituyen una prueba con la base de datos real.
