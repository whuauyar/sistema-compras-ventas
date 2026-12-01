import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import db from '@adonisjs/lucid/services/db'
import type { TransactionClientContract } from '@adonisjs/lucid/types/database'
import Categoria from '#models/categoria'
import Producto from '#models/producto'
import Stock from '#models/stock'
import { ReglaNegocioError } from '#exceptions/regla_negocio_error'
import { siguientesCodigos } from '#services/producto_service'
import { almacenDeEmpresa, ajustar } from '#services/inventario_service'

/** Máximo de filas por archivo: protege memoria y tiempo de la petición. */
export const MAX_FILAS = 5000

export interface ErrorFila {
  fila: number
  campo: string
  mensaje: string
}

/** Error de importación: no se importó nada; trae el detalle por fila. */
export class ImportacionError extends ReglaNegocioError {
  constructor(public filas: ErrorFila[]) {
    super(
      `El archivo tiene ${filas.length} error(es). Corríjalos y vuelva a importar: no se cargó nada.`,
      filas.slice(0, 200).map((e) => ({ campo: `fila ${e.fila} · ${e.campo}`, mensaje: e.mensaje }))
    )
  }
}

export const UNIDADES = [
  { codigo: 'NIU', nombre: 'Unidad' },
  { codigo: 'ZZ', nombre: 'Servicio' },
  { codigo: 'KGM', nombre: 'Kilogramo' },
  { codigo: 'LTR', nombre: 'Litro' },
  { codigo: 'BX', nombre: 'Caja' },
  { codigo: 'DZN', nombre: 'Docena' },
] as const

export const AFECTACIONES = [
  { codigo: '10', nombre: 'Gravado' },
  { codigo: '20', nombre: 'Exonerado' },
  { codigo: '30', nombre: 'Inafecto' },
] as const

// ---------------------------------------------------------------- Lectura de celdas

const normalizar = (t: string) =>
  t
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\*/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')

/** Texto de una celda, sea número, fórmula, enlace o texto enriquecido. */
export function textoCelda(valor: ExcelJS.CellValue): string {
  if (valor === null || valor === undefined) return ''
  if (typeof valor === 'string') return valor.trim()
  if (typeof valor === 'number' || typeof valor === 'boolean') return String(valor)
  if (valor instanceof Date) return valor.toISOString().slice(0, 10)
  if (typeof valor === 'object') {
    if ('richText' in valor)
      return valor.richText
        .map((r) => r.text)
        .join('')
        .trim()
    if ('result' in valor) return textoCelda(valor.result as ExcelJS.CellValue)
    if ('text' in valor) return String(valor.text).trim()
  }
  return String(valor).trim()
}

/** Número de una celda ('' → null). Acepta coma decimal. NaN si no es número. */
export function numeroCelda(valor: ExcelJS.CellValue): number | null {
  if (typeof valor === 'number') return valor
  const t = textoCelda(valor).replace(/\s/g, '')
  if (t === '') return null
  const n = Number(t.includes(',') && !t.includes('.') ? t.replace(',', '.') : t.replace(/,/g, ''))
  return Number.isFinite(n) ? n : Number.NaN
}

function siNo(t: string, defecto: boolean): boolean | null {
  if (t === '') return defecto
  const v = normalizar(t)
  if (['si', 's', 'yes', 'true', '1', 'x'].includes(v)) return true
  if (['no', 'n', 'false', '0'].includes(v)) return false
  return null
}

const COMENTARIOS = /<Relationship\b[^>]*relationships\/(?:comments|vmlDrawing)"[^>]*\/>/g

/**
 * Quita notas/comentarios del paquete. Algunas herramientas (LibreOffice, openpyxl, Google Sheets)
 * guardan sus relaciones con rutas absolutas que exceljs no resuelve; las notas no se leen igual.
 */
export async function sinComentarios(buffer: Buffer): Promise<Buffer> {
  const zip = await JSZip.loadAsync(buffer)
  for (const ruta of Object.keys(zip.files)) {
    const esRelacion = /^xl\/worksheets\/_rels\/.+\.rels$/.test(ruta)
    const esHoja = /^xl\/worksheets\/[^/]+\.xml$/.test(ruta)
    if (!esRelacion && !esHoja) continue
    const xml = await zip.file(ruta)!.async('string')
    zip.file(
      ruta,
      esRelacion ? xml.replace(COMENTARIOS, '') : xml.replace(/<legacyDrawing\b[^>]*\/>/g, '')
    )
  }
  return zip.generateAsync({ type: 'nodebuffer' })
}

/** Filas de datos de la primera hoja: { fila, valores por nombre de columna normalizado }. */
async function leerFilas(buffer: Buffer, requeridas: string[]) {
  const libro = new ExcelJS.Workbook()
  try {
    await libro.xlsx.load((await sinComentarios(buffer)) as unknown as ArrayBuffer)
  } catch {
    throw new ReglaNegocioError('El archivo no es un Excel válido (.xlsx). Use la plantilla.')
  }
  const hoja = libro.worksheets[0]
  if (!hoja) throw new ReglaNegocioError('El archivo no tiene hojas.')
  const columnas = new Map<string, number>()
  hoja.getRow(1).eachCell((celda, n) => columnas.set(normalizar(textoCelda(celda.value)), n))
  const faltan = requeridas.filter((c) => !columnas.has(c))
  if (faltan.length > 0) {
    throw new ReglaNegocioError(
      `Faltan columnas de la plantilla: ${faltan.join(', ')}. Descargue la plantilla y no cambie la primera fila.`
    )
  }
  const filas: Array<{ fila: number; v: (col: string) => ExcelJS.CellValue }> = []
  for (let n = 2; n <= hoja.rowCount; n++) {
    const fila = hoja.getRow(n)
    const vacia = [...columnas.values()].every((c) => textoCelda(fila.getCell(c).value) === '')
    if (vacia) continue
    filas.push({
      fila: n,
      v: (col) => (columnas.has(col) ? fila.getCell(columnas.get(col)!).value : null),
    })
  }
  if (filas.length > MAX_FILAS) {
    throw new ReglaNegocioError(`El archivo supera el máximo de ${MAX_FILAS} filas. Divídalo.`)
  }
  return filas
}

// ---------------------------------------------------------------- Estilo de plantillas

function encabezar(
  hoja: ExcelJS.Worksheet,
  columnas: Array<{
    titulo: string
    ancho: number
    nota: string
    obligatoria?: boolean
    referencia?: boolean
  }>
) {
  hoja.columns = columnas.map((c) => ({
    header: c.obligatoria ? `${c.titulo} *` : c.titulo,
    width: c.ancho,
  }))
  const fila = hoja.getRow(1)
  fila.height = 22
  columnas.forEach((c, i) => {
    const celda = fila.getCell(i + 1)
    celda.font = { bold: true, color: { argb: c.referencia ? 'FF475569' : 'FFFFFFFF' } }
    celda.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: c.referencia ? 'FFE2E8F0' : c.obligatoria ? 'FF4F46E5' : 'FF6366F1' },
    }
    celda.alignment = { vertical: 'middle' }
    celda.note = c.nota
  })
  hoja.views = [{ state: 'frozen', ySplit: 1 }]
}

/** ExcelJS tiene validaciones por rango en tiempo de ejecución, pero sus tipos no las declaran. */
function validaciones(hoja: ExcelJS.Worksheet) {
  return (
    hoja as unknown as {
      dataValidations: { add: (rango: string, v: ExcelJS.DataValidation) => void }
    }
  ).dataValidations
}

function lista(hoja: ExcelJS.Worksheet, columna: string, formula: string) {
  validaciones(hoja).add(`${columna}2:${columna}${MAX_FILAS + 1}`, {
    type: 'list',
    allowBlank: true,
    formulae: [formula],
    showErrorMessage: true,
    errorTitle: 'Valor no válido',
    error: 'Elija un valor de la lista.',
  })
}

function hojaInstrucciones(libro: ExcelJS.Workbook, lineas: string[]) {
  const hoja = libro.addWorksheet('Instrucciones')
  hoja.getColumn(1).width = 110
  lineas.forEach((l, i) => {
    const celda = hoja.getCell(i + 1, 1)
    celda.value = l
    if (i === 0) celda.font = { bold: true, size: 14 }
    celda.alignment = { wrapText: true }
  })
}

// ---------------------------------------------------------------- Productos

const COLUMNAS_PRODUCTO = [
  {
    titulo: 'Codigo',
    ancho: 12,
    nota: 'Vacío = producto nuevo (el sistema asigna el código). Con código existente = se actualiza ese producto.',
  },
  { titulo: 'Codigo de barras', ancho: 18, nota: 'Opcional. No puede repetirse.' },
  { titulo: 'Nombre', ancho: 40, nota: 'Obligatorio. 2 a 250 caracteres.', obligatoria: true },
  { titulo: 'Descripcion', ancho: 30, nota: 'Opcional.' },
  { titulo: 'Categoria', ancho: 20, nota: 'Opcional. Si no existe, se crea.' },
  {
    titulo: 'Unidad',
    ancho: 12,
    nota: 'Obligatorio. Elija de la lista (código o nombre).',
    obligatoria: true,
  },
  {
    titulo: 'Afectacion IGV',
    ancho: 16,
    nota: 'Obligatorio. Gravado, Exonerado o Inafecto.',
    obligatoria: true,
  },
  {
    titulo: 'Precio de venta',
    ancho: 16,
    nota: 'Obligatorio. Con IGV incluido. Use punto decimal.',
    obligatoria: true,
  },
  { titulo: 'Stock minimo', ancho: 13, nota: 'Opcional. 0 por defecto.' },
  {
    titulo: 'Controla stock',
    ancho: 15,
    nota: 'SI / NO. SI por defecto (los servicios nunca controlan stock).',
  },
  { titulo: 'Activo', ancho: 10, nota: 'SI / NO. SI por defecto.' },
]

/** Plantilla de productos. Con `conDatos`, viene llena con el catálogo actual para editarlo en masa. */
export async function plantillaProductos(empresaId: number, conDatos: boolean) {
  const libro = new ExcelJS.Workbook()
  libro.creator = 'Sistema de Compras y Ventas'
  const hoja = libro.addWorksheet('Productos')
  encabezar(hoja, COLUMNAS_PRODUCTO)

  const listas = libro.addWorksheet('Listas', { state: 'veryHidden' })
  UNIDADES.forEach((u, i) => (listas.getCell(i + 1, 1).value = u.codigo))
  AFECTACIONES.forEach((a, i) => (listas.getCell(i + 1, 2).value = a.nombre))
  ;['SI', 'NO'].forEach((s, i) => (listas.getCell(i + 1, 3).value = s))
  const categorias = await Categoria.query().where('empresa_id', empresaId).orderBy('nombre')
  categorias.forEach((c, i) => (listas.getCell(i + 1, 4).value = c.nombre))

  lista(hoja, 'F', `Listas!$A$1:$A$${UNIDADES.length}`)
  lista(hoja, 'G', `Listas!$B$1:$B$${AFECTACIONES.length}`)
  lista(hoja, 'J', 'Listas!$C$1:$C$2')
  lista(hoja, 'K', 'Listas!$C$1:$C$2')
  if (categorias.length > 0) {
    // Lista sugerida, pero se permite escribir una categoría nueva
    validaciones(hoja).add(`E2:E${MAX_FILAS + 1}`, {
      type: 'list',
      allowBlank: true,
      formulae: [`Listas!$D$1:$D$${categorias.length}`],
      showErrorMessage: false,
    })
  }
  hoja.getColumn(8).numFmt = '#,##0.00'

  if (conDatos) {
    const productos = await Producto.query()
      .where('empresa_id', empresaId)
      .preload('categoria')
      .orderBy('codigo')
    const afectacion = new Map<string, string>(AFECTACIONES.map((a) => [a.codigo, a.nombre]))
    for (const p of productos) {
      hoja.addRow([
        p.codigo,
        p.codigoBarras ?? '',
        p.nombre,
        p.descripcion ?? '',
        p.categoria?.nombre ?? '',
        p.unidad,
        afectacion.get(p.tipAfeIgv) ?? p.tipAfeIgv,
        Number(p.precioVenta),
        Number(p.stockMinimo),
        p.controlaStock ? 'SI' : 'NO',
        p.activo ? 'SI' : 'NO',
      ])
    }
  }

  hojaInstrucciones(libro, [
    'Importación de productos',
    '1. Llene la hoja "Productos" desde la fila 2. No cambie ni mueva la primera fila (encabezados).',
    '2. Columnas con * son obligatorias. Pase el mouse sobre cada encabezado para ver su ayuda.',
    '3. Deje "Codigo" vacío para crear productos: el sistema asigna P0000000001, P0000000002…',
    '4. Si escribe un código que ya existe, ese producto se actualiza con los datos de la fila.',
    `5. Unidades: ${UNIDADES.map((u) => `${u.codigo} = ${u.nombre}`).join(', ')}.`,
    '6. Afectación IGV: Gravado (10), Exonerado (20) o Inafecto (30). El precio de venta va con IGV.',
    '7. El stock NO se carga aquí: use Ajuste de inventario → Importar.',
    `8. Máximo ${MAX_FILAS} filas. Si hay errores no se importa nada y se indica fila por fila.`,
  ])

  return Buffer.from(await libro.xlsx.writeBuffer())
}

interface FilaProducto {
  fila: number
  codigo: string | null
  codigoBarras: string | null
  nombre: string
  descripcion: string | null
  categoria: string | null
  unidad: string
  tipAfeIgv: string
  precioVenta: number
  stockMinimo: number
  controlaStock: boolean
  activo: boolean
}

/** Valida todo el archivo; si hay un solo error no importa nada. */
export async function importarProductos(empresaId: number, buffer: Buffer) {
  const filas = await leerFilas(buffer, ['nombre', 'unidad', 'afectacion_igv', 'precio_de_venta'])
  if (filas.length === 0) throw new ReglaNegocioError('El archivo no tiene productos.')

  const errores: ErrorFila[] = []
  const unidadPor = new Map<string, string>()
  UNIDADES.forEach((u) => {
    unidadPor.set(normalizar(u.codigo), u.codigo)
    unidadPor.set(normalizar(u.nombre), u.codigo)
  })
  const afectacionPor = new Map<string, string>()
  AFECTACIONES.forEach((a) => {
    afectacionPor.set(normalizar(a.codigo), a.codigo)
    afectacionPor.set(normalizar(a.nombre), a.codigo)
  })

  const validas: FilaProducto[] = []
  for (const { fila, v } of filas) {
    const err = (campo: string, mensaje: string) => errores.push({ fila, campo, mensaje })
    const nombre = textoCelda(v('nombre'))
    if (nombre.length < 2 || nombre.length > 250)
      err('Nombre', 'Obligatorio, de 2 a 250 caracteres.')
    const unidad = unidadPor.get(normalizar(textoCelda(v('unidad'))))
    if (!unidad) err('Unidad', `Use una de: ${UNIDADES.map((u) => u.codigo).join(', ')}.`)
    const tipAfeIgv = afectacionPor.get(normalizar(textoCelda(v('afectacion_igv'))))
    if (!tipAfeIgv) err('Afectacion IGV', 'Use Gravado, Exonerado o Inafecto.')
    const precio = numeroCelda(v('precio_de_venta'))
    if (precio === null || Number.isNaN(precio) || precio < 0)
      err('Precio de venta', 'Número mayor o igual a 0.')
    const minimo = numeroCelda(v('stock_minimo'))
    if (minimo !== null && (Number.isNaN(minimo) || minimo < 0))
      err('Stock minimo', 'Número mayor o igual a 0.')
    const controla = siNo(textoCelda(v('controla_stock')), true)
    if (controla === null) err('Controla stock', 'Escriba SI o NO.')
    const activo = siNo(textoCelda(v('activo')), true)
    if (activo === null) err('Activo', 'Escriba SI o NO.')
    const codigoBarras = textoCelda(v('codigo_de_barras')) || null
    if (codigoBarras && codigoBarras.length > 50) err('Codigo de barras', 'Máximo 50 caracteres.')
    const descripcion = textoCelda(v('descripcion')) || null
    if (descripcion && descripcion.length > 2000) err('Descripcion', 'Máximo 2000 caracteres.')
    const categoria = textoCelda(v('categoria')) || null
    if (categoria && categoria.length > 100) err('Categoria', 'Máximo 100 caracteres.')

    validas.push({
      fila,
      codigo: textoCelda(v('codigo')).toUpperCase() || null,
      codigoBarras,
      nombre,
      descripcion,
      categoria,
      unidad: unidad ?? 'NIU',
      tipAfeIgv: tipAfeIgv ?? '10',
      precioVenta: precio ?? 0,
      stockMinimo: minimo ?? 0,
      controlaStock: unidad === 'ZZ' ? false : (controla ?? true),
      activo: activo ?? true,
    })
  }

  // Duplicados dentro del archivo
  const vistos = { codigo: new Map<string, number>(), barras: new Map<string, number>() }
  for (const f of validas) {
    if (f.codigo) {
      if (vistos.codigo.has(f.codigo))
        errores.push({
          fila: f.fila,
          campo: 'Codigo',
          mensaje: `Repetido en la fila ${vistos.codigo.get(f.codigo)}.`,
        })
      else vistos.codigo.set(f.codigo, f.fila)
    }
    if (f.codigoBarras) {
      if (vistos.barras.has(f.codigoBarras))
        errores.push({
          fila: f.fila,
          campo: 'Codigo de barras',
          mensaje: `Repetido en la fila ${vistos.barras.get(f.codigoBarras)}.`,
        })
      else vistos.barras.set(f.codigoBarras, f.fila)
    }
  }

  // Contra la base: códigos a actualizar deben existir; códigos de barras no deben chocar
  const existentes = await Producto.query()
    .where('empresa_id', empresaId)
    .where((q) => {
      q.whereIn('codigo', [...vistos.codigo.keys()]).orWhereIn('codigo_barras', [
        ...vistos.barras.keys(),
      ])
    })
  const porCodigo = new Map(existentes.map((p) => [p.codigo, p]))
  const porBarras = new Map(
    existentes.filter((p) => p.codigoBarras).map((p) => [p.codigoBarras!, p])
  )
  for (const f of validas) {
    if (f.codigo && !porCodigo.has(f.codigo))
      errores.push({
        fila: f.fila,
        campo: 'Codigo',
        mensaje: `No existe el producto ${f.codigo}. Déjelo vacío para crearlo.`,
      })
    const otro = f.codigoBarras ? porBarras.get(f.codigoBarras) : undefined
    if (otro && otro.codigo !== f.codigo)
      errores.push({
        fila: f.fila,
        campo: 'Codigo de barras',
        mensaje: `Ya lo usa el producto ${otro.codigo}.`,
      })
  }

  if (errores.length > 0) throw new ImportacionError(errores.sort((a, b) => a.fila - b.fila))

  return db.transaction(async (trx) => {
    const categorias = await asegurarCategorias(trx, empresaId, validas)
    const nuevas = validas.filter((f) => !f.codigo)
    const codigos = await siguientesCodigos(trx, empresaId, nuevas.length)
    const datos = (f: FilaProducto) => ({
      codigoBarras: f.codigoBarras,
      nombre: f.nombre,
      descripcion: f.descripcion,
      categoriaId: f.categoria ? categorias.ids.get(f.categoria.toLowerCase())! : null,
      unidad: f.unidad,
      tipAfeIgv: f.tipAfeIgv,
      precioVenta: f.precioVenta,
      stockMinimo: f.stockMinimo,
      controlaStock: f.controlaStock,
      activo: f.activo,
    })
    for (const [i, f] of nuevas.entries()) {
      await Producto.create({ ...datos(f), codigo: codigos[i], empresaId }, { client: trx })
    }
    let actualizados = 0
    for (const f of validas.filter((x) => x.codigo)) {
      const p = porCodigo.get(f.codigo!)!
      p.useTransaction(trx)
      p.merge(datos(f))
      await p.save()
      actualizados++
    }
    return {
      creados: nuevas.length,
      actualizados,
      categorias_creadas: categorias.creadas,
      codigos_asignados: codigos,
    }
  })
}

async function asegurarCategorias(
  trx: TransactionClientContract,
  empresaId: number,
  filas: FilaProducto[]
) {
  const existentes = await Categoria.query({ client: trx }).where('empresa_id', empresaId)
  const ids = new Map(existentes.map((c) => [c.nombre.toLowerCase(), c.id]))
  let creadas = 0
  for (const nombre of new Set(filas.map((f) => f.categoria).filter((c): c is string => !!c))) {
    if (ids.has(nombre.toLowerCase())) continue
    const c = await Categoria.create({ empresaId, nombre, activo: true }, { client: trx })
    ids.set(nombre.toLowerCase(), c.id)
    creadas++
  }
  return { ids, creadas }
}

// ---------------------------------------------------------------- Ajuste de inventario

const COLUMNAS_AJUSTE = [
  { titulo: 'Codigo', ancho: 12, nota: 'Obligatorio. Código del producto.', obligatoria: true },
  { titulo: 'Nombre', ancho: 40, nota: 'Solo referencia: no se importa.', referencia: true },
  { titulo: 'Unidad', ancho: 10, nota: 'Solo referencia: no se importa.', referencia: true },
  {
    titulo: 'Stock actual',
    ancho: 13,
    nota: 'Solo referencia: stock en el almacén al descargar.',
    referencia: true,
  },
  {
    titulo: 'Cantidad',
    ancho: 12,
    nota: 'Cantidad a ingresar o retirar (mayor que 0). Vacío o 0 = se ignora la fila.',
    obligatoria: true,
  },
  {
    titulo: 'Costo unitario',
    ancho: 15,
    nota: 'Solo entradas. Sin IGV. Vacío = costo promedio actual del almacén.',
  },
]

/** Plantilla de ajuste llena con los productos que controlan stock y su stock en el almacén. */
export async function plantillaAjuste(empresaId: number, almacenId: number) {
  const almacen = await almacenDeEmpresa(empresaId, almacenId)
  const productos = await Producto.query()
    .where({ empresaId, controlaStock: true, activo: true })
    .orderBy('codigo')
  const stocks = await Stock.query().where({ empresaId, almacenId })
  const stockPor = new Map(stocks.map((s) => [s.productoId, s]))

  const libro = new ExcelJS.Workbook()
  const hoja = libro.addWorksheet('Ajuste')
  encabezar(hoja, COLUMNAS_AJUSTE)
  for (const p of productos) {
    const s = stockPor.get(p.id)
    hoja.addRow([
      p.codigo,
      p.nombre,
      p.unidad,
      Number(s?.cantidad ?? 0),
      null,
      s && Number(s.costoPromedio) > 0 ? Number(s.costoPromedio) : null,
    ])
  }
  hoja.getColumn(6).numFmt = '#,##0.0000'
  hojaInstrucciones(libro, [
    `Ajuste de inventario · ${almacen.nombre}`,
    '1. Escriba la cantidad solo en los productos que quiere ajustar; las filas con cantidad vacía o 0 se ignoran.',
    '2. Al importar elegirá si es ENTRADA (suma al stock) o SALIDA (resta) y el motivo (inventario inicial, ajuste, merma…).',
    '3. Costo unitario (sin IGV): solo para entradas. Si lo deja vacío se usa el costo promedio actual del almacén.',
    '4. Nombre, Unidad y Stock actual son referencia: no se importan.',
    '5. Si hay errores no se importa nada y se indica fila por fila.',
  ])
  return Buffer.from(await libro.xlsx.writeBuffer())
}

export interface CabeceraAjuste {
  almacenId: number
  tipo: 'entrada' | 'salida'
  motivo: 'inventario_inicial' | 'ajuste' | 'merma' | 'otro'
  observacion?: string | null
}

export async function importarAjuste(
  empresaId: number,
  usuarioId: number,
  cabecera: CabeceraAjuste,
  buffer: Buffer
) {
  const filas = await leerFilas(buffer, ['codigo', 'cantidad'])
  await almacenDeEmpresa(empresaId, cabecera.almacenId)
  const errores: ErrorFila[] = []
  const conCantidad: Array<{
    fila: number
    codigo: string
    cantidad: number
    costo: number | null
  }> = []
  for (const { fila, v } of filas) {
    const cantidad = numeroCelda(v('cantidad'))
    if (cantidad === null || cantidad === 0) continue
    const codigo = textoCelda(v('codigo')).toUpperCase()
    if (!codigo) errores.push({ fila, campo: 'Codigo', mensaje: 'Obligatorio.' })
    if (Number.isNaN(cantidad) || cantidad < 0)
      errores.push({ fila, campo: 'Cantidad', mensaje: 'Número mayor que 0.' })
    const costo = numeroCelda(v('costo_unitario'))
    if (costo !== null && (Number.isNaN(costo) || costo < 0))
      errores.push({ fila, campo: 'Costo unitario', mensaje: 'Número mayor o igual a 0.' })
    conCantidad.push({ fila, codigo, cantidad, costo })
  }
  if (conCantidad.length === 0 && errores.length === 0) {
    throw new ReglaNegocioError('Ninguna fila tiene cantidad. Escriba la cantidad a ajustar.')
  }

  const productos = await Producto.query()
    .where('empresa_id', empresaId)
    .whereIn(
      'codigo',
      conCantidad.map((f) => f.codigo)
    )
  const porCodigo = new Map(productos.map((p) => [p.codigo, p]))
  const stocks = await Stock.query().where({ empresaId, almacenId: cabecera.almacenId })
  const costoPor = new Map(stocks.map((s) => [s.productoId, Number(s.costoPromedio)]))
  const vistos = new Map<string, number>()
  const items: Array<{ productoId: number; cantidad: number; costoUnitario?: number }> = []

  for (const f of conCantidad) {
    if (!f.codigo) continue
    if (vistos.has(f.codigo)) {
      errores.push({
        fila: f.fila,
        campo: 'Codigo',
        mensaje: `Repetido en la fila ${vistos.get(f.codigo)}.`,
      })
      continue
    }
    vistos.set(f.codigo, f.fila)
    const p = porCodigo.get(f.codigo)
    if (!p) {
      errores.push({ fila: f.fila, campo: 'Codigo', mensaje: `No existe el producto ${f.codigo}.` })
      continue
    }
    if (!p.controlaStock) {
      errores.push({ fila: f.fila, campo: 'Codigo', mensaje: `${f.codigo} no controla stock.` })
      continue
    }
    let costoUnitario: number | undefined
    if (cabecera.tipo === 'entrada') {
      costoUnitario = f.costo ?? costoPor.get(p.id)
      if (costoUnitario === undefined || costoUnitario <= 0) {
        if (f.costo === 0) costoUnitario = 0
        else {
          errores.push({
            fila: f.fila,
            campo: 'Costo unitario',
            mensaje: 'Sin costo previo en el almacén: indique el costo.',
          })
          continue
        }
      }
    }
    items.push({ productoId: p.id, cantidad: f.cantidad, costoUnitario })
  }

  if (errores.length > 0) throw new ImportacionError(errores.sort((a, b) => a.fila - b.fila))

  const ajuste = await db.transaction((trx) =>
    ajustar(trx, empresaId, usuarioId, {
      almacenId: cabecera.almacenId,
      tipo: cabecera.tipo,
      motivo: cabecera.motivo,
      observacion: cabecera.observacion ?? 'Importado desde Excel',
      items,
    })
  )
  return { ajuste, items: items.length }
}
