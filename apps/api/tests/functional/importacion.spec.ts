import { test } from '@japa/runner'
import testUtils from '@adonisjs/core/services/test_utils'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { ApiRequest } from '@japa/api-client'
import db from '@adonisjs/lucid/services/db'
import type Empresa from '#models/empresa'
import Categoria from '#models/categoria'
import Producto from '#models/producto'
import Stock from '#models/stock'
import Auditoria from '#models/auditoria'
import { DIGITOS_CODIGO, siguientesCodigos } from '#services/producto_service'
import {
  MAX_FILAS,
  importarProductos,
  numeroCelda,
  textoCelda,
} from '#services/importacion_service'
import { asignarRol, crearEmpresa, crearUsuario, datosInventario } from '#tests/helpers'

const h = (e: Empresa) => ({ 'x-empresa-id': String(e.id) })
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

// Las descargas .xlsx llegan como Buffer en r.body()
ApiRequest.addParser(XLSX, (res, listo) => {
  const partes: Buffer[] = []
  res.on('data', (c: Buffer) => partes.push(c))
  res.on('end', () => listo(null, Buffer.concat(partes)))
})

/** Libro con encabezados y filas, como lo llenaría el usuario. */
async function libro(encabezados: string[], filas: unknown[][]) {
  const wb = new ExcelJS.Workbook()
  const hoja = wb.addWorksheet('Datos')
  hoja.addRow(encabezados)
  filas.forEach((f) => hoja.addRow(f))
  return Buffer.from(await wb.xlsx.writeBuffer())
}

/** Abre una plantilla descargada, deja que `llenar` la modifique y la devuelve. */
async function llenar(buffer: Buffer, llenarHoja: (hoja: ExcelJS.Worksheet) => void) {
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buffer as unknown as ArrayBuffer)
  llenarHoja(wb.worksheets[0])
  return Buffer.from(await wb.xlsx.writeBuffer())
}

const COLS_PRODUCTO = [
  'Codigo',
  'Codigo de barras',
  'Nombre *',
  'Descripcion',
  'Categoria',
  'Unidad *',
  'Afectacion IGV *',
  'Precio de venta *',
  'Stock minimo',
  'Controla stock',
  'Activo',
]

async function preparar() {
  const admin = await crearUsuario()
  const empresa = await crearEmpresa(admin)
  return { admin, empresa, ...(await datosInventario(empresa)) }
}

test.group('Código automático de producto', (group) => {
  group.each.setup(() => testUtils.db().withGlobalTransaction())

  const base = (empresaId: number) => ({
    empresaId,
    unidad: 'NIU',
    tipAfeIgv: '10',
    controlaStock: true,
    precioVenta: 1,
    stockMinimo: 0,
    activo: true,
  })

  test('empresa sin productos empieza en P0000000001 con ancho fijo', async ({ assert }) => {
    const empresa = await crearEmpresa(await crearUsuario())
    const codigos = await db.transaction((trx) => siguientesCodigos(trx, empresa.id, 3))
    assert.deepEqual(codigos, ['P0000000001', 'P0000000002', 'P0000000003'])
    assert.isTrue(codigos.every((c) => c.length === 1 + DIGITOS_CODIGO))
  })

  test('continúa el mayor correlativo aunque los códigos previos tengan otro ancho', async ({
    assert,
  }) => {
    const empresa = await crearEmpresa(await crearUsuario())
    await Producto.createMany([
      { ...base(empresa.id), codigo: 'P0001', nombre: 'Uno' },
      { ...base(empresa.id), codigo: 'P9', nombre: 'Nueve' },
      { ...base(empresa.id), codigo: 'ARROZ-5', nombre: 'Código manual antiguo' },
    ])
    const [codigo] = await db.transaction((trx) => siguientesCodigos(trx, empresa.id))
    assert.equal(codigo, 'P0000000010')
  })

  test('ignora códigos demasiado largos en vez de desbordar', async ({ assert }) => {
    const empresa = await crearEmpresa(await crearUsuario())
    await Producto.createMany([
      { ...base(empresa.id), codigo: 'P0000000007', nombre: 'Siete' },
      { ...base(empresa.id), codigo: 'P' + '9'.repeat(25), nombre: 'Manual larguísimo' },
    ])
    const [codigo] = await db.transaction((trx) => siguientesCodigos(trx, empresa.id))
    assert.equal(codigo, 'P0000000008')
  })

  test('crece más allá de 10 dígitos y se detiene al agotar la numeración', async ({ assert }) => {
    const empresa = await crearEmpresa(await crearUsuario())
    await Producto.create({ ...base(empresa.id), codigo: 'P99999999999', nombre: 'Tope' })
    const [codigo] = await db.transaction((trx) => siguientesCodigos(trx, empresa.id))
    assert.equal(codigo, 'P100000000000')

    await Producto.create({ ...base(empresa.id), codigo: 'P' + '9'.repeat(15), nombre: 'Último' })
    await assert.rejects(async () => {
      await db.transaction((trx) => siguientesCodigos(trx, empresa.id))
    }, /agotó la numeración/)
  })
})

test.group('Importar productos', (group) => {
  group.each.setup(() => testUtils.db().withGlobalTransaction())

  test('descarga la plantilla vacía con listas y una hoja de instrucciones', async ({
    client,
    assert,
  }) => {
    const { admin, empresa } = await preparar()
    const r = await client.get('/api/v1/productos/plantilla').loginAs(admin).headers(h(empresa))
    r.assertStatus(200)
    assert.include(r.header('content-type'), XLSX)
    assert.include(r.header('content-disposition'), 'plantilla-productos.xlsx')
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(Buffer.from(r.body()) as unknown as ArrayBuffer)
    const hoja = wb.getWorksheet('Productos')!
    assert.equal(textoCelda(hoja.getCell('C1').value), 'Nombre *')
    assert.equal(hoja.rowCount, 1, 'sin datos')
    assert.exists(wb.getWorksheet('Instrucciones'))
  })

  test('con datos exporta el catálogo actual', async ({ client, assert }) => {
    const { admin, empresa, producto } = await preparar()
    const r = await client
      .get('/api/v1/productos/plantilla?con_datos=1')
      .loginAs(admin)
      .headers(h(empresa))
    assert.include(r.header('content-disposition'), 'productos.xlsx')
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(Buffer.from(r.body()) as unknown as ArrayBuffer)
    const codigos: string[] = []
    wb.getWorksheet('Productos')!.eachRow(
      (fila, n) => n > 1 && codigos.push(textoCelda(fila.getCell(1).value))
    )
    assert.include(codigos, producto.codigo)
  })

  test('crea nuevos con código automático, actualiza existentes y crea categorías', async ({
    client,
    assert,
  }) => {
    const { admin, empresa, producto } = await preparar()
    const plantilla = await client
      .get('/api/v1/productos/plantilla')
      .loginAs(admin)
      .headers(h(empresa))
    const archivo = await llenar(Buffer.from(plantilla.body()), (hoja) => {
      hoja.addRow([
        '',
        '7751111111111',
        'Aceite 1L',
        'Botella',
        'Abarrotes',
        'NIU',
        'Gravado',
        9.9,
        5,
        'SI',
        'SI',
      ])
      hoja.addRow([
        '',
        '',
        'Instalación',
        '',
        'Servicios',
        'Servicio',
        '20',
        '150,50',
        '',
        'SI',
        '',
      ])
      hoja.addRow([
        producto.codigo,
        '',
        'Arroz 5kg Premium',
        '',
        'Abarrotes',
        'NIU',
        'Gravado',
        25,
        3,
        'SI',
        'NO',
      ])
    })
    const r = await client
      .post('/api/v1/productos/importar')
      .loginAs(admin)
      .headers(h(empresa))
      .file('archivo', archivo, { filename: 'productos.xlsx' })
    r.assertStatus(200)
    assert.equal(r.body().creados, 2)
    assert.equal(r.body().actualizados, 1)
    assert.equal(r.body().categorias_creadas, 2)

    const aceite = await Producto.findByOrFail('codigo_barras', '7751111111111')
    assert.match(aceite.codigo, /^P\d+$/)
    assert.equal(Number(aceite.precioVenta), 9.9)
    const servicio = await Producto.query()
      .where({ empresaId: empresa.id, nombre: 'Instalación' })
      .firstOrFail()
    assert.isFalse(servicio.controlaStock, 'un servicio nunca controla stock')
    assert.equal(servicio.unidad, 'ZZ')
    assert.equal(servicio.tipAfeIgv, '20')
    assert.equal(Number(servicio.precioVenta), 150.5)
    await producto.refresh()
    assert.equal(producto.nombre, 'Arroz 5kg Premium')
    assert.isFalse(producto.activo)
    assert.lengthOf(await Categoria.query().where('empresa_id', empresa.id), 2)
    assert.exists(
      await Auditoria.query().where({ empresaId: empresa.id, accion: 'producto.importar' }).first()
    )
  })

  test('si hay errores no importa nada y los informa por fila', async ({ client, assert }) => {
    const { admin, empresa, producto } = await preparar()
    producto.codigoBarras = '7759999999999'
    await producto.save()
    const archivo = await libro(COLS_PRODUCTO, [
      ['', '', 'A', '', '', 'XYZ', 'Otro', -1, 'abc', 'quizá', 'talvez'],
      ['NOEXISTE', '', 'Producto válido', '', '', 'NIU', 'Gravado', 1, '', '', ''],
      ['', '7759999999999', 'Choca código de barras', '', '', 'NIU', 'Gravado', 1, '', '', ''],
      ['', '111', 'Duplicado 1', '', '', 'NIU', 'Gravado', 1, '', '', ''],
      ['', '111', 'Duplicado 2', '', '', 'NIU', 'Gravado', 1, '', '', ''],
      [producto.codigo, '', 'Uno', '', '', 'NIU', 'Gravado', 1, '', '', ''],
      [producto.codigo, '', 'Otra vez', '', '', 'NIU', 'Gravado', 1, '', '', ''],
      ['', '', 'x'.repeat(10), 'd'.repeat(2001), 'c'.repeat(101), 'NIU', 'Gravado', 1, '', '', ''],
      ['', 'b'.repeat(51), 'Barras largo', '', '', 'NIU', 'Gravado', 1, '', '', ''],
    ])
    const antes = await Producto.query().where('empresa_id', empresa.id).count('* as t')
    const r = await client
      .post('/api/v1/productos/importar')
      .loginAs(admin)
      .headers(h(empresa))
      .file('archivo', archivo, { filename: 'p.xlsx' })
    r.assertStatus(422)
    const campos = r.body().errores.map((e: any) => e.campo)
    for (const esperado of [
      'fila 2 · Nombre',
      'fila 2 · Unidad',
      'fila 2 · Afectacion IGV',
      'fila 2 · Precio de venta',
      'fila 2 · Stock minimo',
      'fila 2 · Controla stock',
      'fila 2 · Activo',
      'fila 3 · Codigo',
      'fila 4 · Codigo de barras',
      'fila 6 · Codigo de barras',
      'fila 8 · Codigo',
      'fila 9 · Descripcion',
      'fila 9 · Categoria',
      'fila 10 · Codigo de barras',
    ])
      assert.include(campos, esperado)
    assert.include(r.body().mensaje, 'no se cargó nada')
    const despues = await Producto.query().where('empresa_id', empresa.id).count('* as t')
    assert.equal(despues[0].$extras.t, antes[0].$extras.t)
  })

  test('valida el archivo: tipo, columnas y contenido', async ({ client }) => {
    const { admin, empresa } = await preparar()
    const enviar = (archivo: Buffer, nombre = 'p.xlsx') =>
      client
        .post('/api/v1/productos/importar')
        .loginAs(admin)
        .headers(h(empresa))
        .file('archivo', archivo, { filename: nombre })

    const csv = await enviar(Buffer.from('a,b'), 'p.csv')
    csv.assertStatus(422)
    const corrupto = await enviar(Buffer.from('no soy excel'))
    corrupto.assertStatus(422)
    const sinColumnas = await enviar(await libro(['Nombre'], [['X']]))
    sinColumnas.assertStatus(422)
    const vacio = await enviar(
      await libro(COLS_PRODUCTO, [['', '', '', '', '', '', '', '', '', '', '']])
    )
    vacio.assertBodyContains({ mensaje: 'El archivo no tiene productos.' })
    const sinHojas = await enviar(Buffer.from(await new ExcelJS.Workbook().xlsx.writeBuffer()))
    sinHojas.assertStatus(422)
  })

  test('un archivo que no es Excel se rechaza con mensaje claro', async ({ assert }) => {
    const { empresa } = await preparar()
    await assert.rejects(
      () => importarProductos(empresa.id, Buffer.from('no soy excel')),
      'El archivo no es un Excel válido (.xlsx). Use la plantilla.'
    )
  })

  test('acepta archivos guardados con rutas absolutas en las notas (LibreOffice/openpyxl)', async ({
    client,
    assert,
  }) => {
    const { admin, empresa } = await preparar()
    const plantilla = await client
      .get('/api/v1/productos/plantilla')
      .loginAs(admin)
      .headers(h(empresa))
    const lleno = await llenar(Buffer.from(plantilla.body()), (hoja) => {
      hoja.addRow(['', '', 'Gaseosa 500 ml', '', '', 'NIU', 'Gravado', 3.5, 0, 'SI', 'SI'])
    })
    // Reescribe las relaciones de la hoja como lo hacen otras herramientas
    const zip = await JSZip.loadAsync(lleno)
    const rels = Object.keys(zip.files).filter((r) => /^xl\/worksheets\/_rels\/.+\.rels$/.test(r))
    assert.isAbove(rels.length, 0)
    for (const r of rels) {
      const xml = await zip.file(r)!.async('string')
      zip.file(r, xml.replaceAll('Target="../', 'Target="/xl/'))
    }
    const ajeno = await zip.generateAsync({ type: 'nodebuffer' })
    await assert.rejects(() => new ExcelJS.Workbook().xlsx.load(ajeno as unknown as ArrayBuffer))

    const r = await importarProductos(empresa.id, ajeno)
    assert.equal(r.creados, 1)
  })

  test('rechaza archivos con demasiadas filas', async ({ client }) => {
    const { admin, empresa } = await preparar()
    const filas = Array.from({ length: MAX_FILAS + 1 }, (_, i) => [
      '',
      '',
      `Producto ${i}`,
      '',
      '',
      'NIU',
      'Gravado',
      1,
      '',
      '',
      '',
    ])
    const r = await client
      .post('/api/v1/productos/importar')
      .loginAs(admin)
      .headers(h(empresa))
      .file('archivo', await libro(COLS_PRODUCTO, filas), { filename: 'p.xlsx' })
    r.assertStatus(422)
    r.assertBodyContains({
      mensaje: `El archivo supera el máximo de ${MAX_FILAS} filas. Divídalo.`,
    })
  }).timeout(30_000)

  test('solo con inventario.gestionar', async ({ client }) => {
    const { empresa } = await preparar()
    const vendedor = await crearUsuario()
    await asignarRol(vendedor, empresa, 'Vendedor')
    const r = await client.get('/api/v1/productos/plantilla').loginAs(vendedor).headers(h(empresa))
    r.assertStatus(403)
  })

  test('lectura de celdas: fórmulas, texto enriquecido, enlaces, fechas y números', ({
    assert,
  }) => {
    assert.equal(textoCelda(null), '')
    assert.equal(textoCelda(true), 'true')
    assert.equal(textoCelda(new Date('2026-12-01T00:00:00Z')), '2026-12-01')
    assert.equal(textoCelda({ richText: [{ text: 'Ho' }, { text: 'la' }] } as any), 'Hola')
    assert.equal(textoCelda({ formula: 'A1', result: 7 } as any), '7')
    assert.equal(textoCelda({ text: 'enlace', hyperlink: 'http://x' } as any), 'enlace')
    assert.equal(textoCelda({ error: '#N/A' } as any), '[object Object]')
    assert.equal(numeroCelda('1,5'), 1.5)
    assert.equal(numeroCelda('1,234.50'), 1234.5)
    assert.isNull(numeroCelda(''))
    assert.isNaN(numeroCelda('abc')!)
  })
})

test.group('Importar ajuste de inventario', (group) => {
  group.each.setup(() => testUtils.db().withGlobalTransaction())

  const importar = (client: any, e: any, archivo: Buffer, extra: Record<string, string> = {}) => {
    const campos = {
      almacen_id: String(e.almacen.id),
      tipo: 'entrada',
      motivo: 'inventario_inicial',
      ...extra,
    }
    let req = client
      .post('/api/v1/inventario/ajustes/importar')
      .loginAs(e.admin)
      .headers(h(e.empresa))
    for (const [k, v] of Object.entries(campos)) req = req.field(k, v)
    return req.file('archivo', archivo, { filename: 'ajuste.xlsx' })
  }

  test('la plantilla trae los productos con stock y su costo promedio', async ({
    client,
    assert,
  }) => {
    const e = await preparar()
    await client
      .post('/api/v1/inventario/ajustes')
      .loginAs(e.admin)
      .headers(h(e.empresa))
      .json({
        almacen_id: e.almacen.id,
        tipo: 'entrada',
        motivo: 'inventario_inicial',
        items: [{ producto_id: e.producto.id, cantidad: 4, costo_unitario: 12.5 }],
      })
    const r = await client
      .get(`/api/v1/inventario/ajustes/plantilla?almacen_id=${e.almacen.id}`)
      .loginAs(e.admin)
      .headers(h(e.empresa))
    r.assertStatus(200)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(Buffer.from(r.body()) as unknown as ArrayBuffer)
    const hoja = wb.getWorksheet('Ajuste')!
    assert.equal(hoja.rowCount, 2, 'solo el producto que controla stock (no el servicio)')
    assert.equal(textoCelda(hoja.getCell('A2').value), e.producto.codigo)
    assert.equal(numeroCelda(hoja.getCell('D2').value), 4)
    assert.equal(numeroCelda(hoja.getCell('F2').value), 12.5)
  })

  test('importa una entrada desde la plantilla llena y deja el stock', async ({
    client,
    assert,
  }) => {
    const e = await preparar()
    const plantilla = await client
      .get(`/api/v1/inventario/ajustes/plantilla?almacen_id=${e.almacen.id}`)
      .loginAs(e.admin)
      .headers(h(e.empresa))
    const archivo = await llenar(Buffer.from(plantilla.body()), (hoja) => {
      hoja.getCell('E2').value = 20
      hoja.getCell('F2').value = 10
    })
    const r = await importar(client, e, archivo, { observacion: 'Conteo de apertura' })
    r.assertStatus(201)
    assert.equal(r.body().items, 1)
    const s = await Stock.query()
      .where({ productoId: e.producto.id, almacenId: e.almacen.id })
      .firstOrFail()
    assert.equal(Number(s.cantidad), 20)
    assert.equal(Number(s.costoPromedio), 10)
    assert.exists(
      await Auditoria.query()
        .where({ empresaId: e.empresa.id, accion: 'inventario.ajuste_importado' })
        .first()
    )
  })

  test('entrada sin costo usa el costo promedio actual; salida descuenta', async ({
    client,
    assert,
  }) => {
    const e = await preparar()
    const cols = ['Codigo *', 'Cantidad *', 'Costo unitario']
    await importar(client, e, await libro(cols, [[e.producto.codigo, 10, 8]]))
    const sinCosto = await importar(client, e, await libro(cols, [[e.producto.codigo, 5, '']]))
    sinCosto.assertStatus(201)
    const salida = await importar(client, e, await libro(cols, [[e.producto.codigo, 3, '']]), {
      tipo: 'salida',
      motivo: 'merma',
    })
    salida.assertStatus(201)
    const s = await Stock.query().where({ productoId: e.producto.id }).firstOrFail()
    assert.equal(Number(s.cantidad), 12)
    assert.equal(Number(s.costoPromedio), 8)
  })

  test('costo 0 explícito se acepta en una entrada', async ({ client }) => {
    const e = await preparar()
    const r = await importar(
      client,
      e,
      await libro(['Codigo', 'Cantidad', 'Costo unitario'], [[e.producto.codigo, 1, 0]])
    )
    r.assertStatus(201)
  })

  test('errores por fila y nada se aplica', async ({ client, assert }) => {
    const e = await preparar()
    const archivo = await libro(
      ['Codigo', 'Cantidad', 'Costo unitario'],
      [
        ['', 2, 1],
        ['NOEXISTE', 2, 1],
        [e.servicio.codigo, 1, 1],
        [e.producto.codigo, -1, 1],
        [e.producto.codigo, 2, 'abc'],
        [e.producto.codigo, 2, ''],
        ['OTRO', 0, ''],
      ]
    )
    const r = await importar(client, e, archivo)
    r.assertStatus(422)
    const campos = r.body().errores.map((x: any) => x.campo)
    for (const c of [
      'fila 2 · Codigo',
      'fila 3 · Codigo',
      'fila 4 · Codigo',
      'fila 5 · Cantidad',
      'fila 6 · Costo unitario',
      'fila 7 · Codigo',
    ])
      assert.include(campos, c)
    assert.notExists(await Stock.query().where('producto_id', e.producto.id).first())
  })

  test('sin costo previo una entrada exige costo', async ({ client }) => {
    const e = await preparar()
    const r = await importar(
      client,
      e,
      await libro(['Codigo', 'Cantidad', 'Costo unitario'], [[e.producto.codigo, 2, '']])
    )
    r.assertStatus(422)
    r.assertBodyContains({
      errores: [{ mensaje: 'Sin costo previo en el almacén: indique el costo.' }],
    })
  })

  test('sin cantidades o almacén ajeno se rechaza', async ({ client }) => {
    const e = await preparar()
    const vacio = await importar(
      client,
      e,
      await libro(['Codigo', 'Cantidad'], [[e.producto.codigo, '']])
    )
    vacio.assertBodyContains({
      mensaje: 'Ninguna fila tiene cantidad. Escriba la cantidad a ajustar.',
    })
    const otra = await preparar()
    const ajeno = await importar(
      client,
      { ...e, almacen: otra.almacen },
      await libro(['Codigo', 'Cantidad'], [[e.producto.codigo, 1]])
    )
    ajeno.assertStatus(422)
    const plantillaAjena = await client
      .get(`/api/v1/inventario/ajustes/plantilla?almacen_id=${otra.almacen.id}`)
      .loginAs(e.admin)
      .headers(h(e.empresa))
    plantillaAjena.assertStatus(422)
  })
})
