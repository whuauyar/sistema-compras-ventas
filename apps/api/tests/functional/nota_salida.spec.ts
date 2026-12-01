import { test } from '@japa/runner'
import testUtils from '@adonisjs/core/services/test_utils'
import db from '@adonisjs/lucid/services/db'
import { DateTime } from 'luxon'
import type Empresa from '#models/empresa'
import Comprobante from '#models/comprobante'
import CuentaCobrar from '#models/cuenta_cobrar'
import MovimientoCaja from '#models/movimiento_caja'
import Stock from '#models/stock'
import Venta from '#models/venta'
import Cobro from '#models/cobro'
import { SunatGateway } from '#integrations/sunat/sunat_service'
import { SunatFalsa, asignarRol, crearEmpresa, crearUsuario, datosInventario } from '#tests/helpers'

const h = (e: Empresa) => ({ 'x-empresa-id': String(e.id) })

async function escenario(documentos: string[] = ['03', '01', 'NS']) {
  const admin = await crearUsuario()
  const empresa = await crearEmpresa(admin)
  empresa.documentosVenta = documentos
  await empresa.save()
  return { admin, empresa, ...(await datosInventario(empresa)) }
}

async function cargarStock(client: any, e: Awaited<ReturnType<typeof escenario>>) {
  const r = await client
    .post('/api/v1/inventario/ajustes')
    .loginAs(e.admin)
    .headers(h(e.empresa))
    .json({
      almacen_id: e.almacen.id,
      tipo: 'entrada',
      motivo: 'inventario_inicial',
      items: [{ producto_id: e.producto.id, cantidad: 10, costo_unitario: 15 }],
    })
  r.assertStatus(201)
}

const notaContado = (e: Awaited<ReturnType<typeof escenario>>, extra: object = {}) => ({
  tipo_documento: 'NS',
  moneda: 'PEN',
  forma_pago: 'Contado',
  items: [{ producto_id: e.producto.id, cantidad: 2 }],
  pagos: [{ metodo: 'efectivo', monto: 50 }],
  ...extra,
})

const stock = async (productoId: number) =>
  Number((await Stock.query().where('producto_id', productoId).firstOrFail()).cantidad)

test.group('Nota de salida', (group) => {
  group.each.setup(() => testUtils.db().withGlobalTransaction())
  group.each.teardown(() => SunatGateway.usar(null))

  test('registra la venta, descuenta stock, numera NS01 y no llama a SUNAT', async ({
    client,
    assert,
  }) => {
    const falsa = new SunatFalsa().instalar()
    const e = await escenario()
    await cargarStock(client, e)
    const r = await client
      .post('/api/v1/ventas')
      .loginAs(e.admin)
      .headers(h(e.empresa))
      .json(notaContado(e))
    r.assertStatus(201)
    assert.isNull(r.body().comprobante)
    assert.equal(r.body().venta.numero_interno, 'NS01-00000001')
    assert.equal(r.body().venta.tipo_documento, 'NS')
    assert.equal(Number(r.body().venta.total), 47.2)
    assert.equal(Number(r.body().venta.vuelto), 2.8)
    assert.equal(await stock(e.producto.id), 8)
    assert.lengthOf(falsa.llamadas, 0)
    assert.lengthOf(await Comprobante.query().where('empresa_id', e.empresa.id), 0)

    const segunda = await client
      .post('/api/v1/ventas')
      .loginAs(e.admin)
      .headers(h(e.empresa))
      .json(notaContado(e))
    assert.equal(segunda.body().venta.numero_interno, 'NS01-00000002')

    const lista = await client
      .get('/api/v1/ventas?buscar=NS01-00000002')
      .loginAs(e.admin)
      .headers(h(e.empresa))
    assert.equal(lista.body().meta.total, 1)
    const soloNs = await client
      .get('/api/v1/ventas?tipo_documento=NS')
      .loginAs(e.admin)
      .headers(h(e.empresa))
    assert.equal(soloNs.body().meta.total, 2)
  })

  test('la numeración es por empresa', async ({ client, assert }) => {
    new SunatFalsa().instalar()
    const a = await escenario()
    const b = await escenario()
    await cargarStock(client, a)
    await cargarStock(client, b)
    await client.post('/api/v1/ventas').loginAs(a.admin).headers(h(a.empresa)).json(notaContado(a))
    const r = await client
      .post('/api/v1/ventas')
      .loginAs(b.admin)
      .headers(h(b.empresa))
      .json(notaContado(b))
    assert.equal(r.body().venta.numero_interno, 'NS01-00000001')
  })

  test('no se puede usar un documento que la empresa no habilitó', async ({ client }) => {
    new SunatFalsa().instalar()
    const e = await escenario(['03', '01'])
    await cargarStock(client, e)
    const r = await client
      .post('/api/v1/ventas')
      .loginAs(e.admin)
      .headers(h(e.empresa))
      .json(notaContado(e))
    r.assertStatus(422)
    r.assertBodyContains({ errores: [{ campo: 'tipo_documento' }] })
  })

  test('sin comprobantes.emitir solo se puede vender con nota de salida', async ({ client }) => {
    new SunatFalsa().instalar()
    const e = await escenario()
    await cargarStock(client, e)
    const vendedor = await crearUsuario()
    const membresia = await asignarRol(vendedor, e.empresa, 'Vendedor')
    await db
      .from('rol_permiso')
      .where('rol_id', membresia.rolId)
      .whereIn(
        'permiso_id',
        db.from('permisos').where('codigo', 'comprobantes.emitir').select('id')
      )
      .delete()
    const boleta = await client
      .post('/api/v1/ventas')
      .loginAs(vendedor)
      .headers(h(e.empresa))
      .json({ ...notaContado(e), tipo_documento: '03' })
    boleta.assertStatus(422)
    boleta.assertBodyContains({ mensaje: 'No tiene permiso para emitir boletas ni facturas.' })
    const nota = await client
      .post('/api/v1/ventas')
      .loginAs(vendedor)
      .headers(h(e.empresa))
      .json(notaContado(e))
    nota.assertStatus(201)
  })

  test('nota de salida al crédito genera cuotas', async ({ client, assert }) => {
    new SunatFalsa().instalar()
    const e = await escenario()
    await cargarStock(client, e)
    const r = await client
      .post('/api/v1/ventas')
      .loginAs(e.admin)
      .headers(h(e.empresa))
      .json(
        notaContado(e, {
          forma_pago: 'Credito',
          cliente_id: e.cliente.id,
          pagos: undefined,
          cuotas: [{ monto: 47.2, fecha_pago: '2027-01-15' }],
        })
      )
    r.assertStatus(201)
    const cuotas = await CuentaCobrar.query().where('venta_id', r.body().venta.id)
    assert.lengthOf(cuotas, 1)
  })

  test('anular: repone stock, devuelve el efectivo a la caja abierta y queda auditado', async ({
    client,
    assert,
  }) => {
    new SunatFalsa().instalar()
    const e = await escenario()
    await cargarStock(client, e)
    const apertura = await client
      .post('/api/v1/cajas/aperturas')
      .loginAs(e.admin)
      .headers(h(e.empresa))
      .json({ caja_id: e.caja.id, monto_inicial: 100 })
    apertura.assertStatus(201)
    const venta = await client
      .post('/api/v1/ventas')
      .loginAs(e.admin)
      .headers(h(e.empresa))
      .json(
        notaContado(e, {
          caja_id: e.caja.id,
          pagos: [
            { metodo: 'efectivo', monto: 30 },
            { metodo: 'yape', monto: 20 },
          ],
        })
      )
    venta.assertStatus(201)
    const id = venta.body().venta.id

    const r = await client
      .post(`/api/v1/ventas/${id}/anular`)
      .loginAs(e.admin)
      .headers(h(e.empresa))
      .json({ motivo: 'Cliente desistió' })
    r.assertStatus(200)
    assert.equal(r.body().estado, 'anulada')
    assert.equal(await stock(e.producto.id), 10)
    const egresos = await MovimientoCaja.query().where({ ventaId: id, tipo: 'egreso' })
    assert.sameMembers(
      egresos.map((m) => `${m.metodo}:${Number(m.monto)}`),
      ['efectivo:27.2', 'yape:20']
    )

    const otraVez = await client
      .post(`/api/v1/ventas/${id}/anular`)
      .loginAs(e.admin)
      .headers(h(e.empresa))
      .json({ motivo: 'De nuevo' })
    otraVez.assertStatus(422)
  })

  test('anular con la caja ya cerrada no mueve la caja', async ({ client, assert }) => {
    new SunatFalsa().instalar()
    const e = await escenario()
    await cargarStock(client, e)
    const apertura = await client
      .post('/api/v1/cajas/aperturas')
      .loginAs(e.admin)
      .headers(h(e.empresa))
      .json({ caja_id: e.caja.id, monto_inicial: 0 })
    const venta = await client
      .post('/api/v1/ventas')
      .loginAs(e.admin)
      .headers(h(e.empresa))
      .json(notaContado(e, { caja_id: e.caja.id }))
    await db.from('aperturas_caja').where('id', apertura.body().id).update({ estado: 'cerrada' })
    const r = await client
      .post(`/api/v1/ventas/${venta.body().venta.id}/anular`)
      .loginAs(e.admin)
      .headers(h(e.empresa))
      .json({ motivo: 'Error de digitación' })
    r.assertStatus(200)
    assert.lengthOf(
      await MovimientoCaja.query().where({ ventaId: venta.body().venta.id, tipo: 'egreso' }),
      0
    )
  })

  test('no anula boletas por esta vía, ni notas con cobros, ni sin permiso', async ({ client }) => {
    new SunatFalsa().instalar()
    const e = await escenario()
    await cargarStock(client, e)
    const boleta = await Venta.create({
      empresaId: e.empresa.id,
      sucursalId: e.almacen.sucursalId,
      almacenId: e.almacen.id,
      clienteTipoDoc: '0',
      clienteNumDoc: '0',
      clienteRazonSocial: 'X',
      tipoDocumento: '03',
      moneda: 'PEN',
      formaPago: 'Contado',
      totalGravadas: 0,
      totalIgv: 0,
      totalDescuentos: 0,
      total: 0,
      costoTotal: 0,
      vuelto: 0,
      estado: 'completada',
      fecha: DateTime.now(),
    })
    const r = await client
      .post(`/api/v1/ventas/${boleta.id}/anular`)
      .loginAs(e.admin)
      .headers(h(e.empresa))
      .json({ motivo: 'Probar' })
    r.assertStatus(422)

    const credito = await client
      .post('/api/v1/ventas')
      .loginAs(e.admin)
      .headers(h(e.empresa))
      .json(
        notaContado(e, {
          forma_pago: 'Credito',
          cliente_id: e.cliente.id,
          pagos: undefined,
          cuotas: [{ monto: 47.2, fecha_pago: '2027-01-15' }],
        })
      )
    const cuota = await CuentaCobrar.query()
      .where('venta_id', credito.body().venta.id)
      .firstOrFail()
    await Cobro.create({
      empresaId: e.empresa.id,
      cuentaCobrarId: cuota.id,
      monto: 10,
      metodo: 'efectivo',
      fecha: DateTime.now(),
    })
    const conCobro = await client
      .post(`/api/v1/ventas/${credito.body().venta.id}/anular`)
      .loginAs(e.admin)
      .headers(h(e.empresa))
      .json({ motivo: 'Probar' })
    conCobro.assertStatus(422)

    const lector = await crearUsuario()
    await asignarRol(lector, e.empresa, 'Solo lectura')
    const sinPermiso = await client
      .post(`/api/v1/ventas/${credito.body().venta.id}/anular`)
      .loginAs(lector)
      .headers(h(e.empresa))
      .json({ motivo: 'Probar' })
    sinPermiso.assertStatus(403)
  })
})

test.group('Configurador de documentos de venta', (group) => {
  group.each.setup(() => testUtils.db().withGlobalTransaction())

  test('habilita documentos y elige el predeterminado; la sesión lo informa', async ({
    client,
    assert,
  }) => {
    const admin = await crearUsuario()
    const empresa = await crearEmpresa(admin)
    const r = await client
      .put('/api/v1/empresa')
      .loginAs(admin)
      .headers(h(empresa))
      .json({ documentos_venta: ['NS', '03'], documento_venta_predeterminado: 'NS' })
    r.assertStatus(200)
    assert.deepEqual(r.body().documentos_venta, ['NS', '03'])
    const sesion = await client.get('/api/v1/auth/yo').loginAs(admin)
    const fila = sesion.body().empresas.find((x: any) => x.id === empresa.id)
    assert.deepEqual(fila.documentos_venta, ['NS', '03'])
    assert.equal(fila.documento_venta_predeterminado, 'NS')
  })

  test('el predeterminado debe estar habilitado y debe haber al menos uno', async ({ client }) => {
    const admin = await crearUsuario()
    const empresa = await crearEmpresa(admin)
    const malo = await client
      .put('/api/v1/empresa')
      .loginAs(admin)
      .headers(h(empresa))
      .json({ documentos_venta: ['01'], documento_venta_predeterminado: 'NS' })
    malo.assertStatus(422)
    malo.assertBodyContains({ errores: [{ campo: 'documento_venta_predeterminado' }] })
    const vacio = await client
      .put('/api/v1/empresa')
      .loginAs(admin)
      .headers(h(empresa))
      .json({ documentos_venta: [] })
    vacio.assertStatus(422)
    const desconocido = await client
      .put('/api/v1/empresa')
      .loginAs(admin)
      .headers(h(empresa))
      .json({ documentos_venta: ['07'] })
    desconocido.assertStatus(422)
  })
})
